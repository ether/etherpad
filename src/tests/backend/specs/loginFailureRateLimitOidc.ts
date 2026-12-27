'use strict';

/**
 * Regression coverage for the failed-login rate limit on the built-in OIDC
 * provider's interactive login (POST /interaction/:uid, prompt 'login').
 *
 * The old defence was only the fixed 1s failure delay, which a client with N
 * parallel connections defeats. These tests pin down that repeated FAILED
 * logins from one IP are refused with 429 + Retry-After and a JSON body
 * {"error":"Too many failed login attempts"} without checking credentials,
 * while successful logins never count.
 *
 * A real interaction is driven: GET /auth starts one (the provider redirects
 * to /interaction/:uid and sets its cookies), then the login form is posted
 * as JSON to that URL, exactly like the embedded login page does.
 */

import {strict as assert} from 'assert';
const common = require('../common');
import settings from '../../../node/utils/Settings';
import * as loginFailureLimiter from '../../../node/security/loginFailureLimiter';

// Register the test client BEFORE the server starts: the OIDC provider is
// built during common.init() with the clients known at that time.
const originalClients = settings.sso.clients;
settings.sso.clients = [{
  client_id: 'login-failure-limit-test-client',
  redirect_uris: ['http://localhost:9001/cb'],
  // oidc-provider requires a secret for the default confidential client auth.
  client_secret: 'login-failure-limit-test-secret',
} as {client_id: string}];

describe(__filename, function () {
  this.timeout(60000);
  let agent: any;
  const originalUsers = settings.users;

  before(async function () { agent = await common.init(); });

  after(function () {
    settings.sso.clients = originalClients;
    settings.users = originalUsers;
    loginFailureLimiter.reset();
  });

  beforeEach(function () {
    // The interactive login verifies against settings.users.
    settings.users = {admin: {password: 'admin-password', is_admin: true}};
    settings.loginFailureRateLimiting = {windowMs: 900000, maxPerIp: 2, maxPerAccount: 0};
    loginFailureLimiter.reset();
  });

  afterEach(function () {
    settings.users = originalUsers;
    loginFailureLimiter.reset();
  });

  // Starts a fresh interaction and returns the uid plus the cookies the
  // provider set, so the login form can be posted back to it.
  const startInteraction = async (): Promise<{uid: string, cookie: string}> => {
    const res = await agent.get('/oidc/auth')
        .query({
          response_type: 'code',
          client_id: 'login-failure-limit-test-client',
          redirect_uri: 'http://localhost:9001/cb',
          scope: 'openid',
          state: 'state-1',
        });
    assert.ok(res.status >= 300 && res.status < 400, `expected a redirect, got ${res.status}`);
    const location: string = res.headers.location;
    const match = location.match(/\/interaction\/([^?/]+)/);
    assert.ok(match != null, `no interaction uid in ${location}`);
    const cookies = res.headers['set-cookie'] || [];
    return {uid: match[1], cookie: cookies.join('; ')};
  };

  const postLogin = (uid: string, cookie: string, login: string, password: string) =>
      agent.post(`/interaction/${uid}`)
          .set('Cookie', cookie)
          .set('Content-Type', 'application/json')
          .send(JSON.stringify({login, password}));

  it('refuses with 429 once maxPerIp failed logins were tried, even with the correct password',
      async function () {
        // Two failed logins exhaust the per-IP budget. Each takes the existing
        // 1s failure delay, which stays untouched.
        for (let i = 0; i < 2; i++) {
          const {uid, cookie} = await startInteraction();
          const res = await postLogin(uid, cookie, 'admin', 'wrong-password');
          assert.equal(res.status, 200);
          assert.deepEqual(res.body, {error: 'Invalid login'});
        }
        // Blocked now: even the CORRECT password is refused without being checked.
        const blocked = await startInteraction();
        const res = await postLogin(blocked.uid, blocked.cookie, 'admin', 'admin-password');
        assert.equal(res.status, 429);
        assert.deepEqual(res.body, {error: 'Too many failed login attempts'});
        assert.ok(Number(res.headers['retry-after']) > 0, 'Retry-After header missing');
      });

  it('does not count successful logins', async function () {
    // A successful interactive login completes the interaction (redirect to
    // the client's redirect_uri with a code). Many of them must not fill the
    // budget, so failures are still answered normally afterwards.
    for (let i = 0; i < 3; i++) {
      const {uid, cookie} = await startInteraction();
      const res = await postLogin(uid, cookie, 'admin', 'admin-password');
      // The login succeeded: the provider continues the authorization flow
      // (redirect), instead of answering {"error":"Invalid login"}.
      assert.ok(res.status >= 300 && res.status < 400, `expected a redirect, got ${res.status}`);
      assert.notDeepEqual(res.body, {error: 'Invalid login'});
    }
    const {uid, cookie} = await startInteraction();
    const res = await postLogin(uid, cookie, 'admin', 'wrong-password');
    assert.equal(res.status, 200);
    assert.deepEqual(res.body, {error: 'Invalid login'});
  });
});
