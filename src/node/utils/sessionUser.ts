'use strict';

/**
 * Re-validation of session users against the live `settings.users`.
 *
 * A session is long lived (rolling, 10 days by default) and survives restarts, so a session
 * cookie used to keep whatever privileges the account had at login time: an operator who lowered
 * `is_admin`, changed the password or deleted the account in settings.json did not affect sessions
 * that were already established. Every authorization decision therefore re-checks the session user
 * here, against the LIVE `settings.users` (reloadSettings() replaces it, so it is never
 * cached).
 *
 * Session users carry a provenance stamp set by webaccess.ts at authentication time:
 *  - built-in basic-auth login: SETTINGS_USERS_MARKER plus a credential fingerprint;
 *  - an `authenticate` plugin hook: AUTH_SOURCE_KEY = 'plugin'. These are the plugin's business
 *    and are left alone.
 * A session user with neither stamp was created before this check existed (or by a plugin outside
 * the authenticate hook); see revalidateSessionUser for how those are treated.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import log4js from 'log4js';
import settings from './Settings';

const logger = log4js.getLogger('sessionUser');

// Marks a session user derived from settings.users by the built-in basic-auth login.
export const SETTINGS_USERS_MARKER = 'fromSettingsUsers';
// Session user property holding the credential fingerprint taken at login.
export const CREDENTIAL_FINGERPRINT_KEY = 'credentialFingerprint';
// Session user property naming who authenticated it; 'plugin' for an authenticate hook.
export const AUTH_SOURCE_KEY = 'authSource';

// Version prefix of the fingerprint format. Anything else (an older format, a hand-edited
// session) is treated as a mismatch.
const FINGERPRINT_VERSION = 'h1';

// Names that must never be used as keys: they exist on Object.prototype.
const PROTOTYPE_KEYS = ['__proto__', 'constructor', 'prototype'];

// Session user properties that describe the session, not the account. A privilege refresh never
// copies them from the settings entry and never deletes them.
const SESSION_OWNED_KEYS = [
  'username', SETTINGS_USERS_MARKER, CREDENTIAL_FINGERPRINT_KEY, AUTH_SOURCE_KEY,
  'padAuthorizations',
];

const hasOwn = (obj: any, key: string): boolean =>
  obj != null && Object.prototype.hasOwnProperty.call(obj, key);

// ---------------------------------------------------------------------------------------------
// Fingerprint key. The fingerprint is an HMAC keyed by a secret kept in a file, not in the
// database, so the session store alone (a database dump or backup) holds nothing that can be
// attacked offline to recover a password.
// ---------------------------------------------------------------------------------------------

let fingerprintKey: Buffer|null = null;

/** Path of the file holding the fingerprint key. Exported for tests. */
export const fingerprintKeyPath = (): string =>
  path.join(settings.root, 'var', 'session-credential.key');

const KEY_BYTES = 32;

// Reads the key file, creating it when it is missing and replacing it when it is too short.
// Returns null (after logging why) when that is not possible.
const readOrCreateKeyFile = (file: string): Buffer|null => {
  let existing: Buffer|null = null;
  try {
    existing = fs.readFileSync(file);
  } catch (err: any) {
    if (err?.code !== 'ENOENT') {
      logger.warn(`Cannot read ${file} (${err?.code ?? err}); using a temporary key. ` +
          'Sessions from the built-in login must log in again after a restart.');
      return null;
    }
  }
  if (existing != null && existing.length >= KEY_BYTES) return existing;
  if (existing != null) {
    let regularFile = false;
    try { regularFile = fs.lstatSync(file).isFile(); } catch (statErr) { /* treated as not regular */ }
    if (!regularFile) {
      // A symlink (or other non-regular file) is managed by the operator: never replace it.
      logger.warn(`${file} is shorter than ${KEY_BYTES} bytes and not a regular file; using a ` +
          'temporary key. Sessions from the built-in login must log in again after a restart.');
      return null;
    }
    logger.warn(`${file} is shorter than ${KEY_BYTES} bytes; replacing it with a new key. ` +
        'Sessions from the built-in login must log in again.');
  }
  const key = crypto.randomBytes(KEY_BYTES);
  // Written to a temporary file first and then moved into place, so that another process starting
  // at the same time never reads a partly written key.
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  try {
    fs.mkdirSync(path.dirname(file), {recursive: true});
    fs.writeFileSync(tmp, key, {flag: 'wx', mode: 0o600});
    if (existing == null) {
      // A link never replaces a key that another process created in the meantime.
      try {
        fs.linkSync(tmp, file);
      } catch (linkErr: any) {
        if (linkErr?.code !== 'EEXIST') {
          // No hard links here (the error code varies by filesystem and platform): create the file
          // directly. 'wx' never replaces a key that another process created in the meantime.
          try {
            fs.writeFileSync(file, key, {flag: 'wx', mode: 0o600});
          } catch (writeErr: any) {
            if (writeErr?.code !== 'EEXIST') throw writeErr;
          }
        }
        // EEXIST: another process created it first; theirs is read below.
      }
    } else {
      // Replace the short file.
      fs.renameSync(tmp, file);
    }
  } catch (writeErr: any) {
    logger.warn(`Cannot create ${file} (${writeErr?.code ?? writeErr}); using a temporary ` +
        'key. Sessions from the built-in login must log in again after a restart.');
    return null;
  } finally {
    try { fs.unlinkSync(tmp); } catch (unlinkErr) { /* moved into place or never created */ }
  }
  // Use what is on disk now: another process may have written its key first.
  try {
    const onDisk = fs.readFileSync(file);
    if (onDisk.length >= KEY_BYTES) return onDisk;
  } catch (readErr) { /* handled below */ }
  logger.warn(`Cannot read back ${file}; using a temporary key. ` +
      'Sessions from the built-in login must log in again after a restart.');
  return null;
};

const loadFingerprintKey = (): Buffer => {
  if (fingerprintKey != null) return fingerprintKey;
  // Fail closed: a per-process key only means older sessions no longer match.
  fingerprintKey = readOrCreateKeyFile(fingerprintKeyPath()) ?? crypto.randomBytes(KEY_BYTES);
  return fingerprintKey;
};

/** Forgets the loaded key so the next use reads the file again. For tests only. */
export const resetFingerprintKeyForTests = (): void => {
  fingerprintKey = null;
  passwordDigests.clear();
};

// scrypt of each configured password, keyed by the password itself. Only passwords from
// settings.users are ever passed in (never what a client sends), so the map holds at most one entry
// per account and the scrypt cost is paid once per account and process, not per request. It lives
// in memory only, next to settings.users, which holds the same passwords in clear.
const PASSWORD_DIGEST_CACHE_MAX = 1000;
const passwordDigests = new Map<string, Buffer>();
// The settings.users object the cached digests were made for. reloadSettings() replaces it, and the
// cache is then emptied so that old passwords do not stay in memory.
let passwordDigestsUsers: unknown = null;

// UTF-16LE keeps every code unit as it is, like the login's password comparison in webaccess.ts:
// UTF-8 would turn a lone surrogate into U+FFFD, so changing a password from "\ud800" to "\ufffd"
// would not change the fingerprint.
const passwordDigest = (secret: string): Buffer => {
  if (passwordDigestsUsers !== settings.users) {
    passwordDigests.clear();
    passwordDigestsUsers = settings.users;
  }
  const cached = passwordDigests.get(secret);
  if (cached != null) return cached;
  const digest = crypto.scryptSync(Buffer.from(secret, 'utf16le'), loadFingerprintKey(), 32);
  if (passwordDigests.size >= PASSWORD_DIGEST_CACHE_MAX) passwordDigests.clear();
  passwordDigests.set(secret, digest);
  return digest;
};

// HMAC, keyed by the file key, over the user name and the scrypt digest of the password.
const fingerprintOf = (username: string, secret: string): string => {
  const mac = crypto.createHmac('sha256', loadFingerprintKey())
      .update(Buffer.from(`${username}\u0000`, 'utf16le'))
      .update(passwordDigest(secret))
      .digest('base64');
  return `${FINGERPRINT_VERSION}:${mac}`;
};

const fingerprintMatches = (stored: unknown, username: string, secret: string): boolean => {
  if (typeof stored !== 'string' || !stored.startsWith(`${FINGERPRINT_VERSION}:`)) return false;
  const want = Buffer.from(fingerprintOf(username, secret), 'utf8');
  const got = Buffer.from(stored, 'utf8');
  return want.length === got.length && crypto.timingSafeEqual(want, got);
};

// ---------------------------------------------------------------------------------------------
// Accounts
// ---------------------------------------------------------------------------------------------

/** The live settings.users entry for `username`, or null when there is no such account. */
const currentAccount = (username: unknown): any|null => {
  const users = settings.users;
  if (users == null || typeof username !== 'string' || username === '') return null;
  if (PROTOTYPE_KEYS.includes(username)) return null;
  if (!hasOwn(users, username)) return null;
  const entry = (users as any)[username];
  return entry != null && typeof entry === 'object' ? entry : null;
};

/** The password the built-in login checks, or null when the account cannot log in with one. */
const accountPassword = (entry: any): string|null => {
  const value = entry?.password;
  if (value == null) return null;
  const text = value.toString();
  return text === '' ? null : text;
};

// Loaded lazily: plugin_defs is a CommonJS .ts module that a top-level require() cannot resolve
// when this file is loaded as an ES module (vitest).
let pluginDefs: any = undefined;
const getPluginDefs = (): any => {
  if (pluginDefs === undefined) {
    try {
      pluginDefs = require('../../static/js/pluginfw/plugin_defs');
    } catch (err) {
      pluginDefs = null;
    }
  }
  return pluginDefs;
};

/** Whether any plugin registers an `authenticate` hook. */
export const anyAuthenticateHookRegistered = (): boolean => {
  const hooks = getPluginDefs()?.hooks?.authenticate;
  if (Array.isArray(hooks)) return hooks.length > 0;
  return hooks != null;
};

/**
 * Whether `session` was loaded by express-session (it has an id or its prototype methods). Bare
 * objects handed to these functions are not stored sessions and are never treated as legacy.
 */
const isLoadedSession = (session: any): boolean =>
  session != null && (session.id != null || typeof session.regenerate === 'function');

/**
 * Builds the session user for a successful built-in basic-auth login: a copy of the account
 * without its password, marked as coming from settings.users and carrying a fingerprint of the
 * password that was just checked. Returns null when the account has no usable password.
 */
export const buildSessionUserFromSettings = (username: string): any|null => {
  const entry = currentAccount(username);
  if (entry == null) return null;
  const secret = accountPassword(entry);
  if (secret == null) return null;
  const user: any = {};
  for (const [key, value] of Object.entries(entry)) {
    if (PROTOTYPE_KEYS.includes(key) || key === 'password' || key === 'hash') continue;
    if (SESSION_OWNED_KEYS.includes(key)) continue;
    user[key] = value;
  }
  user.username = username;
  user[SETTINGS_USERS_MARKER] = true;
  user[CREDENTIAL_FINGERPRINT_KEY] = fingerprintOf(username, secret);
  return user;
};

/** Stamps a session user created by an `authenticate` plugin hook. */
export const markPluginSessionUser = (user: any): void => {
  if (user == null || typeof user !== 'object') return;
  if (user[SETTINGS_USERS_MARKER] === true) return;
  user[AUTH_SOURCE_KEY] = 'plugin';
};

/**
 * Re-checks `session.user` against the live settings.users. Returns false (and deletes
 * session.user) when the session user is no longer valid; the caller decides what else to do
 * (regenerate the session, answer 401, drop the socket, ...).
 */
export const revalidateSessionUser = (session: any): boolean => {
  if (session == null) return true;
  const user = session.user;
  if (user == null || typeof user !== 'object') return true;
  if (user[SETTINGS_USERS_MARKER] !== true) {
    if (user[AUTH_SOURCE_KEY] === 'plugin') {
      // Authenticated by a plugin: its lifecycle belongs to the plugin, as long as one is still
      // installed. Without any authenticate hook nothing can vouch for it any more.
      if (anyAuthenticateHookRegistered()) return true;
      delete session.user;
      return false;
    }
    // No stamp at all: a stored session from before this check existed, or a user set by a
    // plugin outside the authenticate hook. Drop it when it may be a built-in login: no plugin
    // could have authenticated it, its name is a settings.users account, or it claims admin.
    if (!isLoadedSession(session)) return true;
    const mayBeBuiltIn = !anyAuthenticateHookRegistered() ||
        currentAccount(user.username) != null || !!user.is_admin;
    if (!mayBeBuiltIn) return true;
    delete session.user;
    return false;
  }
  const entry = currentAccount(user.username);
  if (entry == null) {
    // The account was removed (or renamed) in settings.json.
    delete session.user;
    return false;
  }
  const secret = accountPassword(entry);
  if (secret == null ||
      !fingerprintMatches(user[CREDENTIAL_FINGERPRINT_KEY], user.username, secret)) {
    // The password changed (or was removed) since the login.
    delete session.user;
    return false;
  }
  // Same account, same password: apply the current flags, dropping ones the entry no longer has.
  const wasAdmin = !!user.is_admin;
  const wasReadOnly = !!user.readOnly;
  for (const key of Object.keys(user)) {
    if (SESSION_OWNED_KEYS.includes(key)) continue;
    if (PROTOTYPE_KEYS.includes(key) || !hasOwn(entry, key)) delete user[key];
  }
  for (const [key, value] of Object.entries(entry)) {
    if (PROTOTYPE_KEYS.includes(key) || key === 'password' || key === 'hash') continue;
    if (SESSION_OWNED_KEYS.includes(key)) continue;
    user[key] = value;
  }
  if (!!user.is_admin !== wasAdmin || !!user.readOnly !== wasReadOnly) {
    // Pad grants stored under the old privileges no longer apply.
    delete user.padAuthorizations;
  }
  return true;
};
