'use strict';

import {strict as assert} from 'assert';
import setCookieParser from 'set-cookie-parser';

const io = require('socket.io-client');
const common = require('../common');
const plugins = require('../../../static/js/pluginfw/plugin_defs');
const settings = require('../../../node/utils/Settings');

// socket.io handshakes read cookies from the Cookie header only. A session cookie in the
// `cookie` query parameter must not load the session: URLs end up in proxy and access logs.

const adminCookieHeader = async () => {
  settings.users['test-admin'] = {password: 'test-admin-password', is_admin: true};
  const savedRequireAuthentication = settings.requireAuthentication;
  settings.requireAuthentication = true;
  let res: any;
  try {
    res = await (common.agent as any)
        .get('/admin/')
        .auth('test-admin', 'test-admin-password');
  } finally {
    settings.requireAuthentication = savedRequireAuthentication;
  }
  const resCookies = setCookieParser.parse(res, {map: true});
  return Object.entries(resCookies)
      .map(([name, cookie]: [string, any]) => `${name}=${encodeURIComponent(cookie.value)}`)
      .join('; ');
};

// Resolves with 'admin' when the /settings namespace treats the socket as an admin session and
// 'not-admin' when it sends admin_auth_error.
const settingsSocketOutcome = (opts: any) => new Promise<string>((resolve, reject) => {
  const socket = io(`${common.baseUrl}/settings`, {forceNew: true, reconnection: false, ...opts});
  const finish = (fn: () => void) => { clearTimeout(timer); socket.close(); fn(); };
  const timer = setTimeout(
      () => finish(() => reject(new Error('no reply from /settings within 10s'))), 10000);
  socket.once('admin_auth_error', () => finish(() => resolve('not-admin')));
  socket.once('updatesTier', () => finish(() => resolve('admin')));
  socket.once('connect_error', (err: any) => finish(() => reject(err)));
});

describe(__filename, function () {
  this.timeout(60000);
  let savedUsers: any;
  let savedRequireAuthentication: boolean | undefined;
  let cookie: string;
  const sockets: any[] = [];

  before(async function () {
    await common.init();
    // An authenticate-hook plugin can refuse the plain-text test users (see
    // anonymizeAuthorSocket.ts), which would make the negative cases below pass for the wrong
    // reason. Core registers no such hook.
    if ((plugins.hooks.authenticate || []).length > 0) this.skip();
    savedUsers = settings.users;
    savedRequireAuthentication = settings.requireAuthentication;
    settings.users = {...(settings.users || {})};
    cookie = await adminCookieHeader();
    assert.match(cookie, /express_sid=/);
  });

  after(function () {
    if (savedUsers !== undefined) settings.users = savedUsers;
    if (savedRequireAuthentication !== undefined) {
      settings.requireAuthentication = savedRequireAuthentication;
    }
  });

  afterEach(function () {
    for (const s of sockets.splice(0)) s.close();
    if (savedRequireAuthentication !== undefined) {
      settings.requireAuthentication = savedRequireAuthentication;
    }
  });

  it('ignores a session cookie passed in the query string', async function () {
    assert.equal(await settingsSocketOutcome({query: {cookie}}), 'not-admin');
  });

  it('ignores the query string even over the websocket transport', async function () {
    assert.equal(
        await settingsSocketOutcome({query: {cookie}, transports: ['websocket']}), 'not-admin');
  });

  it('still accepts the session cookie from the Cookie header', async function () {
    assert.equal(await settingsSocketOutcome({extraHeaders: {cookie}}), 'admin');
  });

  // The pad namespace: with requireAuthentication on, only a session loaded from the Cookie
  // header may open a pad.
  const padOutcome = async (opts: any) => {
    settings.users['test-user'] = {password: 'test-user-password'};
    settings.requireAuthentication = true;
    const res = await (common.agent as any).get('/p/pad').auth('test-user', 'test-user-password')
        .expect(200);
    const resCookies = setCookieParser.parse(res, {map: true});
    const userCookie = Object.entries(resCookies)
        .map(([name, c]: [string, any]) => `${name}=${encodeURIComponent(c.value)}`)
        .join('; ');
    const socket = io(`${common.baseUrl}/`, {
      forceNew: true, reconnection: false, ...opts(userCookie),
    });
    sockets.push(socket);
    await common.waitForSocketEvent(socket, 'connect', 5000);
    return await common.handshake(socket, 'pad');
  };

  it('pad socket: ignores a session cookie passed in the query string', async function () {
    const msg = await padOutcome((c: string) => ({query: {cookie: c, padId: 'pad'}}));
    assert.equal(msg.accessStatus, 'deny');
  });

  it('pad socket: accepts the session cookie from the Cookie header', async function () {
    const msg = await padOutcome(
        (c: string) => ({query: {padId: 'pad'}, extraHeaders: {cookie: c}}));
    assert.equal(msg.type, 'CLIENT_VARS');
  });
});
