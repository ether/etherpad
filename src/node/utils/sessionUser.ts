'use strict';

/**
 * Re-validation of session users that were created by Etherpad's built-in HTTP basic
 * authentication against `settings.users`.
 *
 * A session is long lived (rolling, 10 days by default) and survives restarts, so a session
 * cookie used to keep whatever privileges the account had at login time forever: an operator who
 * lowered `is_admin`, changed the password or deleted the account in settings.json did not affect
 * sessions that were already established. Every authorization decision therefore re-checks the
 * session user against the LIVE `settings.users` here (settings.users is replaced wholesale on
 * reload, so it must never be cached).
 *
 * Session users that an `authenticate` plugin hook put into the session are left alone: their
 * lifecycle belongs to the plugin (ep_hash_auth, ep_openid_connect, LDAP, ...). They are only
 * treated as invalid when no plugin registers an `authenticate` hook at all, because then such a
 * user cannot have been produced by anything but the built-in login of an older version.
 */

import crypto from 'node:crypto';
import settings from './Settings';

const pluginDefs = require('../../static/js/pluginfw/plugin_defs');

// Property that marks a session user as having been derived from settings.users by the built-in
// basic-auth login. Sessions written before this fix do not have it.
export const SETTINGS_USERS_MARKER = 'fromSettingsUsers';
// Session property holding the credential fingerprint ({salt, derived}, base64) taken at login.
export const CREDENTIAL_FINGERPRINT_KEY = 'credentialFingerprint';

const SCRYPT_KEYLEN = 32;
const SALT_BYTES = 16;
// Upper bound for the in-process verification cache. scrypt is deliberately expensive, so results
// are memoized; the cache is keyed by the current password too, so a changed password misses.
const VERIFY_CACHE_MAX_ENTRIES = 10000;
const verifyCache = new Map<string, boolean>();

// Names that must never be looked up in settings.users: they exist on Object.prototype and would
// otherwise resolve to something that is not an account.
const PROTOTYPE_KEYS = ['__proto__', 'constructor', 'prototype'];

const hasOwn = (obj: any, key: string): boolean =>
    obj != null && Object.prototype.hasOwnProperty.call(obj, key);

/** The live settings.users entry for `username`, or null when there is no such account. */
const currentAccount = (username: unknown): any|null => {
  const users = settings.users;
  if (users == null || typeof username !== 'string' || username === '') return null;
  if (PROTOTYPE_KEYS.indexOf(username) >= 0) return null;
  if (!hasOwn(users, username)) return null;
  const entry = (users as any)[username];
  return entry != null && typeof entry === 'object' ? entry : null;
};

/**
 * The secret the fingerprint was taken over: the configured password, falling back to a hash for
 * accounts that carry one instead. Returns null when the account has nothing usable, which counts
 * as "no longer able to log in".
 */
const credentialSecret = (entry: any): string|null => {
  for (const key of ['password', 'hash']) {
    const value = entry?.[key];
    if (typeof value === 'string' && value !== '') return value;
  }
  return null;
};

/** Derives a fingerprint of `secret` with a fresh random salt. Never stores the secret itself. */
export const createCredentialFingerprint = (secret: string): {salt: string, derived: string} => {
  const salt = crypto.randomBytes(SALT_BYTES);
  const derived = crypto.scryptSync(secret, salt, SCRYPT_KEYLEN);
  return {salt: salt.toString('base64'), derived: derived.toString('base64')};
};

/** True when `secret` still produces the stored fingerprint. */
const verifyFingerprint = (fingerprint: any, secret: string): boolean => {
  if (fingerprint == null || typeof fingerprint !== 'object') return false;
  const {salt, derived} = fingerprint;
  if (typeof salt !== 'string' || typeof derived !== 'string' || salt === '' || derived === '') {
    return false;
  }
  // The key includes the current password, so changing the password can never hit a stale entry.
  const cacheKey = crypto.createHash('sha256')
      .update(`${salt}\u0000${derived}\u0000${secret}`, 'utf8').digest('hex');
  const cached = verifyCache.get(cacheKey);
  if (cached !== undefined) return cached;
  let ok = false;
  try {
    const saltBuf = Buffer.from(salt, 'base64');
    const derivedBuf = Buffer.from(derived, 'base64');
    if (saltBuf.length > 0 && derivedBuf.length > 0) {
      const candidate = crypto.scryptSync(secret, saltBuf, derivedBuf.length);
      ok = candidate.length === derivedBuf.length && crypto.timingSafeEqual(candidate, derivedBuf);
    }
  } catch (err) {
    // A malformed fingerprint (hand-edited session, truncated base64) fails closed.
    ok = false;
  }
  if (verifyCache.size >= VERIFY_CACHE_MAX_ENTRIES) verifyCache.clear();
  verifyCache.set(cacheKey, ok);
  return ok;
};

/**
 * Whether `session` is a session that express-session loaded from the store (it carries its id and
 * its prototype methods). Bare objects handed to these functions - by a plugin, or by a caller that
 * only wants the account check - are not sessions and are never subject to the legacy rule below.
 */
const isLoadedSession = (session: any): boolean =>
    session != null && (session.id != null || typeof session.regenerate === 'function');

/** Whether any plugin registered an `authenticate` hook (i.e. plugins may own session users). */
export const anyAuthenticateHookRegistered = (): boolean => {
  const hooks = pluginDefs?.hooks?.authenticate;
  if (Array.isArray(hooks)) return hooks.length > 0;
  return hooks != null;
};

/**
 * Builds the session user for a successful built-in basic-auth login: a copy of the account entry
 * without its secret, marked as coming from settings.users and carrying a fingerprint of the
 * password that was just verified. Returns null when the account has no usable credential.
 */
export const buildSessionUserFromSettings = (username: string): any|null => {
  const entry = currentAccount(username);
  if (entry == null) return null;
  const secret = credentialSecret(entry);
  if (secret == null) return null;
  const user: any = {...entry};
  delete user.password;
  delete user.hash;
  user[SETTINGS_USERS_MARKER] = true;
  user[CREDENTIAL_FINGERPRINT_KEY] = createCredentialFingerprint(secret);
  return user;
};

// Session properties that survive a privilege refresh: they describe the session, not the account.
const SESSION_OWNED_KEYS = [
  'username', SETTINGS_USERS_MARKER, CREDENTIAL_FINGERPRINT_KEY, 'padAuthorizations',
];

/**
 * Re-checks `session.user` against the live settings.users. Returns false (and deletes
 * session.user) when the session user is no longer valid; the caller decides what else to do
 * (regenerate the session, answer 401, drop the socket, ...).
 */
export const revalidateSessionUser = (session: any): boolean => {
  if (session == null) return true;
  const user = session.user;
  if (user == null) return true;
  if (user[SETTINGS_USERS_MARKER] !== true) {
    // Not produced by the built-in login. Leave it to the plugin that created it - unless no
    // plugin registers an `authenticate` hook, in which case a stored session can only be one that
    // was logged in before this fix existed, and its privileges can no longer be traced back to an
    // account. Such a session has to log in once more.
    if (anyAuthenticateHookRegistered() || !isLoadedSession(session)) return true;
    delete session.user;
    return false;
  }
  const entry = currentAccount(user.username);
  if (entry == null) {
    // The account was removed (or renamed) in settings.json.
    delete session.user;
    return false;
  }
  const secret = credentialSecret(entry);
  if (secret == null || !verifyFingerprint(user[CREDENTIAL_FINGERPRINT_KEY], secret)) {
    // The password (or hash) changed since the login.
    delete session.user;
    return false;
  }
  // The account still exists with the same credential: refresh the privileges from the current
  // entry, dropping flags the session picked up from an older entry.
  const wasAdmin = !!user.is_admin;
  const wasReadOnly = !!user.readOnly;
  for (const key of Object.keys(user)) {
    if (SESSION_OWNED_KEYS.indexOf(key) >= 0) continue;
    if (!hasOwn(entry, key)) delete user[key];
  }
  for (const [key, value] of Object.entries(entry)) {
    if (key === 'password' || key === 'hash') continue;
    user[key] = value;
  }
  if (!!user.is_admin !== wasAdmin || !!user.readOnly !== wasReadOnly) {
    // Grants stored under the old privileges were granted by someone else's rules.
    delete user.padAuthorizations;
  }
  return true;
};

// Exported for tests only.
export const clearVerifyCache = (): void => {
  verifyCache.clear();
};
