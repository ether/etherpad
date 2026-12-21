'use strict';

/**
 * Coverage for /tokenTransfer/:token: TTL, single-use, and the
 * response-body shape (cookie-only — no `token` field in JSON).
 */

const common = require('../common');
import settings from '../../../node/utils/Settings';

const db = require('../../../node/db/DB');
const authorManager = require('../../../node/db/AuthorManager');

let agent: any;

// Match the value in src/node/hooks/express/tokenTransfer.ts. Kept here as a
// constant rather than importing so the test will fail loudly if the
// production constant is ever changed (a "5 minute" expectation downstream
// might depend on it).
const TRANSFER_TTL_MS = 5 * 60 * 1000;

describe(__filename, function () {
  before(async function () { agent = await common.init(); });

  // Each test plants a fresh author cookie because POST /tokenTransfer reads
  // the token off the request's own cookie jar. The handler only accepts a
  // token the author database already knows about, so the token is registered
  // as an existing author first (see plantAuthor below).
  const cookiePrefix = (): string => settings.cookie.prefix || '';
  const authorCookie = (val: string) => `${cookiePrefix()}token=${val}`;

  // Makes `token` a known author token, the way visiting a pad would.
  const plantAuthor = async (token: string) => {
    await authorManager.getAuthorId(token, {});
  };

  // POST /tokenTransfer only accepts an author token in the canonical format
  // ('t.' followed by base64url whose length is a multiple of 4). Pad the
  // labels used below so they stay readable and are still valid tokens.
  const validToken = (label: string): string => {
    const body = label.replace(/[^A-Za-z0-9]/g, '');
    return `t.${body.padEnd(Math.ceil(body.length / 4) * 4, 'x')}`;
  };

  const postTransfer = async (
      tokenValue: string, body: object = {}): Promise<string> => {
    await plantAuthor(tokenValue);
    const res = await agent.post('/tokenTransfer')
        .set('Cookie', authorCookie(tokenValue))
        .send(body)
        .expect(200);
    if (typeof res.body.id !== 'string' || !res.body.id) {
      throw new Error(
          `expected {id: string} from POST /tokenTransfer, got ${
            JSON.stringify(res.body)}`);
    }
    return res.body.id;
  };

  // Match the value in src/node/hooks/express/tokenTransfer.ts. Redeeming is a
  // POST carrying this header; any other request is refused without touching
  // cookies.
  const SESSION_TRANSFER_HEADER = 'x-etherpad-session-transfer';
  const redeem = (id: string) => agent.post(`/tokenTransfer/${id}`)
      .set(SESSION_TRANSFER_HEADER, '1');

  describe('happy path', function () {
    it('POST returns an id and redeeming sets the HttpOnly cookie', async function () {
      const id = await postTransfer(validToken('abc123'), {prefsHttp: '{"theme":"dark"}'});
      const res = await redeem(id).expect(200);

      // The response body must not contain the raw `token` field —
      // the HttpOnly cookie set below is the only delivery channel.
      if ('token' in res.body) {
        throw new Error(
            `response body leaks the author token: ${JSON.stringify(res.body)}`);
      }
      if (res.body.ok !== true) {
        throw new Error(
            `expected {ok:true,...} body, got ${JSON.stringify(res.body)}`);
      }
      if (res.body.prefsHttp !== '{"theme":"dark"}') {
        throw new Error(
            `expected prefsHttp to round-trip, got ${JSON.stringify(res.body)}`);
      }

      // The HttpOnly author cookie should be set on the response.
      const setCookie = (res.headers['set-cookie'] || []) as string[];
      const tokenCookie = setCookie.find(
          (c) => c.startsWith(`${cookiePrefix()}token=`));
      if (!tokenCookie) {
        throw new Error(
            `expected Set-Cookie for ${cookiePrefix()}token, got ${
              JSON.stringify(setCookie)}`);
      }
      if (!/HttpOnly/i.test(tokenCookie)) {
        throw new Error(
            `expected HttpOnly on author cookie, got ${tokenCookie}`);
      }
      // The HttpOnly cookie should carry the original token value (URL-encoded
      // by supertest; do a substring check to keep the assertion stable).
      if (!tokenCookie.includes(validToken('abc123'))) {
        throw new Error(
            `expected author cookie to carry the original token, got ${
              tokenCookie}`);
      }
    });
  });

  // ether/etherpad#8171: preferences must survive the transfer on both
  // HTTP (`prefsHttp`) and HTTPS (`prefs`) deployments, and must be encoded
  // exactly once in the destination cookie so that js-cookie's single
  // decodeURIComponent() yields parseable JSON (see pad_cookie.ts).
  describe('preferences transfer (#8171)', function () {
    const prefsObj = {theme: 'dark', padFontFamily: 'Arial Bold', showChat: true};
    const prefsJson = JSON.stringify(prefsObj);
    const wire = encodeURIComponent(prefsJson);

    // Mirror what js-cookie does on the destination: find the cookie in the
    // Set-Cookie headers and decodeURIComponent() its value once.
    const readSetCookie = (res: any, name: string): string | undefined => {
      const setCookie = (res.headers['set-cookie'] || []) as string[];
      const c = setCookie.find((h) => h.startsWith(`${name}=`));
      if (c == null) return undefined;
      return decodeURIComponent(c.slice(name.length + 1).split(';')[0]);
    };
    const assertPrefsCookie = (res: any, name: string) => {
      const value = readSetCookie(res, name);
      if (value == null) {
        throw new Error(`expected Set-Cookie for ${name}, got ${
          JSON.stringify(res.headers['set-cookie'])}`);
      }
      let parsed;
      try {
        parsed = JSON.parse(value);
      } catch (err) {
        throw new Error(`${name} cookie is not parseable JSON after one decode: ${value}`);
      }
      if (JSON.stringify(parsed) !== prefsJson) {
        throw new Error(`expected ${name}=${prefsJson}, got ${value}`);
      }
    };

    // Simulate an HTTPS request (e.g. behind a TLS-terminating proxy with
    // trustProxy enabled) by making Express report X-Forwarded-Proto as
    // req.protocol. socket.io wraps the server's request listeners, so the
    // app instance isn't reachable to flip 'trust proxy' directly; patch the
    // shared request prototype instead and restore it after each test.
    const expressRequest = require('express').request;
    const protocolDescriptor = Object.getOwnPropertyDescriptor(expressRequest, 'protocol')!;
    const simulateHttps = () => {
      Object.defineProperty(expressRequest, 'protocol', {
        configurable: true,
        enumerable: true,
        get() {
          return this.get('X-Forwarded-Proto') === 'https'
            ? 'https' : protocolDescriptor.get!.call(this);
        },
      });
    };
    afterEach(function () {
      Object.defineProperty(expressRequest, 'protocol', protocolDescriptor);
    });

    it('HTTP: prefsHttp cookie wire value is not double-encoded', async function () {
      await plantAuthor(validToken('http'));
      const res = await agent.post('/tokenTransfer')
          .set('Cookie', `${authorCookie(validToken('http'))}; ${cookiePrefix()}prefsHttp=${wire}`)
          // Legacy client behaviour: the raw (percent-encoded) cookie text.
          .send({prefsHttp: wire})
          .expect(200);
      const get = await redeem(res.body.id).expect(200);
      assertPrefsCookie(get, `${cookiePrefix()}prefsHttp`);
    });

    it('HTTP: legacy client body without the cookie is decoded once', async function () {
      const id = await postTransfer(validToken('httpBody'), {prefsHttp: wire});
      const get = await redeem(id).expect(200);
      assertPrefsCookie(get, `${cookiePrefix()}prefsHttp`);
    });

    it('HTTPS: prefs cookie is transferred and written as prefs', async function () {
      simulateHttps();
      await plantAuthor(validToken('https'));
      const res = await agent.post('/tokenTransfer')
          .set('X-Forwarded-Proto', 'https')
          .set('Cookie', `${authorCookie(validToken('https'))}; ${cookiePrefix()}prefs=${wire}`)
          // The HTTPS page has no prefsHttp cookie, so the client sends nothing.
          .send({})
          .expect(200);
      const get = await redeem(res.body.id)
          .set('X-Forwarded-Proto', 'https')
          .expect(200);
      assertPrefsCookie(get, `${cookiePrefix()}prefs`);
      if (readSetCookie(get, `${cookiePrefix()}prefsHttp`) != null) {
        throw new Error('HTTPS redemption must not write prefsHttp');
      }
    });

    it('ignores preferences that are not a JSON object', async function () {
      const id = await postTransfer(validToken('garbage'), {prefsHttp: 'not%20json'});
      const get = await redeem(id).expect(200);
      const value = readSetCookie(get, `${cookiePrefix()}prefsHttp`);
      if (value) throw new Error(`expected no/empty prefs cookie, got ${value}`);
    });
  });

  describe('single-use enforcement', function () {
    it('a second redemption with the same id returns 404', async function () {
      const id = await postTransfer(validToken('singleUse'));
      await redeem(id).expect(200);
      // Second redemption: the record must be gone.
      await redeem(id).expect(404);
    });
  });

  describe('TTL enforcement', function () {
    it('a redemption more than TRANSFER_TTL_MS after POST returns 410', async function () {
      const id = await postTransfer(validToken('expired'));
      // Backdate the stored record by mutating it directly. Going through
      // setTimeout for 5+ minutes inside a unit test isn't viable, and the
      // production code path reads createdAt off the DB record — so it's
      // sufficient to put an expired createdAt in place.
      const key = `tokenTransfer::${id}`;
      const record = await db.get(key);
      if (!record) {
        throw new Error(
            `expected a DB record at ${key}; got ${JSON.stringify(record)}`);
      }
      record.createdAt = Date.now() - (TRANSFER_TTL_MS + 1000);
      await db.set(key, record);

      const res = await redeem(id).expect(410);
      if (!/expired/i.test(res.body.error || '')) {
        throw new Error(
            `expected an expiry error, got ${JSON.stringify(res.body)}`);
      }
      // After an expired redemption the record should also be gone (the new code
      // removes the row before checking the TTL so an expired id cannot
      // be tried again).
      const after = await db.get(key);
      if (after != null) {
        throw new Error(
            `expected the DB record to be removed after an expired GET; ` +
            `still present: ${JSON.stringify(after)}`);
      }
    });

    it('a record with no createdAt is treated as expired', async function () {
      // Simulate a legacy record that pre-dates this code path (the original
      // handler made createdAt optional and inserted it inconsistently).
      const id = 'legacy-record-' + Date.now();
      const key = `tokenTransfer::${id}`;
      await db.set(key, {token: 't.legacy', prefsHttp: ''});
      await redeem(id).expect(410);
    });
  });

  describe('POST validation', function () {
    it('returns 400 when no author cookie is present', async function () {
      await agent.post('/tokenTransfer')
          .send({})
          .expect(400);
    });
  });

  describe('Redemption validation', function () {
    it('returns 404 for an unknown id', async function () {
      await redeem(`does-not-exist-${Date.now()}`)
          .expect(404);
    });
  });
});
