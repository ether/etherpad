'use strict';

const assert = require('assert').strict;
import settingsDefault, {exportedForTestingOnly, reloadSettings} from '../../../node/utils/Settings'
import {SettingsNode} from '../../../node/utils/SettingsTree'
import process from 'process';

describe(__filename, function () {
  describe('mergeOverrides', function () {
    it('ignores __proto__ keys', async function () {
      const polluting = JSON.parse('{"__proto__": {"polluted": "yes"}}');
      const target: any = {a: 1};
      const protoBefore = Object.getPrototypeOf(target);
      exportedForTestingOnly.mergeOverrides(target, polluting);
      assert.equal(({} as any).polluted, undefined);
      assert.equal(Object.prototype.hasOwnProperty.call(Object.prototype, 'polluted'), false);
      assert.equal(Object.getPrototypeOf(target), protoBefore);
      assert.deepEqual(target, {a: 1});
    });

    it('ignores constructor and prototype keys', async function () {
      const target: any = {a: 1};
      exportedForTestingOnly.mergeOverrides(target, {
        constructor: {prototype: {polluted: 'yes'}},
      });
      assert.equal(({} as any).polluted, undefined);
      assert.equal(Object.prototype.hasOwnProperty.call(Object.prototype, 'polluted'), false);
      assert.deepEqual(target, {a: 1});
    });

    it('still merges nested objects', async function () {
      const target: any = {ep_webrtc: {enabled: true, other: 2}};
      exportedForTestingOnly.mergeOverrides(target, {ep_webrtc: {enabled: false}});
      assert.deepEqual(target, {ep_webrtc: {enabled: false, other: 2}});
    });
  });

  describe('SettingsNode', function () {
    for (const name of ['EP__constructor__x', 'EP__constructor__prototype__x',
      'EP__toString__x', 'EP__padOptions__constructor__x']) {
      it(`does not throw for ${name}`, async function () {
        const root = new SettingsNode('EP');
        root.addChild(name.split('__'), '1');
        root.collectFromLeafsUpwards();
      });
    }
  });

  describe('reloadSettings with dangerous EP__ variables', function () {
    const saved: Record<string, string | undefined> = {};
    const names = ['EP__constructor__x', 'EP__constructor__prototype__x',
      'EP__toString__x', 'EP__padOptions__constructor__x'];

    afterEach(function () {
      for (const name of [...names, 'EP__padOptions__showChat']) {
        if (saved[name] === undefined) delete process.env[name];
        else process.env[name] = saved[name];
      }
      // Restore the shared settings object for the rest of the suite.
      reloadSettings();
    });

    for (const name of names) {
      it(`${name} does not break loading and other overrides apply`, async function () {
        saved[name] = process.env[name];
        saved['EP__padOptions__showChat'] = process.env['EP__padOptions__showChat'];
        process.env[name] = '1';
        process.env['EP__padOptions__showChat'] = 'false';
        reloadSettings();
        assert.equal((settingsDefault as any).padOptions.showChat, false);
        assert.equal(Object.hasOwn(settingsDefault as any, 'toString'), false);
      });
    }
  });

  describe('invalid segment does not modify the tree', function () {
    it('SettingsNode ignores a path with an invalid segment entirely', async function () {
      const root = new SettingsNode('EP');
      root.addChild(['EP', 'padOptions', 'constructor', 'x'], '1');
      assert.deepEqual(root.collectFromLeafsUpwards(), {});
    });

    it('reloadSettings with only EP__padOptions__constructor__x keeps padOptions intact', async function () {
      const saved: Record<string, string | undefined> = {};
      for (const name of ['EP__padOptions__constructor__x', 'EP__padOptions__showChat']) {
        saved[name] = process.env[name];
        delete process.env[name];
      }
      process.env['EP__padOptions__constructor__x'] = '1';
      try {
        reloadSettings();
        const padOptions = (settingsDefault as any).padOptions;
        assert.equal(typeof padOptions, 'object');
        assert.ok(padOptions !== null);
        assert.ok('showChat' in padOptions);
      } finally {
        for (const name of Object.keys(saved)) {
          if (saved[name] === undefined) delete process.env[name];
          else process.env[name] = saved[name];
        }
        reloadSettings();
      }
    });
  });
});
