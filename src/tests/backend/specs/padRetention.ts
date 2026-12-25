'use strict';

import {strict as assert} from 'assert';
import log4js from 'log4js';
import sinon from 'sinon';

const common = require('../common');
const db = require('../../../node/db/DB');
const groupManager = require('../../../node/db/GroupManager');
const padManager = require('../../../node/db/PadManager');
import readOnlyManager from '../../../node/db/ReadOnlyManager';
const settings = require('../../../node/utils/Settings');
const padRetention = require('../../../node/utils/PadRetention');

const DAY_MS = 24 * 60 * 60 * 1000;

// Coverage for settings.padRetention: deleting pads nobody has edited for
// deleteAfterDays, via the sweep and when a client opens the pad.
describe(__filename, function () {
  let agent: any;
  let backup: any;

  const cfgFor = (overrides: any = {}) => padRetention.parseConfig({
    enabled: true,
    dryRun: false,
    deleteAfterDays: 30,
    warnBeforeDays: 7,
    sweepIntervalHours: 1,
    excludeGroupPads: true,
    excludePattern: null,
    ...overrides,
  });

  // Makes a pad look like its last edit was `daysAgo` days ago by rewriting
  // the head revision's timestamp, which is what retention reads.
  const makePad = async (daysAgo: number, padId = `retention_${common.randomString()}`) => {
    const pad = await padManager.getPad(padId, 'some text\n');
    await pad.appendText('an edit\n');
    await db.setSub(`pad:${padId}:revs:${pad.getHeadRevisionNumber()}`, ['meta', 'timestamp'],
        Date.now() - daysAgo * DAY_MS);
    return padId;
  };

  before(async function () {
    agent = await common.init();
    backup = settings.padRetention;
  });

  afterEach(function () {
    padRetention.stop();
    settings.padRetention = backup;
  });

  describe('parseConfig()', function () {
    it('is null when the feature is off', function () {
      assert.equal(padRetention.parseConfig({enabled: false, deleteAfterDays: 30}), null);
      assert.equal(padRetention.parseConfig(undefined), null);
    });

    it('defaults to dry run', function () {
      const cfg = padRetention.parseConfig({enabled: true, deleteAfterDays: 30});
      assert.equal(cfg.dryRun, true);
      assert.equal(cfg.excludeGroupPads, true);
    });

    for (const [name, bad] of [
      ['deleteAfterDays = 0', {deleteAfterDays: 0}],
      ['negative deleteAfterDays', {deleteAfterDays: -5}],
      ['string deleteAfterDays', {deleteAfterDays: '30'}],
      ['negative warnBeforeDays', {warnBeforeDays: -1}],
      ['sweepIntervalHours = 0', {sweepIntervalHours: 0}],
      ['an invalid regex', {excludePattern: '(unclosed'}],
    ] as [string, any][]) {
      it(`rejects ${name}`, function () {
        assert.throws(() => cfgFor(bad), /padRetention\./);
      });
    }

    it('defaults expiredNoticeDays to 7', function () {
      assert.equal(padRetention.parseConfig({enabled: true, deleteAfterDays: 30}).expiredNoticeDays, 7);
    });

    for (const [name, bad] of [
      ['negative expiredNoticeDays', {expiredNoticeDays: -1}],
      ['string expiredNoticeDays', {expiredNoticeDays: '7'}],
    ] as [string, any][]) {
      it(`rejects ${name}`, function () {
        assert.throws(() => cfgFor(bad), /padRetention\.expiredNoticeDays/);
      });
    }

    it('start() logs an error and stays off when the config is invalid', async function () {
      const errorSpy = sinon.spy(log4js.getLogger('padRetention').constructor.prototype, 'error');
      try {
        settings.padRetention = {...backup, enabled: true, dryRun: false, deleteAfterDays: -1};
        padRetention.start();
        const messages = errorSpy.getCalls()
            .filter((c: any) => c.thisValue.category === 'padRetention')
            .map((c: any) => String(c.args[0]));
        assert(messages.some((m) => m.includes('deleteAfterDays')), JSON.stringify(messages));
      } finally {
        errorSpy.restore();
      }
      // Nothing is deleted on open either.
      const padId = await makePad(100);
      assert.equal(await padRetention.checkOnOpen(padId), null);
      assert(await padManager.doesPadExist(padId));
    });
  });

  describe('checkPad()', function () {
    it('expires a pad last edited before deleteAfterDays', async function () {
      const padId = await makePad(31);
      assert.equal((await padRetention.checkPad(padId, cfgFor())).action, 'expire');
    });

    it('keeps a pad edited recently', async function () {
      const padId = await makePad(2);
      const result = await padRetention.checkPad(padId, cfgFor());
      assert.equal(result.action, 'keep');
      assert(Math.abs(result.expiresAt - (Date.now() + 28 * DAY_MS)) < 60 * 1000);
    });

    it('counts a never-edited pad from when it was created', async function () {
      const padId = `retention_${common.randomString()}`;
      const pad = await padManager.getPad(padId);
      assert.equal(pad.getHeadRevisionNumber(), 0);
      assert.equal((await padRetention.checkPad(padId, cfgFor())).action, 'keep');
      await db.setSub(`pad:${padId}:revs:0`, ['meta', 'timestamp'], Date.now() - 31 * DAY_MS);
      assert.equal((await padRetention.checkPad(padId, cfgFor())).action, 'expire');
    });

    it('keeps a pad whose last edit is in the future (clock skew)', async function () {
      const padId = await makePad(-3);
      assert.equal((await padRetention.checkPad(padId, cfgFor())).action, 'keep');
    });

    it('skips group pads unless excludeGroupPads is false', async function () {
      const {groupID} = await groupManager.createGroup();
      const {padID: padId} = await groupManager.createGroupPad(groupID, 'retention');
      await makePad(100, padId);
      assert.deepEqual(await padRetention.checkPad(padId, cfgFor()),
          {action: 'skip', reason: 'group pad'});
      const cfg = cfgFor({excludeGroupPads: false});
      assert.equal((await padRetention.checkPad(padId, cfg)).action, 'expire');
      // Deleting it also removes it from the group.
      assert(await padRetention.expirePad(padId, cfg));
      assert.equal(await padManager.doesPadExist(padId), false);
      assert.deepEqual((await db.get(`group:${groupID}`)).pads, {});
    });

    it('skips pads matching excludePattern', async function () {
      const padId = await makePad(100, `retention_keepme_${common.randomString()}`);
      const cfg = cfgFor({excludePattern: '^retention_keepme_'});
      assert.deepEqual(await padRetention.checkPad(padId, cfg),
          {action: 'skip', reason: 'excludePattern'});
    });

    it('skips a pad that does not exist', async function () {
      assert.equal(
          (await padRetention.checkPad(`retention_${common.randomString()}`, cfgFor())).action,
          'skip');
    });
  });

  describe('sweep()', function () {
    it('deletes expired pads and keeps fresh ones', async function () {
      const oldPad = await makePad(31);
      const freshPad = await makePad(1);
      const roId = await readOnlyManager.getReadOnlyId(oldPad);
      const report = await padRetention.sweep(cfgFor());
      assert(report.deleted >= 1);
      assert.equal(await padManager.doesPadExist(oldPad), false);
      // Missing keys come back as null or undefined depending on the database.
      assert((await db.get(`pad:${oldPad}:revs:0`)) == null);
      assert((await db.get(`readonly2pad:${roId}`)) == null);
      assert(await padManager.doesPadExist(freshPad));
    });

    it('carries on past a pad whose revision record is broken', async function () {
      const broken = await makePad(31);
      const oldPad = await makePad(31);
      // Simulate a revision record the database can't read.
      const getSub = db.getSub;
      const stub = sinon.stub(db, 'getSub').callsFake(async (...args: any[]) => {
        if (String(args[0]).startsWith(`pad:${broken}:`)) throw new Error('corrupt revision');
        return await getSub(...args);
      });
      try {
        const report = await padRetention.sweep(cfgFor());
        assert(report.errors >= 1);
      } finally {
        stub.restore();
      }
      assert.equal(await padManager.doesPadExist(oldPad), false);
    });

    it('deletes nothing in dry run and logs each pad', async function () {
      const padId = await makePad(31);
      const infoSpy = sinon.spy(log4js.getLogger('padRetention').constructor.prototype, 'info');
      try {
        const report = await padRetention.sweep(cfgFor({dryRun: true}));
        assert(report.deleted >= 1);
        const messages = infoSpy.getCalls()
            .filter((c: any) => c.thisValue.category === 'padRetention')
            .map((c: any) => String(c.args[0]));
        assert(messages.some((m) => m.includes(`would delete pad ${padId}`)),
            JSON.stringify(messages));
      } finally {
        infoSpy.restore();
      }
      assert(await padManager.doesPadExist(padId));
    });

    it('stops between pads when cancelled', async function () {
      await makePad(31);
      const report = await padRetention.sweep(cfgFor({dryRun: true}), () => true);
      assert.equal(report.checked, 0);
    });
  });

  describe('deletion records', function () {
    const key = (padId: string) => `padRetentionDeleted:${padId}`;

    const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

    // Holds the record write of a deletion open, so a test can look at the
    // database while the deletion is still running. `isWriting()` turns true
    // once the write has started, `release()` lets it finish.
    const holdRecordWrite = () => {
      const realSet = db.set;
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {release = resolve;});
      let writing = false;
      const stub = sinon.stub(db, 'set').callsFake(async (...args: any[]) => {
        if (String(args[0]).startsWith('padRetentionDeleted:')) {
          writing = true;
          await gate;
        }
        return await realSet(...args);
      });
      return {stub, isWriting: () => writing, release};
    };

    // Waits until `predicate()` holds, so a test never races the code under test.
    const waitFor = async (predicate: () => boolean) => {
      for (let i = 0; i < 600 && !predicate(); i++) await sleep(5);
      assert(predicate());
    };

    // Same as the CLIENT_READY helper below, kept local so no existing test changes.
    const openPadClient = async (padId: string) => {
      const res = await agent.get(`/p/${padId}`).expect(200);
      const socket = await common.connect(res);
      try {
        const {type, data} = await common.handshake(socket, padId);
        assert.equal(type, 'CLIENT_VARS');
        return data;
      } finally {
        socket.close();
      }
    };

    it('a sweep deletion is noticed by every later visitor', async function () {
      settings.padRetention = {
        enabled: true, dryRun: false, deleteAfterDays: 30, warnBeforeDays: 7,
        expiredNoticeDays: 7, sweepIntervalHours: 1, excludeGroupPads: true, excludePattern: null,
      };
      padRetention.start();
      const padId = await makePad(31);
      // The periodic sweep leaves no pad behind, only the record.
      await padRetention.sweep(cfgFor());
      assert.equal(await padManager.doesPadExist(padId), false);
      const record = await db.get(key(padId));
      assert(Math.abs(record.deletedAt - Date.now()) < 60 * 1000, JSON.stringify(record));
      assert.equal(record.deleteAfterDays, 30);
      // Two successive opens: the first re-creates the pad, the second still
      // sees the record of the pad that was deleted.
      for (let i = 0; i < 2; i++) {
        const clientVars = await openPadClient(padId);
        assert.deepEqual(clientVars.padRetention, {state: 'expired', deleteAfterDays: 30});
      }
    });

    it('says nothing once the record is older than expiredNoticeDays', async function () {
      settings.padRetention = {
        enabled: true, dryRun: false, deleteAfterDays: 30, warnBeforeDays: 7,
        expiredNoticeDays: 7, sweepIntervalHours: 1, excludeGroupPads: true, excludePattern: null,
      };
      padRetention.start();
      const padId = await makePad(1);
      await db.set(key(padId), {deletedAt: Date.now() - 8 * DAY_MS, deleteAfterDays: 30});
      assert.equal((await openPadClient(padId)).padRetention, null);
    });

    it('says nothing at all when expiredNoticeDays is 0, and still deletes the pad', async function () {
      settings.padRetention = {
        enabled: true, dryRun: false, deleteAfterDays: 30, warnBeforeDays: 7,
        expiredNoticeDays: 0, sweepIntervalHours: 1, excludeGroupPads: true, excludePattern: null,
      };
      padRetention.start();
      const padId = await makePad(31);
      // Deleted on this very open, and 0 turns even that notice off.
      const clientVars = await openPadClient(padId);
      assert.equal(clientVars.padRetention, null);
      // The pad went away all the same: this visitor got a brand new one.
      assert.equal(clientVars.collab_client_vars.rev, 0);
      assert(!clientVars.collab_client_vars.initialAttributedText.text.includes('an edit'));
      assert((await db.get(key(padId))) == null);
      assert.equal((await openPadClient(padId)).padRetention, null);
    });

    it('writes no record in dry run, but a dry run sweep still prunes', async function () {
      const padId = await makePad(31);
      assert(await padRetention.expirePad(padId, cfgFor({dryRun: true})));
      assert((await db.get(key(padId))) == null);
      assert(await padManager.doesPadExist(padId));
      // The records are our own bookkeeping, not pads, so they go even in a
      // dry run. Nothing new is written.
      const stale = `retention_${common.randomString()}`;
      await db.set(key(stale), {deletedAt: Date.now() - 8 * DAY_MS, deleteAfterDays: 30});
      await padRetention.sweep(cfgFor({dryRun: true}));
      assert((await db.get(key(stale))) == null);
      assert((await db.get(key(padId))) == null);
    });

    it('a sweep removes old records and keeps fresh ones', async function () {
      const stale = `retention_${common.randomString()}`;
      const fresh = `retention_${common.randomString()}`;
      await db.set(key(stale), {deletedAt: Date.now() - 8 * DAY_MS, deleteAfterDays: 30});
      await db.set(key(fresh), {deletedAt: Date.now(), deleteAfterDays: 30});
      await padRetention.sweep(cfgFor());
      assert((await db.get(key(stale))) == null);
      assert((await db.get(key(fresh))) != null);
    });

    it('a sweep with expiredNoticeDays = 0 removes every record', async function () {
      const padId = `retention_${common.randomString()}`;
      await db.set(key(padId), {deletedAt: Date.now(), deleteAfterDays: 30});
      await padRetention.sweep(cfgFor({expiredNoticeDays: 0}));
      assert((await db.get(key(padId))) == null);
    });

    it('prefers the expiring notice over the deletion record', async function () {
      settings.padRetention = {
        enabled: true, dryRun: false, deleteAfterDays: 30, warnBeforeDays: 7,
        expiredNoticeDays: 7, sweepIntervalHours: 1, excludeGroupPads: true, excludePattern: null,
      };
      padRetention.start();
      // Re-created pad, already inside the warning window.
      const padId = await makePad(25);
      await db.set(key(padId), {deletedAt: Date.now(), deleteAfterDays: 30});
      const clientVars = await openPadClient(padId);
      assert.equal(clientVars.padRetention.state, 'expiring');
      assert(Math.abs(clientVars.padRetention.msRemaining - 5 * DAY_MS) < 60 * 1000,
          JSON.stringify(clientVars.padRetention));
    });

    it('gives skipped pads no notice', async function () {
      settings.padRetention = {
        enabled: true, dryRun: false, deleteAfterDays: 30, warnBeforeDays: 7,
        expiredNoticeDays: 7, sweepIntervalHours: 1, excludeGroupPads: true,
        excludePattern: '^retention_keepme_',
      };
      padRetention.start();
      const padId = await makePad(1, `retention_keepme_${common.randomString()}`);
      await db.set(key(padId), {deletedAt: Date.now(), deleteAfterDays: 30});
      assert.equal((await openPadClient(padId)).padRetention, null);
    });

    it('waits for a deletion already running before reading the record', async function () {
      settings.padRetention = {
        enabled: true, dryRun: false, deleteAfterDays: 30, warnBeforeDays: 7,
        expiredNoticeDays: 7, sweepIntervalHours: 1, excludeGroupPads: true, excludePattern: null,
      };
      padRetention.start();
      const padId = await makePad(31);
      const held = holdRecordWrite();
      try {
        const deleting = padRetention.expirePad(padId, cfgFor());
        // The pad is already gone, so checkPad() says 'missing', but the
        // record is not written yet.
        await waitFor(held.isWriting);
        assert.equal(await padManager.doesPadExist(padId), false);
        const opening = padRetention.checkOnOpen(padId);
        // Long enough for an open that doesn't wait to read the record and
        // give up.
        await sleep(200);
        held.release();
        assert(await deleting);
        assert.deepEqual(await opening, {state: 'expired', deleteAfterDays: 30});
      } finally {
        held.stub.restore();
      }
    });

    it('a prune keeps the record of a pad whose deletion is running', async function () {
      const padId = await makePad(31);
      const staleAt = Date.now() - 8 * DAY_MS;
      await db.set(key(padId), {deletedAt: staleAt, deleteAfterDays: 30});
      // Hold the deletion open before it touches the database, so the old
      // record is still there while it is in flight.
      const realGetPad = padManager.getPad;
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {release = resolve;});
      let loading = false;
      const getPadStub = sinon.stub(padManager, 'getPad').callsFake(async (...args: any[]) => {
        if (args[0] === padId) {
          loading = true;
          await gate;
        }
        return await realGetPad(...args);
      });
      // Keep the sweep away from this pad, so it reaches the prune while the
      // deletion is still running.
      const listStub = sinon.stub(padManager, 'listAllPads')
          .callsFake(async () => ({padIDs: [] as string[]}));
      try {
        const deleting = padRetention.expirePad(padId, cfgFor());
        await waitFor(() => loading);
        await padRetention.sweep(cfgFor());
        // The old record is left alone, and the running deletion writes a new
        // one over it.
        assert.equal((await db.get(key(padId))).deletedAt, staleAt);
        release();
        assert(await deleting);
        assert((await db.get(key(padId))).deletedAt > staleAt);
      } finally {
        listStub.restore();
        getPadStub.restore();
      }
    });

    it('does not start pruning when cancelled already', async function () {
      const padId = `retention_${common.randomString()}`;
      await db.set(key(padId), {deletedAt: Date.now() - 8 * DAY_MS, deleteAfterDays: 30});
      const pagedSpy = sinon.spy(db, 'findKeysPaged');
      try {
        const report = await padRetention.sweep(cfgFor(), () => true);
        assert.equal(report.checked, 0);
        assert.equal(pagedSpy.callCount, 0);
      } finally {
        pagedSpy.restore();
      }
      assert((await db.get(key(padId))) != null);
    });

    it('stops pruning when cancelled between the pads and the prune', async function () {
      const padId = await makePad(1);
      await db.set(key(padId), {deletedAt: Date.now() - 8 * DAY_MS, deleteAfterDays: 30});
      const listStub = sinon.stub(padManager, 'listAllPads')
          .callsFake(async () => ({padIDs: [padId] as string[]}));
      try {
        // The one pad is checked, then the prune is cancelled before it starts.
        let checks = 0;
        await padRetention.sweep(cfgFor(), () => ++checks >= 2);
        assert.equal(checks, 2);
      } finally {
        listStub.restore();
      }
      assert((await db.get(key(padId))) != null);
    });

    it('prunes every page of records', async function () {
      const staleIds: string[] = [];
      for (let i = 0; i < 600; i++) {
        const padId = `retention_${common.randomString()}`;
        staleIds.push(padId);
        await db.set(key(padId), {deletedAt: Date.now() - 8 * DAY_MS, deleteAfterDays: 30});
      }
      const fresh = `retention_${common.randomString()}`;
      await db.set(key(fresh), {deletedAt: Date.now(), deleteAfterDays: 30});
      await padRetention.sweep(cfgFor());
      for (const padId of staleIds) assert((await db.get(key(padId))) == null, padId);
      assert((await db.get(key(fresh))) != null);
    });

    it('an explicit deletion takes the record with it', async function () {
      const padId = await makePad(1);
      await db.set(key(padId), {deletedAt: Date.now(), deleteAfterDays: 30});
      // pad.remove() is what the deletePad API calls.
      await (await padManager.getPad(padId)).remove();
      assert.equal(await padManager.doesPadExist(padId), false);
      assert((await db.get(key(padId))) == null);
    });

    it('gives a private group pad no record, a public one does', async function () {
      const {groupID} = await groupManager.createGroup();
      const cfg = cfgFor({excludeGroupPads: false});
      const {padID: privatePadId} = await groupManager.createGroupPad(groupID, 'retention_private');
      await makePad(100, privatePadId);
      assert(await padRetention.expirePad(privatePadId, cfg));
      assert.equal(await padManager.doesPadExist(privatePadId), false);
      assert((await db.get(key(privatePadId))) == null);
      const {padID: publicPadId} = await groupManager.createGroupPad(groupID, 'retention_public');
      await makePad(100, publicPadId);
      await (await padManager.getPad(publicPadId)).setPublicStatus(true);
      assert(await padRetention.expirePad(publicPadId, cfg));
      assert.equal(await padManager.doesPadExist(publicPadId), false);
      assert((await db.get(key(publicPadId))) != null);
    });
  });

  describe('sweep timer', function () {
    it('waits the whole sweepIntervalHours when it is longer than a timer can hold', async function () {
      // 30 days is more than setTimeout() can hold (2^31-1 ms, about 24.8 days).
      settings.padRetention = {enabled: true, deleteAfterDays: 30, sweepIntervalHours: 30 * 24};
      // No pads and no records, so a sweep does no real database work while
      // the timers are fake.
      const listStub = sinon.stub(padManager, 'listAllPads')
          .callsFake(async () => ({padIDs: [] as string[]}));
      const pagedStub = sinon.stub(db, 'findKeysPaged').callsFake(async () => [] as string[]);
      const clock = sinon.useFakeTimers({now: Date.now(), toFake: ['setTimeout', 'clearTimeout']});
      try {
        padRetention.start();
        await clock.tickAsync(60 * 1000);
        assert.equal(listStub.callCount, 1, 'first sweep');
        // A delay too long for the timer would run the next sweep after 1 ms.
        await clock.tickAsync(10);
        assert.equal(listStub.callCount, 1, 'sweep started again right away');
        await clock.tickAsync(30 * DAY_MS - 10 - 1);
        assert.equal(listStub.callCount, 1, 'sweep started before the interval was up');
        await clock.tickAsync(1);
        assert.equal(listStub.callCount, 2, 'no sweep once the interval was up');
      } finally {
        padRetention.stop();
        clock.restore();
        pagedStub.restore();
        listStub.restore();
      }
    });
  });

  describe('CLIENT_READY', function () {
    const openPad = async (padId: string) => {
      const res = await agent.get(`/p/${padId}`).expect(200);
      const socket = await common.connect(res);
      try {
        const {type, data} = await common.handshake(socket, padId);
        assert.equal(type, 'CLIENT_VARS');
        return data;
      } finally {
        socket.close();
      }
    };

    const enable = (overrides: any = {}) => {
      settings.padRetention = {
        enabled: true, dryRun: false, deleteAfterDays: 30, warnBeforeDays: 7,
        sweepIntervalHours: 1, excludeGroupPads: true, excludePattern: null, ...overrides,
      };
      padRetention.start();
    };

    it('sends null when the feature is off', async function () {
      const padId = await makePad(100);
      const clientVars = await openPad(padId);
      assert.equal(clientVars.padRetention, null);
      assert(clientVars.collab_client_vars.initialAttributedText.text.includes('an edit'));
    });

    it('deletes an overdue pad and opens a new one in its place', async function () {
      enable();
      const padId = await makePad(31);
      const clientVars = await openPad(padId);
      assert.deepEqual(clientVars.padRetention, {state: 'expired', deleteAfterDays: 30});
      assert(!clientVars.collab_client_vars.initialAttributedText.text.includes('an edit'));
      assert.equal(clientVars.collab_client_vars.rev, 0);
    });

    it('warns when the pad is inside warnBeforeDays', async function () {
      enable();
      const padId = await makePad(25);
      const clientVars = await openPad(padId);
      assert.equal(clientVars.padRetention.state, 'expiring');
      const expected = 5 * DAY_MS;
      assert(Math.abs(clientVars.padRetention.msRemaining - expected) < 60 * 1000,
          `msRemaining=${clientVars.padRetention.msRemaining}`);
    });

    it('says nothing for a pad outside the warning window', async function () {
      enable();
      const padId = await makePad(1);
      assert.equal((await openPad(padId)).padRetention, null);
    });

    it('neither deletes nor warns in dry run', async function () {
      enable({dryRun: true});
      const padId = await makePad(31);
      const clientVars = await openPad(padId);
      assert.equal(clientVars.padRetention, null);
      assert(clientVars.collab_client_vars.initialAttributedText.text.includes('an edit'));
    });
  });
});
