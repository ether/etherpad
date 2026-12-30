'use strict';

/**
 * Failed client authentications at the built-in OIDC provider (a wrong
 * client_secret at /oidc/token) are counted per client IP, like failed logins,
 * and refused with 429 + Retry-After once loginFailureRateLimiting.maxPerIp is
 * used up. Successful client authentications never count.
 */

import {strict as assert} from 'assert';
const common = require('../common');
import settings from '../../../node/utils/Settings';
import * as loginFailureLimiter from '../../../node/security/loginFailureLimiter';

const CLIENT_ID = 'client-auth-limit-test-client';
const CLIENT_SECRET = 'client-auth-limit-test-secret';

// Register the client BEFORE the server starts: the OIDC provider is built
// during common.init() with the clients known at that time.
const originalClients = settings.sso.clients;
settings.sso.clients = [...(originalClients || []), {
  client_id: CLIENT_ID,
  client_secret: CLIENT_SECRET,
  grant_types: ['client_credentials'],
  response_types: [],
  redirect_uris: [],
} as {client_id: string}];

describe(__filename, function () {
  this.timeout(60000);
  let agent: any;

  before(async function () { agent = await common.init(); });

  after(function () {
    settings.sso.clients = originalClients;
    loginFailureLimiter.reset();
  });

  beforeEach(function () {
    settings.loginFailureRateLimiting = {windowMs: 900000, maxPerIp: 3, maxPerAccount: 0};
    loginFailureLimiter.reset();
  });

  afterEach(function () { loginFailureLimiter.reset(); });

  const tokenRequest = (secret: string, extra: Record<string, string> = {}) =>
      agent.post('/oidc/token')
          .auth(CLIENT_ID, secret)
          .type('form')
          .send({grant_type: 'client_credentials', scope: 'openid', ...extra});

  it('refuses with 429 once maxPerIp wrong client secrets were tried, even the right one',
      async function () {
        for (let i = 0; i < 3; i++) {
          const res = await tokenRequest(`wrong-secret-${i}`);
          assert.equal(res.status, 401);
          assert.equal(res.body.error, 'invalid_client');
        }
        const res = await tokenRequest(CLIENT_SECRET);
        assert.equal(res.status, 429);
        assert.equal(res.body.error, 'too_many_requests');
        assert.ok(Number(res.headers['retry-after']) > 0, 'Retry-After header missing');
      });

  it('counts parallel wrong secrets before any of them is answered', async function () {
    const results = await Promise.all(
        Array.from({length: 10}, (_, i) => tokenRequest(`parallel-wrong-${i}`)));
    const statuses = results.map((r: any) => r.status).sort();
    assert.equal(statuses.filter((s: number) => s === 401).length, 3, statuses.join(','));
    assert.equal(statuses.filter((s: number) => s === 429).length, 7, statuses.join(','));
  });

  it('does not count successful client authentications', async function () {
    for (let i = 0; i < 5; i++) {
      // The client authenticated; any answer other than 401 means the secret was accepted.
      const res = await tokenRequest(CLIENT_SECRET);
      assert.notEqual(res.status, 401);
      assert.notEqual(res.status, 429);
    }
    const res = await tokenRequest('wrong-secret');
    assert.equal(res.status, 401);
  });

  it('neither counts nor refuses endpoints that do not authenticate a client', async function () {
    // A bad bearer token at userinfo is answered with 401 but is not a client secret.
    for (let i = 0; i < 5; i++) {
      const res = await agent.post('/oidc/me').set('Authorization', 'Bearer not-a-token');
      assert.equal(res.status, 401);
    }
    const ok = await tokenRequest(CLIENT_SECRET);
    assert.notEqual(ok.status, 429);
    // With the counter used up, logout and the authorization endpoint are still served.
    for (let i = 0; i < 3; i++) await tokenRequest(`wrong-secret-${i}`);
    assert.equal((await tokenRequest(CLIENT_SECRET)).status, 429);
    assert.notEqual((await agent.post('/oidc/session/end/confirm').type('form').send({})).status, 429);
    assert.notEqual((await agent.post('/oidc/auth').type('form').send({})).status, 429);
    assert.notEqual((await agent.post('/oidc/me').set('Authorization', 'Bearer x')).status, 429);
  });

  it('does not count failed web logins against client authentication', async function () {
    for (let i = 0; i < 3; i++) await loginFailureLimiter.attempt('::ffff:127.0.0.1', 'someone');
    for (let i = 0; i < 3; i++) await loginFailureLimiter.attempt('127.0.0.1', 'someone');
    const res = await tokenRequest('wrong-secret');
    assert.equal(res.status, 401);
  });
});
