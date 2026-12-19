'use strict';

import {Writable} from 'node:stream';
import {IncomingForm, multipart as multipartPlugin, querystring as querystringPlugin} from 'formidable';
import {MapArrayType} from '../types/MapType';

/**
 * Form parsing for endpoints that only ever read form fields.
 *
 * The handlers using this never look at uploaded files, so a file part is not
 * wanted at all. Parsing with formidable's defaults would buffer such a part
 * into the temporary directory and leave it there, which an unauthenticated
 * client could repeat until the disk - or its inodes - are full. Therefore:
 *
 * - only urlencoded and multipart bodies are parsed; every other media type is
 *   rejected instead of being buffered (formidable's octet-stream plugin writes
 *   a body to disk without checking any size limit, its json plugin buffers
 *   one in memory),
 * - the whole request body is capped, both by its announced length and while
 *   it streams,
 * - a request is rejected as soon as it contains a file part, and no file part
 *   is ever written to disk: the data of a file part goes into a write stream
 *   that discards it.
 *
 * Ordinary form fields are unaffected unless a caller lowers maxFieldsSize:
 * API calls legitimately send large text as a field. The field limit is always
 * at least as large as the body cap, so the cap is the effective limit.
 */

// A file part is refused as soon as one starts (maxFiles), and even if some
// data of it were still accepted, it is capped (maxFileSize).
const NO_FILE_UPLOAD_OPTIONS = {
  maxFiles: 0,
  maxFileSize: 1,
};

// Default cap for the total request body, used when a caller does not pass one.
// Pad text has no length limit, so this stays generous (10 MB, matching the
// apiMaxBodySize setting) while still bounding what one request can make the
// server hold on to.
const DEFAULT_MAX_BODY_BYTES = 10 * 1024 * 1024;

// formidable's own default for the accumulated size of form fields. A body cap
// above it would be unreachable, because the field limit is hit first.
const FORMIDABLE_DEFAULT_MAX_FIELDS_SIZE = 20 * 1024 * 1024;

export type ParseFieldsOnlyOptions = {
  // Field size limit. Defaults to formidable's own, but never below the body
  // cap (see FORMIDABLE_DEFAULT_MAX_FIELDS_SIZE).
  maxFieldsSize?: number,
  // Total request body limit in bytes.
  maxBodyBytes?: number,
};

// File parts are discarded instead of being buffered to disk. Without this,
// formidable opens a file in its upload directory right after announcing it,
// which also happens when the request is rejected because of that very part -
// leaving a file behind on every single request.
const discardFileWriteStream = (): Writable => new Writable({
  write(_chunk: Buffer, _encoding: string, callback: (error?: Error | null) => void) {
    callback();
  },
});

const tooLargeError = (): Error => {
  const err: any = new Error('the request body exceeds the maximum accepted size');
  err.httpCode = 413;
  return err;
};

// Upper bound for a configured body cap. A larger value would only make the
// server hold on to more per request, so it is never used.
const MAX_CONFIGURED_BODY_BYTES = 1024 * 1024 * 1024;

// Turns a configured byte limit into a whole number of bytes; unusable values
// are dropped so the caller falls back to its own default.
const coerceByteLimit = (value: unknown): number | null => {
  if (typeof value !== 'number' && typeof value !== 'string') return null;
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return null;
  const wholeBytes = Math.floor(parsed);
  // Anything below one byte cannot be a useful limit.
  if (wholeBytes < 1) return null;
  return Math.min(wholeBytes, MAX_CONFIGURED_BODY_BYTES);
};

// Announced encodings that describe the bytes of a part as plain text and that
// the decoder form fields are read with understands. Anything else is refused:
// some of them make that decoder throw.
const PLAIN_TEXT_ENCODINGS = new Set(['utf-8', 'utf8', 'binary']);

// Announced encodings that say nothing more than "plain text". They are read
// with the form's own encoding, so a client that announces one keeps working.
const EQUIVALENT_TEXT_ENCODINGS = new Set(['7bit', '8bit']);

const clientError = (message: string): Error => {
  const err: any = new Error(message);
  err.httpCode = 400;
  return err;
};

// Keeps an error raised while a part is handled a client error, so it can be
// answered with a 4xx instead of becoming a server error.
const asClientError = (err: any): Error => {
  if (err && (err.httpCode || err.statusCode)) return err;
  const wrapped: any = new Error(err?.message ? String(err.message) : 'invalid request body');
  wrapped.httpCode = 400;
  return wrapped;
};

// Reports a failed parse through the form. Reporting must never itself throw:
// an emitter without an 'error' listener raises the error it is handed, and such
// a throw would turn into a rejection of the very part being handled.
const failParse = (form: any, err: any): void => {
  try {
    form._error(asClientError(err));
  } catch (reportingError) {
    // Nothing more can be done here; the parse has failed either way.
  }
};

// Upper bound for how long the rest of a rejected request body may be read.
// A client that never finishes its body must not hold the answer back forever;
// afterwards the connection is dropped instead.
const DRAIN_TIMEOUT_MS = 30 * 1000;

/**
 * Reads and discards whatever is left of a request body.
 *
 * A request that is refused early (over the size cap, an unsupported media
 * type, a file part) would otherwise be answered while the client is still
 * sending. Closing such a connection leaves unread bytes in flight, which some
 * platforms turn into a reset: the client then never sees the status code at
 * all, although the server did refuse the request. Draining first means every
 * byte is accounted for before the answer goes out.
 *
 * Nothing is buffered and nothing is written to disk here: the bytes are read
 * off the socket and thrown away. The parser is made to hold on to nothing
 * either, so no data reaches it after the rejection.
 */
export const drainRequest = async (req: any, form?: any, err?: any): Promise<void> => {
  if (!req || typeof req.on !== 'function') return;
  // Already finished or gone: there is nothing left to read.
  if (req.readableEnded || req.destroyed) return;

  // Make sure the parser keeps nothing: once it holds an error it drops every
  // byte it is handed instead of parsing or storing it.
  if (form && !form.error && err !== undefined) failParse(form, err);

  // The connection is not reused after a refused request.
  try {
    const res = req.res;
    if (res && typeof res.setHeader === 'function' && !res.headersSent) {
      res.setHeader('Connection', 'close');
    }
  } catch (headerError) {
    // Answering without the header still works.
  }

  await new Promise<void>((resolve) => {
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      try {
        req.destroy?.();
      } catch (destroyError) {
        // Nothing more can be done about this connection.
      }
      done();
    }, DRAIN_TIMEOUT_MS);
    req.once('end', done);
    req.once('close', done);
    req.once('error', done);
    req.once('aborted', done);
    try {
      // Resuming puts the stream into flowing mode: every chunk is read and
      // discarded by whoever has no use for it.
      req.resume();
    } catch (resumeError) {
      done();
    }
  });
};

/**
 * Stops a part from taking the parse down with it.
 *
 * Two things can go wrong for a single part: the announced Content-Transfer-
 * Encoding may be one StringDecoder does not know, which makes formidable throw
 * from inside an asynchronous listener, and handling a part is asynchronous
 * itself, so anything it throws escapes as an unhandled rejection. Both are
 * turned into a failed parse here, which the caller answers with a 4xx.
 *
 * 7bit and 8bit only say that the part holds plain text, so they are read with
 * the form's own encoding instead of being refused.
 */
export const guardPartHandling = (form: any): void => {
  const handlePart = form.onPart.bind(form);
  form.onPart = (part: any) => {
    try {
      const announced = typeof part?.transferEncoding === 'string'
          ? part.transferEncoding.trim().toLowerCase() : '';
      if (announced !== '' && !PLAIN_TEXT_ENCODINGS.has(announced) &&
          !EQUIVALENT_TEXT_ENCODINGS.has(announced)) {
        throw clientError('unsupported Content-Transfer-Encoding');
      }
      if (EQUIVALENT_TEXT_ENCODINGS.has(announced)) {
        part.transferEncoding = form.options.encoding;
      }
    } catch (err) {
      failParse(form, err);
      return undefined;
    }
    try {
      const result = handlePart(part);
      // The parser awaits the promise a part handler returns, so a rejection of
      // it would escape as an unhandled rejection. The handled promise is handed
      // back instead: it reports the failure through the form and then resolves.
      if (result && typeof result.then === 'function') {
        return result.catch((err: any) => {
          failParse(form, err);
          return undefined;
        });
      }
      return result;
    } catch (err) {
      failParse(form, err);
      return undefined;
    }
  };
};

const declaredContentLength = (req: any): number | null => {
  const raw = req?.headers?.['content-length'];
  if (typeof raw !== 'string') return null;
  const length = Number.parseInt(raw, 10);
  return Number.isFinite(length) ? length : null;
};

/**
 * Parses a urlencoded or multipart request body and returns its fields. Any
 * file part, any unsupported media type and any body over the size cap makes
 * the returned promise reject.
 */
export const parseFieldsOnly = async (
  req: any, options: ParseFieldsOnlyOptions = {},
): Promise<MapArrayType<any>> => {
  // A configured cap may arrive as a numeric string (settings values can be
  // read from the environment), so it is coerced before being compared.
  const maxBodyBytes = coerceByteLimit(options.maxBodyBytes) ?? DEFAULT_MAX_BODY_BYTES;
  // The field limit must never be the smaller of the two limits, otherwise a
  // configured body cap could not be reached at all.
  const maxFieldsSize = options.maxFieldsSize ??
      Math.max(FORMIDABLE_DEFAULT_MAX_FIELDS_SIZE, maxBodyBytes);

  let form: any = null;
  try {
    // An oversized body is refused before any of it is read. What is left of it
    // is still drained first, so the client receives the answer instead of a
    // reset connection.
    const contentLength = declaredContentLength(req);
    if (contentLength !== null && contentLength > maxBodyBytes) {
      await drainRequest(req);
      throw tooLargeError();
    }

    const formOptions: any = {
      ...NO_FILE_UPLOAD_OPTIONS,
      fileWriteStreamHandler: discardFileWriteStream,
      // Restricting the plugins keeps formidable from picking a parser for
      // media types these endpoints do not accept: it then answers "no parser
      // found" (415) without reading the body.
      enabledPlugins: [querystringPlugin, multipartPlugin],
    };
    formOptions.maxFieldsSize = maxFieldsSize;
    form = new IncomingForm(formOptions);
    guardPartHandling(form);

    // The Content-Length header may be missing or wrong, so the cap is enforced
    // again while the body arrives. Failing the parse through the form itself
    // makes form.parse() reject and closes whatever the parser holds.
    form.on('progress', (bytesReceived: number) => {
      if (bytesReceived > maxBodyBytes) (form as any)._error(tooLargeError());
    });

    const [fields] = await form.parse(req);
    return fields;
  } catch (err) {
    // A refused request is answered only once the rest of its body has been
    // read and discarded, so the client sees the status code rather than a
    // broken connection. Nothing of it is kept.
    await drainRequest(req, form, err);
    throw err;
  }
};

/**
 * Maps a parse failure onto the status code to answer with: a rejected request
 * is a client error (413 when a limit was hit, 415 for an unsupported media
 * type, 400 otherwise), never a 500.
 */
export const parseFailureStatus = (err: any): number => {
  const status = err?.httpCode ?? err?.statusCode;
  return status === 413 || status === 415 || status === 400 ? status : 400;
};
