'use strict';

/**
 * Regression specs for the size limit of form-encoded and multipart request
 * bodies on endpoints that read form fields only (/api/2/*, the versioned API
 * paths).
 *
 * The limit is configurable (apiMaxBodySize) and has to stay large enough for
 * legitimate pad text: a whole document sent as an ordinary form field must
 * still go through. A body over the configured limit is refused with 413.
 */

const assert = require('assert').strict;
const common = require('../common');
const settings = require('../../../node/utils/Settings');

// Default of the apiMaxBodySize setting, used by the cases that rely on the
// shipped default rather than on a value set by this test.
const DEFAULT_MAX_BODY_SIZE = 10 * 1024 * 1024;

const BOUNDARY = '----EtherpadBodySizeBoundary9c1e77';

const multipartBody = (fields: Record<string, string>): Buffer => {
  const chunks: Buffer[] = [];
  for (const name of Object.keys(fields)) {
    chunks.push(Buffer.from(
        `--${BOUNDARY}\r\n` +
        `Content-Disposition: form-data; name="${name}"\r\n\r\n` +
        `${fields[name]}\r\n`));
  }
  chunks.push(Buffer.from(`--${BOUNDARY}--\r\n`));
  return Buffer.concat(chunks);
};

/**
 * Builds a urlencoded body whose total length is exactly targetBytes. The
 * filler field carries no meaning for the endpoint, it only makes the size of
 * the body predictable.
 */
const urlencodedBodyOfExactSize = (targetBytes: number, fields: Record<string, string>): string => {
  const encoded = Object.entries(fields)
      .map(([name, value]) => `${encodeURIComponent(name)}=${encodeURIComponent(value)}`);
  const head = encoded.join('&');
  const fillerName = 'filler';
  const overhead = `${fillerName}=`.length;
  const fillerLength = targetBytes - head.length - overhead;
  assert.ok(fillerLength > 0, 'the target size is too small for these fields');
  return `${head}&${fillerName}=${'x'.repeat(fillerLength)}`;
};

describe(__filename, function () {
  this.timeout(120000);
  let agent: any;
  let token: string;
  let savedMaxBodySize: number;

  before(async function () {
    agent = await common.init();
    token = await common.generateJWTToken();
    savedMaxBodySize = settings.apiMaxBodySize;
  });

  after(function () {
    settings.apiMaxBodySize = savedMaxBodySize;
  });

  describe('with the default limit', () => {
    it('accepts a urlencoded API body just under the limit', async function () {
      const padID = `bodySizeUnderPad${Date.now()}`;
      const body = urlencodedBodyOfExactSize(DEFAULT_MAX_BODY_SIZE - 4096, {
        padID, text: 'text under the limit', authorId: 'author',
      });
      const res = await agent.post('/api/2/pads')
          .set('Authorization', token)
          .type('form')
          .send(body)
          .expect(200);
      assert.equal(res.body.code, 0, JSON.stringify(res.body));
    });

    for (const [what, url] of [['/api/2', '/api/2/pads'], ['/api/1.3.1', '/api/1.3.1/setText']]) {
      it(`answers 413 for a urlencoded API body just over the limit on ${what}`, async function () {
        const body = urlencodedBodyOfExactSize(DEFAULT_MAX_BODY_SIZE + 4096, {
          padID: `bodySizeOverPad${Date.now()}`, text: 'text over the limit', authorId: 'author',
        });
        const res = await agent.post(url)
            .set('Authorization', token)
            .type('form')
            .send(body);
        assert.equal(res.status, 413);
      });
    }

    it('answers 413 for a multipart API body just over the limit', async function () {
      const fields = {
        padID: `bodySizeMultipartPad${Date.now()}`,
        text: 'multipart text over the limit',
        authorId: 'author',
        filler: 'x'.repeat(DEFAULT_MAX_BODY_SIZE),
      };
      const res = await agent.post('/api/2/pads')
          .set('Authorization', token)
          .type(`multipart/form-data; boundary=${BOUNDARY}`)
          .send(multipartBody(fields));
      assert.equal(res.status, 413);
    });

    // Pad text has no length limit, so a large document sent as an ordinary
    // form field has to keep working end to end.
    it('accepts a ~5 MB setText sent as a urlencoded form post', async function () {
      const paragraph = 'The quick brown fox jumps over the lazy dog. ' +
          'Pack my box with five dozen liquor jugs.\n';
      const text = paragraph.repeat(Math.ceil(5_000_000 / paragraph.length));
      assert.ok(text.length >= 5_000_000);

      const padID = `bodySizeLargeTextPad${Date.now()}`;
      const create = await agent.post('/api/2/pads')
          .set('Authorization', token)
          .type('form')
          .send({padID, text: '', authorId: 'author'})
          .expect(200);
      assert.equal(create.body.code, 0, JSON.stringify(create.body));

      const set = await agent.post('/api/1.3.1/setText')
          .set('Authorization', token)
          .type('form')
          .send({padID, text})
          .expect(200);
      assert.equal(set.body.code, 0, JSON.stringify(set.body));

      const read = await agent.get(`/api/1.3.1/getText?padID=${encodeURIComponent(padID)}`)
          .set('Authorization', token)
          .expect(200);
      assert.equal(read.body.code, 0, JSON.stringify(read.body));
      // Etherpad normalises trailing newlines when storing pad text.
      assert.equal(read.body.data.text.replace(/\n+$/, ''), text.replace(/\n+$/, ''));
    });
  });

  describe('with a lowered limit', () => {
    afterEach(function () {
      settings.apiMaxBodySize = savedMaxBodySize;
    });

    it('answers 413 for a body over the lowered limit', async function () {
      settings.apiMaxBodySize = 256 * 1024;
      const body = urlencodedBodyOfExactSize(512 * 1024, {
        padID: `bodySizeLoweredPad${Date.now()}`, text: 'text', authorId: 'author',
      });
      const res = await agent.post('/api/2/pads')
          .set('Authorization', token)
          .type('form')
          .send(body);
      assert.equal(res.status, 413);
    });

    it('still accepts a body under the lowered limit', async function () {
      settings.apiMaxBodySize = 256 * 1024;
      const padID = `bodySizeLoweredOkPad${Date.now()}`;
      const res = await agent.post('/api/2/pads')
          .set('Authorization', token)
          .type('form')
          .send({padID, text: 'small text', authorId: 'author'})
          .expect(200);
      assert.equal(res.body.code, 0, JSON.stringify(res.body));
    });
  });
});
