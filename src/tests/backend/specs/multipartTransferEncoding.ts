'use strict';

/**
 * Regression specs for multipart/form-data parts that announce a
 * Content-Transfer-Encoding.
 *
 * A part may carry such a header even though no Etherpad client sends one. The
 * parser hands the announced value to a decoder that only knows a few of them
 * and throws for the rest, and handling a part happens asynchronously, so such
 * a throw used to escape as an unhandled rejection: the request never got an
 * answer and the server went down with it.
 *
 * These specs check that every such request is answered, that plain-text
 * encodings are understood, that anything else is refused with a 4xx, and that
 * a request which makes the parser give up halfway does not leave an upload
 * behind - neither a file nor an open descriptor.
 */

const assert = require('assert').strict;
const fs = require('fs');
const os = require('os');
const path = require('path');
const common = require('../common');

const BOUNDARY = '----EtherpadTransferEncodingBoundary5b1d7e';

// The system temporary directory is where uploads land.
const tmpDir = os.tmpdir();

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Builds a multipart body. Every part may announce a transfer encoding.
 */
const multipartBody = (parts: Array<{
  name: string, filename?: string, contentType?: string,
  transferEncoding?: string, content?: string,
}>): Buffer => {
  const chunks: Buffer[] = [];
  for (const part of parts) {
    let head = `--${BOUNDARY}\r\n`;
    head += `Content-Disposition: form-data; name="${part.name}"` +
        `${part.filename === undefined ? '' : `; filename="${part.filename}"`}\r\n`;
    if (part.contentType !== undefined) head += `Content-Type: ${part.contentType}\r\n`;
    if (part.transferEncoding !== undefined) {
      head += `Content-Transfer-Encoding: ${part.transferEncoding}\r\n`;
    }
    head += '\r\n';
    chunks.push(Buffer.from(head));
    if (part.content !== undefined) chunks.push(Buffer.from(part.content));
    chunks.push(Buffer.from('\r\n'));
  }
  chunks.push(Buffer.from(`--${BOUNDARY}--\r\n`));
  return Buffer.concat(chunks);
};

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
 * Uploads are named with a 25 character lowercase id, optionally followed by
 * the extension of the uploaded file. Only files with such a name can have
 * been created by an upload; anything else in the shared temporary directory
 * belongs to somebody else and is never looked at or removed.
 */
const UPLOAD_FILE_NAME = /^[a-z0-9]{25}(\.[A-Za-z0-9]+)?$/;

const ourFilesSince = (before: Set<string>, startedAtMs: number): string[] => {
  const found: string[] = [];
  for (const name of listTmpFileNames()) {
    if (before.has(name)) continue;
    if (!UPLOAD_FILE_NAME.test(name)) continue;
    try {
      const stats = fs.statSync(path.join(tmpDir, name));
      if (!stats.isFile()) continue;
      if (stats.mtimeMs < startedAtMs) continue;
    } catch (err) {
      continue;
    }
    found.push(name);
  }
  return found;
};

const removeFiles = (names: string[]) => {
  for (const name of names) {
    try {
      fs.unlinkSync(path.join(tmpDir, name));
    } catch (err) {
      // Already gone.
    }
  }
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
 * Descriptors this process holds open for an upload in the temporary
 * directory. An upload whose stream is never closed keeps its descriptor open
 * for the lifetime of the process.
 */
const openUploadDescriptors = (): string[] => {
  const procFd = '/proc/self/fd';
  if (!fs.existsSync(procFd)) return [];
  const found: string[] = [];
  for (const entry of fs.readdirSync(procFd)) {
    let target = '';
    try {
      target = fs.readlinkSync(path.join(procFd, entry));
    } catch (err) {
      // Gone again while we looked.
      continue;
    }
    // A descriptor of a file that was removed meanwhile is reported with this
    // suffix; such a descriptor is exactly what must not be left behind.
    const name = path.basename(target.replace(/ \(deleted\)$/, ''));
    if (!target.startsWith(tmpDir + path.sep)) continue;
    if (!UPLOAD_FILE_NAME.test(name)) continue;
    found.push(target);
  }
  return found;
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
   * Posts a multipart body and requires an HTTP answer. A request that never
   * gets one means the server stopped answering it, which is what these specs
   * are about.
   */
  const postMultipart = async (url: string, body: Buffer, headers: any = {}) => {
    let request = agent.post(url)
        .type(`multipart/form-data; boundary=${BOUNDARY}`)
        .send(body)
        .timeout(10000);
    for (const name of Object.keys(headers)) request = request.set(name, headers[name]);
    try {
      return await request;
    } catch (err: any) {
      throw new Error(`the request to ${url} got no HTTP answer: ${err.message}`);
    }
  };

  /**
   * Checks that the server is still usable after a request.
   */
  const expectServerAlive = async () => {
    const res = await agent.get('/api/2/version').timeout(10000);
    assert.equal(res.status, 200);
  };

  /**
   * Checks that a request was refused rather than carried out. The versioned
   * API path answers a bad request with 200 and a non-zero code in its body,
   * so both shapes count as an answer.
   */
  const expectRefused = (res: any, what: string) => {
    const refusedByStatus = res.status >= 400 && res.status < 500;
    const refusedInBody = res.status === 200 && res.body && res.body.code !== 0;
    assert.ok(refusedByStatus || refusedInBody,
        `${what} was not refused: status ${res.status} ${JSON.stringify(res.body ?? null)}`);
  };

  const plainTextEncodings = ['7bit', '8bit'];
  const unsupportedEncodings = ['base64', 'quoted-printable', 'binary+unknown'];

  describe('plain text transfer encodings are understood', () => {
    // The first three refuse an unauthenticated or incomplete request; the
    // interaction endpoint has no pending interaction for this uid, so all that
    // can be required there is an answer at all.
    const refusingEndpoints: Array<[string, string]> = [
      ['groups endpoint', '/api/2/groups'],
      ['checkToken', '/api/1.3.1/checkToken'],
      ['client error reports', '/jserror'],
    ];
    const answeringEndpoints: Array<[string, string]> = [
      ['OIDC interaction', '/interaction/no-such-interaction'],
    ];

    for (const [what, url] of refusingEndpoints) {
      for (const encoding of plainTextEncodings) {
        it(`answers a ${encoding} field part on ${what}`, async function () {
          const res = await postMultipart(url, multipartBody([
            {name: 'data', transferEncoding: encoding, content: 'hello'},
          ]));
          expectRefused(res, what);
          await expectServerAlive();
        });
      }
    }

    for (const [what, url] of answeringEndpoints) {
      for (const encoding of plainTextEncodings) {
        it(`answers a ${encoding} field part on ${what}`, async function () {
          const res = await postMultipart(url, multipartBody([
            {name: 'data', transferEncoding: encoding, content: 'hello'},
          ]));
          assert.equal(typeof res.status, 'number');
          await expectServerAlive();
        });
      }
    }

    it('reads a 7bit text field of an authenticated API call', async function () {
      const padID = `transferEncodingPad${Date.now()}_${padCounter++}`;
      const create = await postMultipart('/api/2/pads', multipartBody([
        {name: 'padID', content: padID},
        {name: 'text', transferEncoding: '7bit', content: 'encoded text'},
        {name: 'authorId', content: 'author'},
      ]), {Authorization: token});
      assert.equal(create.status, 200, JSON.stringify(create.body));
      assert.equal(create.body.code, 0, JSON.stringify(create.body));

      const read = await postMultipart('/api/1.3.1/getText', multipartBody([
        {name: 'padID', content: padID},
        {name: 'rev', content: '0'},
        {name: 'groupID', content: 'g.test'},
      ]), {Authorization: token});
      assert.equal(read.status, 200, JSON.stringify(read.body));
      assert.equal(read.body.data.text.trim(), 'encoded text');
      await expectServerAlive();
    });

    it('accepts a client error report sent as a 7bit field', async function () {
      const res = await postMultipart('/jserror', multipartBody([
        {name: 'errorInfo', transferEncoding: '7bit',
          content: JSON.stringify({msg: 'boom', stack: 'at x'})},
      ]));
      assert.equal(res.status, 200);
      await expectServerAlive();
    });

    it('imports a pad whose form carries a 7bit field', async function () {
      const padID = `transferEncodingImportPad${Date.now()}_${padCounter++}`;
      const res = await postMultipart(`/p/${encodeURIComponent(padID)}/import`, multipartBody([
        {name: 'note', transferEncoding: '7bit', content: 'nothing here'},
      ]), {Authorization: token});
      assert.equal(res.status, 400, JSON.stringify(res.body));
      await expectServerAlive();
    });
  });

  describe('unsupported transfer encodings are refused', () => {
    for (const encoding of unsupportedEncodings) {
      it(`refuses a ${encoding} field part on /api/2/groups`, async function () {
        const res = await postMultipart('/api/2/groups', multipartBody([
          {name: 'data', transferEncoding: encoding, content: 'hello'},
        ]));
        expectRefused(res, '/api/2/groups');
        await expectServerAlive();
      });

      it(`refuses a ${encoding} field part on /api/1.3.1/checkToken`,
          async function () {
            const res = await postMultipart('/api/1.3.1/checkToken', multipartBody([
              {name: 'data', transferEncoding: encoding, content: 'hello'},
            ]));
            expectRefused(res, '/api/1.3.1/checkToken');
            await expectServerAlive();
          });
    }
  });

  describe('a parse that stops halfway keeps nothing behind', () => {
    /**
     * An empty file part makes the parser give up, and a second file part
     * follows it without ever being terminated.
     */
    const unterminatedBody = Buffer.concat([
      Buffer.from(
          `--${BOUNDARY}\r\n` +
          'Content-Disposition: form-data; name="file"; filename="first.txt"\r\n' +
          'Content-Type: text/plain\r\n\r\n\r\n'),
      Buffer.from(
          `--${BOUNDARY}\r\n` +
          'Content-Disposition: form-data; name="file"; filename="second.txt"\r\n' +
          'Content-Type: text/plain\r\n\r\n' +
          'data that is never terminated'),
    ]);

    it('leaves no file and no open descriptor behind', async function () {
      const hasProc = fs.existsSync('/proc/self/fd');
      const before = listTmpFileNames();
      const descriptorsBefore = hasProc ? openUploadDescriptors() : [];
      const startedAtMs = Date.now() - 2000;

      for (let i = 0; i < 5; i++) {
        const padID = `unterminatedImportPad${Date.now()}_${padCounter++}`;
        const res = await postMultipart(`/p/${encodeURIComponent(padID)}/import`,
            unterminatedBody, {Authorization: token});
        assert.ok(res.status >= 400 && res.status < 500,
            `unexpected status ${res.status} ${JSON.stringify(res.body ?? null)}`);
      }

      // An upload whose stream is still opening when the request ends creates
      // its file only afterwards, so the directory is watched for a while
      // instead of being looked at once.
      let leaked: string[] = [];
      const deadline = Date.now() + 2000;
      for (;;) {
        leaked = ourFilesSince(before, startedAtMs);
        if (leaked.length > 0) break;
        if (Date.now() > deadline) break;
        await sleep(100);
      }
      await sleep(300);
      leaked = ourFilesSince(before, startedAtMs);
      removeFiles(leaked);
      assert.equal(leaked.length, 0,
          `the requests left files in the temporary directory: ${describeLeaks(leaked)}`);

      if (hasProc) {
        const descriptorsAfter = openUploadDescriptors();
        assert.deepEqual(descriptorsAfter, descriptorsBefore,
            'the requests left upload descriptors open');
      }
      await expectServerAlive();
    });
  });

  describe('ordinary bodies keep working', () => {
    it('creates and reads a pad sent as multipart fields', async function () {
      const padID = `transferEncodingFieldsPad${Date.now()}_${padCounter++}`;
      const create = await postMultipart('/api/2/pads', multipartBody([
        {name: 'padID', content: padID},
        {name: 'text', content: 'plain multipart text'},
        {name: 'authorId', content: 'author'},
      ]), {Authorization: token});
      assert.equal(create.status, 200, JSON.stringify(create.body));
      assert.equal(create.body.code, 0, JSON.stringify(create.body));

      const read = await postMultipart('/api/1.3.1/getText', multipartBody([
        {name: 'padID', content: padID},
        {name: 'rev', content: '0'},
        {name: 'groupID', content: 'g.test'},
      ]), {Authorization: token});
      assert.equal(read.status, 200, JSON.stringify(read.body));
      assert.equal(read.body.data.text.trim(), 'plain multipart text');
    });

    it('creates and reads a pad sent as urlencoded fields', async function () {
      const padID = `transferEncodingUrlencodedPad${Date.now()}_${padCounter++}`;
      const create = await agent.post('/api/2/pads')
          .set('Authorization', token)
          .type('form')
          .send({padID, text: 'plain urlencoded text', authorId: 'author'})
          .timeout(10000);
      assert.equal(create.status, 200, JSON.stringify(create.body));
      assert.equal(create.body.code, 0, JSON.stringify(create.body));

      const read = await agent.post('/api/1.3.1/getText')
          .set('Authorization', token)
          .type('form')
          .send({padID, rev: '0', groupID: 'g.test'})
          .timeout(10000);
      assert.equal(read.status, 200, JSON.stringify(read.body));
      assert.equal(read.body.data.text.trim(), 'plain urlencoded text');
    });

    it('still imports a file part that announces a plain text encoding',
        async function () {
          const padID = `transferEncodingBinaryImportPad${Date.now()}_${padCounter++}`;
          const body = Buffer.concat([
            Buffer.from(
                `--${BOUNDARY}\r\n` +
                'Content-Disposition: form-data; name="file"; filename="upload.txt"\r\n' +
                'Content-Type: text/plain\r\n' +
                'Content-Transfer-Encoding: binary\r\n\r\n'),
            Buffer.from('imported with an announced encoding\n'),
            Buffer.from(`\r\n--${BOUNDARY}--\r\n`),
          ]);
          const res = await postMultipart(`/p/${encodeURIComponent(padID)}/import`, body,
              {Authorization: token});
          assert.equal(res.status, 200, JSON.stringify(res.body));
          assert.equal(res.body.code, 0, JSON.stringify(res.body));
        });

    it('still imports an uploaded file', async function () {
      const padID = `transferEncodingRealImportPad${Date.now()}_${padCounter++}`;
      const res = await agent.post(`/p/${encodeURIComponent(padID)}/import`)
          .set('Authorization', token)
          .attach('file', Buffer.from('imported through multipart\n'),
              {filename: '/upload.txt', contentType: 'text/plain'})
          .timeout(30000);
      assert.equal(res.status, 200, JSON.stringify(res.body));
      assert.equal(res.body.code, 0, JSON.stringify(res.body));
    });
  });
});

describe('a part that cannot be handled fails the parse without rejecting', function () {
  this.timeout(30000);

  // The parser awaits the promise a part handler returns. A rejection of that
  // promise would therefore escape as an unhandled rejection and take the
  // process down, so the guarded handler has to hand back a promise that
  // resolves once the failure has been reported through the form.
  const guardedFormWithFailingPart = async (): Promise<any> => {
    const {IncomingForm} = require('formidable');
    const {guardPartHandling} = require('../../../node/utils/multipartForm');
    const form: any = new IncomingForm({maxFiles: 0, maxFileSize: 1});
    guardPartHandling(form);
    form._handlePart = () => Promise.reject(new Error('the part could not be handled'));
    return form;
  };

  it('hands back a promise that resolves', async function () {
    const form = await guardedFormWithFailingPart();
    const returned = form.onPart({name: 'field', transferEncoding: 'utf-8'});
    assert.ok(returned && typeof returned.then === 'function',
        'the guarded handler must return a promise when handling is asynchronous');
    // Must not reject: awaiting it here stands in for the parser's await.
    await returned;
  });

  it('reports the failure on the form as a client error', async function () {
    const form = await guardedFormWithFailingPart();
    await form.onPart({name: 'field', transferEncoding: 'utf-8'});
    assert.ok(form.error, 'the form must record the failure');
    const status = form.error.httpCode ?? form.error.statusCode;
    assert.ok(status >= 400 && status < 500,
        `expected a 4xx status, got ${status}`);
  });

  it('does not leave an unhandled rejection behind', async function () {
    const seen: Array<Error> = [];
    const onUnhandled = (err: Error) => seen.push(err);
    process.on('unhandledRejection', onUnhandled);
    try {
      const form = await guardedFormWithFailingPart();
      await form.onPart({name: 'field', transferEncoding: 'utf-8'});
      // Give the loop a turn so a stray rejection would be reported by now.
      await sleep(50);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
    assert.deepEqual(seen.map((err) => String(err?.message)), [],
        'an unhandled rejection escaped from part handling');
  });
});
