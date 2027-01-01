'use strict';

// A pad's read-only ID is stored under two keys: pad2readonly:<padId> and
// readonly2pad:<readOnlyId>. Deleting a pad that never had one used to create
// it on the way and then remove only the second key. A new pad with the same
// name got the leftover read-only ID, which leads nowhere: the read-only link
// in the share dialog was dead for good, and so was getReadOnlyID's answer.

const assert = require('assert').strict;
const common = require('../common');
const api = require('../../../node/db/API');
const db = require('../../../node/db/DB');
const readOnlyManager = require('../../../node/db/ReadOnlyManager').default;

describe(__filename, function () {
  before(async function () { await common.init(); });

  const assertReadOnlyIdWorks = async (padId: string) => {
    const {readOnlyID} = await api.getReadOnlyID(padId);
    assert.deepEqual(await api.getPadID(readOnlyID), {padID: padId});
    return readOnlyID;
  };

  it('works for a pad created again after it was deleted', async function () {
    const padId = common.randomString();
    await api.createPad(padId, 'first');
    await api.deletePad(padId);
    await api.createPad(padId, 'second');
    await assertReadOnlyIdWorks(padId);
  });

  it('works for a pad created where another one was moved away', async function () {
    const padId = common.randomString();
    const movedId = common.randomString();
    await api.createPad(padId, 'first');
    await api.movePad(padId, movedId);
    await api.createPad(padId, 'second');
    await assertReadOnlyIdWorks(padId);
    await assertReadOnlyIdWorks(movedId);
  });

  it('works for a pad overwritten by a copy', async function () {
    const srcId = common.randomString();
    const dstId = common.randomString();
    await api.createPad(srcId, 'source');
    await api.createPad(dstId, 'destination');
    await api.copyPad(srcId, dstId, true);
    await assertReadOnlyIdWorks(dstId);
  });

  it('is not created by deleting the pad', async function () {
    const padId = common.randomString();
    await api.createPad(padId, 'never shared');
    await api.deletePad(padId);
    assert((await db.get(`pad2readonly:${padId}`)) == null);
  });

  it('stops working when the pad is deleted, and a new pad gets another one', async function () {
    const padId = common.randomString();
    await api.createPad(padId, 'first');
    const oldId = await assertReadOnlyIdWorks(padId);
    await api.deletePad(padId);
    await assert.rejects(api.getPadID(oldId), {message: 'padID does not exist'});
    await api.createPad(padId, 'second');
    assert.notEqual(await assertReadOnlyIdWorks(padId), oldId);
    await assert.rejects(api.getPadID(oldId), {message: 'padID does not exist'});
  });

  it('does not outlive the pad if somebody asks for it during the deletion', async function () {
    const padId = common.randomString();
    await readOnlyManager.getReadOnlyId(padId);
    const {remove} = db;
    let asked;
    db.remove = async (key: string) => {
      if (key === `pad2readonly:${padId}`) {
        // Give the other removal time to finish, if it doesn't wait for this one.
        await new Promise((resolve) => setTimeout(resolve, 50));
        asked = await readOnlyManager.getReadOnlyId(padId);
      }
      await remove(key);
    };
    try {
      await readOnlyManager.removeReadOnlyId(padId);
    } finally {
      db.remove = remove;
    }
    assert(asked != null);
    assert((await readOnlyManager.getPadId(asked)) == null);
  });

  it('is repaired if an earlier version left half of it behind', async function () {
    const padId = common.randomString();
    await api.createPad(padId, 'second');
    await db.set(`pad2readonly:${padId}`, `r.${common.randomString()}`);
    await assertReadOnlyIdWorks(padId);
  });
});
