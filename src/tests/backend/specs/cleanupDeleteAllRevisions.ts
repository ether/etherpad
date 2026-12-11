'use strict';

// deleteAllRevisions() builds the collapsed history in a scratch pad and moves
// it into the original pad. The scratch pad's name must come from crypto
// randomness, must stay within the padId length limit for any valid pad name,
// and must keep group pads in their group. Everything outside the revision
// history (chat, settings, read-only ID, deletion token, creator) must survive.

const assert = require('assert').strict;
const common = require('../common');
const padManager = require('../../../node/db/PadManager');
const groupManager = require('../../../node/db/GroupManager');
const authorManager = require('../../../node/db/AuthorManager');
const readOnlyManager = require('../../../node/db/ReadOnlyManager').default;
const padDeletionManager = require('../../../node/db/PadDeletionManager');
const db = require('../../../node/db/DB');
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

  const makePad = async (padId: string, authorId = '') => {
    assert(!await padManager.doesPadExist(padId));
    const pad = await padManager.getPad(padId, null, authorId || undefined);
    for (let i = 0; i < 3; i++) await pad.appendText(`line ${i}\n`, authorId);
    return pad;
  };

  const checkStateSurvives = async (padId: string) => {
    const {authorID} = await authorManager.createAuthor('creator');
    const pad = await makePad(padId, authorID);
    await pad.appendChatMessage('chat one', authorID, Date.now());
    await pad.appendChatMessage('chat two', authorID, Date.now());
    pad.setPadSettings({showChat: false, lang: 'de'});
    await pad.saveToDatabase();
    await pad.setPublicStatus(true);
    const readOnlyId = await readOnlyManager.getReadOnlyId(padId);
    const token = await padDeletionManager.createDeletionTokenIfAbsent(padId);
    assert(token);
    const text = pad.text();
    const head = pad.getHeadRevisionNumber();
    padManager.unloadPad(padId);

    await deleteAllRevisions(padId);

    padManager.unloadPad(padId);
    const after = await padManager.getPad(padId);
    assert(after.getHeadRevisionNumber() < head);
    assert.equal(after.text(), text);
    await after.check();
    assert.equal(await after.getRevisionAuthor(0), authorID);
    assert.equal(after.chatHead, 1);
    assert.equal((await after.getChatMessage(0)).text, 'chat one');
    assert.equal((await after.getChatMessage(1)).text, 'chat two');
    assert.equal(after.getPadSettings().showChat, false);
    assert.equal(after.getPadSettings().lang, 'de');
    assert.equal(after.getPublicStatus(), true);
    assert.equal(await readOnlyManager.getReadOnlyId(padId), readOnlyId);
    assert.equal(await readOnlyManager.getPadId(readOnlyId), padId);
    assert(await padDeletionManager.isValidDeletionToken(padId, token));
    assert.equal(scratchIds.length, 1);
    assert(!await padManager.doesPadExist(scratchIds[0]));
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

  it('keeps chat, settings, read-only ID, deletion token and creator', async function () {
    await checkStateSurvives(common.randomString());
  });

  it('works for a pad name at the 50-character limit', async function () {
    const padId = common.randomString().padEnd(50, 'x').slice(0, 50);
    assert(padManager.isValidPadId(padId));
    await checkStateSurvives(padId);
  });

  it('keeps the scratch pad of a group pad in the same group', async function () {
    const {groupID} = await groupManager.createGroup();
    const padId = `${groupID}$${'p'.repeat(50)}`;
    assert(padManager.isValidPadId(padId));
    // What createGroupPad() records for the pad.
    await db.setSub(`group:${groupID}`, ['pads', padId], 1);
    await checkStateSurvives(padId);
    assert(scratchIds[0].startsWith(`${groupID}$compact-`));
    const {padIDs} = await groupManager.listPads(groupID);
    assert(padIDs.includes(padId));
    assert(!padIDs.includes(scratchIds[0]));
  });
});
