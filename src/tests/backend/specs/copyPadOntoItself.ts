'use strict';

const assert = require('assert').strict;
const common = require('../common');
const api = require('../../../node/db/API');

describe(__filename, function () {
  before(async function () {
    await common.init();
  });

  for (const fn of ['copyPad', 'copyPadWithoutHistory', 'movePad']) {
    for (const force of [true, 'true', false]) {
      it(`${fn} onto the same pad with force=${JSON.stringify(force)} keeps the pad`,
          async function () {
            const padId = `${fn}OntoItself-${common.randomString()}`;
            await api.createPad(padId, 'keep me\n');
            await api.appendText(padId, 'and me');
            await api.appendChatMessage(padId, 'chat', '', undefined);
            await assert.rejects(api[fn](padId, padId, force), {
              name: 'apierror',
              message: 'destinationID is the same as sourceID',
            });
            assert.deepEqual(await api.getText(padId), {text: 'keep me\nand me\n'});
            assert.deepEqual(await api.getRevisionsCount(padId), {revisions: 1});
            assert.deepEqual(await api.getChatHead(padId), {chatHead: 0});
          });
    }
  }
});
