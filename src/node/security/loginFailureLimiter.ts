/**
 * Rate limiting of repeated FAILED login attempts.
 *
 * The existing per-request failure delay (webaccess.authnFailureDelayMs and
 * OAUTH_LOGIN_FAILURE_DELAY_MS) slows a single client down, but a client that
 * opens many parallel connections still gets one guess per connection. This
 * module adds a hard limit on top of the delay: two counters over a time
 * window, one per client IP and one per account (username). Once either
 * counter is used up, the request is refused with HTTP 429 (and a Retry-After
 * header) without checking the submitted credentials, until the window frees
 * up.
 *
 * Each login attempt takes a point up front (attempt()), before the
 * credentials are checked, so parallel requests cannot all pass the check
 * before any failure is counted. A successful login gives the point back
 * (recordSuccess()) and clears the account's counter, so only failures
 * count. It does not clear the per-IP counter: an attacker holding one valid
 * account must not be able to reset the IP limit.
 *
 * Counters live in rate-limiter-flexible's in-memory store, so entries expire
 * with the window. The configuration is read at request time (an admin can
 * reload settings in-process); the limiters are rebuilt when it changes.
 */

import crypto from 'node:crypto';
import net from 'node:net';
import {RateLimiterMemory, RateLimiterRes} from 'rate-limiter-flexible';
import log4js from 'log4js';
import settings from '../utils/Settings';
import {anonymizeIp} from '../utils/anonymizeIp';
const {ipKeyGenerator} = require('express-rate-limit');

const logger = log4js.getLogger('http');

// Defaults, mirroring `loginFailureRateLimiting` in Settings.ts. Used when a
// value is missing or not a number.
const DEFAULT_WINDOW_MS = 900000;
const DEFAULT_MAX_PER_IP = 100;
const DEFAULT_MAX_PER_ACCOUNT = 50;
// setTimeout (used by the in-memory store to expire keys) overflows above
// this, which would expire every counter at once.
const MAX_WINDOW_MS = 2147483647;

/**
 * Fixed-length key for the per-account counter. Usernames are unbounded, so
 * the raw value is not stored. The name is used exactly as given: the built-in
 * logins treat 'Admin' and 'admin' as different accounts, and a login to one
 * must not clear the other's failures.
 */
export const accountKey = (username: string): string =>
    crypto.createHash('sha256').update(String(username), 'utf8').digest('hex');

/**
 * Key for the per-IP counter. An IPv6 client is keyed on its /56 so it cannot
 * get a fresh budget per address. A missing or malformed IP (for example an
 * arbitrary X-Forwarded-For value with trustProxy on) shares one bucket.
 */
export const ipKey = (ip: unknown): string => {
  if (typeof ip !== 'string' || net.isIP(ip) === 0) return 'unknown';
  try {
    return ipKeyGenerator(ip);
  } catch (err) {
    return 'unknown';
  }
};

const usernameKey = (username: unknown): string | null => {
  if (username == null) return null;
  try {
    const s = String(username);
    return s === '' ? null : accountKey(s);
  } catch (err) {
    return null; // a value that cannot be turned into a string has no account
  }
};

type Limiter = {limiter: RateLimiterMemory, points: number};
type Limiters = {ip?: Limiter, apiIp?: Limiter, oidcClientIp?: Limiter, account?: Limiter};
let cached: {signature: string, limiters: Limiters} | null = null;

const getLimiters = (): Limiters => {
  const cfg: any = settings.loginFailureRateLimiting ?? {};
  const signature = JSON.stringify([cfg.windowMs, cfg.maxPerIp, cfg.maxPerAccount]);
  if (cached != null && cached.signature === signature) return cached.limiters;
  const num = (value: unknown, fallback: number) =>
    typeof value === 'number' && Number.isFinite(value) ? value : fallback;
  let windowMs = num(cfg.windowMs, DEFAULT_WINDOW_MS);
  if (windowMs <= 0) windowMs = DEFAULT_WINDOW_MS;
  windowMs = Math.min(windowMs, MAX_WINDOW_MS);
  const duration = Math.max(1, Math.floor(windowMs / 1000));
  const build = (max: number, keyPrefix: string): Limiter | undefined => {
    const points = Math.floor(max);
    if (!(points > 0)) return undefined;
    return {limiter: new RateLimiterMemory({points, duration, keyPrefix}), points};
  };
  const limiters: Limiters = {
    ip: build(num(cfg.maxPerIp, DEFAULT_MAX_PER_IP), 'loginFailureIp'),
    // The HTTP API key has its own per-IP counter, so failed web logins from
    // an IP do not stop API calls from it, and the other way round.
    apiIp: build(num(cfg.maxPerIp, DEFAULT_MAX_PER_IP), 'loginFailureApiIp'),
    // Client authentication at the built-in OIDC provider (client_secret) is counted on its own
    // too, for the same reason.
    oidcClientIp: build(num(cfg.maxPerIp, DEFAULT_MAX_PER_IP), 'loginFailureOidcClientIp'),
    account: build(num(cfg.maxPerAccount, DEFAULT_MAX_PER_ACCOUNT), 'loginFailureAccount'),
  };
  cached = {signature, limiters};
  return limiters;
};

/**
 * Drops all counters. For tests only.
 */
export const reset = () => { cached = null; };

export type Scope = 'login' | 'apikey' | 'oidcclient';

const ipLimiterFor = (limiters: Limiters, scope: Scope): Limiter | undefined => {
  if (scope === 'apikey') return limiters.apiIp;
  if (scope === 'oidcclient') return limiters.oidcClientIp;
  return limiters.ip;
};

/**
 * Call before checking submitted credentials. Takes one point from the
 * client IP's counter and (when a username is given) from the account's
 * counter. Returns 0 when the attempt may go ahead, or the number of seconds
 * to send as Retry-After when it must be refused with 429.
 */
export const attempt = async (ip: unknown, username?: unknown,
                              scope: Scope = 'login'): Promise<number> => {
  const limiters = getLimiters();
  const ipLimiter = ipLimiterFor(limiters, scope);
  const accountLimiter = scope === 'login' ? limiters.account : undefined;
  const targets: Array<[Limiter, string, string]> = [];
  if (ipLimiter != null) targets.push([ipLimiter, ipKey(ip), 'IP address']);
  const aKey = usernameKey(username);
  if (accountLimiter != null && aKey != null) targets.push([accountLimiter, aKey, 'account']);
  const taken: Array<[Limiter, string]> = [];
  let retryAfterMs = 0;
  for (const [l, key, what] of targets) {
    try {
      await l.limiter.consume(key, 1);
      taken.push([l, key]);
    } catch (res) {
      // A store error is not a reason to lock anyone out: fail open.
      if (!(res instanceof RateLimiterRes)) continue;
      retryAfterMs = Math.max(retryAfterMs, res.msBeforeNext);
      if (res.consumedPoints === l.points + 1) {
        const attempts = scope === 'oidcclient' ? 'OIDC client authentications' : 'logins';
        logger.warn(`Too many failed ${attempts} for this ${what}; refusing further ${attempts} ` +
                    `from IP ${anonymizeIp(typeof ip === 'string' ? ip : '', settings.ipLogging)} ` +
                    `for ${Math.ceil(res.msBeforeNext / 1000)} s`);
      }
      // Stop here: a refused request must not create entries in the other
      // counter (an attacker could otherwise fill memory with new usernames).
      break;
    }
  }
  if (retryAfterMs === 0) return 0;
  // A refused request is not a guess: give back what it took elsewhere.
  for (const [l, key] of taken) {
    try { await l.limiter.reward(key, 1); } catch (err) { /* ignore */ }
  }
  return Math.max(1, Math.ceil(retryAfterMs / 1000));
};

/**
 * Call after a successful login that was started with attempt(). Gives back
 * the point the attempt took from the IP counter and, when given the username
 * that was actually authenticated, clears that account's counter. Earlier
 * failures from the IP stay counted.
 */
export const recordSuccess = async (ip: unknown, username?: unknown,
                                    scope: Scope = 'login'): Promise<void> => {
  const limiters = getLimiters();
  const ipLimiter = ipLimiterFor(limiters, scope);
  const accountLimiter = scope === 'login' ? limiters.account : undefined;
  try {
    if (ipLimiter != null) {
      // Only give back a point that is still counted: rewarding a key whose
      // window has ended would start the next window with extra budget.
      const key = ipKey(ip);
      const res = await ipLimiter.limiter.get(key);
      if (res != null && res.consumedPoints > 0) await ipLimiter.limiter.reward(key, 1);
    }
    const aKey = usernameKey(username);
    if (accountLimiter != null && aKey != null) await accountLimiter.limiter.delete(aKey);
  } catch (err) {
    // ignore store errors
  }
};
