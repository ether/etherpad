'use strict';

// deleteAllRevisions() copies the pad to a scratch pad and back. The scratch
// pad's name must come from crypto randomness, must stay within the padId
// length limit for any valid pad name, and must keep group pads in their
// group.

const assert = require('assert').strict;
const common = require('../common');
const padManager = require('../../../node/db/PadManager');
const groupManager = require('../../../node/db/GroupManager');
const {Pad} = require('../../../node/db/Pad');
const {deleteAllRevisions} = require('../../../node/utils/Cleanup');

describe(__filename, function () {
  let scratchIds: string[];
  let realCopy: any;

  before(async function () { await common.init(); });

  beforeEach(function () {
    scratchIds = [];
    realCopy = Pad.prototype.copyPadWithoutHistory;
    Pad.prototype.copyPadWithoutHistory = async function (dst: string, ...rest: any[]) {
      // Record the copy into the scratch pad, not the copy back out of it.
      if (!scratchIds.includes(this.id)) scratchIds.push(dst);
      return await realCopy.call(this, dst, ...rest);
    };
  });

  afterEach(function () { Pad.prototype.copyPadWithoutHistory = realCopy; });

  const makePad = async (padId: string) => {
    assert(!await padManager.doesPadExist(padId));
    const pad = await padManager.getPad(padId);
    for (let i = 0; i < 3; i++) await pad.appendText(`line ${i}\n`);
    return pad;
  };

  it('does not use Math.random for the scratch pad name', async function () {
    const padId = common.randomString();
    await makePad(padId);
    const realRandom = Math.random;
    let calls = 0;
    Math.random = () => { calls++; return realRandom(); };
    try {
      await deleteAllRevisions(padId);
    } finally {
      Math.random = realRandom;
    }
    assert.equal(calls, 0);
    assert.equal(scratchIds.length, 1);
    assert.match(scratchIds[0], /^compact-[0-9a-f]{32}$/);
    assert(!await padManager.doesPadExist(scratchIds[0]));
  });

  it('uses a different scratch pad name each time', async function () {
    const padId = common.randomString();
    await makePad(padId);
    await deleteAllRevisions(padId);
    await deleteAllRevisions(padId);
    assert.equal(scratchIds.length, 2);
    assert.notEqual(scratchIds[0], scratchIds[1]);
  });

  it('works for a pad name at the 50-character limit', async function () {
    const padId = common.randomString().padEnd(50, 'x').slice(0, 50);
    assert(padManager.isValidPadId(padId));
    const before = await makePad(padId);
    const text = before.text();
    const head = before.getHeadRevisionNumber();
    await deleteAllRevisions(padId);
    const pad = await padManager.getPad(padId);
    assert(pad.getHeadRevisionNumber() < head);
    assert.equal(pad.text(), text);
  });

  it('keeps the scratch pad of a group pad in the same group', async function () {
    const {groupID} = await groupManager.createGroup();
    const padId = `${groupID}$${'p'.repeat(50)}`;
    assert(padManager.isValidPadId(padId));
    await makePad(padId);
    await deleteAllRevisions(padId);
    assert.equal(scratchIds.length, 1);
    assert(scratchIds[0].startsWith(`${groupID}$compact-`));
    assert(!await padManager.doesPadExist(scratchIds[0]));
    const {padIDs} = await groupManager.listPads(groupID);
    assert(padIDs.includes(padId));
    assert(!padIDs.includes(scratchIds[0]));
  });
});
