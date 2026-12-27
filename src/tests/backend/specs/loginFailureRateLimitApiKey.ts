'use strict';

/**
 * Regression coverage for the failed-login rate limit on the HTTP API key
 * check (APIHandler.ts, authenticationMethod 'apikey'). The check used to have
 * no delay and no limit at all, so a client could guess the key with as many
 * parallel connections per second as it liked.
 *
 * These tests pin down that wrong keys are counted per client IP and refused
 * with 429 (+ Retry-After) once the limit is reached, while requests without a
 * key never count and correct keys are not blocked while under the limit.
 */

import {strict as assert} from 'assert';
const common = require('../common');
import fs from 'fs';
import os from 'os';
import path from 'path';
import settings from '../../../node/utils/Settings';
import {argv} from '../../../node/utils/Cli';
import {loadApiKey} from '../../../node/handler/APIKeyHandler';
import * as loginFailureLimiter from '../../../node/security/loginFailureLimiter';

const key = 'login-failure-rate-limit-test-key';

describe(__filename, function () {
  this.timeout(30000);
  const originalAuthMethod = settings.authenticationMethod;
  const originalApikeyArg = argv.apikey;
  const originalLimiting = settings.loginFailureRateLimiting;
  let agent: any;
  let tmpDir: string;

  before(async function () {
    agent = await common.init();
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'etherpad-login-limit-'));
    argv.apikey = path.join(tmpDir, 'APIKEY.txt');
    fs.writeFileSync(argv.apikey, key, 'utf8');
    settings.authenticationMethod = 'apikey';
    loadApiKey();
  });

  after(function () {
    settings.authenticationMethod = originalAuthMethod;
    if (originalApikeyArg === undefined) delete argv.apikey;
    else argv.apikey = originalApikeyArg;
    loadApiKey();
    settings.loginFailureRateLimiting = originalLimiting;
    loginFailureLimiter.reset();
    fs.rmSync(tmpDir, {recursive: true, force: true});
  });

  beforeEach(function () {
    settings.loginFailureRateLimiting = {windowMs: 900000, maxPerIp: 3, maxPerAccount: 0};
    loginFailureLimiter.reset();
  });

  afterEach(function () {
    loginFailureLimiter.reset();
  });

  it('does not block correct keys while under the limit', async function () {
    for (let i = 0; i < 5; i++) {
      await agent.get('/api/2/checkToken').set('apikey', key).expect(200);
    }
  });

  it('refuses with 429 once maxPerIp wrong keys were tried', async function () {
    for (let i = 0; i < 3; i++) {
      await agent.get('/api/2/checkToken?apikey=wrong').expect(401);
    }
    const res = await agent.get('/api/2/checkToken?apikey=wrong');
    assert.equal(res.status, 429);
    assert.ok(Number(res.headers['retry-after']) > 0, 'Retry-After header missing');
    // Even the correct key is refused while the window is exhausted.
    assert.equal((await agent.get('/api/2/checkToken').set('apikey', key)).status, 429);
  });

  it('does not count requests without a key', async function () {
    for (let i = 0; i < 6; i++) {
      await agent.get('/api/2/checkToken').expect(401);
    }
    // The budget is untouched: wrong keys are still answered normally.
    await agent.get('/api/2/checkToken?apikey=wrong').expect(401);
    await agent.get('/api/2/checkToken?apikey=wrong').expect(401);
    await agent.get('/api/2/checkToken?apikey=wrong').expect(401);
    assert.equal((await agent.get('/api/2/checkToken?apikey=wrong')).status, 429);
  });

  it('lets the client in again once the window expired', async function () {
    settings.loginFailureRateLimiting = {windowMs: 1000, maxPerIp: 1, maxPerAccount: 0};
    await agent.get('/api/2/checkToken?apikey=wrong').expect(401);
    assert.equal((await agent.get('/api/2/checkToken?apikey=wrong')).status, 429);
    await new Promise((resolve) => setTimeout(resolve, 1300));
    await agent.get('/api/2/checkToken').set('apikey', key).expect(200);
  });
});
