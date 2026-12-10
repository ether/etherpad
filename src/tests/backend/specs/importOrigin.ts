'use strict';

/**
 * Tests for the origin handling of POST /p/:pad/import.
 *
 * The endpoint authorizes from cookies alone, and cookies are attached per
 * *site*: a page on a sibling subdomain (other.example.com next to
 * pad.example.com) is same-site, so a SameSite=Lax session cookie travels with
 * its cross-origin POST. The handler therefore looks at Fetch Metadata, Origin
 * and the pad socket token instead of the cookie by itself.
 */

import setCookieParser from 'set-cookie-parser';
const assert = require('assert').strict;
const common = require('../common');
const padManager = require('../../../node/db/PadManager');

describe(__filename, function () {
  let agent: any;

  before(async function () {
    agent = await common.init();
  });

  const IMPORTED_TEXT = 'text from the imported file\n';

  const seedPad = async (padId: string): Promise<string> => {
    try { await padManager.removePad(padId); } catch { /* noop */ }
    const pad = await padManager.getPad(padId, '\n');
    await pad.setText('original content\n');
    return pad.text();
  };

  // An in-memory upload, like the other import tests.
  const postImport = (padId: string) => agent.post(`/p/${padId}/import`).attach(
      'file', Buffer.from(IMPORTED_TEXT), {filename: 'import.txt', contentType: 'text/plain'});

  // The cookies a browser sends to this server, taken from a pad page load.
  const visitorCookies = async (): Promise<string> => {
    const res = await agent.get('/p/testImportOriginCookies').expect(200);
    const parsed = setCookieParser.parse(res, {map: true});
    return Object.entries(parsed)
        .map(([name, cookie]: [string, any]) => `${name}=${encodeURIComponent(cookie.value)}`)
        .join('; ');
  };

  // The token the pad client fetches from GET /pad-socket-token and sends with
  // requests that need to prove they come from an Etherpad page.
  const tokenFor = async (cookie: string): Promise<string> => {
    const res = await agent.get('/pad-socket-token').set('Cookie', cookie).expect(200);
    assert.strictEqual(typeof res.body.token, 'string');
    return res.body.token;
  };

  describe('rejects cross-origin imports', function () {
    it('rejects a sibling-subdomain request (Sec-Fetch-Site: same-site) and leaves the pad alone',
        async function () {
          const padId = 'testImportOriginSameSite';
          const before = await seedPad(padId);
          const res = await postImport(padId)
              .set('sec-fetch-site', 'same-site')
              .set('origin', 'http://other.example.com')
              .set('referer', 'http://other.example.com/page.html')
              .expect(403);
          assert.strictEqual(res.text, 'Forbidden');
          const pad = await padManager.getPad(padId);
          assert.strictEqual(pad.text(), before, 'pad content was overwritten');
        });

    it('rejects a cross-site request (Sec-Fetch-Site: cross-site)', async function () {
      const padId = 'testImportOriginCrossSite';
      const before = await seedPad(padId);
      await postImport(padId)
          .set('sec-fetch-site', 'cross-site')
          .set('origin', 'https://other.example.com')
          .expect(403);
      const pad = await padManager.getPad(padId);
      assert.strictEqual(pad.text(), before);
    });

    it('rejects a foreign Origin even when no Sec-Fetch-Site is sent', async function () {
      // Older browsers send Origin but no Fetch Metadata.
      const padId = 'testImportOriginForeignOrigin';
      const before = await seedPad(padId);
      await postImport(padId)
          .set('origin', 'http://other.example.com')
          .expect(403);
      const pad = await padManager.getPad(padId);
      assert.strictEqual(pad.text(), before);
    });

    it('rejects the literal "null" Origin (sandboxed iframe / data: URL)', async function () {
      const padId = 'testImportOriginNullOrigin';
      const before = await seedPad(padId);
      await postImport(padId).set('origin', 'null').expect(403);
      const pad = await padManager.getPad(padId);
      assert.strictEqual(pad.text(), before);
    });
  });

  describe('legitimate clients keep working', function () {
    it('accepts a same-origin browser request', async function () {
      const padId = 'testImportOriginSameOriginOk';
      await seedPad(padId);
      const res = await postImport(padId)
          .set('sec-fetch-site', 'same-origin')
          .set('origin', common.baseUrl)
          .set('x-requested-with', 'XMLHttpRequest')
          .expect(200);
      assert.strictEqual(res.body.code, 0, JSON.stringify(res.body));
      const pad = await padManager.getPad(padId);
      assert.ok(pad.text().includes(IMPORTED_TEXT), pad.text());
    });

    it('accepts a same-origin request that only sends a matching Origin', async function () {
      const padId = 'testImportOriginOriginOnlyOk';
      await seedPad(padId);
      const res = await postImport(padId).set('origin', common.baseUrl).expect(200);
      assert.strictEqual(res.body.code, 0, JSON.stringify(res.body));
    });

    it('accepts a non-browser client that sends neither header', async function () {
      const padId = 'testImportOriginNoHeadersOk';
      await seedPad(padId);
      const res = await postImport(padId).expect(200);
      assert.strictEqual(res.body.code, 0, JSON.stringify(res.body));
    });

    it('accepts a Host-rewriting proxy request without Fetch Metadata when the token matches',
        async function () {
          // nginx `proxy_set_header Host $proxy_host`: Etherpad sees its upstream
          // address as Host and no X-Forwarded-Host, and the browser sends Origin
          // but no Sec-Fetch-Site. Only the token can accept this one.
          const padId = 'testImportOriginProxyTokenOk';
          await seedPad(padId);
          const cookie = await visitorCookies();
          const res = await postImport(padId)
              .set('Cookie', cookie)
              .set('origin', 'https://pad.example.com')
              .set('x-pad-socket-token', await tokenFor(cookie))
              .expect(200);
          assert.strictEqual(res.body.code, 0, JSON.stringify(res.body));
          const pad = await padManager.getPad(padId);
          assert.ok(pad.text().includes(IMPORTED_TEXT), pad.text());
        });

    it('rejects a foreign origin without a valid token', async function () {
      const padId = 'testImportOriginProxyNoToken';
      const before = await seedPad(padId);
      const cookie = await visitorCookies();
      // A token issued for another visitor's cookies does not help either.
      const otherCookie = await visitorCookies();
      for (const token of [undefined, await tokenFor(otherCookie)]) {
        const req = postImport(padId)
            .set('Cookie', cookie)
            .set('origin', 'https://other.example.com');
        if (token != null) req.set('x-pad-socket-token', token);
        await req.expect(403);
        const pad = await padManager.getPad(padId);
        assert.strictEqual(pad.text(), before);
      }
    });
  });
});
