'use strict';

/**
 * A few resources are served without the access check (the PWA manifest and the pad bootstrap
 * bundles), even with requireAuthentication. Only those exact paths may skip the check: a path
 * that merely looks like one of them must still be refused.
 */

import {strict as assert} from 'assert';
const common = require('../common');
const plugins = require('../../../static/js/pluginfw/plugin_defs');
const webaccess = require('../../../node/hooks/express/webaccess');
import settings from '../../../node/utils/Settings';

describe(__filename, function () {
  this.timeout(30000);
  let agent: any;
  const hookNames = ['preAuthorize', 'authenticate', 'authorize',
    'preAuthzFailure', 'authnFailure', 'authzFailure', 'authFailure'];
  const backups: any = {hooks: {}, settings: {}};
  let authnFailureDelayMs: number;

  before(async function () {
    agent = await common.init();
    authnFailureDelayMs = webaccess.authnFailureDelayMs;
    webaccess.authnFailureDelayMs = 0;
  });

  after(function () { webaccess.authnFailureDelayMs = authnFailureDelayMs; });

  beforeEach(function () {
    for (const name of hookNames) {
      backups.hooks[name] = plugins.hooks[name];
      plugins.hooks[name] = [];
    }
    for (const name of ['requireAuthentication', 'requireAuthorization', 'users']) {
      backups.settings[name] = (settings as any)[name];
    }
    settings.requireAuthentication = true;
    settings.requireAuthorization = false;
    settings.users = {user: {password: 'user-password'}};
  });

  afterEach(function () {
    Object.assign(plugins.hooks, backups.hooks);
    Object.assign(settings, backups.settings);
  });

  it('serves /manifest.json without credentials', async function () {
    await agent.get('/manifest.json').expect(200);
  });

  for (const path of ['/manifestXjson', '/manifest-json', '/manifest/json', '/manifest.json/',
    '/manifest%2Ejson', '/MANIFEST.JSON', '/padbootstrap-abc.min.jsx']) {
    it(`asks for credentials on ${path}`, async function () {
      const res = await agent.get(path);
      assert.equal(res.status, 401);
    });
  }

  it('asks for credentials on a POST to /manifest.json', async function () {
    const res = await agent.post('/manifest.json');
    assert.equal(res.status, 401);
  });
});
