'use strict';

/**
 * Regression specs for requests that are refused while their body is still on
 * its way.
 *
 * Endpoints that read form fields only refuse a request as soon as they know it
 * cannot be used: an announced size over the cap, a media type with no parser,
 * a file part. Answering such a request and closing the connection while the
 * client is still sending leaves unread bytes in flight, which some platforms
 * turn into a reset - the client then never learns why the request was refused.
 * The rest of the body is therefore read and discarded before the answer goes
 * out, and the answer says the connection is not reused.
 *
 * These cases post through node's http module rather than through supertest, so
 * that every byte written by the client is accounted for by its own callback.
 */

const assert = require('assert').strict;
const http = require('http');
const common = require('../common');

const BOUNDARY = '----EtherpadEarlyRejectBoundary4b7f2a';

// Big enough to fill more than any socket buffer, so a server that stops
// reading cannot swallow the whole body without the client noticing.
const BODY_SIZE = 16 * 1024 * 1024;
const CHUNK_SIZE = 256 * 1024;

// How long the client waits for an answer before giving up on the request.
const DELIVERY_TIMEOUT_MS = 25 * 1000;

const urlencodedBodyOf = (size: number): Buffer => {
  const head = Buffer.from('data=');
  return Buffer.concat([head, Buffer.alloc(size - head.length, 'x')]);
};

const multipartBodyWithFilePart = (fileSize: number): Buffer => {
  const chunks: Buffer[] = [];
  chunks.push(Buffer.from(
      `--${BOUNDARY}\r\n` +
      'Content-Disposition: form-data; name="file"; filename="payload.bin"\r\n' +
      'Content-Type: application/octet-stream\r\n\r\n'));
  chunks.push(Buffer.alloc(fileSize, 'y'));
  chunks.push(Buffer.from(`\r\n--${BOUNDARY}--\r\n`));
  return Buffer.concat(chunks);
};

type RawResult = {
  status: number,
  headers: Record<string, string>,
  problems: string[],
  // When the last byte had been handed to the socket, and when the answer came
  // in. An answer that arrives before the body was sent proves nothing about
  // whether the server read it.
  lastByteSentMs: number,
  answeredMs: number,
};

/**
 * Posts a body, waiting for each chunk to be accepted before writing the next
 * one. Resolves with the answer, or with whatever went wrong on the way: a
 * failed write, a reset connection or no answer at all are reported as
 * problems instead of throwing, so a failing case says what happened.
 */
const postRaw = (path: string, headers: Record<string, string>, body: Buffer) =>
    new Promise<RawResult>((resolve) => {
      const problems: string[] = [];
      let answered = false;
      let deadline: ReturnType<typeof setTimeout>|null = null;
      let lastByteSentMs = 0;
      let answeredMs = 0;
      const finish = (status: number, resHeaders: Record<string, string>) => {
        if (answered) return;
        answered = true;
        answeredMs = Date.now();
        if (deadline !== null) clearTimeout(deadline);
        resolve({status, headers: resHeaders, problems, lastByteSentMs, answeredMs});
      };

      const target = new URL(common.baseUrl as string);
      const req = http.request({
        hostname: target.hostname,
        port: target.port,
        method: 'POST',
        path,
        headers,
      }, (res: any) => {
        res.resume();
        res.on('end', () => finish(res.statusCode as number, res.headers));
        res.on('error', (err: Error) => {
          problems.push(`the answer could not be read: ${err.message}`);
          finish(res.statusCode as number, res.headers);
        });
      });

      req.on('error', (err: Error) => {
        problems.push(`${err.name}: ${err.message}`);
        finish(0, {});
      });

      // A server that neither answers nor reads must not be waited for forever.
      deadline = setTimeout(() => {
        problems.push(`the request got no answer within ${DELIVERY_TIMEOUT_MS}ms`);
        try {
          req.destroy();
        } catch (destroyError) {
          // Nothing left to do about this request.
        }
        finish(0, {});
      }, DELIVERY_TIMEOUT_MS);

      // Writing one chunk at a time keeps the backpressure: a server that stops
      // reading makes these writes stall and eventually fail.
      const writeNext = (offset: number) => {
        if (offset >= body.length) {
          req.end();
          return;
        }
        req.write(body.subarray(offset, offset + CHUNK_SIZE), (err: Error|null) => {
          if (err) {
            problems.push(`the body could not be sent: ${err.name}: ${err.message}`);
            try {
              req.destroy();
            } catch (destroyError) {
              // Nothing left to do about this request.
            }
            return;
          }
          lastByteSentMs = Date.now();
          setImmediate(() => writeNext(offset + CHUNK_SIZE));
        });
      };
      writeNext(0);
    });

describe(__filename, function () {
  this.timeout(120000);

  before(async function () { await common.init(); });

  const expectDelivered = (result: RawResult) => {
    assert.deepEqual(result.problems, [],
        `the whole body was not delivered and answered: ${result.problems.join('; ')}`);
  };

  // The server may only answer once it has read the whole body: an answer that
  // beats the last byte means the rest was left unread.
  const expectAnsweredAfterTheBody = (result: RawResult) => {
    assert.ok(result.answeredMs >= result.lastByteSentMs,
        `the answer arrived before the body had been sent ` +
        `(answer at ${result.answeredMs}, last byte at ${result.lastByteSentMs})`);
  };

  const expectConnectionClose = (result: RawResult) => {
    assert.equal(String(result.headers.connection ?? '').toLowerCase(), 'close',
        `expected "Connection: close", got ${JSON.stringify(result.headers.connection)}`);
  };

  describe('a body over the size cap', () => {
    it('answers 413 for an announced size over the cap and reads the body first',
        async function () {
      const result = await postRaw('/api/2/groups', {
        'Content-Type': 'application/x-www-form-urlencoded',
        'Content-Length': String(BODY_SIZE),
      }, urlencodedBodyOf(BODY_SIZE));
      expectDelivered(result);
      expectAnsweredAfterTheBody(result);
      assert.equal(result.status, 413);
      expectConnectionClose(result);
    });

    it('answers 413 for a body of unknown length over the cap', async function () {
      const result = await postRaw('/api/2/groups', {
        'Content-Type': 'application/x-www-form-urlencoded',
        'Transfer-Encoding': 'chunked',
      }, urlencodedBodyOf(BODY_SIZE));
      expectDelivered(result);
      expectAnsweredAfterTheBody(result);
      assert.equal(result.status, 413);
      expectConnectionClose(result);
    });

    it('answers 413 for an oversized body on the versioned API path', async function () {
      const result = await postRaw('/api/1.3.1/checkToken', {
        'Content-Type': 'application/x-www-form-urlencoded',
        'Content-Length': String(BODY_SIZE),
      }, urlencodedBodyOf(BODY_SIZE));
      expectDelivered(result);
      expectAnsweredAfterTheBody(result);
      assert.equal(result.status, 413);
      expectConnectionClose(result);
    });
  });

  describe('a media type with no parser', () => {
    // Under the size cap, so the body is refused for its media type alone.
    const UNDER_CAP_SIZE = 9 * 1024 * 1024;

    it('answers 415 for an octet-stream body and reads it first', async function () {
      const result = await postRaw('/api/2/groups', {
        'Content-Type': 'application/octet-stream',
        'Content-Length': String(UNDER_CAP_SIZE),
      }, urlencodedBodyOf(UNDER_CAP_SIZE));
      expectDelivered(result);
      expectAnsweredAfterTheBody(result);
      assert.equal(result.status, 415);
      expectConnectionClose(result);
    });

    it('answers 415 for a chunked body of an unsupported media type', async function () {
      const result = await postRaw('/api/2/noSuchFunctionForThisTest', {
        'Content-Type': 'application/octet-stream',
        'Transfer-Encoding': 'chunked',
      }, urlencodedBodyOf(BODY_SIZE));
      expectDelivered(result);
      expectAnsweredAfterTheBody(result);
      assert.equal(result.status, 415);
      expectConnectionClose(result);
    });
  });

  describe('a file part', () => {
    it('answers 4xx for a multipart body with a file part and reads it first',
        async function () {
      const body = multipartBodyWithFilePart(BODY_SIZE);
      const result = await postRaw('/api/2/groups', {
        'Content-Type': `multipart/form-data; boundary=${BOUNDARY}`,
        'Content-Length': String(body.length),
      }, body);
      expectDelivered(result);
      expectAnsweredAfterTheBody(result);
      assert.ok(result.status >= 400 && result.status < 500,
          `expected a 4xx status, got ${result.status}`);
      expectConnectionClose(result);
    });

    it('answers 4xx for a chunked multipart body with a file part', async function () {
      const result = await postRaw('/interaction/no-such-interaction', {
        'Content-Type': `multipart/form-data; boundary=${BOUNDARY}`,
        'Transfer-Encoding': 'chunked',
      }, multipartBodyWithFilePart(BODY_SIZE));
      expectDelivered(result);
      expectAnsweredAfterTheBody(result);
      assert.ok(result.status >= 400 && result.status < 500,
          `expected a 4xx status, got ${result.status}`);
      expectConnectionClose(result);
    });
  });

  describe('an ordinary body', () => {
    it('is still answered normally', async function () {
      const body = Buffer.from('padID=drainCheckPad&text=hello&authorId=author');
      const result = await postRaw('/api/2/groups', {
        'Content-Type': 'application/x-www-form-urlencoded',
        'Content-Length': String(body.length),
      }, body);
      expectDelivered(result);
      expectAnsweredAfterTheBody(result);
      assert.ok(result.status >= 400 && result.status < 500,
          `expected a client error for an unauthenticated call, got ${result.status}`);
    });
  });
});
