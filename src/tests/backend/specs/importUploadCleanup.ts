'use strict';

/**
 * Regression specs for the upload directory of the pad import endpoint.
 *
 * The import handler writes the uploaded file to the temporary directory and
 * removes it again afterwards. A request may carry more than one file part,
 * though, and only the part that is imported used to be removed - every other
 * file part stayed in the temporary directory forever.
 */

const assert = require('assert').strict;
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const common = require('../common');
const settings = require('../../../node/utils/Settings');
const padManager = require('../../../node/db/PadManager');

const BOUNDARY = '----EtherpadImportBoundary2c9e51';

// Marker embedded into every uploaded payload, so anything left behind can be
// recognised again even though other processes also use the temporary
// directory.
const MARKER = `etherpad-import-cleanup-${crypto.randomBytes(8).toString('hex')}`;

// The import refuses files that are not plain ASCII, so the filler is a
// repeated character rather than random bytes.
const payloadOf = (size: number): Buffer => {
  const head = Buffer.from(`${MARKER}\n`);
  if (size <= head.length) return head.subarray(0, size);
  return Buffer.concat([head, Buffer.alloc(size - head.length, 'a')]);
};

const multipartBody = (files: Array<{name: string, filename: string, content: Buffer}>): Buffer => {
  const chunks: Buffer[] = [];
  for (const file of files) {
    chunks.push(Buffer.from(
        `--${BOUNDARY}\r\n` +
        `Content-Disposition: form-data; name="${file.name}"; filename="${file.filename}"\r\n` +
        'Content-Type: text/plain\r\n\r\n'));
    chunks.push(file.content);
    chunks.push(Buffer.from('\r\n'));
  }
  chunks.push(Buffer.from(`--${BOUNDARY}--\r\n`));
  return Buffer.concat(chunks);
};

// The import handler uploads into the system temporary directory.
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
 * optionally followed by the original extension). Anything else belongs to
 * somebody else and is never touched.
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

describe(__filename, function () {
  this.timeout(60000);
  let agent: any;
  let token: string;
  let padCounter = 0;

  before(async function () {
    agent = await common.init();
    token = await common.generateJWTToken();
  });

  /**
   * Posts a multipart body to the import endpoint of a fresh pad and asserts
   * that no file of the request is left in the upload directory.
   */
  const postImport = async (files: Array<{name: string, filename: string, content: Buffer}>) => {
    const padID = `importCleanupPad${Date.now()}_${padCounter++}`;
    const before = listTmpFileNames();
    const startedAtMs = Date.now() - 2000;
    const res = await agent.post(`/p/${encodeURIComponent(padID)}/import`)
        .set('Authorization', token)
        .type(`multipart/form-data; boundary=${BOUNDARY}`)
        .send(multipartBody(files))
        .timeout(30000);
    let leaked: string[] = [];
    const deadline = Date.now() + 700;
    for (;;) {
      leaked = ourFilesSince(before, startedAtMs);
      if (leaked.length === 0 || Date.now() > deadline) break;
      await sleep(100);
    }
    removeFiles(leaked);
    return {res, leaked, padID};
  };

  it('leaves nothing behind for a plain import', async function () {
    const text = `${MARKER}\nimported line\n`;
    const {res, leaked} = await postImport([
      {name: 'file', filename: 'upload.txt', content: Buffer.from(text)},
    ]);
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(leaked.length, 0,
        `the request left files in the upload directory: ${describeLeaks(leaked)}`);
  });

  it('leaves nothing behind when a second file part is sent', async function () {
    const {res, leaked} = await postImport([
      {name: 'file', filename: 'upload.txt', content: payloadOf(200 * 1024)},
      {name: 'other', filename: 'extra.bin', content: payloadOf(200 * 1024)},
    ]);
    assert.ok([200, 400].includes(res.status), `unexpected status ${res.status}`);
    assert.equal(leaked.length, 0,
        `the request left files in the upload directory: ${describeLeaks(leaked)}`);
  });

  it('leaves nothing behind when several file parts are sent', async function () {
    const {res, leaked} = await postImport([
      {name: 'file', filename: 'first.txt', content: payloadOf(200 * 1024)},
      {name: 'file', filename: 'second.txt', content: payloadOf(200 * 1024)},
      {name: 'file', filename: 'third.txt', content: payloadOf(200 * 1024)},
    ]);
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(leaked.length, 0,
        `the request left files in the upload directory: ${describeLeaks(leaked)}`);
  });

  it('leaves nothing behind when the file part has an unknown ending', async function () {
    const {res, leaked} = await postImport([
      {name: 'file', filename: 'upload.unknownext', content: payloadOf(200 * 1024)},
    ]);
    assert.ok([200, 400].includes(res.status), `unexpected status ${res.status}`);
    assert.equal(leaked.length, 0,
        `the request left files in the upload directory: ${describeLeaks(leaked)}`);
  });

  // An upload that is refused while it is still arriving leaves its stream open
  // at the moment the cleanup runs. Only a closed stream may be removed: an
  // unlink that races with the stream that is still creating the file can leave
  // the file behind.
  describe('an upload that fails halfway', () => {
    let savedMaxFileSize: number;

    before(function () {
      savedMaxFileSize = settings.importMaxFileSize;
    });

    after(function () {
      settings.importMaxFileSize = savedMaxFileSize;
    });

    it('leaves nothing behind when the file part is over the size limit',
        async function () {
      settings.importMaxFileSize = 64 * 1024;
      const {res, leaked} = await postImport([
        {name: 'file', filename: 'tooLarge.txt', content: payloadOf(512 * 1024)},
      ]);
      assert.equal(res.status, 400, JSON.stringify(res.body));
      // Refused because of its size, whatever limit of it was reached first.
      assert.ok(['maxFileSize', 'uploadFailed'].includes(res.body.message),
          JSON.stringify(res.body));
      assert.equal(leaked.length, 0,
          `the request left files in the upload directory: ${describeLeaks(leaked)}`);
    });

    it('leaves nothing behind when the upload is cut off mid-stream',
        async function () {
      settings.importMaxFileSize = 64 * 1024;
      const padID = `importCutOffPad${Date.now()}_${padCounter++}`;
      const before = listTmpFileNames();
      const startedAtMs = Date.now() - 2000;
      // A body that stops in the middle of the file part: the parser never sees
      // the end of the upload, so its stream is closed by the abort instead.
      const res = await agent.post(`/p/${encodeURIComponent(padID)}/import`)
          .set('Authorization', token)
          .set('Content-Type', `multipart/form-data; boundary=${BOUNDARY}`)
          .send(multipartBody([
            {name: 'file', filename: 'cutOff.txt', content: payloadOf(200 * 1024)},
          ]).subarray(0, 8 * 1024))
          .timeout(30000)
          .catch((err: any) => err);
      assert.ok(res == null || [200, 400].includes(res.status),
          `unexpected status ${res && res.status}`);
      await sleep(300);
      const leaked = ourFilesSince(before, startedAtMs);
      removeFiles(leaked);
      assert.equal(leaked.length, 0,
          `the request left files in the upload directory: ${describeLeaks(leaked)}`);
    });
  });

  it('still imports the text of the uploaded file', async function () {
    const text = `${MARKER}\nhello from the import\n`;
    const padID = `importStillWorksPad${Date.now()}`;
    const res = await agent.post(`/p/${encodeURIComponent(padID)}/import`)
        .set('Authorization', token)
        .attach('file', Buffer.from(text), {filename: '/upload.txt', contentType: 'text/plain'})
        .expect(200);
    assert.equal(res.body.code, 0, JSON.stringify(res.body));

    assert(await padManager.doesPadExist(padID));
    const pad = await padManager.getPad(padID);
    assert.equal(pad.text(), text);
  });
});
