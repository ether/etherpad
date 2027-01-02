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
 *   - leaving apikey mode clears the key immediately, including when the
 *     override is removed from the configuration files altogether,
 *   - rotating the key retires the old one, through both restart paths,
 *   - apikey mode without a usable key fails closed (no OAuth fall-through),
 *   - importing the handler does not read or create the key file.
 *
 * Everything runs against a temporary key file and a temporary credentials
 * file, so neither the installation's APIKEY.txt nor its credentials are
 * touched.
 */

const common = require('../../common');
import fs from 'fs';
import os from 'os';
import path from 'path';
import assert from 'assert';
import settings from '../../../../node/utils/Settings';
import {argv} from '../../../../node/utils/Cli';
import {getApiKey} from '../../../../node/handler/APIKeyHandler';
const {restartServerInProcess} = require('../../../../node/hooks/express/adminsettings');
import {restartAfterInstallTasks} from '../../../../static/js/pluginfw/installer';
import supertest from 'supertest';
import * as expressHooks from '../../../../node/hooks/express';

const apiVersion = '1.3.1';

let tmpDir: string;
let apiKeyFile: string;
let credentialsFile: string;

// The two production restart paths, as driven by the admin settings socket and
// by the plugin installer once its task queue drains. Both end with the
// 'restartServer' hook, which closes and re-binds the HTTP listener; that is
// not what these tests are about and it races the port on Windows, so it is
// skipped here. Everything before it (reloadSettings, loadApiKey, the
// loadSettings hook) runs for real.
const hooks = require('../../../../static/js/pluginfw/hooks');
const withoutRebind = async (fn: () => Promise<void>) => {
  const realACallAll = hooks.aCallAll;
  hooks.aCallAll = async (hookName: string, ...args: any[]) =>
    hookName === 'restartServer' ? [] : await realACallAll.call(hooks, hookName, ...args);
  const port = settings.port;
  try {
    await fn();
  } finally {
    hooks.aCallAll = realACallAll;
    // reloadSettings() re-reads settings.json; keep the port the runner chose.
    settings.port = port;
  }
};
const adminRestart = () => withoutRebind(restartServerInProcess);
const installRestart = () => withoutRebind(restartAfterInstallTasks);

const currentPort = () => {
  const addr = (expressHooks as any).server?.address();
  return addr && typeof addr === 'object' ? addr.port : settings.port;
};

const callApiWithKey = (key: string) =>
    supertest(`http://localhost:${currentPort()}`)
        .get(`/api/${apiVersion}/listAllPads`)
        .query({apikey: key});

// Put the key file in the requested state: a string writes it, null removes it.
const setKeyFile = (contents: string|null) => {
  if (fs.existsSync(apiKeyFile)) fs.rmSync(apiKeyFile, {recursive: true, force: true});
  if (contents !== null) fs.writeFileSync(apiKeyFile, contents, 'utf8');
};

// Configure the authentication mode the way an operator would: through the
// credentials file that reloadSettings() reads.
const writeCredentials = (obj: object) => {
  fs.writeFileSync(credentialsFile, JSON.stringify(obj), 'utf8');
};

describe(__filename, function () {
  const originalAuthMethod = settings.authenticationMethod;
  const originalCredentialsFilename = settings.credentialsFilename;
  const originalApikeyArg = argv.apikey;

  before(async function () {
    await common.init();
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'etherpad-apikey-'));
    apiKeyFile = path.join(tmpDir, 'APIKEY.txt');
    credentialsFile = path.join(tmpDir, 'credentials.json');
    // Point the loader and the settings reload at the fixtures.
    argv.apikey = apiKeyFile;
    settings.credentialsFilename = credentialsFile;
  });

  after(async function () {
    settings.authenticationMethod = originalAuthMethod;
    settings.credentialsFilename = originalCredentialsFilename;
    if (originalApikeyArg === undefined) delete argv.apikey;
    else argv.apikey = originalApikeyArg;
    fs.rmSync(tmpDir, {recursive: true, force: true});
    // Leave the active key consistent with the restored configuration.
    await adminRestart();
  });

  it('accepts the configured key while in apikey mode', async function () {
    setKeyFile('the-configured-key');
    writeCredentials({authenticationMethod: 'apikey'});
    await adminRestart();

    assert.strictEqual(getApiKey(), 'the-configured-key');
    await callApiWithKey('the-configured-key').expect(200);
  });

  it('rejects a wrong key while in apikey mode', async function () {
    setKeyFile('the-configured-key');
    writeCredentials({authenticationMethod: 'apikey'});
    await adminRestart();

    await callApiWithKey('definitely-not-the-key').expect(401);
  });

  it('revokes the key as soon as authenticationMethod leaves apikey mode',
      async function () {
        setKeyFile('the-retired-key');
        writeCredentials({authenticationMethod: 'apikey'});
        await adminRestart();
        await callApiWithKey('the-retired-key').expect(200);

        // Admin switches to SSO and applies it via the in-process restart:
        // settings are reloaded, modules stay cached.
        writeCredentials({authenticationMethod: 'sso'});
        await installRestart();

        assert.strictEqual(getApiKey(), null,
            'the key must be cleared when apikey auth is off');
        await callApiWithKey('the-retired-key').expect(401);
      });

  it('falls back to the default auth mode when the override is removed',
      async function () {
        setKeyFile('the-removed-override-key');
        writeCredentials({authenticationMethod: 'apikey'});
        await adminRestart();
        await callApiWithKey('the-removed-override-key').expect(200);

        // The only apikey override disappears from the configuration files.
        // A fresh start would use the built-in default, so the restart must
        // too — otherwise the current key would keep working.
        writeCredentials({});
        await installRestart();

        assert.strictEqual(settings.authenticationMethod, 'sso',
            'removing the override must restore the default mode');
        assert.strictEqual(getApiKey(), null);
        await callApiWithKey('the-removed-override-key').expect(401);
      });

  it('retires the previous key when the key file is rotated', async function () {
    setKeyFile('old-key');
    writeCredentials({authenticationMethod: 'apikey'});
    await adminRestart();
    await callApiWithKey('old-key').expect(200);

    setKeyFile('new-key');
    await adminRestart();

    assert.strictEqual(getApiKey(), 'new-key');
    await callApiWithKey('old-key').expect(401);
    await callApiWithKey('new-key').expect(200);
  });

  it('retires the previous key after the plugin install tasks finish',
      async function () {
        setKeyFile('old-key');
        writeCredentials({authenticationMethod: 'apikey'});
        await adminRestart();
        await callApiWithKey('old-key').expect(200);

        setKeyFile('new-key');
        await installRestart();

        assert.strictEqual(getApiKey(), 'new-key');
        await callApiWithKey('old-key').expect(401);
        await callApiWithKey('new-key').expect(200);
      });

  it('creates a missing key file and keeps an existing one', async function () {
    writeCredentials({authenticationMethod: 'apikey'});

    setKeyFile(null);
    await adminRestart();
    const created = getApiKey();
    assert.ok(created && created.trim().length > 0, 'expected a generated key');
    assert.strictEqual(fs.readFileSync(apiKeyFile, 'utf8'), created,
        'the generated key must be persisted before it becomes active');
    await callApiWithKey(created!).expect(200);

    // An existing key file is never replaced by a restart.
    setKeyFile('an-existing-key');
    await adminRestart();
    assert.strictEqual(getApiKey(), 'an-existing-key');
    assert.strictEqual(fs.readFileSync(apiKeyFile, 'utf8'), 'an-existing-key');
  });

  it('fails closed in apikey mode when no usable key is configured',
      async function () {
        writeCredentials({authenticationMethod: 'apikey'});

        // A key path that cannot be read (here: a directory) leaves the
        // instance without an active key instead of replacing the file.
        setKeyFile(null);
        fs.mkdirSync(apiKeyFile, {recursive: true});
        await adminRestart();

        assert.strictEqual(getApiKey(), null);
        await callApiWithKey('anything').expect(401);
        await callApiWithKey('').expect(401);
      });

  it('does not read or create the key file when the handler is imported',
      function () {
        const handlerPath = require.resolve('../../../../node/handler/APIKeyHandler');
        delete require.cache[handlerPath];
        try {
          argv.apikey = path.join(tmpDir, 'never-created.txt');
          settings.authenticationMethod = 'apikey';
          const freshlyImported = require(handlerPath);
          assert.strictEqual(freshlyImported.getApiKey(), null,
              'importing the handler must not load a key');
          assert.ok(!fs.existsSync(argv.apikey),
              'importing the handler must not create a key file');
        } finally {
          delete require.cache[handlerPath];
          argv.apikey = apiKeyFile;
          settings.authenticationMethod = originalAuthMethod;
        }
      });
});
