'use strict';

/**
 * A session used to keep the privileges its account had at login time forever: sessions are
 * rolling, last 10 days and are stored in the database, so an operator who changed a password,
 * lowered is_admin or deleted an account in settings.json did not affect sessions that were
 * already established. Every authorization decision now re-checks the session user against the
 * live settings.users (see node/utils/sessionUser.ts).
 */

const assert = require('assert').strict;
const common = require('../common');
const plugins = require('../../../static/js/pluginfw/plugin_defs');
import settings from '../../../node/utils/Settings';
import {
  buildSessionUserFromSettings, revalidateSessionUser, anyAuthenticateHookRegistered,
  clearVerifyCache, CREDENTIAL_FINGERPRINT_KEY, SETTINGS_USERS_MARKER,
} from '../../../node/utils/sessionUser';

const io = require('socket.io-client');

const makeHook = (hookName: string, hookFn: Function) => ({
  hook_fn: hookFn,
  hook_fn_name: `sessreval/${hookName}`,
  hook_name: hookName,
  part: {plugin: 'sessreval'},
});

// Etherpad names the session cookie `${cookie.prefix}express_sid`.
const sessionCookieName = () => `${settings.cookie.prefix || ''}express_sid`;

// Pull a raw Set-Cookie value (e.g. the signed `s%3A<id>.<sig>` blob) by name.
const getSetCookie = (res: any, name: string): string|null => {
  const arr: string[] = res.headers['set-cookie'] || [];
  for (const c of arr) {
    if (c.startsWith(`${name}=`)) return c.slice(name.length + 1).split(';')[0];
  }
  return null;
};

describe(__filename, function () {
  this.timeout(60000);
  let agent: any;
  const backups: any = {};

  before(async function () { agent = await common.init(); });

  beforeEach(function () {
    backups.hooks = {};
    for (const hookName of ['preAuthorize', 'authenticate', 'authorize']) {
      backups.hooks[hookName] = plugins.hooks[hookName];
      plugins.hooks[hookName] = [];
    }
    backups.settings = {};
    for (const setting of ['requireAuthentication', 'requireAuthorization', 'users']) {
      // @ts-ignore
      backups.settings[setting] = settings[setting];
    }
    settings.requireAuthentication = true;
    settings.requireAuthorization = false;
    settings.users = {
      admin: {username: 'admin', password: 'admin-password', is_admin: true},
      user: {username: 'user', password: 'user-password'},
    };
    clearVerifyCache();
  });

  afterEach(function () {
    Object.assign(plugins.hooks, backups.hooks);
    Object.assign(settings, backups.settings);
  });

  describe('sessions from the built-in basic-auth login', function () {
    it('is_admin set to false -> the existing cookie loses admin access', async function () {
      const res = await agent.get('/admin-auth/').auth('admin', 'admin-password').expect(200);
      const sid = getSetCookie(res, sessionCookieName());
      assert.ok(sid, 'the login issued a session cookie');
      const cookie = `${sessionCookieName()}=${sid}`;
      // Sanity check: unchanged, the very same cookie is still an admin session.
      await agent.get('/admin-auth/socket-token').set('Cookie', cookie).expect(200);

      settings.users.admin.is_admin = false;

      await agent.get('/admin-auth/').set('Cookie', cookie).expect(401);
      await agent.get('/admin-auth/socket-token').set('Cookie', cookie).expect(401);
    });

    it('password changed -> the existing cookie is no longer authorized', async function () {
      const res = await agent.get('/').auth('user', 'user-password').expect(200);
      const sid = getSetCookie(res, sessionCookieName());
      assert.ok(sid, 'the login issued a session cookie');
      const cookie = `${sessionCookieName()}=${sid}`;
      await agent.get('/').set('Cookie', cookie).expect(200);

      settings.users.user.password = 'rotated-password';

      await agent.get('/').set('Cookie', cookie).expect(401);
    });

    it('account deleted -> the existing cookie is no longer authorized', async function () {
      const res = await agent.get('/').auth('user', 'user-password').expect(200);
      const cookie = `${sessionCookieName()}=${getSetCookie(res, sessionCookieName())}`;
      await agent.get('/').set('Cookie', cookie).expect(200);

      delete settings.users.user;

      await agent.get('/').set('Cookie', cookie).expect(401);
    });

    it('unchanged account -> the existing cookie keeps working', async function () {
      const res = await agent.get('/').auth('user', 'user-password').expect(200);
      const cookie = `${sessionCookieName()}=${getSetCookie(res, sessionCookieName())}`;
      // Several requests in a row: the re-check must not invalidate a valid session.
      for (let i = 0; i < 3; i++) {
        await agent.get('/').set('Cookie', cookie).expect(200);
      }
      // An unrelated setting change (a reload replaces settings.users wholesale) keeps working.
      settings.users = {
        admin: {username: 'admin', password: 'admin-password', is_admin: true},
        user: {username: 'user', password: 'user-password'},
      };
      await agent.get('/').set('Cookie', cookie).expect(200);
    });

    it('a removed user loses access to a pad under requireAuthentication', async function () {
      const res = await agent.get('/p/revalidated-pad')
          .auth('user', 'user-password').expect(200);
      const cookie = `${sessionCookieName()}=${getSetCookie(res, sessionCookieName())}`;
      await agent.get('/p/revalidated-pad').set('Cookie', cookie).expect(200);

      delete settings.users.user;

      await agent.get('/p/revalidated-pad').set('Cookie', cookie).expect(401);
    });

    it('an added privilege reaches the open session', async function () {
      const login = await agent.get('/').auth('user', 'user-password').expect(200);
      const sid = getSetCookie(login, sessionCookieName());
      assert.ok(sid, 'the login issued a session cookie');
      const cookie = `${sessionCookieName()}=${sid}`;
      // A plain user is not an admin yet.
      await agent.get('/admin-auth/').set('Cookie', cookie).expect(401);

      settings.users.user.is_admin = true;

      await agent.get('/admin-auth/').set('Cookie', cookie).expect(200);
      await agent.get('/admin-auth/socket-token').set('Cookie', cookie).expect(200);
    });
  });

  describe('sessions from an authenticate plugin hook', function () {
    it('are left alone even when settings.users has no such account', async function () {
      plugins.hooks.authenticate = [makeHook('authenticate',
          (_hookName: string, ctx: any, cb: Function) => {
            if (ctx.req.headers['x-login'] !== '1') return cb([false]);
            ctx.req.session.user = {username: 'from-plugin', is_admin: true};
            return cb([true]);
          })];
      settings.users = {};
      const res = await agent.get('/').set('x-login', '1').expect(200);
      const cookie = `${sessionCookieName()}=${getSetCookie(res, sessionCookieName())}`;
      assert.ok(cookie, 'the plugin login issued a session cookie');

      // Without the login header the session user is all there is: it must survive untouched.
      await agent.get('/admin-auth/').set('Cookie', cookie).expect(200);
      await agent.get('/').set('Cookie', cookie).expect(200);
    });
  });

  describe('an open admin socket', function () {
    it('is dropped when is_admin is lowered while it is connected', async function () {
      const login = await agent.get('/admin-auth/').auth('admin', 'admin-password').expect(200);
      const sid = getSetCookie(login, sessionCookieName());
      assert.ok(sid, 'the login issued a session cookie');
      // socket.io-client on node.js has no cookie jar: the session cookie travels as a query
      // parameter (see tests/backend/common.ts connect()).
      const socket = io(`${common.baseUrl}/settings`, {
        forceNew: true,
        transports: ['websocket'],
        // The signed cookie value is already percent-encoded by express-session; encoding it a
        // second time would break the signature.
        query: {cookie: `${sessionCookieName()}=${sid}`},
      });
      try {
        // `updatesTier` is sent to sockets that passed the admin check on connect. Both listeners
        // are registered before the handshake completes, so nothing can be missed.
        const admitted = new Promise<boolean>((resolve) => {
          const timer = setTimeout(() => resolve(false), 8000);
          socket.once('updatesTier', () => { clearTimeout(timer); resolve(true); });
        });
        await new Promise((resolve, reject) => {
          const timer = setTimeout(() => reject(new Error('the admin socket did not connect')), 8000);
          socket.once('connect', () => { clearTimeout(timer); resolve(undefined); });
          socket.once('connect_error', (err: any) => {
            clearTimeout(timer);
            reject(new Error(`the admin socket was refused: ${err?.message ?? err}`));
          });
        });
        assert.ok(await admitted, 'the socket was not admitted as an admin socket');

        settings.users.admin.is_admin = false;

        const dropped = await new Promise<string>((resolve) => {
          const timer = setTimeout(() => resolve('timeout'), 5000);
          socket.once('admin_auth_error', () => { clearTimeout(timer); resolve('admin_auth_error'); });
          socket.once('disconnect', () => { clearTimeout(timer); resolve('disconnect'); });
          socket.emit('load', '');
        });
        assert.notEqual(dropped, 'timeout',
            'the socket kept serving an admin session that is no longer an admin');
      } finally {
        try { socket.disconnect(); } catch {}
      }
    });
  });

  describe('revalidateSessionUser()', function () {
    const build = (username: string) => {
      const user = buildSessionUserFromSettings(username);
      assert.ok(user != null, 'the session user could not be built');
      return user;
    };

    it('stores a salted fingerprint, never the password', function () {
      const user = build('admin');
      assert.equal(user[SETTINGS_USERS_MARKER], true);
      assert.equal(user.password, undefined);
      const fingerprint = user[CREDENTIAL_FINGERPRINT_KEY];
      assert.ok(fingerprint != null && typeof fingerprint.salt === 'string' &&
          typeof fingerprint.derived === 'string');
      assert.ok(!JSON.stringify(user).includes('admin-password'),
          'the password must not be stored in the session');
      // Two logins of the same account must not produce the same fingerprint.
      assert.notEqual(build('admin')[CREDENTIAL_FINGERPRINT_KEY].salt, fingerprint.salt);
    });

    it('refreshes the privileges and drops flags the account no longer has', function () {
      settings.users.alice = {username: 'alice', password: 'pw', is_admin: true, canCreate: true};
      const session: any = {user: build('alice')};
      session.user.padAuthorizations = {'some-pad': 'create'};
      assert.equal(revalidateSessionUser(session), true);

      settings.users.alice.is_admin = false;
      settings.users.alice.readOnly = true;
      delete settings.users.alice.canCreate;

      assert.equal(revalidateSessionUser(session), true);
      assert.equal(session.user.is_admin, false, 'is_admin was not refreshed');
      assert.equal(session.user.readOnly, true, 'readOnly was not copied over');
      assert.equal('canCreate' in session.user, false, 'a removed flag survived');
      assert.equal(session.user.padAuthorizations, undefined,
          'grants from the old privileges survived a privilege change');
      // Session-owned properties are kept.
      assert.equal(session.user.username, 'alice');
      assert.equal(session.user[SETTINGS_USERS_MARKER], true);
      assert.ok(session.user[CREDENTIAL_FINGERPRINT_KEY] != null);
    });

    it('keeps padAuthorizations while the privileges do not change', function () {
      settings.users.bob = {username: 'bob', password: 'pw'};
      const session: any = {user: build('bob')};
      session.user.padAuthorizations = {'some-pad': 'readOnly'};
      assert.equal(revalidateSessionUser(session), true);
      assert.deepEqual(session.user.padAuthorizations, {'some-pad': 'readOnly'});
    });

    it('refuses a changed password, a removed account and prototype names', function () {
      settings.users.carol = {username: 'carol', password: 'pw'};
      const session: any = {user: build('carol')};
      settings.users.carol.password = 'other-pw';
      assert.equal(revalidateSessionUser(session), false);
      assert.equal(session.user, undefined, 'the invalid session user was not removed');

      settings.users.dave = {username: 'dave', password: 'pw'};
      const dave: any = {user: build('dave')};
      delete settings.users.dave;
      assert.equal(revalidateSessionUser(dave), false);
      assert.equal(dave.user, undefined);

      // A username that resolves through Object.prototype is not an account.
      const eve: any = {user: {[SETTINGS_USERS_MARKER]: true, username: '__proto__'}};
      assert.equal(revalidateSessionUser(eve), false);
      assert.equal(eve.user, undefined);

      // An account without a usable credential cannot be logged in at all ...
      settings.users.frank = {username: 'frank', password: ''};
      assert.equal(buildSessionUserFromSettings('frank'), null);
      // ... and switching an account from a password to a hash changes its credential, so the
      // session taken under the old password no longer matches.
      settings.users.frank.password = 'pw';
      const frank: any = {user: build('frank')};
      settings.users.frank.hash = 'a-hash';
      delete settings.users.frank.password;
      assert.equal(revalidateSessionUser(frank), false);
      assert.equal(frank.user, undefined);
    });

    it('leaves plugin-created session users alone', function () {
      settings.users = {};
      const session: any = {user: {username: 'from-plugin', is_admin: true}};
      assert.equal(anyAuthenticateHookRegistered(), false);
      assert.equal(revalidateSessionUser(session), true,
          'a bare (non-stored) session object must not be touched');
      assert.deepEqual(session.user, {username: 'from-plugin', is_admin: true});

      plugins.hooks.authenticate = [makeHook('authenticate',
          (_hookName: string, _ctx: any, cb: Function) => cb([false]))];
      const stored: any = {id: 'abc', user: {username: 'from-plugin', is_admin: true}};
      assert.equal(revalidateSessionUser(stored), true);
      assert.deepEqual(stored.user, {username: 'from-plugin', is_admin: true});
    });

    it('invalidates a stored session user that no plugin could have created', function () {
      settings.users = {};
      plugins.hooks.authenticate = [];
      const session: any = {id: 'legacy-session', user: {username: 'old-admin', is_admin: true}};
      assert.equal(revalidateSessionUser(session), false);
      assert.equal(session.user, undefined);
    });

    it('does nothing without a session user', function () {
      assert.equal(revalidateSessionUser(null), true);
      assert.equal(revalidateSessionUser({}), true);
      assert.equal(revalidateSessionUser({user: null}), true);
    });
  });
});
