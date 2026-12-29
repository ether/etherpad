'use strict';

/**
 * POST /admin-auth/logout ends the caller's session: the admin login it holds no longer works
 * and the session cookie is cleared.
 */

import {strict as assert} from 'assert';
const common = require('../common');
const plugins = require('../../../static/js/pluginfw/plugin_defs');
import settings from '../../../node/utils/Settings';
const {io} = require('socket.io-client');

describe(__filename, function () {
  this.timeout(30000);
  let agent: any;
  const hookNames = ['preAuthorize', 'authenticate', 'authorize',
    'preAuthzFailure', 'authnFailure', 'authzFailure', 'authFailure'];
  const backups: any = {hooks: {}, settings: {}};

  before(async function () { agent = await common.init(); });

  beforeEach(function () {
    for (const name of hookNames) {
      backups.hooks[name] = plugins.hooks[name];
      plugins.hooks[name] = [];
    }
    for (const name of ['requireAuthentication', 'requireAuthorization', 'users']) {
      backups.settings[name] = (settings as any)[name];
    }
    settings.requireAuthentication = false;
    settings.requireAuthorization = false;
    settings.users = {admin: {password: 'admin-password', is_admin: true}};
  });

  afterEach(function () {
    Object.assign(plugins.hooks, backups.hooks);
    Object.assign(settings, backups.settings);
  });

  const sessionCookie = (res: any): string => {
    const name = `${settings.cookie.prefix || ''}express_sid=`;
    const cookie = (res.headers['set-cookie'] || []).find((c: string) => c.startsWith(name));
    assert.ok(cookie, 'no session cookie was set');
    return cookie.split(';')[0];
  };

  const logIn = async (): Promise<string> => {
    const res = await agent.post('/admin-auth/').auth('admin', 'admin-password');
    assert.equal(res.status, 200);
    const cookie = sessionCookie(res);
    // The session alone is enough for the admin check now.
    await agent.post('/admin-auth/').set('Cookie', cookie).expect(200);
    return cookie;
  };

  it('ends the admin session', async function () {
    const cookie = await logIn();
    const res = await agent.post('/admin-auth/logout').set('Cookie', cookie);
    assert.equal(res.status, 204);
    await agent.post('/admin-auth/').set('Cookie', cookie).expect(401);
    await agent.get('/admin-auth/socket-token').set('Cookie', cookie).expect(401);
  });

  it('clears the session cookie', async function () {
    const cookie = await logIn();
    const res = await agent.post('/admin-auth/logout').set('Cookie', cookie);
    const name = `${settings.cookie.prefix || ''}express_sid=`;
    const cleared = (res.headers['set-cookie'] || []).find((c: string) => c.startsWith(name));
    assert.ok(cleared, 'the session cookie was not cleared');
    assert.match(cleared, /Expires=Thu, 01 Jan 1970/);
  });

  it('works without a session', async function () {
    await agent.post('/admin-auth/logout').expect(204);
  });

  it('does not end the session on GET', async function () {
    const cookie = await logIn();
    await agent.get('/admin-auth/logout').set('Cookie', cookie);
    await agent.post('/admin-auth/').set('Cookie', cookie).expect(200);
  });

  it('disconnects the admin sockets opened with the session', async function () {
    const cookie = await logIn();
    const socket = io(`${common.baseUrl}/settings`, {
      forceNew: true,
      transports: ['websocket'],
      // socket.io-client on node.js has no cookie jar: the cookie travels as a query parameter
      // (see tests/backend/common.ts connect()).
      query: {cookie},
    });
    try {
      const admitted = new Promise<boolean>((resolve) => {
        const timer = setTimeout(() => resolve(false), 8000);
        socket.once('updatesTier', () => { clearTimeout(timer); resolve(true); });
      });
      assert.ok(await admitted, 'the socket was not admitted as an admin socket');
      const dropped = new Promise<boolean>((resolve) => {
        const timer = setTimeout(() => resolve(false), 5000);
        socket.once('disconnect', () => { clearTimeout(timer); resolve(true); });
      });
      await agent.post('/admin-auth/logout').set('Cookie', cookie).expect(204);
      assert.ok(await dropped, 'the admin socket stayed connected after the logout');
    } finally {
      try { socket.disconnect(); } catch {}
    }
  });

  it('leaves other sessions alone', async function () {
    const mine = await logIn();
    const other = await logIn();
    await agent.post('/admin-auth/logout').set('Cookie', mine).expect(204);
    await agent.post('/admin-auth/').set('Cookie', other).expect(200);
  });
});
