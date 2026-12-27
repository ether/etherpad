'use strict';

/**
 * Unit coverage for the failed-login limiter (src/node/security/loginFailureLimiter.ts).
 */

import {strict as assert} from 'assert';
import settings from '../../../node/utils/Settings';
import * as limiter from '../../../node/security/loginFailureLimiter';

// A failed login: take a point and do not give it back.
const fail = async (ip: string, username?: string) => assert.equal(await limiter.attempt(ip, username), 0);

describe(__filename, function () {
  this.timeout(20000);
  let backup: any;

  beforeEach(function () {
    backup = settings.loginFailureRateLimiting;
    limiter.reset();
  });

  afterEach(function () {
    settings.loginFailureRateLimiting = backup;
    limiter.reset();
  });

  it('refuses an IP after maxPerIp failures until the window expires', async function () {
    settings.loginFailureRateLimiting = {windowMs: 1000, maxPerIp: 2, maxPerAccount: 0};
    await fail('1.2.3.4');
    await fail('1.2.3.4');
    const retryAfter = await limiter.attempt('1.2.3.4');
    assert.ok(retryAfter >= 1 && retryAfter <= 1, `retryAfter was ${retryAfter}`);
    assert.equal(await limiter.attempt('5.6.7.8'), 0);
    await new Promise((resolve) => setTimeout(resolve, 1300));
    assert.equal(await limiter.attempt('1.2.3.4'), 0);
  });

  it('reports the remaining time, not the whole window, as Retry-After', async function () {
    settings.loginFailureRateLimiting = {windowMs: 3000, maxPerIp: 1, maxPerAccount: 0};
    await fail('1.2.3.4');
    await new Promise((resolve) => setTimeout(resolve, 2100));
    assert.equal(await limiter.attempt('1.2.3.4'), 1);
  });

  it('applies the per-account limit from any IP and clears it on success', async function () {
    settings.loginFailureRateLimiting = {windowMs: 60000, maxPerIp: 0, maxPerAccount: 2};
    await fail('1.1.1.1', 'alice');
    await fail('2.2.2.2', 'alice');
    assert.ok(await limiter.attempt('3.3.3.3', 'alice') > 0);
    assert.equal(await limiter.attempt('1.1.1.1', 'bob'), 0);
    await limiter.recordSuccess('3.3.3.3', 'alice');
    assert.equal(await limiter.attempt('3.3.3.3', 'alice'), 0);
  });

  it('keeps case variants of a username apart', async function () {
    settings.loginFailureRateLimiting = {windowMs: 60000, maxPerIp: 0, maxPerAccount: 2};
    await fail('1.1.1.1', 'Admin');
    await fail('1.1.1.1', 'Admin');
    assert.ok(await limiter.attempt('1.1.1.1', 'Admin') > 0);
    // 'admin' is a different account: logging in to it must not clear 'Admin'.
    assert.equal(await limiter.attempt('1.1.1.1', 'admin'), 0);
    await limiter.recordSuccess('1.1.1.1', 'admin');
    assert.ok(await limiter.attempt('1.1.1.1', 'Admin') > 0);
  });

  it('a successful login does not wipe earlier failures from the IP', async function () {
    settings.loginFailureRateLimiting = {windowMs: 60000, maxPerIp: 2, maxPerAccount: 10};
    await fail('9.9.9.9', 'mallory');
    // mallory logs in with a valid account: only that attempt's point is given back.
    assert.equal(await limiter.attempt('9.9.9.9', 'carol'), 0);
    await limiter.recordSuccess('9.9.9.9', 'carol');
    await fail('9.9.9.9', 'dave');
    assert.ok(await limiter.attempt('9.9.9.9', 'dave') > 0);
  });

  it('successful logins never use up the budget', async function () {
    settings.loginFailureRateLimiting = {windowMs: 60000, maxPerIp: 2, maxPerAccount: 2};
    for (let i = 0; i < 20; i++) {
      assert.equal(await limiter.attempt('4.4.4.4', 'erin'), 0);
      await limiter.recordSuccess('4.4.4.4', 'erin');
    }
  });

  it('a refused attempt does not use up the other counter', async function () {
    settings.loginFailureRateLimiting = {windowMs: 60000, maxPerIp: 3, maxPerAccount: 1};
    await fail('4.4.4.4', 'victim');
    for (let i = 0; i < 10; i++) assert.ok(await limiter.attempt('4.4.4.4', 'victim') > 0);
    // Only one point of the IP budget was used, so two more failures are allowed.
    await fail('4.4.4.4', 'x');
    await fail('4.4.4.4', 'y');
    assert.ok(await limiter.attempt('4.4.4.4', 'z') > 0);
  });

  it('keys IPv6 clients on their /56 and a missing IP on one bucket', async function () {
    settings.loginFailureRateLimiting = {windowMs: 60000, maxPerIp: 2, maxPerAccount: 0};
    await fail('2001:db8:0:1::1');
    await fail('2001:db8:0:2::2');
    assert.ok(await limiter.attempt('2001:db8:0:3::3') > 0);
    assert.equal(await limiter.attempt('2001:db8:1:0::1'), 0);
    assert.equal(limiter.ipKey(undefined), limiter.ipKey(''));
  });

  it('hashes usernames to fixed-length keys', function () {
    assert.match(limiter.accountKey('a'.repeat(10000)), /^[0-9a-f]{64}$/);
    assert.notEqual(limiter.accountKey('user'), limiter.accountKey('User'));
    assert.notEqual(limiter.accountKey('user'), limiter.accountKey('users'));
  });

  it('0 disables a counter', async function () {
    settings.loginFailureRateLimiting = {windowMs: 60000, maxPerIp: 0, maxPerAccount: 0};
    for (let i = 0; i < 50; i++) await fail('8.8.8.8', 'erin');
  });

  it('a huge windowMs does not make counters expire at once', async function () {
    settings.loginFailureRateLimiting = {windowMs: 1e12, maxPerIp: 1, maxPerAccount: 0};
    await fail('7.7.7.7');
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.ok(await limiter.attempt('7.7.7.7') > 0);
  });

  it('rebuilds the limiters when the configuration changes', async function () {
    settings.loginFailureRateLimiting = {windowMs: 60000, maxPerIp: 1, maxPerAccount: 0};
    await fail('7.7.7.7');
    assert.ok(await limiter.attempt('7.7.7.7') > 0);
    settings.loginFailureRateLimiting = {windowMs: 60000, maxPerIp: 5, maxPerAccount: 0};
    assert.equal(await limiter.attempt('7.7.7.7'), 0);
  });

  it('counts parallel attempts', async function () {
    settings.loginFailureRateLimiting = {windowMs: 60000, maxPerIp: 3, maxPerAccount: 0};
    const results = await Promise.all(Array.from({length: 20}, () => limiter.attempt('6.6.6.6')));
    assert.equal(results.filter((r) => r === 0).length, 3);
  });
  it('puts malformed IPs in one bucket instead of storing them', async function () {
    assert.equal(limiter.ipKey('x'.repeat(5000)), 'unknown');
    assert.equal(limiter.ipKey('1.2.3.4, 5.6.7.8'), 'unknown');
    assert.equal(limiter.ipKey('1.2.3.4'), '1.2.3.4');
  });

  it('does not give back a point after the window has ended', async function () {
    settings.loginFailureRateLimiting = {windowMs: 1000, maxPerIp: 1, maxPerAccount: 0};
    assert.equal(await limiter.attempt('3.3.3.3', 'slow'), 0);
    await new Promise((resolve) => setTimeout(resolve, 1300));
    // A slow login that started in the old window finishes in the new one.
    await limiter.recordSuccess('3.3.3.3', 'slow');
    await fail('3.3.3.3');
    assert.ok(await limiter.attempt('3.3.3.3') > 0);
  });

  it('counts the API key separately from logins', async function () {
    settings.loginFailureRateLimiting = {windowMs: 60000, maxPerIp: 1, maxPerAccount: 0};
    await fail('2.2.2.2', 'user');
    assert.ok(await limiter.attempt('2.2.2.2', 'user') > 0);
    assert.equal(await limiter.attempt('2.2.2.2', null, 'apikey'), 0);
    assert.ok(await limiter.attempt('2.2.2.2', null, 'apikey') > 0);
  });
});
