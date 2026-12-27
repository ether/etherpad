'use strict';

const assert = require('assert').strict;
const common = require('../common');
const exportEtherpad = require('../../../node/utils/ExportEtherpad');
const importEtherpad = require('../../../node/utils/ImportEtherpad');
const padManager = require('../../../node/db/PadManager');
const plugins = require('../../../static/js/pluginfw/plugin_defs');
import readOnlyManager from '../../../node/db/ReadOnlyManager';

describe(__filename, function () {
  let padId:string;

  beforeEach(async function () {
    padId = common.randomString();
    assert(!await padManager.doesPadExist(padId));
  });

  describe('exportEtherpadAdditionalContent', function () {
    let hookBackup: ()=>void;

    before(async function () {
      hookBackup = plugins.hooks.exportEtherpadAdditionalContent || [];
      plugins.hooks.exportEtherpadAdditionalContent = [{hook_fn: () => ['custom']}];
    });

    after(async function () {
      plugins.hooks.exportEtherpadAdditionalContent = hookBackup;
    });

    it('exports custom records', async function () {
      const pad = await padManager.getPad(padId);
      await pad.db.set(`custom:${padId}`, 'a');
      await pad.db.set(`custom:${padId}:`, 'b');
      await pad.db.set(`custom:${padId}:foo`, 'c');
      const data = await exportEtherpad.getPadRaw(pad.id, null);
      assert.equal(data[`custom:${padId}`], 'a');
      assert.equal(data[`custom:${padId}:`], 'b');
      assert.equal(data[`custom:${padId}:foo`], 'c');
    });

    it('export from read-only pad uses read-only ID', async function () {
      const pad = await padManager.getPad(padId);
      const readOnlyId = await readOnlyManager.getReadOnlyId(padId);
      await pad.db.set(`custom:${padId}`, 'a');
      await pad.db.set(`custom:${padId}:`, 'b');
      await pad.db.set(`custom:${padId}:foo`, 'c');
      const data = await exportEtherpad.getPadRaw(padId, readOnlyId);
      assert.equal(data[`custom:${readOnlyId}`], 'a');
      assert.equal(data[`custom:${readOnlyId}:`], 'b');
      assert.equal(data[`custom:${readOnlyId}:foo`], 'c');
      assert(!(`custom:${padId}` in data));
      assert(!(`custom:${padId}:` in data));
      assert(!(`custom:${padId}:foo` in data));
    });

    it('does not export records from pad with similar ID', async function () {
      const pad = await padManager.getPad(padId);
      await pad.db.set(`custom:${padId}x`, 'a');
      await pad.db.set(`custom:${padId}x:`, 'b');
      await pad.db.set(`custom:${padId}x:foo`, 'c');
      const data = await exportEtherpad.getPadRaw(pad.id, null);
      assert(!(`custom:${padId}x` in data));
      assert(!(`custom:${padId}x:` in data));
      assert(!(`custom:${padId}x:foo` in data));
    });
  });

  // Regression test for https://github.com/ether/etherpad/issues/5071.
  // `/p/:pad/:rev/export/etherpad` and getPadRaw() historically ignored the
  // rev parameter and always exported the full history, surprising users
  // who wanted to back up or inspect an earlier snapshot.
  describe('revNum bounding (issue #5071)', function () {
    const addRevs = async (pad: any, n: number) => {
      // Each call to .appendRevision bumps head by one, producing a
      // distinct revision we can count in the exported payload.
      for (let i = 0; i < n; i++) {
        await pad.appendText(`line ${i}\n`);
      }
    };

    it('defaults to full history when revNum is omitted', async function () {
      const pad = await padManager.getPad(padId);
      await addRevs(pad, 3);
      const data = await exportEtherpad.getPadRaw(padId, null);
      // revs 0 (pad-create) through pad.head inclusive.
      const revKeys =
          Object.keys(data).filter((k) => k.startsWith(`pad:${padId}:revs:`));
      assert.equal(revKeys.length, pad.head + 1);
      assert.equal(data[`pad:${padId}`].head, pad.head);
    });

    it('limits exported revisions to 0..revNum when supplied', async function () {
      const pad = await padManager.getPad(padId);
      await addRevs(pad, 5);
      const bound = 2;
      const data = await exportEtherpad.getPadRaw(padId, null, bound);
      const revKeys =
          Object.keys(data).filter((k) => k.startsWith(`pad:${padId}:revs:`));
      assert.equal(revKeys.length, bound + 1,
          `expected ${bound + 1} revisions, got ${revKeys.length}`);
      assert(!(`pad:${padId}:revs:${bound + 1}` in data),
          'rev after bound must not be exported');
      // The serialized pad must also reflect the bounded head so that
      // re-importing reconstructs the pad at the requested rev.
      assert.equal(data[`pad:${padId}`].head, bound);
    });

    it('limits exported saved revisions to revNum so the file can be imported', async function () {
      const pad = await padManager.getPad(padId);
      await addRevs(pad, 4);
      for (const rev of [1, 2, 3]) await pad.addSavedRevision(rev, 'a.saver');
      const data = await exportEtherpad.getPadRaw(padId, null, 2);
      const importPadId = common.randomString();
      await importEtherpad.setPadRaw(importPadId, JSON.stringify(data));
      const importedPad = await padManager.getPad(importPadId);
      assert.equal(importedPad.head, 2);
      assert.deepEqual(importedPad.getSavedRevisionsList(), [1, 2]);
      // The exported pad itself keeps all of them.
      assert.deepEqual(pad.getSavedRevisionsList(), [1, 2, 3]);
    });

    it('limits exported chat to messages posted by revNum', async function () {
      const pad = await padManager.getPad(padId);
      await addRevs(pad, 3);
      const bound = pad.head;
      const boundTime = await pad.getRevisionDate(bound);
      await pad.appendChatMessage('before', 'a.before', boundTime - 1);
      await pad.appendChatMessage('at', 'a.at', boundTime);
      await pad.appendChatMessage('after', 'a.after', boundTime + 1);
      await addRevs(pad, 2);
      const data = await exportEtherpad.getPadRaw(padId, null, bound);
      const chatKeys =
          Object.keys(data).filter((k) => k.startsWith(`pad:${padId}:chat:`)).sort();
      assert.deepEqual(chatKeys, [`pad:${padId}:chat:0`, `pad:${padId}:chat:1`]);
      assert.equal(data[`pad:${padId}`].chatHead, 1);
      // An unbounded export still carries the whole chat history.
      const full = await exportEtherpad.getPadRaw(padId, null);
      assert(`pad:${padId}:chat:2` in full);
    });

    it('drops chat posted after the last edit when revNum is the head', async function () {
      const pad = await padManager.getPad(padId);
      await addRevs(pad, 2);
      const headTime = await pad.getRevisionDate(pad.head);
      await pad.appendChatMessage('at', 'a.at', headTime);
      await pad.appendChatMessage('later', 'a.later', headTime + 1);
      const data = await exportEtherpad.getPadRaw(padId, null, pad.head);
      assert(`pad:${padId}:chat:0` in data);
      assert(!(`pad:${padId}:chat:1` in data));
      assert.equal(data[`pad:${padId}`].chatHead, 0);
    });

    it('keeps in-window chat that follows an out-of-order later timestamp', async function () {
      const pad = await padManager.getPad(padId);
      await addRevs(pad, 2);
      const headTime = await pad.getRevisionDate(pad.head);
      await pad.appendChatMessage('future', 'a.future', headTime + 1000);
      await pad.appendChatMessage('past', 'a.past', headTime - 1000);
      const data = await exportEtherpad.getPadRaw(padId, null, pad.head);
      assert.equal(data[`pad:${padId}:chat:0`].text, 'past');
      assert(!(`pad:${padId}:chat:1` in data));
      assert.equal(data[`pad:${padId}`].chatHead, 0);
    });

    // A pad record written by hand (or left half-cleaned) can carry a
    // savedRevisions value that is not an array, or one with null holes. The
    // rev-bound export must not blow up on it: GET .../export/etherpad used to
    // answer 200 and now would 500 if the filter dereferenced those entries.
    it('does not throw when stored savedRevisions is corrupt', async function () {
      const pad = await padManager.getPad(padId);
      await addRevs(pad, 3);
      const cases: Array<[any, any[]]> = [
        [null, []],
        [[null, {revNum: 1}], [{revNum: 1}]],
        ['nope', []],
      ];
      for (const [broken, expected] of cases) {
        // Write the corrupt value straight into storage and drop the cached
        // Pad instance so getPad() re-reads (and thus re-loads) the record.
        await pad.db.set(`pad:${padId}`, {...pad.toJSON(), savedRevisions: broken});
        padManager.unloadPad(padId);
        const data = await exportEtherpad.getPadRaw(padId, null, 2);
        assert.equal(data[`pad:${padId}`].head, 2);
        // The usable entries survive; the corrupt ones are skipped rather than
        // taking the whole export down.
        assert.deepEqual(data[`pad:${padId}`].savedRevisions, expected);
      }
    });

    it('treats a revNum above head as equivalent to full history', async function () {
      const pad = await padManager.getPad(padId);
      await addRevs(pad, 3);
      const data = await exportEtherpad.getPadRaw(padId, null, pad.head + 100);
      assert.equal(data[`pad:${padId}`].head, pad.head);
    });
  });
});
