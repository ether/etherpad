'use strict';

/**
 * Settings (settings.users among them) are applied by a restart. A login session that the
 * built-in OIDC provider stored before the restart must not keep issuing authorization codes for
 * an account whose password was changed, or that was removed, in the meantime: the user has to
 * log in again.
 */

import {strict as assert} from 'assert';
const common = require('../common');
import settings from '../../../node/utils/Settings';
import {expressCreateServer} from '../../../node/security/OAuth2Provider';

const CLIENT_ID = 'provider-restart-test-client';
const REDIRECT_URI = 'http://localhost:9001/provider-restart-cb';

// Register the client BEFORE the server starts: the OIDC provider is built
// during common.init() with the clients known at that time.
const originalClients = settings.sso.clients;
settings.sso.clients = [...(originalClients || []), {
  client_id: CLIENT_ID,
  client_secret: 'provider-restart-test-secret',
  grant_types: ['authorization_code'],
  response_types: ['code'],
  redirect_uris: [REDIRECT_URI],
} as {client_id: string}];

describe(__filename, function () {
  this.timeout(120000);
  let agent: any;
  const originalUsers = settings.users;
  const originalLimiting = settings.loginFailureRateLimiting;
  const jar = new Map<string, string>();

  const keepCookies = (res: any) => {
    for (const c of res.headers['set-cookie'] || []) {
      const [kv] = c.split(';');
      const i = kv.indexOf('=');
      jar.set(kv.slice(0, i), kv.slice(i + 1));
    }
  };
  const cookieHeader = () => [...jar].map(([k, v]) => `${k}=${v}`).join('; ');

  // Follows the authorization flow from /oidc/auth. Logs in with `password` when the provider asks
  // for a login (or reports that it asked, when `password` is null) and grants consent. Returns
  // 'code' once the client gets an authorization code.
  const authorize = async (password: string|null): Promise<'code'|'login'> => {
    let res = await agent.get('/oidc/auth').set('Cookie', cookieHeader()).query({
      response_type: 'code', client_id: CLIENT_ID, redirect_uri: REDIRECT_URI,
      scope: 'openid', state: 'restart-test',
    });
    keepCookies(res);
    for (let i = 0; i < 15; i++) {
      const location: string|undefined = res.headers.location;
      assert.ok(location, `expected a redirect, got ${res.status}`);
      if (location.startsWith(REDIRECT_URI)) {
        assert.ok(new URL(location).searchParams.get('code'), `no code in ${location}`);
        return 'code';
      }
      const url = new URL(location, 'http://localhost');
      if (url.pathname === '/views/login.html' || url.pathname === '/views/consent.html') {
        const isLogin = url.pathname === '/views/login.html';
        if (isLogin && password == null) return 'login';
        const body = isLogin ? {login: 'bob', password} : {};
        res = await agent.post(`/interaction/${url.searchParams.get('state')}`)
            .set('Cookie', cookieHeader())
            .set('Content-Type', 'application/json')
            .send(JSON.stringify(body));
      } else {
        res = await agent.get(url.pathname + url.search).set('Cookie', cookieHeader());
      }
      keepCookies(res);
    }
    throw new Error('authorization flow did not finish');
  };

  // The admin restart (and a plugin install) rebuild the Express app, and with it the provider,
  // by running the expressCreateServer hooks again. Rebinding the test server's listener would
  // move it to another port, so only the provider's hook is run again, on a scratch app. The
  // provider still mounted on the test server shares the provider storage with the new one, which
  // is what this test is about.
  const restart = async () => {
    const app = require('express')();
    await expressCreateServer('expressCreateServer', {app, server: null} as any, () => {});
  };

  before(async function () { agent = await common.init(); });

  beforeEach(async function () {
    jar.clear();
    settings.loginFailureRateLimiting = {maxPerIp: 0, maxPerAccount: 0};
    settings.users = {bob: {password: 'bob-password', is_admin: true}};
    assert.equal(await authorize('bob-password'), 'code');
    // While nothing changed, the provider's login session is reused without a new login.
    assert.equal(await authorize(null), 'code');
  });

  after(async function () {
    settings.users = originalUsers;
    settings.loginFailureRateLimiting = originalLimiting;
    settings.sso.clients = originalClients;
  });

  it('asks for a new login after a restart that changed the password', async function () {
    settings.users = {bob: {password: 'bob-new-password', is_admin: true}};
    await restart();
    assert.equal(await authorize(null), 'login');
  });

  it('asks for a new login after a restart that kept the account unchanged', async function () {
    await restart();
    assert.equal(await authorize(null), 'login');
  });
});
