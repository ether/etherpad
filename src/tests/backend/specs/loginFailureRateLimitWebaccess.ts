'use strict';

/**
 * Regression coverage for the failed-login rate limit on the HTTP basic auth
 * fallback in webaccess.ts (pads with requireAuthentication and /admin-auth/).
 *
 * The old defence was only the fixed per-request delay (authnFailureDelayMs),
 * which a client with N parallel connections defeats: N guesses per second.
 * These tests pin down that repeated FAILED logins from one IP (or against one
 * account) are refused with 429 + Retry-After without checking credentials,
 * while requests without credentials and successful logins never count.
 */

import {strict as assert} from 'assert';
const common = require('../common');
const plugins = require('../../../static/js/pluginfw/plugin_defs');
import settings from '../../../node/utils/Settings';
const webaccess = require('../../../node/hooks/express/webaccess');
import * as loginFailureLimiter from '../../../node/security/loginFailureLimiter';

describe(__filename, function () {
  this.timeout(30000);
  let agent: any;
  const backups: any = {};
  const hookNames = ['preAuthorize', 'authenticate', 'authorize',
                     'preAuthzFailure', 'authnFailure', 'authzFailure', 'authFailure'];

  before(async function () { agent = await common.init(); });

  beforeEach(function () {
    backups.hooks = {};
    for (const hookName of hookNames) {
      backups.hooks[hookName] = plugins.hooks[hookName];
      plugins.hooks[hookName] = [];
    }
    backups.settings = {};
    for (const setting of ['requireAuthentication', 'requireAuthorization', 'users',
                           'loginFailureRateLimiting']) {
      // @ts-ignore
      backups.settings[setting] = settings[setting];
    }
    backups.authnFailureDelayMs = webaccess.authnFailureDelayMs;
    // Keep the tests fast: the existing delay stays untouched in production.
    webaccess.authnFailureDelayMs = 0;
    settings.requireAuthentication = true;
    settings.requireAuthorization = false;
    settings.users = {
      admin: {password: 'admin-password', is_admin: true},
      user: {password: 'user-password'},
    };
    settings.loginFailureRateLimiting = {windowMs: 900000, maxPerIp: 3, maxPerAccount: 100};
    loginFailureLimiter.reset();
  });

  afterEach(function () {
    Object.assign(plugins.hooks, backups.hooks);
    Object.assign(settings, backups.settings);
    webaccess.authnFailureDelayMs = backups.authnFailureDelayMs;
    loginFailureLimiter.reset();
  });

  it('refuses with 429 once maxPerIp wrong passwords were tried, even with the correct password',
      async function () {
        for (let i = 0; i < 3; i++) {
          await agent.get('/').auth('user', 'wrong-password').expect(401);
        }
        const res = await agent.get('/').auth('user', 'user-password');
        assert.equal(res.status, 429);
        assert.ok(Number(res.headers['retry-after']) > 0, 'Retry-After header missing');
      });

  it('covers the /admin-auth/ path too', async function () {
    for (let i = 0; i < 3; i++) {
      await agent.get('/admin-auth/').auth('admin', 'wrong-password').expect(401);
    }
    const res = await agent.get('/admin-auth/').auth('admin', 'admin-password');
    assert.equal(res.status, 429);
    assert.ok(Number(res.headers['retry-after']) > 0, 'Retry-After header missing');
  });

  it('does not count requests without credentials', async function () {
    // A browser's first request (no Authorization header) gets the 401 that
    // triggers the password prompt; many of them must not fill the budget.
    for (let i = 0; i < 6; i++) {
      await agent.get('/').expect(401);
    }
    await agent.get('/').auth('user', 'wrong-password').expect(401);
    await agent.get('/').auth('user', 'wrong-password').expect(401);
    // Third failure: still allowed to try (limit is 3), so a wrong password
    // gets the usual 401, not a 429.
    await agent.get('/').auth('user', 'wrong-password').expect(401);
    const res = await agent.get('/').auth('user', 'user-password');
    assert.equal(res.status, 429);
  });

  it('does not count successful logins', async function () {
    for (let i = 0; i < 6; i++) {
      await agent.get('/').auth('user', 'user-password').expect(200);
    }
    // The IP budget is untouched, so failures are still answered normally.
    await agent.get('/').auth('user', 'wrong-password').expect(401);
  });

  it('applies the per-account limit (and 0 disables it)', async function () {
    settings.loginFailureRateLimiting = {windowMs: 900000, maxPerIp: 0, maxPerAccount: 2};
    await agent.get('/').auth('user', 'wrong-password').expect(401);
    await agent.get('/').auth('user', 'wrong-password').expect(401);
    // Account budget exhausted: even the correct password is refused.
    const blocked = await agent.get('/').auth('user', 'user-password');
    assert.equal(blocked.status, 429);
    assert.ok(Number(blocked.headers['retry-after']) > 0, 'Retry-After header missing');
    // Another account is unaffected.
    await agent.get('/').auth('admin', 'admin-password').expect(200);

    // With both limits at 0 nothing is ever refused.
    settings.loginFailureRateLimiting = {windowMs: 900000, maxPerIp: 0, maxPerAccount: 0};
    loginFailureLimiter.reset();
    for (let i = 0; i < 5; i++) {
      await agent.get('/').auth('user', 'wrong-password').expect(401);
    }
    await agent.get('/').auth('user', 'user-password').expect(200);
  });

  it('lets the client in again once the window expired', async function () {
    settings.loginFailureRateLimiting = {windowMs: 1000, maxPerIp: 1, maxPerAccount: 0};
    await agent.get('/').auth('user', 'wrong-password').expect(401);
    assert.equal((await agent.get('/').auth('user', 'user-password')).status, 429);
    await new Promise((resolve) => setTimeout(resolve, 1300));
    await agent.get('/').auth('user', 'user-password').expect(200);
  });
  it('a login as someone else does not clear the account named in the header', async function () {
    settings.loginFailureRateLimiting = {windowMs: 900000, maxPerIp: 0, maxPerAccount: 3};
    await agent.get('/').auth('user', 'wrong-password').expect(401);
    await agent.get('/').auth('user', 'wrong-password').expect(401);
    // An authenticate plugin that logs everyone in as 'guest', whatever the
    // Basic credentials say. This request uses the third point for 'user'.
    plugins.hooks.authenticate = [{
      hook_fn: (hookName: string, ctx: any) => {
        ctx.req.session.user = {username: 'guest'};
        return [true];
      },
      hook_fn_name: 'fake_plugin/authenticate',
      hook_name: 'authenticate',
      part: {plugin: 'fake_plugin'},
    }];
    await agent.get('/').auth('user', 'anything').expect(200);
    plugins.hooks.authenticate = [];
    // 'user' still has its failures counted, so it is now refused.
    assert.equal((await agent.get('/').auth('user', 'user-password')).status, 429);
  });

  describe('with an authenticate plugin that checks the password itself', function () {
    beforeEach(function () {
      // Like ep_hash_auth or an LDAP plugin: the user record has no plain
      // password, the hook verifies the Basic credentials (after some I/O).
      settings.users = {user: {}};
      plugins.hooks.authenticate = [{
        hook_fn: async (hookName: string, ctx: any) => {
          await new Promise((resolve) => setTimeout(resolve, 50));
          if (ctx.username !== 'user' || ctx.password !== 'user-password') return [];
          ctx.req.session.user = {username: 'user'};
          return [true];
        },
        hook_fn_name: 'fake_plugin/authenticate',
        hook_name: 'authenticate',
        part: {plugin: 'fake_plugin'},
      }];
    });

    it('refuses the correct password once the limit is reached', async function () {
      for (let i = 0; i < 3; i++) {
        await agent.get('/').auth('user', 'wrong-password').expect(401);
      }
      const res = await agent.get('/').auth('user', 'user-password');
      assert.equal(res.status, 429);
    });

    it('does not count successful logins', async function () {
      for (let i = 0; i < 6; i++) {
        await agent.get('/').auth('user', 'user-password').expect(200);
      }
      await agent.get('/').auth('user', 'wrong-password').expect(401);
    });

    it('lets only maxPerIp of many parallel wrong passwords through', async function () {
      const results = await Promise.all(Array.from({length: 20}, (_, i) =>
        agent.get('/').auth('user', `wrong-${i}`).then((res: any) => res.status)));
      assert.equal(results.filter((s: number) => s === 401).length, 3, `statuses: ${results}`);
      assert.equal(results.filter((s: number) => s === 429).length, 17, `statuses: ${results}`);
    });
  });
});
