'use strict';

// Regression coverage for the changeset `copyPadWithoutHistory()` writes.
//
// It packed `assem.getLengthChange()` (a delta) into pack()'s `newLen`
// parameter (a total), so the resulting changeset's header disagreed with
// its own ops. Two consequences:
//
//   1. The copy came out one newline longer than the source, and grew again
//      on every subsequent copy.
//   2. The copy's revision 1 failed checkRep(), so the copied pad failed
//      pad.check() forever after -- which is exactly what `deleteRevisions`
//      (cleanup.keepRevisions / compactPad with a keep count) runs first.
//
// Because compactPad's "collapse everything" mode goes through this
// function twice, the feature meant to reclaim space left pads that could
// never be cleaned up again. Found while investigating #8134.

const assert = require('assert').strict;
const common = require('../common');
const padManager = require('../../../node/db/PadManager');
const db = require('../../../node/db/DB');
const api = require('../../../node/db/API');
const settings = require('../../../node/utils/Settings');
const Changeset = require('../../../static/js/Changeset');
const AttributeMap = require('../../../static/js/AttributeMap').default;
const authorManager = require('../../../node/db/AuthorManager');
const exportEtherpad = require('../../../node/utils/ExportEtherpad');
const importEtherpad = require('../../../node/utils/ImportEtherpad');

describe(__filename, function () {
  let cleanupEnabledBackup: boolean;

  before(async function () {
    await common.init();
    cleanupEnabledBackup = settings.cleanup.enabled;
    settings.cleanup.enabled = true;
  });

  after(function () { settings.cleanup.enabled = cleanupEnabledBackup; });

  const makeSourcePad = async (lines = 6) => {
    const padId = common.randomString();
    const pad = await padManager.getPad(padId);
    for (let i = 0; i < lines; i++) await pad.appendText(`line ${i}\n`);
    await pad.check();
    return pad;
  };

  describe('copyPadWithoutHistory()', function () {
    it('produces a copy whose text equals the source exactly', async function () {
      const src = await makeSourcePad();
      const srcText = src.atext.text;
      const dstId = common.randomString();
      await src.copyPadWithoutHistory(dstId, false);

      padManager.unloadPad(dstId);
      const dst = await padManager.getPad(dstId);
      assert.equal(dst.atext.text, srcText,
          'copy must not gain or lose characters');
    });

    it('writes a revision 1 that passes checkRep()', async function () {
      const src = await makeSourcePad();
      const dstId = common.randomString();
      await src.copyPadWithoutHistory(dstId, false);

      const rev1 = await db.get(`pad:${dstId}:revs:1`);
      assert.ok(rev1 != null, 'revision 1 should exist');
      Changeset.checkRep(rev1.changeset); // throws if malformed

      const unpacked = Changeset.unpack(rev1.changeset);
      assert.equal(unpacked.newLen, src.atext.text.length,
          'changeset header must claim the real resulting length');
    });

    it('leaves the copy passing pad.check()', async function () {
      const src = await makeSourcePad();
      const dstId = common.randomString();
      await src.copyPadWithoutHistory(dstId, false);

      padManager.unloadPad(dstId);
      await (await padManager.getPad(dstId)).check();
    });

    it('does not drift when copied repeatedly', async function () {
      // The old bug compounded: each copy added another newline.
      const src = await makeSourcePad();
      const expected = src.atext.text;

      let currentId = src.id;
      for (let i = 0; i < 3; i++) {
        const nextId = common.randomString();
        await (await padManager.getPad(currentId)).copyPadWithoutHistory(nextId, false);
        padManager.unloadPad(nextId);
        currentId = nextId;
      }
      const final = await padManager.getPad(currentId);
      assert.equal(final.atext.text, expected,
          'text must be stable across repeated copies');
      await final.check();
    });

    it('preserves author attribution on the copied text', async function () {
      const src = await makeSourcePad();
      const authors = src.getAllAuthors();
      const dstId = common.randomString();
      await src.copyPadWithoutHistory(dstId, false);

      padManager.unloadPad(dstId);
      const dst = await padManager.getPad(dstId);
      assert.deepEqual(dst.getAllAuthors().sort(), authors.sort());
    });
  });

  // The copy is created with a revision 0 of its own, which refers to its
  // author by number in the copy's attribute pool. That pool used to be
  // replaced with the source's, where the same number is another attribute and
  // the author may not exist at all. The pads above don't show it: their text
  // is from the system author, which is also the default author of the copy.
  describe('copyPadWithoutHistory() of a pad written by named authors', function () {
    let alice: string;
    let bob: string;

    before(async function () {
      alice = (await authorManager.createAuthor('Alice')).authorID;
      bob = (await authorManager.createAuthor('Bob')).authorID;
    });

    const copyOf = async (srcId: string, authorId?: string) => {
      const dstId = common.randomString();
      await api.copyPadWithoutHistory(srcId, dstId, false, authorId);
      padManager.unloadPad(dstId);
      return await padManager.getPad(dstId);
    };

    const makeAuthoredPad = async () => {
      const padId = common.randomString();
      await api.createPad(padId, 'written by alice', alice);
      return padId;
    };

    it('leaves the copy passing pad.check()', async function () {
      const dst = await copyOf(await makeAuthoredPad());
      await dst.check();
      assert.equal(dst.atext.text, 'written by alice\n');
    });

    it('leaves the copy passing pad.check() when another author makes it', async function () {
      const dst = await copyOf(await makeAuthoredPad(), bob);
      await dst.check();
      assert.equal(await dst.getRevisionAuthor(0), bob);
    });

    it('records the author of revision 0 in its changeset', async function () {
      const dst = await copyOf(await makeAuthoredPad(), bob);
      const [op] = Changeset.deserializeOps(
          Changeset.unpack(await dst.getRevisionChangeset(0)).ops);
      assert.equal(op.attribs, `*${dst.pool.putAttrib(['author', bob], true).toString(36)}`);
    });

    it('writes a copy whose .etherpad export can be imported', async function () {
      const dst = await copyOf(await makeAuthoredPad());
      const exported = await exportEtherpad.getPadRaw(dst.id, null);
      const importedId = common.randomString();
      await importEtherpad.setPadRaw(importedId, JSON.stringify(exported));
      assert.equal((await padManager.getPad(importedId)).atext.text, 'written by alice\n');
    });

    it('keeps formatting and who wrote what', async function () {
      const padId = common.randomString();
      await api.createPad(padId);
      await api.setHTML(padId,
          '<html><body>plain <b>bold</b><ul><li>item</li></ul></body></html>', alice);
      await api.appendText(padId, 'and bob', bob);
      const dst = await copyOf(padId);
      await dst.check();
      const src = await padManager.getPad(padId);
      assert.equal((await api.getHTML(dst.id)).html, (await api.getHTML(padId)).html);
      const attribs = (pad: any) => [...Changeset.opsFromAText(pad.atext)].map((op: any) => [
        op.chars, [...AttributeMap.fromString(op.attribs, pad.pool)].sort()]);
      assert.deepEqual(attribs(dst), attribs(src));
    });

    it('still lists authors whose text is gone', async function () {
      const padId = await makeAuthoredPad();
      await api.setText(padId, 'replaced by bob\n', bob);
      const dst = await copyOf(padId);
      assert(dst.getAllAuthors().includes(alice));
      assert(dst.getAllAuthors().includes(bob));
    });
  });

  describe('compactPad() full collapse', function () {
    it('preserves the text and leaves the pad checkable', async function () {
      const src = await makeSourcePad();
      const padId = src.id;
      const before = src.atext.text;
      padManager.unloadPad(padId);

      assert.deepStrictEqual(await api.compactPad(padId), {ok: true, mode: 'all'});

      padManager.unloadPad(padId);
      const after = await padManager.getPad(padId);
      assert.equal(after.atext.text, before, 'compaction must not alter the text');
      await after.check();
    });

    it('leaves a pad that can still be cleaned up by keep-count', async function () {
      // deleteRevisions() calls pad.check() first, so a pad corrupted by
      // full compaction could never be compacted again.
      const src = await makeSourcePad(10);
      const padId = src.id;
      padManager.unloadPad(padId);

      await api.compactPad(padId);
      padManager.unloadPad(padId);

      const pad = await padManager.getPad(padId);
      await pad.check();
    });
  });
});
