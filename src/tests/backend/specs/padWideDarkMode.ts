'use strict';

import {strict as assert} from 'assert';
import settings from '../../../node/utils/Settings';

const common = require('../common');
const padManager = require('../../../node/db/PadManager');
const {Pad} = require('../../../node/db/Pad');

// Pad-wide dark mode is stored as view.darkMode. It is boolean-only, and a pad
// that never had it set must not grow the key, so it keeps the old behaviour
// (each viewer's own OS preference decides).
describe(__filename, function () {
  describe('normalizePadSettings view.darkMode', function () {
    it('leaves darkMode out when it was never set', function () {
      const ps = Pad.normalizePadSettings({});
      assert.equal('darkMode' in ps.view, false);
    });

    it('keeps true and false', function () {
      assert.equal(Pad.normalizePadSettings({view: {darkMode: true}}).view.darkMode, true);
      assert.equal(Pad.normalizePadSettings({view: {darkMode: false}}).view.darkMode, false);
    });

    it('drops anything that is not a boolean', function () {
      for (const bogus of ['true', 'false', 1, 0, {}, [], null]) {
        const ps = Pad.normalizePadSettings({view: {darkMode: bogus}});
        assert.equal('darkMode' in ps.view, false, `input ${JSON.stringify(bogus)}`);
      }
    });

    it('does not change the other view options', function () {
      const ps = Pad.normalizePadSettings({view: {darkMode: true, rtlIsTrue: true}});
      assert.equal(ps.view.rtlIsTrue, true);
      assert.equal(ps.view.showLineNumbers, settings.padOptions.showLineNumbers !== false);
    });
  });

  describe('Pad.setPadSettings view.darkMode', function () {
    it('stores a boolean and lets a later boolean replace it', function () {
      const pad = new Pad('padWideDarkModeUnit');
      pad.setPadSettings({view: {darkMode: true}});
      assert.equal(pad.getPadSettings().view.darkMode, true);
      pad.setPadSettings({view: {darkMode: false}});
      assert.equal(pad.getPadSettings().view.darkMode, false);
    });

    it('ignores a non-boolean instead of wiping the stored value', function () {
      const pad = new Pad('padWideDarkModeUnit2');
      pad.setPadSettings({view: {darkMode: true}});
      pad.setPadSettings({view: {darkMode: 'no'}});
      assert.equal(pad.getPadSettings().view.darkMode, true);
    });

    it('keeps darkMode when other options change', function () {
      const pad = new Pad('padWideDarkModeUnit3');
      pad.setPadSettings({view: {darkMode: true}});
      pad.setPadSettings({enforceSettings: true, view: {showLineNumbers: false}});
      const ps = pad.getPadSettings();
      assert.equal(ps.view.darkMode, true);
      assert.equal(ps.enforceSettings, true);
    });
  });

  describe('padoptions message', function () {
    let agent: any;
    let padId: string;
    let socket: any;
    let backupEnable: boolean;

    before(async function () {
      agent = await common.init();
      backupEnable = settings.enablePadWideSettings;
      settings.enablePadWideSettings = true;
    });

    after(function () {
      settings.enablePadWideSettings = backupEnable;
    });

    beforeEach(async function () {
      padId = `padWideDark_${common.randomString()}`;
      const res = await agent.get(`/p/${padId}`).expect(200);
      socket = await common.connect(res);
      const {type} = await common.handshake(socket, padId);
      assert.equal(type, 'CLIENT_VARS');
    });

    afterEach(async function () {
      if (socket) socket.close();
      socket = null;
      if (await padManager.doesPadExist(padId)) await (await padManager.getPad(padId)).remove();
    });

    const sendPadOptions = async (options: any) => {
      const broadcast = common.waitForSocketEvent(socket, 'message', 5000);
      socket.emit('message', {
        type: 'COLLABROOM',
        component: 'pad',
        data: {
          type: 'CLIENT_MESSAGE',
          payload: {type: 'padoptions', options, changedBy: 'test'},
        },
      });
      return await broadcast;
    };

    it('stores and broadcasts a boolean darkMode from the creator', async function () {
      const msg: any = await sendPadOptions({view: {darkMode: true}});
      assert.equal(msg.data.payload.options.view.darkMode, true);
      const pad = await padManager.getPad(padId);
      assert.equal(pad.getPadSettings().view.darkMode, true);
    });

    it('rejects a non-boolean darkMode: not stored, not broadcast', async function () {
      await sendPadOptions({view: {darkMode: true}});
      const msg: any = await sendPadOptions({view: {darkMode: 'false', showLineNumbers: false}});
      assert.equal('darkMode' in msg.data.payload.options.view, false);
      const pad = await padManager.getPad(padId);
      const ps = pad.getPadSettings();
      assert.equal(ps.view.darkMode, true);
      // The valid option in the same message still applies.
      assert.equal(ps.view.showLineNumbers, false);
    });

    it('sends darkMode to a new visitor in clientVars', async function () {
      await sendPadOptions({view: {darkMode: true}, enforceSettings: true});
      const res = await agent.get(`/p/${padId}`).expect(200);
      const socket2 = await common.connect(res);
      try {
        const {type, data} = await common.handshake(socket2, padId);
        assert.equal(type, 'CLIENT_VARS');
        assert.equal(data.initialOptions.view.darkMode, true);
        assert.equal(data.initialOptions.enforceSettings, true);
      } finally {
        socket2.close();
      }
    });
  });
});
