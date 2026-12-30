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
  AUTH_SOURCE_KEY, CREDENTIAL_FINGERPRINT_KEY, SETTINGS_USERS_MARKER, fingerprintKeyPath,
  resetFingerprintKeyForTests,
} from '../../../node/utils/sessionUser';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
const {restartServerInProcess} = require('../../../node/hooks/express/adminsettings');
const hookRunner = require('../../../static/js/pluginfw/hooks');

// Runs the admin page's in-process restart (reloadSettings, the loadSettings hook, ...) without
// the final 'restartServer' hook, which re-binds the HTTP listener and is not under test here.
const adminRestartWithoutRebind = async () => {
  const realACallAll = hookRunner.aCallAll;
  hookRunner.aCallAll = async (hookName: string, ...args: any[]) =>
    hookName === 'restartServer' ? [] : await realACallAll.call(hookRunner, hookName, ...args);
  const port = settings.port;
  try {
    await restartServerInProcess();
  } finally {
    hookRunner.aCallAll = realACallAll;
    settings.port = port;
  }
};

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

  describe('an account removed from the settings files', function () {
    let tmpDir: string;
    let originalCredentialsFilename: any;
    const writeCredentials = (users: any) => fs.writeFileSync(
        path.join(tmpDir, 'credentials.json'), JSON.stringify({users}), 'utf8');

    beforeEach(function () {
      tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sessreval-'));
      originalCredentialsFilename = settings.credentialsFilename;
      settings.credentialsFilename = path.join(tmpDir, 'credentials.json');
    });

    afterEach(async function () {
      settings.credentialsFilename = originalCredentialsFilename;
      await adminRestartWithoutRebind();
      fs.rmSync(tmpDir, {recursive: true, force: true});
    });

    it('is gone after the admin restart, and its session with it', async function () {
      writeCredentials({
        keeper: {password: 'keeper-password', is_admin: true},
        leaver: {password: 'leaver-password', is_admin: true},
      });
      await adminRestartWithoutRebind();
      const res = await agent.get('/admin-auth/').auth('leaver', 'leaver-password').expect(200);
      const cookie = `${sessionCookieName()}=${getSetCookie(res, sessionCookieName())}`;
      await agent.get('/admin-auth/socket-token').set('Cookie', cookie).expect(200);

      writeCredentials({keeper: {password: 'keeper-password', is_admin: true}});
      await adminRestartWithoutRebind();

      assert.equal(Object.prototype.hasOwnProperty.call(settings.users, 'leaver'), false,
          'the removed account survived the in-process restart');
      await agent.get('/admin-auth/socket-token').set('Cookie', cookie).expect(401);
      await agent.get('/admin-auth/').auth('leaver', 'leaver-password').expect(401);
      await agent.get('/admin-auth/').auth('keeper', 'keeper-password').expect(200);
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
      for (let i = 0; i < 3; i++) {
        await agent.get('/admin-auth/').set('Cookie', cookie).expect(200);
        await agent.get('/').set('Cookie', cookie).expect(200);
      }
    });
  });

  describe('sessions from an authentication plugin that is no longer installed', function () {
    it('are refused once no plugin handles logins', async function () {
      plugins.hooks.authenticate = [makeHook('authenticate',
          (_hookName: string, ctx: any, cb: Function) => {
            if (ctx.req.headers['x-login'] !== '1') return cb([false]);
            ctx.req.session.user = {username: 'from-plugin', is_admin: true};
            return cb([true]);
          })];
      settings.users = {};
      const res = await agent.get('/admin-auth/').set('x-login', '1').expect(200);
      const cookie = `${sessionCookieName()}=${getSetCookie(res, sessionCookieName())}`;
      await agent.get('/admin-auth/socket-token').set('Cookie', cookie).expect(200);
      // The plugin is uninstalled.
      plugins.hooks.authenticate = [];
      await agent.get('/admin-auth/socket-token').set('Cookie', cookie).expect(401);
      await agent.get('/admin-auth/').set('Cookie', cookie).expect(401);
    });
  });

  describe('a plugin that logs in a settings.users entry itself', function () {
    it('keeps working and the settings entry is not modified', async function () {
      plugins.hooks.authenticate = [makeHook('authenticate',
          (_hookName: string, ctx: any, cb: Function) => {
            if (ctx.req.headers['x-login'] !== '1') return cb([false]);
            ctx.req.session.user = ctx.users.admin;
            return cb([true]);
          })];
      const res = await agent.get('/admin-auth/').set('x-login', '1').expect(200);
      const cookie = `${sessionCookieName()}=${getSetCookie(res, sessionCookieName())}`;
      assert.deepEqual(Object.keys(settings.users.admin).sort(), ['is_admin', 'password', 'username']);
      await agent.get('/admin-auth/socket-token').set('Cookie', cookie).expect(200);
    });
  });

  describe('an open pad socket', function () {
    it('is disconnected when its account is removed (requireAuthorization off)', async function () {
      settings.requireAuthentication = true;
      settings.requireAuthorization = false;
      const res = await agent.get('/p/revalidated-socket-pad')
          .auth('user', 'user-password').expect(200);
      const socket = await common.connect(res);
      try {
        const clientVars = await common.handshake(socket, 'revalidated-socket-pad');
        assert.equal(clientVars.type, 'CLIENT_VARS');

        delete settings.users.user;

        const disconnected = new Promise<boolean>((resolve) => {
          const timer = setTimeout(() => resolve(false), 5000);
          socket.once('disconnect', () => { clearTimeout(timer); resolve(true); });
        });
        // No acknowledgement is awaited: a refused socket is disconnected instead of answered.
        socket.emit('message', {
          type: 'COLLABROOM',
          component: 'pad',
          data: {type: 'USERINFO_UPDATE', userInfo: {colorId: 1, name: 'still here?'}},
        });
        assert.ok(await disconnected, 'the socket of a removed account stayed connected');
      } finally {
        try { socket.close(); } catch {}
      }
    });
  });

  describe('an idle pad socket', function () {
    it('is disconnected by the sweep when its account is removed', async function () {
      const padMessageHandler = require('../../../node/handler/PadMessageHandler');
      settings.requireAuthentication = true;
      settings.requireAuthorization = false;
      const res = await agent.get('/p/revalidated-idle-pad')
          .auth('user', 'user-password').expect(200);
      const socket = await common.connect(res);
      const originalInterval = padMessageHandler.authzSweepIntervalMs;
      try {
        const clientVars = await common.handshake(socket, 'revalidated-idle-pad');
        assert.equal(clientVars.type, 'CLIENT_VARS');

        delete settings.users.user;

        const disconnected = new Promise<boolean>((resolve) => {
          const timer = setTimeout(() => resolve(false), 5000);
          socket.once('disconnect', () => { clearTimeout(timer); resolve(true); });
        });
        // The socket sends nothing; only the sweep can notice.
        padMessageHandler.authzSweepIntervalMs = 0;
        await padMessageHandler.sweepPadAuthorizations();
        assert.ok(await disconnected, 'the idle socket of a removed account stayed connected');
      } finally {
        padMessageHandler.authzSweepIntervalMs = originalInterval;
        try { socket.close(); } catch {}
      }
    });
  });

  describe('an open pad socket (read-only)', function () {
    it('stops editing when its account becomes read-only', async function () {
      settings.requireAuthentication = true;
      settings.requireAuthorization = false;
      const res = await agent.get('/p/revalidated-ro-pad')
          .auth('user', 'user-password').expect(200);
      const socket = await common.connect(res);
      try {
        const clientVars = await common.handshake(socket, 'revalidated-ro-pad');
        assert.equal(clientVars.type, 'CLIENT_VARS');
        assert.equal(clientVars.data.readonly, false);

        settings.users.user.readOnly = true;

        const disconnected = new Promise<boolean>((resolve) => {
          const timer = setTimeout(() => resolve(false), 5000);
          socket.once('disconnect', () => { clearTimeout(timer); resolve(true); });
        });
        socket.emit('message', {
          type: 'COLLABROOM',
          component: 'pad',
          data: {type: 'USERINFO_UPDATE', userInfo: {colorId: 1, name: 'still editing?'}},
        });
        assert.ok(await disconnected, 'a now read-only account kept its editing socket');
      } finally {
        try { socket.close(); } catch {}
      }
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
        extraHeaders: {cookie: `${sessionCookieName()}=${sid}`},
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

    it('stores a keyed fingerprint, never the password', function () {
      const user = build('admin');
      assert.equal(user[SETTINGS_USERS_MARKER], true);
      assert.equal(user.password, undefined);
      const fingerprint = user[CREDENTIAL_FINGERPRINT_KEY];
      assert.ok(typeof fingerprint === 'string' && fingerprint.startsWith('h1:'));
      assert.ok(!JSON.stringify(user).includes('admin-password'),
          'the password must not be stored in the session');
      // The HMAC key lives in a file, not in the session database.
      const key = fs.readFileSync(fingerprintKeyPath());
      assert.ok(key.length >= 32);
      assert.ok(!JSON.stringify(user).includes(key.toString('base64')));
      if (process.platform !== 'win32') {
        assert.equal(fs.statSync(fingerprintKeyPath()).mode & 0o077, 0,
            'the key file must not be readable by others');
      }
      // The same account and password give the same fingerprint (no per-login cost to verify).
      assert.equal(build('admin')[CREDENTIAL_FINGERPRINT_KEY], fingerprint);
      // A fingerprint in an unknown format is a mismatch.
      const session: any = {user: {...user, [CREDENTIAL_FINGERPRINT_KEY]: {salt: 'x', derived: 'y'}}};
      assert.equal(revalidateSessionUser(session), false);
    });

    it('tells apart passwords that differ only in a lone surrogate', function () {
      settings.users.surrogate = {password: '\ud800'};
      const session: any = {user: build('surrogate')};
      settings.users.surrogate.password = '\ufffd';
      assert.equal(revalidateSessionUser(session), false);
    });

    it('ignores prototype keys and session-owned keys in the account entry', function () {
      settings.users.mallory = JSON.parse(
          '{"password":"pw","__proto__":{"is_admin":true},"fromSettingsUsers":false,' +
          '"padAuthorizations":{"p":"create"},"authSource":"plugin"}');
      const session: any = {user: build('mallory')};
      assert.equal(session.user.is_admin, undefined);
      assert.equal(session.user[SETTINGS_USERS_MARKER], true);
      assert.equal(session.user.padAuthorizations, undefined);
      assert.equal(session.user[AUTH_SOURCE_KEY], undefined);
      assert.equal(revalidateSessionUser(session), true);
      assert.ok(!session.user.is_admin, 'is_admin came through the prototype');
      assert.equal(Object.getPrototypeOf(session.user), Object.prototype);
      assert.equal(session.user[SETTINGS_USERS_MARKER], true);
      assert.equal(session.user.padAuthorizations, undefined);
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
      // ... and an account whose password is replaced by a hash (which the built-in login does not
      // check) no longer matches the session taken under the password.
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
      const stamped: any =
          {id: 'abc', user: {username: 'from-plugin', is_admin: true, [AUTH_SOURCE_KEY]: 'plugin'}};
      assert.equal(revalidateSessionUser(stamped), true);
      assert.equal(stamped.user.is_admin, true);
    });

    it('drops unstamped stored sessions that may come from the built-in login', function () {
      plugins.hooks.authenticate = [makeHook('authenticate',
          (_hookName: string, _ctx: any, cb: Function) => cb([false]))];
      settings.users = {user: {password: 'pw'}};
      // A former admin's pre-upgrade session, even with an authentication plugin installed.
      const oldAdmin: any = {id: 's1', user: {username: 'gone-admin', is_admin: true}};
      assert.equal(revalidateSessionUser(oldAdmin), false);
      assert.equal(oldAdmin.user, undefined);
      // A pre-upgrade session of an account that is still in settings.users.
      const oldUser: any = {id: 's2', user: {username: 'user'}};
      assert.equal(revalidateSessionUser(oldUser), false);
      // An unstamped non-admin user that settings.users does not know is left to the plugins.
      const other: any = {id: 's3', user: {username: 'ldap-user'}};
      assert.equal(revalidateSessionUser(other), true);
      assert.deepEqual(other.user, {username: 'ldap-user'});
    });

    it('invalidates a stored session user that no plugin could have created', function () {
      settings.users = {};
      plugins.hooks.authenticate = [];
      const session: any = {id: 'legacy-session', user: {username: 'old-admin', is_admin: true}};
      assert.equal(revalidateSessionUser(session), false);
      assert.equal(session.user, undefined);
    });

    it('drops plugin-stamped session users when no plugin handles logins', function () {
      plugins.hooks.authenticate = [];
      const session: any =
          {id: 'abc', user: {username: 'from-plugin', is_admin: true, [AUTH_SOURCE_KEY]: 'plugin'}};
      assert.equal(revalidateSessionUser(session), false);
      assert.equal(session.user, undefined);
    });

    describe('the key file', function () {
      let tmpRoot: string;
      let realRoot: string;
      let realLinkSync: any;

      beforeEach(function () {
        realRoot = settings.root;
        realLinkSync = fs.linkSync;
        tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'sessreval-key-'));
        settings.root = tmpRoot;
        resetFingerprintKeyForTests();
      });

      afterEach(function () {
        settings.root = realRoot;
        (fs as any).linkSync = realLinkSync;
        resetFingerprintKeyForTests();
        fs.rmSync(tmpRoot, {recursive: true, force: true});
      });

      const keyFileIsSound = () => {
        const key = fs.readFileSync(fingerprintKeyPath());
        assert.equal(key.length, 32);
        if (process.platform !== 'win32') {
          assert.equal(fs.statSync(fingerprintKeyPath()).mode & 0o077, 0,
              'the key file must not be readable by others');
        }
        // The key on disk is the one in use: after a restart the session still matches.
        const session: any = {user: build('admin')};
        resetFingerprintKeyForTests();
        assert.equal(revalidateSessionUser(session), true);
        assert.deepEqual(fs.readFileSync(fingerprintKeyPath()), key);
      };

      for (const code of ['EPERM', 'EACCES', 'EISDIR']) {
        it(`is created on a filesystem without hard links (${code})`, function () {
          (fs as any).linkSync = () => {
            throw Object.assign(new Error('no hard links'), {code});
          };
          build('admin');
          assert.ok(fs.existsSync(fingerprintKeyPath()), 'the key file was not created');
          keyFileIsSound();
          assert.deepEqual(fs.readdirSync(path.dirname(fingerprintKeyPath())),
              ['session-credential.key'], 'a temporary file was left behind');
        });
      }

      it('does not replace a short key that is a symlink', function () {
        if (process.platform === 'win32') this.skip();
        const target = path.join(tmpRoot, 'operator-secret');
        fs.writeFileSync(target, 'short', {mode: 0o600});
        fs.mkdirSync(path.dirname(fingerprintKeyPath()), {recursive: true});
        fs.symlinkSync(target, fingerprintKeyPath());
        const session: any = {user: build('admin')};
        assert.ok(fs.lstatSync(fingerprintKeyPath()).isSymbolicLink(), 'the symlink was replaced');
        assert.equal(fs.readFileSync(target, 'utf8'), 'short');
        // A temporary key is used: the session works in this process only.
        assert.equal(revalidateSessionUser(session), true);
        resetFingerprintKeyForTests();
        assert.equal(revalidateSessionUser(session), false);
      });

      it('is replaced when it is too short', function () {
        fs.mkdirSync(path.dirname(fingerprintKeyPath()), {recursive: true});
        fs.writeFileSync(fingerprintKeyPath(), 'short', {mode: 0o600});
        build('admin');
        keyFileIsSound();
        assert.deepEqual(fs.readdirSync(path.dirname(fingerprintKeyPath())),
            ['session-credential.key'], 'a temporary file was left behind');
      });
    });

    it('does nothing without a session user', function () {
      assert.equal(revalidateSessionUser(null), true);
      assert.equal(revalidateSessionUser({}), true);
      assert.equal(revalidateSessionUser({user: null}), true);
    });
  });
});
