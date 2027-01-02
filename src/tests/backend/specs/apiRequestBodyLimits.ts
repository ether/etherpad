'use strict';

/**
 * Regression specs for the request bodies of endpoints that only read form
 * fields: /api/2/*, the versioned API paths, the OIDC interaction post and
 * /jserror.
 *
 * None of them accepts an upload, so a body that is not a plain form must not
 * be buffered or written anywhere, and a body that is larger than what these
 * endpoints can use must be refused with a clean 4xx instead of being read
 * into memory.
 */

const assert = require('assert').strict;
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const common = require('../common');

const BOUNDARY = '----EtherpadRequestBodyBoundary7d41b8';

// Marker embedded into every payload sent here, so anything left behind in the
// temporary directory can be recognised again even though other processes also
// use it.
const MARKER = `etherpad-body-limit-${crypto.randomBytes(8).toString('hex')}`;

const payloadOf = (size: number): Buffer => {
  const head = Buffer.from(`${MARKER}\n`);
  if (size <= head.length) return head.subarray(0, size);
  return Buffer.concat([head, crypto.randomBytes(size - head.length)]);
};

const multipartBody = (fields: Record<string, string>, file?: {filename: string, size: number}): Buffer => {
  const chunks: Buffer[] = [];
  for (const name of Object.keys(fields)) {
    chunks.push(Buffer.from(
        `--${BOUNDARY}\r\n` +
        `Content-Disposition: form-data; name="${name}"\r\n\r\n` +
        `${fields[name]}\r\n`));
  }
  if (file) {
    chunks.push(Buffer.from(
        `--${BOUNDARY}\r\n` +
        `Content-Disposition: form-data; name="file"; filename="${file.filename}"\r\n` +
        'Content-Type: application/octet-stream\r\n\r\n'));
    chunks.push(payloadOf(file.size));
    chunks.push(Buffer.from('\r\n'));
  }
  chunks.push(Buffer.from(`--${BOUNDARY}--\r\n`));
  return Buffer.concat(chunks);
};

const tmpDir = os.tmpdir();

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const listTmpFileNames = (): Set<string> => {
  const result = new Set<string>();
  for (const name of fs.readdirSync(tmpDir)) {
    try {
      if (fs.statSync(path.join(tmpDir, name)).isFile()) result.add(name);
    } catch (err) {
      // Created and removed by others while we looked; ignore.
    }
  }
  return result;
};

/**
 * Names of files that appeared in the temporary directory during a request and
 * that belong to this test: either they carry the marker payload, or their
 * name is the id formidable gives an upload (a 25 character lowercase id,
 * optionally followed by the original extension). Anything else in the shared
 * temporary directory belongs to somebody else and is never touched.
 */
const UPLOAD_FILE_NAME = /^[a-z0-9]{25}(\.[A-Za-z0-9]+)?$/;

const carriesMarker = (filepath: string): boolean => {
  try {
    const stats = fs.statSync(filepath);
    if (!stats.isFile() || stats.size > 32 * 1024 * 1024) return false;
    const handle = fs.openSync(filepath, 'r');
    try {
      const buf = Buffer.alloc(Math.min(stats.size, 256));
      const read = fs.readSync(handle, buf, 0, buf.length, 0);
      return buf.subarray(0, read).includes(MARKER);
    } finally {
      fs.closeSync(handle);
    }
  } catch (err) {
    return false;
  }
};

const ourFilesSince = (before: Set<string>, startedAtMs: number): string[] => {
  const found: string[] = [];
  for (const name of listTmpFileNames()) {
    if (before.has(name)) continue;
    const filepath = path.join(tmpDir, name);
    let stats: any;
    try {
      stats = fs.statSync(filepath);
    } catch (err) {
      continue;
    }
    if (!stats.isFile()) continue;
    if (stats.mtimeMs < startedAtMs) continue;
    if (!UPLOAD_FILE_NAME.test(name) && !carriesMarker(filepath)) continue;
    found.push(name);
  }
  return found;
};

const describeLeaks = (names: string[]): string => names.map((name) => {
  let size = '?';
  try {
    size = String(fs.statSync(path.join(tmpDir, name)).size);
  } catch (err) {
    // Already gone.
  }
  return `${name} (${size} bytes)`;
}).join(', ');

/**
 * Removes files reported by ourFilesSince, i.e. files this test created.
 */
const removeFiles = (names: string[]) => {
  for (const name of names) {
    try {
      fs.unlinkSync(path.join(tmpDir, name));
    } catch (err) {
      // Already gone.
    }
  }
};

/**
 * Sends a request and asserts that nothing of its body was left in the
 * temporary directory. Uploads can appear slightly after the response, so the
 * directory is watched for a short while.
 */
const expectNoLeftover = async (request: any, expectedStatuses: number[]) => {
  const before = listTmpFileNames();
  const startedAtMs = Date.now() - 2000;
  const res = await request.timeout(20000);
  let leaked: string[] = [];
  const deadline = Date.now() + 700;
  for (;;) {
    leaked = ourFilesSince(before, startedAtMs);
    if (leaked.length === 0 || Date.now() > deadline) break;
    await sleep(100);
  }
  removeFiles(leaked);
  assert.equal(leaked.length, 0,
      `the request left files in the temporary directory: ${describeLeaks(leaked)}`);
  assert.ok(expectedStatuses.includes(res.status),
      `unexpected status ${res.status}, expected one of ${expectedStatuses.join(', ')}`);
  return res;
};

/**
 * Posts a raw body through node's http module, so the request can be sent
 * without a Content-Length header (chunked), which is how a client hides the
 * size of its body from the server.
 */
const postChunked = (url: string, contentType: string, body: Buffer): Promise<{status: number}> =>
    new Promise((resolve, reject) => {
      const target = new URL(common.baseUrl as string);
      const req = http.request({
        hostname: target.hostname,
        port: target.port,
        method: 'POST',
        path: url,
        headers: {'Content-Type': contentType, 'Transfer-Encoding': 'chunked'},
      }, (res:any) => {
        res.resume();
        res.on('end', () => resolve({status: res.statusCode as number}));
      });
      req.on('error', reject);
      const chunkSize = 64 * 1024;
      for (let offset = 0; offset < body.length; offset += chunkSize) {
        req.write(body.subarray(offset, offset + chunkSize));
      }
      req.end();
    });

describe(__filename, function () {
  this.timeout(60000);
  let agent: any;

  before(async function () { agent = await common.init(); });

  const CLIENT_ERROR_STATUSES = [400, 401, 403, 404, 413, 415];

  const endpoints: Array<[string, string]> = [
    ['groups endpoint', '/api/2/groups'],
    ['unknown API function', '/api/2/noSuchFunctionForThisTest'],
    ['checkToken', '/api/1.3.1/checkToken'],
    ['OIDC interaction', '/interaction/no-such-interaction'],
    ['client error reports', '/jserror'],
  ];

  describe('bodies that are not a form', () => {
    for (const [what, url] of endpoints) {
      it(`refuses an octet-stream body on ${what} without keeping it`, async function () {
        await expectNoLeftover(
            agent.post(url)
                .type('application/octet-stream')
                .send(payloadOf(512 * 1024)),
            CLIENT_ERROR_STATUSES);
      });

      it(`refuses a json-suffixed media type on ${what} without keeping it`, async function () {
        await expectNoLeftover(
            agent.post(url)
                .set('Content-Type', 'application/vnd.x+json')
                .send(payloadOf(512 * 1024)),
            CLIENT_ERROR_STATUSES);
      });
    }
  });

  describe('oversized form bodies', () => {
    // Above the default apiMaxBodySize limit (10 MB), so these bodies are
    // refused because of their size and for no other reason.
    const OVERSIZED_SIZE = 11 * 1024 * 1024;
    const oversized = 'x'.repeat(OVERSIZED_SIZE);

    for (const [what, url] of endpoints) {
      it(`answers 413 for an oversized urlencoded body on ${what}`, async function () {
        const res = await expectNoLeftover(
            agent.post(url)
                .type('form')
                .send(`data=${oversized}`),
            [400, 401, 403, 404, 413, 415]);
        assert.equal(res.status, 413);
      });
    }

    it('answers 413 for an oversized multipart body', async function () {
      const res = await expectNoLeftover(
          agent.post('/api/2/groups')
              .type(`multipart/form-data; boundary=${BOUNDARY}`)
              .send(multipartBody({data: oversized})),
          [400, 401, 403, 404, 413, 415]);
      assert.equal(res.status, 413);
    });

    for (const [what, url] of endpoints) {
      it(`answers 413 for an oversized body of unknown length on ${what}`, async function () {
        const before = listTmpFileNames();
        const startedAtMs = Date.now() - 2000;
        // One single long field, so the body cannot be refused for another
        // reason than its size.
        const {status} = await postChunked(url, 'application/x-www-form-urlencoded',
            Buffer.from(`data=${oversized}`));
        await sleep(300);
        const leaked = ourFilesSince(before, startedAtMs);
        removeFiles(leaked);
        assert.equal(leaked.length, 0,
            `the request left files in the temporary directory: ${describeLeaks(leaked)}`);
        assert.equal(status, 413);
      });
    }
  });

  describe('ordinary bodies keep working', () => {
    it('accepts a normal client error report', async function () {
      await agent.post('/jserror')
          .type('form')
          .send({errorInfo: JSON.stringify({msg: 'boom', stack: 'at x'})})
          .expect(200);
    });

    it('accepts a normal multipart API call', async function () {
      const padID = `bodyLimitMultipartPad${Date.now()}`;
      const token = await common.generateJWTToken();
      const create = await agent.post('/api/2/pads')
          .set('Authorization', token)
          .type(`multipart/form-data; boundary=${BOUNDARY}`)
          .send(multipartBody({padID, text: 'multipart text', authorId: 'author'}))
          .expect(200);
      assert.equal(create.body.code, 0, JSON.stringify(create.body));

      const read = await agent.post('/api/1.3.1/getText')
          .set('Authorization', token)
          .type(`multipart/form-data; boundary=${BOUNDARY}`)
          .send(multipartBody({padID, rev: '0', groupID: 'g.test'}))
          .expect(200);
      assert.equal(read.body.code, 0, JSON.stringify(read.body));
      assert.equal(read.body.data.text.trim(), 'multipart text');
    });

    it('accepts a normal urlencoded API call', async function () {
      const padID = `bodyLimitUrlencodedPad${Date.now()}`;
      const token = await common.generateJWTToken();
      const create = await agent.post('/api/2/pads')
          .set('Authorization', token)
          .type('form')
          .send({padID, text: 'urlencoded text', authorId: 'author'})
          .expect(200);
      assert.equal(create.body.code, 0, JSON.stringify(create.body));

      const read = await agent.post('/api/1.3.1/getText')
          .set('Authorization', token)
          .type('form')
          .send({padID, rev: '0', groupID: 'g.test'})
          .expect(200);
      assert.equal(read.body.code, 0, JSON.stringify(read.body));
      assert.equal(read.body.data.text.trim(), 'urlencoded text');
    });

    it('accepts a JSON API call', async function () {
      const padID = `bodyLimitJsonPad${Date.now()}`;
      const token = await common.generateJWTToken();
      const create = await agent.post('/api/2/pads')
          .set('Authorization', token)
          .send({padID, text: 'json text', authorId: 'author'})
          .expect(200);
      assert.equal(create.body.code, 0, JSON.stringify(create.body));

      const read = await agent.post('/api/1.3.1/getText')
          .set('Authorization', token)
          .send({padID, rev: '0', groupID: 'g.test'})
          .expect(200);
      assert.equal(read.body.code, 0, JSON.stringify(read.body));
      assert.equal(read.body.data.text.trim(), 'json text');
    });
  });
});
