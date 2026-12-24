'use strict';
/**
 * Handles the import requests
 */

/*
 * 2011 Peter 'Pita' Martischka (Primary Technology Ltd)
 * 2012 Iván Eixarch
 * 2014 John McLear (Etherpad Foundation / McLear Ltd)
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *      http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS-IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

const padManager = require('../db/PadManager');
const padMessageHandler = require('./PadMessageHandler');
import crypto from 'node:crypto';
import {promises as fs} from 'fs';
import path from 'path';
import settings from '../utils/Settings';
import {MAX_CONCURRENT_DOCX_IMPORTS, MAX_DOCX_IMPORTS_PER_CLIENT} from '../utils/ImportDocxLimits';
const {Formidable, errors: formidableErrors} = require('formidable');
import {drainRequest, guardPartHandling} from '../utils/multipartForm';
import os from 'os';
const importHtml = require('../utils/ImportHtml');
const importEtherpad = require('../utils/ImportEtherpad');
import log4js from 'log4js';
const hooks = require('../../static/js/pluginfw/hooks');

const logger = log4js.getLogger('ImportHandler');

// `status` must be a string supported by `importErrorMessage()` in `src/static/js/pad_impexp.js`.
class ImportError extends Error {
  status: string;
  constructor(status: string, ...args:any) {
    super(...args);
    if (Error.captureStackTrace) Error.captureStackTrace(this, ImportError);
    this.name = 'ImportError';
    this.status = status;
    const msg = this.message == null ? '' : String(this.message);
    if (status !== '') this.message = msg === '' ? status : `${status}: ${msg}`;
  }
}

const rm = async (path: string) => {
  try {
    await fs.unlink(path);
  } catch (err:any) {
    if (err.code !== 'ENOENT') throw err;
  }
};

// How long to wait before removing a file whose removal was refused because
// something may still hold it open.
const REMOVE_RETRY_DELAY_MS = 50;

/**
 * Removes a temporary upload, never throwing.
 *
 * A refusal that says the file is busy or locked (Windows keeps a descriptor
 * alive a little longer than the close that follows it) is retried once after a
 * short delay; a missing file means it is gone either way. Anything else is
 * worth a warning, because such a file stays behind until somebody notices.
 */
const rmQuietly = async (filepath: string) => {
  const warn = (err: any) => {
    logger.warn(`Could not remove the temporary upload ${filepath}: ${err?.message ?? err}`);
  };
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      await fs.unlink(filepath);
      return;
    } catch (err:any) {
      if (err?.code === 'ENOENT') return;
      const retryable = err?.code === 'EBUSY' || err?.code === 'EPERM' ||
          err?.code === 'EACCES' || err?.code === 'ESTALE';
      if (!retryable) return warn(err);
      if (attempt === 1) return warn(err);
      await new Promise((resolve) => setTimeout(resolve, REMOVE_RETRY_DELAY_MS));
    }
  }
};

// Upper bound for waiting for a stream to close. Cleanup must never hang, so
// the stream is destroyed and the wait ends even if it does not close itself.
const CLOSE_TIMEOUT_MS = 5000;

/**
 * Closes the write stream of an upload and waits until it really is closed.
 *
 * Removing a file while its stream is still open would race with the stream:
 * the unlink could run before the operating system call that creates the file,
 * leaving an empty file behind and a descriptor open forever. Only the 'close'
 * event says the descriptor is gone - an 'error' does not, and neither does a
 * stream that reports itself as destroyed - so that is what is waited for.
 */
const closeWriteStream = (file: any): Promise<void> => {
  const stream = file && typeof file === 'object' ? file._writeStream : null;
  if (!stream || typeof stream !== 'object') return Promise.resolve();
  if (stream.closed) return Promise.resolve();
  return new Promise((resolve) => {
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      try {
        stream.destroy();
      } catch (err) {
        // Nothing more can be done about this stream.
      }
      done();
    }, CLOSE_TIMEOUT_MS);
    stream.once('close', done);
    // A failing stream still has to close; the error itself is reported by the
    // caller's cleanup, so it only makes sure the wait below cannot throw.
    stream.on('error', () => {});
    try {
      if (stream.destroyed) {
        // Destroyed without having closed: ask for the close to happen.
        stream.destroy();
      } else if (!stream.writableEnded) {
        stream.end();
      }
    } catch (err) {
      // Whatever happens next, the timeout above ends the wait.
    }
  });
};

let converter:any = null;
let exportExtension = 'htm';

// load soffice only if it is enabled
if (settings.soffice != null) {
  converter = require('../utils/LibreOffice');
  exportExtension = 'html';
}

// Office formats with no in-process import path (issue #7538). When soffice
// is null these are rejected explicitly so users see a clear error instead
// of a silent ASCII-only fallback. .docx has a native path via mammoth.
const SOFFICE_ONLY_IMPORT_FORMATS = new Set(['.pdf', '.odt', '.doc', '.rtf']);

const tmpDirectory = os.tmpdir();

// The native DOCX path holds the whole expanded document in memory while it
// converts and while the pad content is built, so those conversions run one at
// a time: several at once would multiply that memory and block the event loop
// together. Imports of other formats are not affected.
let nativeDocxQueue: Promise<void> = Promise.resolve();

let nativeDocxWaiting = 0;

// Number of native .docx imports running or waiting per client address. On top
// of the global bound below, so one client cannot fill the whole queue with its
// own uploads; up to MAX_DOCX_IMPORTS_PER_CLIENT of them are allowed, because
// users behind one proxy or one NAT share an address.
const nativeDocxClients = new Map<string, number>();

/**
 * Runs `task` after whatever came before it, so only one runs at a time. The
 * queue moves on whatever the outcome, so one failing import cannot hold up
 * the ones behind it. An import arriving when `MAX_CONCURRENT_DOCX_IMPORTS` are
 * already running or waiting, or when the same client address (`clientKey`)
 * already has `MAX_DOCX_IMPORTS_PER_CLIENT` of them running or waiting, is
 * refused at once.
 */
const runOneAtATime = <T>(task: () => Promise<T>, clientKey: string): Promise<T> => {
  if (nativeDocxWaiting >= MAX_CONCURRENT_DOCX_IMPORTS) {
    logger.warn(`Native DOCX import refused: ${nativeDocxWaiting} conversions are ` +
        `already running or waiting, limit is ${MAX_CONCURRENT_DOCX_IMPORTS}`);
    throw new ImportError('convertFailed', 'too many docx imports at once');
  }
  const running = nativeDocxClients.get(clientKey) ?? 0;
  if (running >= MAX_DOCX_IMPORTS_PER_CLIENT) {
    logger.warn(`Native DOCX import refused: this client already has ${running} running ` +
        `or waiting, limit is ${MAX_DOCX_IMPORTS_PER_CLIENT}`);
    throw new ImportError('convertFailed', 'too many docx imports from this client');
  }
  nativeDocxWaiting++;
  nativeDocxClients.set(clientKey, running + 1);
  const release = () => {
    nativeDocxWaiting--;
    const left = (nativeDocxClients.get(clientKey) ?? 1) - 1;
    if (left > 0) nativeDocxClients.set(clientKey, left); else nativeDocxClients.delete(clientKey);
  };
  const result = nativeDocxQueue.then(task).then(
      (value: T) => {
        release();
        return value;
      },
      (err: any) => {
        release();
        throw err;
      });
  nativeDocxQueue = result.then(() => undefined, () => undefined);
  return result;
};

/**
 * do a requested import
 * @param {Object} req the request object
 * @param {Object} res the response object
 * @param {String} padId the pad id to export
 * @param {String} authorId the author id to use for the import
 */
const doImport = async (req:any, res:any, padId:string, authorId:string) => {
  // pipe to a file
  // convert file to html via soffice
  // set html in the pad
  //
  // Use CSPRNG output for the temp path token so the destination path
  // can't be predicted by another process on the same host.
  const randNum = crypto.randomBytes(16).toString('hex');

  // setting flag for whether to use converter or not
  let useConverter = (converter != null);

  // Only the first part named "file" is imported. Any other file part is
  // skipped by formidable itself, so nothing at all is written for it. Nothing
  // is accepted once the form has errored either: a part that arrives after an
  // error would otherwise open an upload that no longer belongs to anybody -
  // nobody closes it and nobody removes it again.
  let acceptedFileParts = 0;
  const form = new Formidable({
    keepExtensions: true,
    uploadDir: tmpDirectory,
    maxFileSize: settings.importMaxFileSize,
    filter: (part:any) => !form.error && part.name === 'file' && acceptedFileParts++ === 0,
  });
  guardPartHandling(form);

  // Every upload formidable opened for this request. None of them may outlive
  // it: extra "file" parts beyond the first one are written to disk as well,
  // and only the imported file used to be removed again.
  const createdFiles = new Map<string, any>();
  const remember = (_name:string, file:any) => {
    const filepath = typeof file?.filepath === 'string' ? file.filepath : null;
    if (filepath !== null && !createdFiles.has(filepath)) createdFiles.set(filepath, file);
  };
  form.on('fileBegin', remember);
  form.on('file', remember);

  let destFile:string|null = null;

  try {
    let srcFile;
    let files;
    let fields;
    try {
      [fields, files] = await form.parse(req);
    } catch (err:any) {
      logger.warn(`Import failed due to form error: ${err.stack || err}`);
      // The rest of the body is read and discarded before the answer goes out,
      // so the client receives the error instead of a reset connection. None of
      // it is kept.
      await drainRequest(req, form, err);
      if (err.code === formidableErrors.biggerThanMaxFileSize) {
        throw new ImportError('maxFileSize');
      }
      throw new ImportError('uploadFailed');
    }
    if (!files.file) {
      logger.warn('Import failed because form had no file');
      throw new ImportError('uploadFailed');
    } else {
      srcFile = files.file[0].filepath;
    }

    // ensure this is a file ending we know, else we change the file ending to .txt
    // this allows us to accept source code files like .c or .java
    const fileEnding = path.extname(files.file[0].originalFilename).toLowerCase();
    const knownFileEndings =
      ['.txt', '.doc', '.docx', '.pdf', '.odt', '.html', '.htm', '.etherpad', '.rtf'];
    const fileEndingUnknown = (knownFileEndings.indexOf(fileEnding) < 0);

    if (fileEndingUnknown) {
      // the file ending is not known

      if (settings.allowUnknownFileEnds === true) {
        // we need to rename this file with a .txt ending
        const oldSrcFile = srcFile;

        srcFile = path.join(path.dirname(srcFile), `${path.basename(srcFile, fileEnding)}.txt`);
        await fs.rename(oldSrcFile, srcFile);
        createdFiles.set(srcFile, null);
      } else {
        logger.warn(`Not allowing unknown file type to be imported: ${fileEnding}`);
        throw new ImportError('uploadFailed');
      }
    }

    // Detect once whether the contentcollector treats h1-h6/code as block
    // elements server-side. ep_headings2 v0.2.118+ (after the
    // ep_plugin_helpers ccRegisterBlockElements wiring lands) registers
    // them; older versions don't. The two preprocessors below are only
    // needed when the plugin hook is missing — they're harmful otherwise
    // (each adds an extra blank pad line per heading transition).
    const ccBlockElems: string[] =
        ([] as string[]).concat(...(hooks.callAll('ccRegisterBlockElements') || []));
    const ccBlockSet = new Set(ccBlockElems.map((t: string) => t.toLowerCase()));
    // ep_headings2 registers 'h1' along with the others when its server
    // hook is wired (ccRegisterBlockElements). h1 is sufficient as the
    // detection probe; the absence of h5/h6 in the set is a quirk of
    // ep_headings2 (it only handles h1-h4) and not a sign of a broken
    // hook.
    const headingsAreBlocks = ccBlockSet.has('h1');

    // Native DOCX import (issue #7538): when soffice isn't configured we
    // hand .docx files to mammoth, which produces HTML — then we feed that
    // through the existing setPadHTML pipeline.
    if (settings.soffice == null && fileEnding === '.docx') {
      return await runOneAtATime(async () => {
        const buf = await fs.readFile(srcFile);
        const {docxBufferToHtml, DocxLimitError} = require('../utils/ImportDocxNative');
        const {separateAdjacentHeadingBlocks} = require('../utils/ExportSanitizeHtml');
        let nativeHtml: string;
        try {
          nativeHtml = await docxBufferToHtml(buf);
          // When the plugin hook is missing, contentcollector treats h1-h6
          // as inline and adjacent headings merge into a single pad line.
          // Insert <br> between them as a defensive workaround. Skipped when
          // the plugin already registers the tags (otherwise the <br> becomes
          // an extra blank line per heading transition).
          if (!headingsAreBlocks) {
            nativeHtml = separateAdjacentHeadingBlocks(nativeHtml);
          }
        } catch (err: any) {
          // A docx over one of the uncompressed-size limits is reported with
          // the existing maxFileSize status ("File too big...").
          if (err instanceof DocxLimitError) {
            logger.warn(`Native DOCX import rejected: ${err.message}`);
            throw new ImportError('maxFileSize');
          }
          logger.warn(`Native DOCX import failed: ${err.stack || err}`);
          throw new ImportError('convertFailed');
        }
        const pad = await padManager.getPad(padId, '\n', authorId);
        try {
          await importHtml.setPadHTML(pad, nativeHtml, authorId);
        } catch (err: any) {
          logger.warn(`Error importing native DOCX HTML: ${err.stack || err}`);
          throw new ImportError('convertFailed');
        }
        padManager.unloadPad(padId);
        const reloaded = await padManager.getPad(padId, '\n', authorId);
        padManager.unloadPad(padId);
        await padMessageHandler.updatePadClients(reloaded);
        rm(srcFile);
        return false;
      }, typeof req?.ip === 'string' ? req.ip : '');
    }

    // Without soffice, the legacy office formats (pdf, odt, doc, rtf) have
    // no in-process path. Reject explicitly so the user sees a clear error
    // instead of a silent ASCII-only fallback.
    if (settings.soffice == null && SOFFICE_ONLY_IMPORT_FORMATS.has(fileEnding)) {
      logger.warn(`Cannot import ${fileEnding} without soffice configured`);
      throw new ImportError('uploadFailed');
    }

    destFile = path.join(tmpDirectory, `etherpad_import_${randNum}.${exportExtension}`);
    const context = {srcFile, destFile, fileEnding, padId, ImportError};
    const importHandledByPlugin = (await hooks.aCallAll('import', context)).some((x:string) => x);
    const fileIsEtherpad = (fileEnding === '.etherpad');
    const fileIsHTML = (fileEnding === '.html' || fileEnding === '.htm');
    const fileIsTXT = (fileEnding === '.txt');

    let directDatabaseAccess = false;
    if (fileIsEtherpad) {
      // Use '\n' to avoid the default pad text if the pad doesn't yet exist.
      const pad = await padManager.getPad(padId, '\n', authorId);
      const headCount = pad.head;
      try {
        if (headCount >= 10) {
          logger.warn('Aborting direct database import attempt of a pad that already has content');
          throw new ImportError('padHasData');
        }
        const text = await fs.readFile(srcFile, 'utf8');
        directDatabaseAccess = true;
        await importEtherpad.setPadRaw(padId, text, authorId);
      } catch (err: any) {
        // Rejected imports must not leave the upload behind.
        await rm(srcFile);
        if (err.code === 'ECREATOR') throw new ImportError('permission', err.message);
        throw err;
      }
    }

    // convert file to html if necessary
    if (!importHandledByPlugin && !directDatabaseAccess) {
      if (fileIsTXT) {
        // Don't use converter for text files
        useConverter = false;
      }

      // See https://github.com/ether/etherpad-lite/issues/2572
      if (fileIsHTML || !useConverter) {
        // if no converter only rename
        await fs.rename(srcFile, destFile);
      } else {
        try {
          await converter.convertFile(srcFile, destFile, exportExtension);
        } catch (err:any) {
          logger.warn(`Converting Error: ${err.stack || err}`);
          throw new ImportError('convertFailed');
        }
      }
    }

    if (!useConverter && !directDatabaseAccess) {
      // Read the file with no encoding for raw buffer access.
      const buf = await fs.readFile(destFile);

      // Check if there are only ascii chars in the uploaded file
      const isAscii = !Array.prototype.some.call(buf, (c) => (c > 240));

      if (!isAscii) {
        logger.warn('Attempt to import non-ASCII file');
        throw new ImportError('uploadFailed');
      }
    }

    // Use '\n' to avoid the default pad text if the pad doesn't yet exist.
    let pad = await padManager.getPad(padId, '\n', authorId);

    // read the text
    let text;

    if (!directDatabaseAccess) {
      text = await fs.readFile(destFile, 'utf8');

      // node on windows has a delay on releasing of the file lock.
      // We add a 100ms delay to work around this
      if (os.type().indexOf('Windows') > -1) {
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    }

    // change text of the pad and broadcast the changeset
    if (!directDatabaseAccess) {
      if (importHandledByPlugin || useConverter || fileIsHTML) {
        try {
          // Etherpad's HTML export wraps each pad line in `<p>...</p>`
          // (or `<h1>`, `<code>`, etc.) and then appends a `<br>` between
          // lines. The closing block tag already ends the line for
          // contentcollector, so the trailing `<br>` is redundant and
          // doubles every blank line on import. Collapse `</block><br>`
          // before handing to setPadHTML so HTML round-trips don't drift.
          // Only applied to HTML imports (and converted-via-soffice
          // outputs, which look the same shape) -- the docx native path
          // above doesn't go through here.
          const {collapseRedundantBrAfterBlocks} =
              require('../utils/ExportSanitizeHtml');
          const cleaned = (fileIsHTML || useConverter)
              ? collapseRedundantBrAfterBlocks(text) : text;
          await importHtml.setPadHTML(pad, cleaned, authorId);
        } catch (err:any) {
          logger.warn(`Error importing, possibly caused by malformed HTML: ${err.stack || err}`);
        }
      } else {
        await pad.setText(text, authorId);
      }
    }

    // Load the Pad into memory then broadcast updates to all clients
    padManager.unloadPad(padId);
    pad = await padManager.getPad(padId, '\n', authorId);
    padManager.unloadPad(padId);

    // Direct database access means a pad user should reload the pad and not attempt to receive
    // updated pad data.
    if (directDatabaseAccess) return true;

    // tell clients to update
    await padMessageHandler.updatePadClients(pad);

    // clean up temporary files
    rm(srcFile);
    rm(destFile);

    return false;
  } finally {
    // Whatever happened - success, a rejected extension, a conversion error or
    // an unexpected exception - no upload of this request is left behind. Each
    // stream is closed first, so the removal cannot lose the race against the
    // stream that is still creating or writing the file.
    for (const [filepath, file] of createdFiles) {
      await closeWriteStream(file);
      await rmQuietly(filepath);
    }
    if (destFile !== null) await rmQuietly(destFile);
  }
};

/**
 * Handles the request to import a file
 * @param {Request} req the request object
 * @param {Response} res the response object
 * @param {String} padId the pad id to export
 * @param {String} authorId the author id to use for the import
 * @return {Promise<void>} a promise
 */
exports.doImport = async (req:any, res:any, padId:string, authorId:string = '') => {
  let httpStatus = 200;
  let code = 0;
  let message = 'ok';
  let directDatabaseAccess;
  try {
    directDatabaseAccess = await doImport(req, res, padId, authorId);
  } catch (err:any) {
    const known = err instanceof ImportError && err.status;
    if (!known) logger.error(`Internal error during import: ${err.stack || err}`);
    httpStatus = known ? 400 : 500;
    code = known ? 1 : 2;
    message = known ? err.status : 'internalError';
  }
  res.status(httpStatus).json({code, message, data: {directDatabaseAccess}});
};
