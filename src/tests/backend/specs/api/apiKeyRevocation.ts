'use strict';

/**
 * Regression coverage for API key revocation.
 *
 * The HTTP API key used to be read once, at module import, and the auth branch
 * was chosen from that cached binding instead of the live
 * settings.authenticationMethod. An admin who rotated the key or switched to
 * SSO and applied it with the in-process restart (which reloads settings but
 * keeps modules cached) therefore left the retired key working forever.
 *
 * These tests pin down that:
 *   - leaving apikey mode clears the key immediately,
 *   - rotating the key retires the old one,
 *   - apikey mode without a usable key fails closed (no OAuth fall-through).
 */

const common = require('../../common');
import fs from 'fs';
import assert from 'assert';
import settings from '../../../../node/utils/Settings';
import {getApiKey, loadApiKey} from '../../../../node/handler/APIKeyHandler';
import * as AbsolutePaths from '../../../../node/utils/AbsolutePaths';

const apikeyFilename = AbsolutePaths.makeAbsolute('./APIKEY.txt');
const apiVersion = '1.3.1';

let agent: any;

const callApiWithKey = (key: string) =>
    agent.get(`/api/${apiVersion}/listAllPads`).query({apikey: key});

describe(__filename, function () {
  const originalAuthMethod = settings.authenticationMethod;
  let keyFileExisted = false;
  let originalKeyFile: string|null = null;

  before(async function () {
    agent = await common.init();
    keyFileExisted = fs.existsSync(apikeyFilename);
    if (keyFileExisted) originalKeyFile = fs.readFileSync(apikeyFilename, 'utf8');
  });

  after(function () {
    settings.authenticationMethod = originalAuthMethod;
    if (keyFileExisted) {
      fs.writeFileSync(apikeyFilename, originalKeyFile!);
    } else if (fs.existsSync(apikeyFilename)) {
      fs.unlinkSync(apikeyFilename);
    }
    // Leave the binding consistent with the restored settings/file.
    loadApiKey();
  });

  it('accepts the configured key while in apikey mode', async function () {
    settings.authenticationMethod = 'apikey';
    loadApiKey();
    const key = getApiKey();
    assert.ok(key && key.trim().length > 0, 'expected a loaded API key');
    await callApiWithKey(key!).expect(200);
  });

  it('rejects a wrong key while in apikey mode', async function () {
    settings.authenticationMethod = 'apikey';
    loadApiKey();
    await callApiWithKey('definitely-not-the-key').expect(401);
  });

  it('revokes the key as soon as authenticationMethod leaves apikey mode',
      async function () {
        settings.authenticationMethod = 'apikey';
        loadApiKey();
        const retiredKey = getApiKey()!;
        assert.ok(retiredKey && retiredKey.trim().length > 0);
        await callApiWithKey(retiredKey).expect(200);

        // Admin switches to SSO and applies it via the in-process restart:
        // settings are reloaded, modules stay cached.
        settings.authenticationMethod = 'sso';
        loadApiKey();

        assert.strictEqual(getApiKey(), null,
            'the key must be cleared when apikey auth is off');
        await callApiWithKey(retiredKey).expect(401);
      });

  it('retires the previous key when the key file is rotated', async function () {
    settings.authenticationMethod = 'apikey';
    loadApiKey();
    const oldKey = getApiKey()!;
    assert.ok(oldKey && oldKey.trim().length > 0);

    const newKey = `${oldKey}-rotated`;
    fs.writeFileSync(apikeyFilename, newKey, 'utf8');
    loadApiKey();

    assert.strictEqual(getApiKey(), newKey);
    await callApiWithKey(oldKey).expect(401);
    await callApiWithKey(newKey).expect(200);
  });

  it('fails closed in apikey mode when no usable key is configured',
      async function () {
        settings.authenticationMethod = 'apikey';
        fs.writeFileSync(apikeyFilename, '   ', 'utf8');
        loadApiKey();

        await callApiWithKey('anything').expect(401);
        await callApiWithKey('').expect(401);
      });
});
