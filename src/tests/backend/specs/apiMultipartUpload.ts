'use strict';

/**
 * Regression specs for multipart/form-data handling on endpoints that do not
 * accept file uploads.
 *
 * A multipart body with a file part must not leave any file behind in the
 * temporary directory (formidable's default upload dir), no matter whether the
 * request is authenticated or not, and it must be answered with a clean 4xx
 * instead of a server error. Ordinary form fields - sent as multipart fields
 * or urlencoded - keep working.
 */

const assert = require('assert').strict;
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const common = require('../common');

const BOUNDARY = '----EtherpadMultipartRegressionBoundary0f3a9c';

// Marker embedded into every uploaded payload, so leaked files can be
// identified again even though other processes also use the temporary
// directory.
const MARKER = `etherpad-multipart-regression-${crypto.randomBytes(8).toString('hex')}`;

const PAYLOAD_SIZE = 300 * 1024;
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
 * formidable names uploaded files with a 25 character lowercase id and no
 * extension (see createId in formidable's Formidable.js), so only new files
 * with such a name can have been created by an upload. Anything else in the
 * shared temporary directory belongs to somebody else and is never touched.
 */
const UPLOAD_FILE_NAME = /^[a-z0-9]{25}$/;

/**
 * Names of upload files that appeared in the upload directory during a
 * request. Only regular files with a formidable-style name that were touched
 * around the time of the request are counted, so unrelated activity in the
 * shared temporary directory is ignored.
 */
const newFilesSince = (before: Set<string>, startedAtMs: number): string[] => {
  const found: string[] = [];
  for (const name of listTmpFileNames()) {
    if (before.has(name)) continue;
    if (!UPLOAD_FILE_NAME.test(name)) continue;
    let stats: any;
    try {
      stats = fs.statSync(path.join(tmpDir, name));
    } catch (err) {
      continue;
    }
    if (!stats.isFile()) continue;
    if (stats.mtimeMs < startedAtMs) continue;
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
 * Removes upload files created by this test process. Callers must only pass
 * names reported by newFilesSince, i.e. files with a formidable-style name;
 * nothing else is ever deleted here.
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

describe(__filename, function () {
  this.timeout(60000);
  let agent: any;
  let token: string;

  before(async function () {
    agent = await common.init();
    token = await common.generateJWTToken();
  });

  /**
   * Sends a multipart request and asserts that no upload file was left behind
   * in the upload directory. Upload files can appear slightly after the
   * response, so the directory is watched for a short while. Only files whose
   * name matches formidable's upload naming are considered, so unrelated temp
   * files of other processes are neither reported nor removed.
   */
  const expectNoLeftoverUpload = async (request: any, expectedStatuses: number[]) => {
    const before = listTmpFileNames();
    const startedAtMs = Date.now() - 2000;
    const res = await request.timeout(20000);
    let leaked: string[] = [];
    const deadline = Date.now() + 700;
    for (;;) {
      leaked = newFilesSince(before, startedAtMs);
      if (leaked.length === 0 || Date.now() > deadline) break;
      await sleep(100);
    }
    removeFiles(leaked);
    assert.equal(leaked.length, 0,
        `the request left files in the upload directory: ${describeLeaks(leaked)}`);
    assert.ok(expectedStatuses.includes(res.status),
        `unexpected status ${res.status}, expected one of ${expectedStatuses.join(', ')}`);
    return res;
  };

  const filePartCases: Array<[string, number]> = [
    ['a large file part', PAYLOAD_SIZE],
    ['a one byte file part', 1],
    ['an empty file part', 0],
  ];

  describe('unauthenticated requests with a file part', () => {
    const endpoints: Array<[string, string]> = [
      ['groups endpoint', '/api/2/groups'],
      ['unknown API function', '/api/2/noSuchFunctionForThisTest'],
      ['checkToken', '/api/1.3.1/checkToken'],
      ['OIDC interaction', '/interaction/no-such-interaction'],
    ];
    const expectedStatuses = [400, 401, 403, 404, 413];

    for (const [what, url] of endpoints) {
      for (const [fileWhat, size] of filePartCases) {
        it(`leaves nothing behind for ${what} with ${fileWhat}`, async function () {
          await expectNoLeftoverUpload(
              agent.post(url)
                  .type(`multipart/form-data; boundary=${BOUNDARY}`)
                  .send(multipartBody({groupMapper: 'x'}, {filename: 'upload.bin', size})),
              expectedStatuses);
        });
      }
    }
  });

  it('leaves nothing behind for an authenticated request with a file part', async function () {
    await expectNoLeftoverUpload(
        agent.post('/api/2/createPad')
            .set('Authorization', token)
            .type(`multipart/form-data; boundary=${BOUNDARY}`)
            .send(multipartBody(
                {padID: 'multipartUploadPad', text: 'hello', authorId: 'author'},
                {filename: 'upload.bin', size: PAYLOAD_SIZE})),
        [400, 401, 403, 404, 413]);
  });

  it('leaves nothing behind on the versioned API path', async function () {
    await expectNoLeftoverUpload(
        agent.post('/api/1.3.1/createPad')
            .type(`multipart/form-data; boundary=${BOUNDARY}`)
            .send(multipartBody({padID: 'x', text: 'y'}, {filename: 'upload.bin', size: PAYLOAD_SIZE})),
        [400, 401, 403, 404, 413]);
  });

  it('still accepts ordinary multipart form fields', async function () {
    const padID = `multipartFieldsPad${Date.now()}`;
    const create = await agent.post('/api/2/pads')
        .set('Authorization', token)
        .type(`multipart/form-data; boundary=${BOUNDARY}`)
        .send(multipartBody({padID, text: 'multipart text', authorId: 'author'}))
        .expect(200);
    assert.equal(create.body.code, 0, JSON.stringify(create.body));

    // Read back through the versioned API path, which uses a different
    // request handler than /api/2.
    const read = await agent.post('/api/1.3.1/getText')
        .set('Authorization', token)
        .type(`multipart/form-data; boundary=${BOUNDARY}`)
        .send(multipartBody({padID, rev: '0', groupID: 'g.test'}))
        .expect(200);
    assert.equal(read.body.code, 0, JSON.stringify(read.body));
    assert.equal(read.body.data.text.trim(), 'multipart text');
  });

  // Guards against shrinking the field size limit: API calls legitimately send
  // large text as an ordinary form field.
  it('still accepts a large multipart form field', async function () {
    const padID = `multipartLargeFieldPad${Date.now()}`;
    // Just under the API's own 100k character limit for pad text, so this is a
    // genuinely large field that only the parser could reject.
    const text = 'l'.repeat(99000);
    const create = await agent.post('/api/2/pads')
        .set('Authorization', token)
        .type(`multipart/form-data; boundary=${BOUNDARY}`)
        .send(multipartBody({padID, text, authorId: 'author'}))
        .expect(200);
    assert.equal(create.body.code, 0, JSON.stringify(create.body));

    const read = await agent.post('/api/1.3.1/getText')
        .set('Authorization', token)
        .type(`multipart/form-data; boundary=${BOUNDARY}`)
        .send(multipartBody({padID, rev: '0', groupID: 'g.test'}))
        .expect(200);
    assert.equal(read.body.code, 0, JSON.stringify(read.body));
    assert.equal(read.body.data.text.trim(), text);
  });

  it('still accepts urlencoded form fields', async function () {
    const padID = `urlencodedFieldsPad${Date.now()}`;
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
});
