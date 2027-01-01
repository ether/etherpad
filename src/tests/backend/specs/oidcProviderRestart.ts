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

const CLIENT_ID = 'provider-restart-test-client';
const REDIRECT_URI = 'http://localhost:9001/provider-restart-cb';
const CLIENT_SECRET = 'provider-restart-test-secret';
const RESOURCE = 'http://localhost:9001/';

// Register the client BEFORE the server starts: the OIDC provider is built
// during common.init() with the clients known at that time.
const originalClients = settings.sso.clients;
const testClient = {
  client_id: CLIENT_ID,
  client_secret: CLIENT_SECRET,
  grant_types: ['authorization_code'],
  response_types: ['code'],
  redirect_uris: [REDIRECT_URI],
} as {client_id: string};
const withTestClient = (clients: any) =>
  [...(clients || []).filter((c: any) => c?.client_id !== CLIENT_ID), testClient];
settings.sso.clients = withTestClient(originalClients);

describe(__filename, function () {
  this.timeout(120000);
  let agent: any;
  let lastCode: string|null = null;
  const originalUsers = settings.users;
  const originalLimiting = settings.loginFailureRateLimiting;
  const originalAuthMethod = settings.authenticationMethod;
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
      scope: 'openid', state: 'restart-test', resource: RESOURCE,
    });
    keepCookies(res);
    for (let i = 0; i < 15; i++) {
      const location: string|undefined = res.headers.location;
      assert.ok(location, `expected a redirect, got ${res.status}`);
      if (location.startsWith(REDIRECT_URI)) {
        lastCode = new URL(location).searchParams.get('code');
        assert.ok(lastCode, `no code in ${location}`);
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

  // The restart the admin page and plugin installs use: it closes the HTTP server and builds the
  // Express app, and with it the OIDC provider, again. The test server listens on a port chosen
  // at startup, so the restart is pinned to that port to keep the test agent working.
  const restart = async (withClient = true) => {
    const port = settings.port;
    // Other specs put back the clients they found, so register this one again for the new provider.
    if (withClient) settings.sso.clients = withTestClient(settings.sso.clients);
    settings.port = Number(new URL(common.baseUrl).port);
    // The restart also rebuilds the import/export rate limiter from the current settings, which a
    // settings reload in an earlier spec may have put back to the production limit. Build it with
    // the limit the test runner started the server with, so the specs that follow are unaffected.
    const importExportRateLimiting = settings.importExportRateLimiting;
    settings.importExportRateLimiting = {max: 999999};
    try {
      await require('../../../node/hooks/express').restartServer();
    } finally {
      settings.port = port;
      settings.importExportRateLimiting = importExportRateLimiting;
    }
  };

  before(async function () { agent = await common.init(); });

  beforeEach(async function () {
    jar.clear();
    settings.loginFailureRateLimiting = {maxPerIp: 0, maxPerAccount: 0};
    settings.authenticationMethod = 'sso';
    settings.users = {bob: {password: 'bob-password', is_admin: true}};
    assert.equal(await authorize('bob-password'), 'code');
    // While nothing changed, the provider's login session is reused without a new login.
    assert.equal(await authorize(null), 'code');
  });

  after(async function () {
    settings.users = originalUsers;
    settings.loginFailureRateLimiting = originalLimiting;
    settings.authenticationMethod = originalAuthMethod;
    settings.sso.clients = originalClients;
    // Leave a provider built from the restored settings for the specs that follow.
    await restart(false);
  });

  const exchange = (code: string|null) => agent.post('/oidc/token')
      .auth(CLIENT_ID, CLIENT_SECRET)
      .type('form')
      .send({grant_type: 'authorization_code', code, redirect_uri: REDIRECT_URI,
        resource: RESOURCE});

  it('asks for a new login after a restart that changed the password', async function () {
    settings.users = {bob: {password: 'bob-new-password', is_admin: true}};
    await restart();
    assert.equal(await authorize(null), 'login');
  });

  it('asks for a new login after a restart that kept the account unchanged', async function () {
    await restart();
    assert.equal(await authorize(null), 'login');
  });

  it('issues working API tokens after the restart', async function () {
    await restart();
    assert.equal(await authorize('bob-password'), 'code');
    const res = await exchange(lastCode);
    assert.equal(res.status, 200, JSON.stringify(res.body));
    await agent.get('/api/1.3.1/listAllPads')
        .set('Authorization', `Bearer ${res.body.access_token}`)
        .expect(200);
  });

  it('refuses an access token and a code issued before the restart', async function () {
    const before = await exchange(lastCode);
    assert.equal(before.status, 200, JSON.stringify(before.body));
    await agent.get('/api/1.3.1/listAllPads')
        .set('Authorization', `Bearer ${before.body.access_token}`)
        .expect(200);
    assert.equal(await authorize(null), 'code');
    const unusedCode = lastCode;
    await restart();
    await agent.get('/api/1.3.1/listAllPads')
        .set('Authorization', `Bearer ${before.body.access_token}`)
        .expect(401);
    const res = await exchange(unusedCode);
    assert.equal(res.status, 400, JSON.stringify(res.body));
    assert.equal(res.body.error, 'invalid_grant');
  });
});
