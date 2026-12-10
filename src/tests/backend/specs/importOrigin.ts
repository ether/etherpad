'use strict';

/**
 * Tests for the origin handling of POST /p/:pad/import.
 *
 * The endpoint authorizes from cookies alone, and cookies are attached per
 * *site*: a page on a sibling subdomain (other.example.com next to
 * pad.example.com) is same-site, so a SameSite=Lax session cookie travels with
 * its cross-origin POST. The handler therefore looks at Fetch Metadata /
 * Origin (and at `socketIo.allowedOrigins`) instead of the cookie by itself.
 */

import os from 'node:os';
import path from 'node:path';
import {promises as fs} from 'fs';
const assert = require('assert').strict;
const common = require('../common');
const padManager = require('../../../node/db/PadManager');
import settings from '../../../node/utils/Settings';

describe(__filename, function () {
  let agent: any;

  before(async function () {
    agent = await common.init();
  });

  const IMPORTED_TEXT = 'text from the imported file\n';

  let upload: string;
  before(async function () {
    upload = path.join(os.tmpdir(), `import-origin-${process.pid}.txt`);
    await fs.writeFile(upload, IMPORTED_TEXT);
  });

  after(async function () {
    await fs.unlink(upload).catch(() => undefined);
  });

  const seedPad = async (padId: string): Promise<string> => {
    try { await padManager.removePad(padId); } catch { /* noop */ }
    const pad = await padManager.getPad(padId, '\n');
    await pad.setText('original content\n');
    return pad.text();
  };

  const postImport = (padId: string) => agent.post(`/p/${padId}/import`).attach('file', upload);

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

    it('accepts an origin listed in socketIo.allowedOrigins', async function () {
      const padId = 'testImportOriginAllowedListOk';
      await seedPad(padId);
      const prev = settings.socketIo?.allowedOrigins;
      settings.socketIo.allowedOrigins = ['http://trusted.example.com'];
      try {
        // No Sec-Fetch-Site: only the allowlist can accept this one.
        const res = await postImport(padId)
            .set('origin', 'http://trusted.example.com')
            .expect(200);
        assert.strictEqual(res.body.code, 0, JSON.stringify(res.body));
        const pad = await padManager.getPad(padId);
        assert.ok(pad.text().includes(IMPORTED_TEXT), pad.text());
      } finally {
        settings.socketIo.allowedOrigins = prev;
      }
    });

    it('still rejects an origin that is not in socketIo.allowedOrigins', async function () {
      const padId = 'testImportOriginNotAllowedList';
      const before = await seedPad(padId);
      const prev = settings.socketIo?.allowedOrigins;
      settings.socketIo.allowedOrigins = ['http://trusted.example.com'];
      try {
        await postImport(padId)
            .set('sec-fetch-site', 'cross-site')
            .set('origin', 'http://other.example.com')
            .expect(403);
        const pad = await padManager.getPad(padId);
        assert.strictEqual(pad.text(), before);
      } finally {
        settings.socketIo.allowedOrigins = prev;
      }
    });
  });
});
