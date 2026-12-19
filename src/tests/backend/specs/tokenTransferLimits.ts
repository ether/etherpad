'use strict';

/**
 * Coverage for what POST /tokenTransfer is allowed to store, and for the
 * removal of transfer records that were never redeemed.
 */

const common = require('../common');
import settings from '../../../node/utils/Settings';
import {strict as assert} from 'assert';

const db = require('../../../node/db/DB');
const authorManager = require('../../../node/db/AuthorManager');
const tokenTransfer = require('../../../node/hooks/express/tokenTransfer');

let agent: any;

describe(__filename, function () {
  before(async function () { agent = await common.init(); });

  const cookiePrefix = (): string => settings.cookie.prefix || '';
  const authorCookie = (val: string) => `${cookiePrefix()}token=${val}`;

  // POST /tokenTransfer only accepts an author token in the canonical format
  // ('t.' followed by base64url whose length is a multiple of 4). Pad the
  // labels used below so they stay readable and are still valid tokens.
  const validToken = (label: string): string => {
    const body = label.replace(/[^A-Za-z0-9]/g, '');
    return `t.${body.padEnd(Math.ceil(body.length / 4) * 4, 'x')}`;
  };

  // Registers `token` as an existing author, the way visiting a pad does.
  const plantAuthor = async (token: string): Promise<string> => {
    const {authorID} = await authorManager.createAuthor(null);
    await db.set(`token2author:${token}`, authorID);
    return authorID;
  };

  const recordKeys = async (): Promise<string[]> =>
      (await db.findKeys('tokenTransfer::*', null)) as string[];

  // Matches MAX_PREFS_BYTES in node/hooks/express/tokenTransfer.ts. Kept as a
  // local constant so a change there shows up as a failing expectation here.
  const MAX_PREFS_BYTES = 4 * 1024;

  describe('the author token must be a known author', function () {
    it('accepts a token the author database knows about', async function () {
      const token = validToken('known');
      await plantAuthor(token);
      const res = await agent.post('/tokenTransfer')
          .set('Cookie', authorCookie(token))
          .send({})
          .expect(200);
      assert.equal(typeof res.body.id, 'string');
    });

    it('refuses an unknown token without writing anything', async function () {
      const token = validToken('unknown');
      const before = await recordKeys();
      const res = await agent.post('/tokenTransfer')
          .set('Cookie', authorCookie(token))
          .send({prefsHttp: '{"theme":"dark"}'})
          .expect(400);
      // Same error shape as a request without any author cookie.
      assert.equal(res.body.error, 'No author cookie to transfer');
      assert.deepEqual(await recordKeys(), before);
      // ... and no author was created for it either. A missing key may come
      // back as null or undefined depending on the database backend.
      assert.ok((await db.get(`token2author:${token}`)) == null,
          'expected no author mapping for an unknown token');
    });

    it('still refuses a request without an author cookie', async function () {
      await agent.post('/tokenTransfer').send({}).expect(400);
    });

    // cookie-parser decodes `j:`-prefixed cookie values as JSON, so the value
    // seen here need not be a string. Such a request must be refused before
    // anything is written.
    it('refuses a cookie value that is not a plain author token', async function () {
      const before = await recordKeys();
      const refused = [
        ['a JSON array', `${cookiePrefix()}token=j:["a","b"]`],
        ['a JSON object', `${cookiePrefix()}token=j:{"token":"abc"}`],
        ['a value outside the author token format',
          `${cookiePrefix()}token=t.not%20a%20valid%20token`],
        ['an empty value', `${cookiePrefix()}token=`],
      ] as Array<[string, string]>;
      // The value must be rejected before it is turned into a database key.
      const realGet = db.get;
      const lookedUp: string[] = [];
      db.get = async (key: string, ...rest: any[]) => {
        if (typeof key === 'string' && key.startsWith('token2author:')) lookedUp.push(key);
        return realGet(key, ...rest);
      };
      try {
        for (const [name, cookie] of refused) {
          const res = await agent.post('/tokenTransfer')
              .set('Cookie', cookie)
              .send({prefsHttp: '{"theme":"dark"}'})
              .expect(400);
          assert.equal(res.body.error, 'No author cookie to transfer', name);
        }
      } finally {
        db.get = realGet;
      }
      assert.deepEqual(lookedUp, [],
          'a cookie value outside the author token format must not be looked up');
      assert.deepEqual(await recordKeys(), before);
    });
  });

  describe('stored preferences are capped', function () {
    it('drops preferences larger than the cap but keeps the transfer working',
        async function () {
          const token = validToken('bigPrefs');
          await plantAuthor(token);
          // Canonical JSON well above the cap.
          const big = JSON.stringify({blob: 'x'.repeat(MAX_PREFS_BYTES + 1)});
          const res = await agent.post('/tokenTransfer')
              .set('Cookie', authorCookie(token))
              .send({prefsHttp: big})
              .expect(200);
          const record = await db.get(`tokenTransfer::${res.body.id}`);
          assert.ok(record != null, 'expected a transfer record');
          assert.equal(record.prefsHttp, '');

          // The code is still redeemable; only the preferences are gone.
          const get = await agent.post(`/tokenTransfer/${res.body.id}`)
              .set(tokenTransfer.SESSION_TRANSFER_HEADER, '1')
              .expect(200);
          assert.equal(get.body.ok, true);
          assert.equal(get.body.prefsHttp, '');
        });

    it('keeps preferences within the cap', async function () {
      const token = validToken('smallPrefs');
      await plantAuthor(token);
      const prefs = JSON.stringify({theme: 'dark'});
      const res = await agent.post('/tokenTransfer')
          .set('Cookie', authorCookie(token))
          .send({prefsHttp: prefs})
          .expect(200);
      const record = await db.get(`tokenTransfer::${res.body.id}`);
      assert.equal(record.prefsHttp, prefs);
    });
  });

  describe('records that were never redeemed', function () {
    it('are removed once they are past their TTL', async function () {
      const ttl = 5 * 60 * 1000;
      const stale = `stale-${Date.now()}`;
      const legacy = `legacy-${Date.now()}`;
      const live = `live-${Date.now()}`;
      await db.set(`tokenTransfer::${stale}`,
          {token: 't.stale', prefsHttp: '', createdAt: Date.now() - ttl - 1000});
      // A record without createdAt predates the field and counts as expired.
      await db.set(`tokenTransfer::${legacy}`, {token: 't.legacy', prefsHttp: ''});
      await db.set(`tokenTransfer::${live}`,
          {token: 't.live', prefsHttp: '', createdAt: Date.now()});

      const removed = await tokenTransfer.removeExpiredTokenTransfers();
      assert.ok(removed >= 2, `expected at least 2 removals, got ${removed}`);
      assert.ok((await db.get(`tokenTransfer::${stale}`)) == null,
          'expected the expired record to be gone');
      assert.ok((await db.get(`tokenTransfer::${legacy}`)) == null,
          'expected the legacy record to be gone');
      assert.ok(await db.get(`tokenTransfer::${live}`) != null,
          'expected the live record to be kept');

      await db.remove(`tokenTransfer::${live}`);
    });

    it('leave a record that was already redeemed alone', async function () {
      const id = `gone-${Date.now()}`;
      await db.set(`tokenTransfer::${id}`,
          {token: 't.gone', prefsHttp: '', createdAt: Date.now() - 10 * 60 * 1000});
      await db.remove(`tokenTransfer::${id}`);
      // Must not throw on a key that is listed but has no value.
      await tokenTransfer.removeExpiredTokenTransfers();
    });

    // Keys are read in pages, so a run has to keep going until the last page
    // comes back empty.
    it('are removed across more than one page of keys', async function () {
      const ids: string[] = [];
      const expiredAt = Date.now() - (10 * 60 * 1000);
      for (let i = 0; i < 5; i++) {
        const id = `paged-${i}-${Date.now()}`;
        ids.push(id);
        await db.set(`tokenTransfer::${id}`,
            {token: 't.paged', prefsHttp: '', createdAt: expiredAt});
      }
      // Serve the keys in small pages instead of all at once.
      const realFindKeysPaged = db.findKeysPaged;
      const pageSize = 2;
      let calls = 0;
      db.findKeysPaged = async (pattern: string, op: any, opts: any) => {
        calls++;
        const all = ((await realFindKeysPaged(pattern, null, {limit: 1000})) as string[]).sort();
        const after = opts?.after;
        return all.filter((k) => after == null ? true : k > after).slice(0, pageSize);
      };
      try {
        const removed = await tokenTransfer.removeExpiredTokenTransfers();
        assert.ok(removed >= 5, `expected at least 5 removals, got ${removed}`);
        assert.ok(calls >= 3, `expected the keys to be read in pages, got ${calls} call(s)`);
      } finally {
        db.findKeysPaged = realFindKeysPaged;
      }
      for (const id of ids) {
        assert.ok((await db.get(`tokenTransfer::${id}`)) == null,
            'expected every expired record to be gone');
      }
    });
  });

  describe('the sweep runs in the background', function () {
    afterEach(function () { tokenTransfer.startExpirySweep(); });

    it('is not awaited and not started by a creation request', async function () {
      this.timeout(20000);
      // No background run may interfere with the measurement.
      tokenTransfer.stopExpirySweep();
      const token = validToken('noWait');
      await plantAuthor(token);
      const realFindKeysPaged = db.findKeysPaged;
      let scans = 0;
      db.findKeysPaged = async (...args: any[]) => {
        scans++;
        await new Promise((resolve) => setTimeout(resolve, 2000));
        return realFindKeysPaged(...args);
      };
      try {
        const started = Date.now();
        await agent.post('/tokenTransfer')
            .set('Cookie', authorCookie(token))
            .send({})
            .expect(200);
        const elapsed = Date.now() - started;
        assert.ok(elapsed < 1500,
            `the request should not wait for a sweep, took ${elapsed}ms`);
        assert.equal(scans, 0, 'the request must not scan the transfer keys');
      } finally {
        db.findKeysPaged = realFindKeysPaged;
      }
    });

    it('never runs two sweeps at once', async function () {
      this.timeout(20000);
      tokenTransfer.stopExpirySweep();
      await db.set(`tokenTransfer::single-flight-${Date.now()}`,
          {token: 't.singleFlight', prefsHttp: '', createdAt: Date.now()});
      const realGet = db.get;
      let concurrent = 0;
      let maxConcurrent = 0;
      db.get = async (...args: any[]) => {
        concurrent++;
        maxConcurrent = Math.max(maxConcurrent, concurrent);
        await new Promise((resolve) => setTimeout(resolve, 50));
        try {
          return await realGet(...args);
        } finally {
          concurrent--;
        }
      };
      try {
        await Promise.all([
          tokenTransfer.sweepExpiredTokenTransfers(),
          tokenTransfer.sweepExpiredTokenTransfers(),
          tokenTransfer.sweepExpiredTokenTransfers(),
        ]);
      } finally {
        db.get = realGet;
      }
      assert.equal(maxConcurrent, 1, 'only one sweep may run at a time');
    });
  });

  // Matches TRANSFER_TTL_MS in node/hooks/express/tokenTransfer.ts. Kept as a
  // local constant so a change there shows up as a failing expectation here.
  const TRANSFER_TTL_MS = 5 * 60 * 1000;
  // Matches SWEEP_MAX_RUNTIME_MS in node/hooks/express/tokenTransfer.ts.
  const SWEEP_MAX_RUNTIME_MS = 60 * 1000;

  // Serves the transfer keys in fixed-size pages instead of all at once, and
  // remembers the cursor each call was asked for.
  const pageKeys = async (pageSize: number) => {
    const realFindKeysPaged = db.findKeysPaged;
    const cursors: Array<string | undefined> = [];
    let calls = 0;
    db.findKeysPaged = async (pattern: string, op: any, opts: any) => {
      calls++;
      cursors.push(opts?.after);
      const all = ((await realFindKeysPaged(pattern, null, {limit: 1000})) as string[])
          .sort();
      const after = opts?.after;
      return all.filter((k) => after == null ? true : k > after).slice(0, pageSize);
    };
    return {
      cursors,
      get calls() { return calls; },
      restore: () => { db.findKeysPaged = realFindKeysPaged; },
    };
  };

  const clearRecords = async () => {
    for (const key of await recordKeys()) await db.remove(key);
  };

  describe('stored preferences are capped in bytes', function () {
    it('drops multi-byte preferences that are larger than the cap',
        async function () {
          const token = validToken('multiBytePrefs');
          await plantAuthor(token);
          // Short as characters, well over the cap as UTF-8 bytes.
          const prefs = JSON.stringify({blob: '\u00e9'.repeat(MAX_PREFS_BYTES / 2)});
          assert.ok(prefs.length <= MAX_PREFS_BYTES,
              'the fixture must stay under the cap as characters');
          assert.ok(Buffer.byteLength(prefs, 'utf8') > MAX_PREFS_BYTES,
              'the fixture must be over the cap as bytes');
          const res = await agent.post('/tokenTransfer')
              .set('Cookie', authorCookie(token))
              .send({prefsHttp: prefs})
              .expect(200);
          const record = await db.get(`tokenTransfer::${res.body.id}`);
          assert.equal(record.prefsHttp, '');

          // The code is still redeemable; only the preferences are gone.
          const redeemed = await agent.post(`/tokenTransfer/${res.body.id}`)
              .set(tokenTransfer.SESSION_TRANSFER_HEADER, '1')
              .expect(200);
          assert.equal(redeemed.body.prefsHttp, '');
        });

    it('keeps multi-byte preferences that fit in the cap', async function () {
      const token = validToken('smallMultiByte');
      await plantAuthor(token);
      const prefs = JSON.stringify({theme: 'd\u00fcnfark', note: '\u4f60\u597d'});
      const res = await agent.post('/tokenTransfer')
          .set('Cookie', authorCookie(token))
          .send({prefsHttp: prefs})
          .expect(200);
      const record = await db.get(`tokenTransfer::${res.body.id}`);
      assert.equal(record.prefsHttp, prefs);
    });

    it('takes the first candidate that fits instead of the first one present',
        async function () {
          const token = validToken('oversizedCookie');
          await plantAuthor(token);
          // An oversized preferences cookie plus a small one in the body: the
          // cookie comes first, so it must not hide the smaller value.
          const oversized = JSON.stringify({blob: 'x'.repeat(MAX_PREFS_BYTES)});
          const small = JSON.stringify({theme: 'light'});
          const res = await agent.post('/tokenTransfer')
              .set('Cookie', `${authorCookie(token)}; ${cookiePrefix()}prefsHttp=${oversized}`)
              .send({prefsHttp: small})
              .expect(200);
          const record = await db.get(`tokenTransfer::${res.body.id}`);
          assert.equal(record.prefsHttp, small);
        });
  });

  describe('a run that stops early continues where it stopped', function () {
    before(function () { tokenTransfer.stopExpirySweep(); });
    after(async function () {
      await clearRecords();
      tokenTransfer.startExpirySweep();
    });

    it('picks up the cursor of a run that hit the runtime budget',
        async function () {
          this.timeout(20000);
          await clearRecords();
          const stamp = Date.now();
          const ids = [1, 2, 3, 4, 5].map((i) => `budget-${stamp}-${i}`);
          const expiredAt = stamp - TRANSFER_TTL_MS - 1000;
          for (const id of ids) {
            await db.set(`tokenTransfer::${id}`,
                {token: 't.budget', prefsHttp: '', createdAt: expiredAt});
          }
          const paged = await pageKeys(2);
          let firstRunRemoved = 0;
          try {
            // Every clock reading jumps well past the per-run budget, so the
            // run stops after its first page instead of finishing.
            const realNow = Date.now;
            const base = realNow();
            let calls = 0;
            Date.now = (() => {
              calls++;
              return base + calls * (SWEEP_MAX_RUNTIME_MS + 10_000);
            }) as typeof Date.now;
            try {
              firstRunRemoved = await tokenTransfer.removeExpiredTokenTransfers();
            } finally {
              Date.now = realNow;
            }
          } finally {
            paged.restore();
          }
          assert.equal(firstRunRemoved, 2,
              'only the first page may be handled by the interrupted run');
          for (const id of ids.slice(2)) {
            assert.ok((await db.get(`tokenTransfer::${id}`)) != null,
                'expected the rest to be left for the next run');
          }

          // The next run continues from the position the interrupted one kept.
          const second = await pageKeys(2);
          let secondRemoved = 0;
          try {
            secondRemoved = await tokenTransfer.removeExpiredTokenTransfers();
          } finally {
            second.restore();
          }
          assert.equal(second.cursors[0], `tokenTransfer::${ids[1]}`,
              'the next run must continue at the saved position');
          assert.equal(secondRemoved, 3, 'the rest is removed by the next run');
          for (const id of ids) {
            assert.ok((await db.get(`tokenTransfer::${id}`)) == null,
                'expected every expired record to be gone');
          }

          // A pass that reached the end is followed by a run from the start.
          const third = await pageKeys(2);
          try {
            await tokenTransfer.removeExpiredTokenTransfers();
          } finally {
            third.restore();
          }
          assert.equal(third.cursors[0], undefined,
              'after a complete pass the scan starts from the beginning');
        });
  });

  describe('the background chain', function () {
    before(function () { tokenTransfer.stopExpirySweep(); });
    after(function () { tokenTransfer.startExpirySweep(); });

    it('is stopped by the shutdown hook and started again afterwards',
        async function () {
          tokenTransfer.startExpirySweep();
          assert.equal(tokenTransfer.isSweepScheduled(), true,
              'expected a run to be scheduled');
          await tokenTransfer.shutdown('shutdown', {});
          assert.equal(tokenTransfer.isSweepScheduled(), false,
              'shutdown must not leave a run scheduled');
          tokenTransfer.startExpirySweep();
          assert.equal(tokenTransfer.isSweepScheduled(), true,
              'starting again must schedule a run');
          tokenTransfer.stopExpirySweep();
          assert.equal(tokenTransfer.isSweepScheduled(), false);
        });
  });

  describe('rate limiting', function () {
    let backup: any;

    before(function () { backup = settings.tokenTransferRateLimiting; });
    after(function () { settings.tokenTransferRateLimiting = backup; });

    it('answers 429 once the per-IP limit is reached', async function () {
      this.timeout(10000);
      const express = require('express');
      const supertest = require('supertest');
      settings.tokenTransferRateLimiting = {windowMs: 60000, max: 2};
      const app = express();
      tokenTransfer.expressCreateServer('expressCreateServer', {app});
      const local = supertest(app);
      // A request without an author cookie is a cheap 400 that still counts.
      await local.post('/tokenTransfer').send({}).expect(400);
      await local.post('/tokenTransfer').send({}).expect(400);
      const res = await local.post('/tokenTransfer').send({}).timeout(3000);
      assert.equal(res.status, 429);
    });
  });
});
