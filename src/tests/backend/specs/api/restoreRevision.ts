'use strict';

import {PadType} from "../../../../node/types/PadType";
import {Builder} from "../../../../static/js/Builder";

const assert = require('assert').strict;
const authorManager = require('../../../../node/db/AuthorManager');
const common = require('../../common');
const padManager = require('../../../../node/db/PadManager');

describe(__filename, function () {
  let agent:any;
  let authorId: string;
  let otherAuthorId: string;
  let padId: string;
  let pad: PadType;

  const requestRestoreRevision = async (
    v: string,
    params: Record<string, string | number>,
  ) => {
    const p = new URLSearchParams(
      Object.entries(params).map(([k, val]) => [k, String(val)])
    );
    return await agent.get(`/api/${v}/restoreRevision?${p}`)
        .set("Authorization", (await common.generateJWTToken()))
        .expect(200)
        .expect('Content-Type', /json/);
  };

  const restoreRevision = async (v:string, padId: string, rev: number, authorId:string|null = null) => {
    const res = await requestRestoreRevision(v, {
      padID: padId,
      rev,
      ...(authorId == null ? {} : {authorId}),
    });
    assert.equal(res.body.code, 0);
  };

  const assertRestoredTo = async (targetPad: PadType, targetRev: number, v = '1.3.0') => {
    const oldHead = targetPad.head;
    const wantAText = await targetPad.getInternalRevisionAText(targetRev);
    await restoreRevision(v, targetPad.id, targetRev);
    assert.equal(targetPad.head, oldHead + 1);
    assert.deepEqual(await targetPad.getInternalRevisionAText(targetPad.head), wantAText);
    await targetPad.check();
  };

  before(async function () {
    agent = await common.init();
    authorId = await authorManager.getAuthor4Token('test-restoreRevision');
    otherAuthorId = await authorManager.getAuthor4Token('test-restoreRevision-other');
    assert(authorId);
    assert(otherAuthorId);
  });

  beforeEach(async function () {
    padId = common.randomString();
    if (await padManager.doesPadExist(padId)) await padManager.removePad(padId);
    pad = await padManager.getPad(padId);
    await pad.appendText('\nfoo');
    await pad.appendText('\nbar');
    assert.equal(pad.head, 2);
  });

  afterEach(async function () {
    if (await padManager.doesPadExist(padId)) await padManager.removePad(padId);
  });

  describe('v1.2.11', function () {
    it('content matches', async function () {
      const oldHead = pad.head;
      const wantAText = await pad.getInternalRevisionAText(pad.head - 1);
      assert(wantAText.text.endsWith('\nfoo\n'));
      await restoreRevision('1.2.11', padId, pad.head - 1);
      assert.equal(pad.head, oldHead + 1);
      assert.deepEqual(await pad.getInternalRevisionAText(pad.head), wantAText);
      await pad.check();
    });

    it('authorId ignored', async function () {
      const oldHead = pad.head;
      await restoreRevision('1.2.11', padId, pad.head - 1, authorId);
      assert.equal(pad.head, oldHead + 1);
      assert.equal(await pad.getRevisionAuthor(pad.head), '');
    });
  });

  describe('v1.3.0', function () {
    it('change is attributed to given authorId', async function () {
      const oldHead = pad.head;
      await restoreRevision('1.3.0', padId, pad.head - 1, authorId);
      assert.equal(pad.head, oldHead + 1);
      assert.equal(await pad.getRevisionAuthor(pad.head), authorId);
    });

    it('authorId can be omitted', async function () {
      const oldHead = pad.head;
      await restoreRevision('1.3.0', padId, pad.head - 1);
      assert.equal(pad.head, oldHead + 1);
      assert.equal(await pad.getRevisionAuthor(pad.head), '');
    });
  });

  describe('edge cases', function () {
    it('restores to an empty rev 0 ("\\n") after appendText', async function () {
      await padManager.removePad(padId);
      pad = await padManager.getPad(padId, '');
      assert.equal(pad.text(), '\n');
      await pad.appendText('hello\nworld');
      await assertRestoredTo(pad, 0);
    });

    it('restores final newline attributes to an empty rev 0 after setText', async function () {
      await padManager.removePad(padId);
      pad = await padManager.getPad(padId, '');
      await pad.setText('x', authorId);
      await assertRestoredTo(pad, 0);
    });

    it('restores an earlier multi-line revision when current text is "\\n"', async function () {
      await pad.setText('line1\nline2\nline3');
      const targetRev = pad.head;
      await pad.setText('');
      assert.equal(pad.text(), '\n');
      await assertRestoredTo(pad, targetRev);
    });

    it('restores one-line current text to a one-line old revision', async function () {
      await pad.setText('first line');
      const targetRev = pad.head;
      await pad.setText('second line');
      await assertRestoredTo(pad, targetRev);
    });

    it('handles trailing blank lines in both current and target revisions', async function () {
      await pad.setText('old\n\n\n');
      const targetRev = pad.head;
      await pad.setText('new\n\n\n\n');
      await assertRestoredTo(pad, targetRev);
    });

    it('restores rev equal to head without error', async function () {
      const wantAText = await pad.getInternalRevisionAText(pad.head);
      await restoreRevision('1.3.0', padId, pad.head);
      assert.deepEqual(await pad.getInternalRevisionAText(pad.head), wantAText);
      await pad.check();
    });

    it('preserves bold, list, and second-author attributes on the final line', async function () {
      await padManager.removePad(padId);
      pad = await padManager.getPad(padId, '');
      await pad.setText('intro\n', authorId);

      // Append a bullet list line on the final line with bold text and a second author.
      const before = pad.text();
      const cs = new Builder(before.length)
          .keepText(before.slice(0, -1))
          .insert('*', [
            ['author', authorId],
            ['insertorder', 'first'],
            ['list', 'bullet1'],
            ['lmkr', '1'],
            ['start', '1'],
          ], pad.pool)
          .insert('bold item', [
            ['author', authorId],
            ['bold', 'true'],
          ], pad.pool)
          .insert(' by other', [
            ['author', otherAuthorId],
          ], pad.pool)
          .toString();
      await pad.appendRevision(cs, otherAuthorId);
      const targetRev = pad.head;

      await pad.appendText('\nlater edit', authorId);
      await assertRestoredTo(pad, targetRev);
    });

    it('returns code 1 and leaves pad.head unchanged on invalid rev', async function () {
      const oldHead = pad.head;
      const badParams: Array<Record<string, string | number>> = [
        {padID: padId, rev: oldHead + 1},
        {padID: padId, rev: -1},
        {padID: padId, rev: 'abc'},
        {padID: padId},
      ];
      for (const params of badParams) {
        const res = await requestRestoreRevision('1.3.0', params);
        assert.equal(res.body.code, 1);
        assert.equal(pad.head, oldHead);
      }
      await pad.check();
    });
  });
});
