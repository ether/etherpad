'use strict';

import crypto from 'node:crypto';
import log4js from 'log4js';
import {SocketClientRequest} from "../../types/SocketClientRequest";
import {WebAccessTypes} from "../../types/WebAccessTypes";
import {SettingsUser} from "../../types/SettingsUser";
import {MapArrayType} from "../../types/MapType";
const httpLogger = log4js.getLogger('http');
import settings from '../../utils/Settings';
import {anonymizeIp} from '../../utils/anonymizeIp';
import {adminSocketToken, padCredentialBinding, padSocketToken} from '../../utils/socketOrigin';
import {
  buildSessionUserFromSettings, markPluginSessionUser, revalidateSessionUser,
} from '../../utils/sessionUser';
const hooks = require('../../../static/js/pluginfw/hooks');
import readOnlyManager from '../../db/ReadOnlyManager';
import * as loginFailureLimiter from '../../security/loginFailureLimiter';

// Constant-time compare, same as the API key check in APIHandler.ts, so the
// response time doesn't reveal how much of the password was right. UTF-16LE keeps
// every code unit as-is; UTF-8 would turn a lone surrogate into U+FFFD, so a
// configured "\ud800" would also accept "\ufffd".
const passwordMatches = (expected: string, provided: string | null | undefined) => {
  const want = Buffer.from(expected, 'utf16le');
  const got = Buffer.from(String(provided ?? ''), 'utf16le');
  return want.length === got.length && crypto.timingSafeEqual(want, got);
};

hooks.deprecationNotices.authFailure = 'use the authnFailure and authzFailure hooks instead';

// Promisified wrapper around hooks.aCallFirst.
const aCallFirst = (hookName: string, context:any, pred = null) => new Promise((resolve, reject) => {
  hooks.aCallFirst(hookName, context, (err:any, r: unknown) => err != null ? reject(err) : resolve(r), pred);
});

const aCallFirst0 =
    // @ts-ignore
    async (hookName: string, context:any, pred = null) => (await aCallFirst(hookName, context, pred))[0];

// Rotate the express-session id while preserving the session's data. Used at the
// authentication boundary to prevent session fixation (GHSA-73h9-c5xp-gfg4).
// The freshly minted cookie for the new id is kept; all other session data
// (notably req.session.user) is carried across onto the new session.
const regenerateSessionPreservingData = (req: any) => new Promise<void>((resolve, reject) => {
  // Session prototype methods (regenerate/save/...) are non-enumerable, so the
  // spread captures only data properties. Drop `cookie` so the new session keeps
  // the fresh cookie regenerate() creates.
  const {cookie, ...data} = req.session;
  req.session.regenerate((err: any) => {
    if (err) return reject(err);
    Object.assign(req.session, data);
    req.session.save((saveErr: any) => saveErr != null ? reject(saveErr) : resolve());
  });
});

exports.normalizeAuthzLevel = (level: string|boolean) => {
  if (!level) return false;
  switch (level) {
    case true:
      return 'create';
    case 'readOnly':
    case 'modify':
    case 'create':
      return level;
    default:
      httpLogger.warn(`Unknown authorization level '${level}', denying access`);
  }
  return false;
};

// A socket.io connection has no HTTP response. Hooks that only read `req`/`resource` work
// unchanged; a hook that writes to `res` gets a stub whose methods do nothing, so it cannot crash
// the server. `next` is a no-op for the same reason.
// Built per reauthorizePad call so that two overlapping re-checks do not share one `locals` object.
const makeNullRes = ():any => {
  const res:any = {
    statusCode: 200,
    headersSent: false,
    locals: {},
    getHeader: () => undefined,
    setHeader: () => {},
    appendHeader: () => {},
    removeHeader: () => {},
    write: () => true,
    end: () => {},
    json: () => {},
    send: () => {},
    status: () => res,
    type: () => res,
    redirect: () => {},
    location: undefined,
    cookie: () => {},
    clearCookie: () => {},
  };
  return res;
};
const NULL_NEXT = () => {};

// Store (or clear) the authorization level for one pad in the session user's padAuthorizations.
// Returns the normalized level that is now stored ('create'/'readOnly'), or false when access is
// denied (the entry is deleted in that case).
const setPadAuthorization = (user:any, padId:string, level:string|boolean):string|false => {
  const normalized = exports.normalizeAuthzLevel(level);
  if (!normalized) {
    if (user.padAuthorizations != null) delete user.padAuthorizations[padId];
    return false;
  }
  if (user.padAuthorizations == null) user.padAuthorizations = {};
  user.padAuthorizations[padId] = normalized;
  return normalized;
};

// How long a hook call on the socket path may take before it counts as a refusal. There is no HTTP
// response to wait for, so a hook that never answers must not stall the socket forever. The HTTP path
// has no such limit. Exported so tests can lower it.
exports.authzHookTimeoutMs = 5 * 1000;

// Sentinel for "the hook did not answer within exports.authzHookTimeoutMs".
const HOOK_TIMEOUT = Symbol('authzHookTimeout');
let lastHookTimeoutLog = 0;

// Races a hook call against exports.authzHookTimeoutMs. A hook that has not answered in time counts as
// a refusal; the call itself keeps running, but its result is no longer used.
const withAuthzHookTimeout = async (p:Promise<any>):Promise<any> => {
  let timer:any = null;
  try {
    return await Promise.race([p, new Promise((resolve) => {
      timer = setTimeout(() => resolve(HOOK_TIMEOUT), exports.authzHookTimeoutMs);
    })]);
  } finally {
    if (timer != null) clearTimeout(timer);
  }
};

// Authorization levels, weakest first. A re-check on the socket path may only lower a stored grant
// or delete it; it never creates one and never raises a level.
const AUTHZ_LEVELS = ['readOnly', 'modify', 'create'];

// The weaker of two authorization levels ('readOnly' < 'modify' < 'create'), or false when either
// side denies.
const weakerAuthzLevel = (a:string, b:string|false):string|false => {
  const normalizedB = exports.normalizeAuthzLevel(b);
  if (!normalizedB) return false;
  return AUTHZ_LEVELS.indexOf(a) <= AUTHZ_LEVELS.indexOf(normalizedB) ? a : normalizedB;
};

// The path a browser puts in the address bar for this pad ID. encodeURIComponent() escapes more than
// a browser does inside a path segment ($ & + , ; = : @ are left as they are), so those are put back.
// This is the value an authorize hook sees as req.path/resource over HTTP; the socket path presents
// the same one so that a hook cannot tell the two apart.
const padHttpPath = (padId:string):string => `/p/${encodeURIComponent(padId).replace(
    /%(24|26|2B|2C|3B|3D|3A|40)/gi, (_m, hex:string) => String.fromCharCode(parseInt(hex, 16)))}`;

// Logs a hook that did not answer in time, at most every 10s so that a slow plugin cannot fill the
// log through the sockets.
const logHookTimeout = (hookName:string) => {
  if (Date.now() - lastHookTimeoutLog < 10 * 1000) return;
  lastHookTimeoutLog = Date.now();
  httpLogger.warn(`The ${hookName} hook did not answer within ${exports.authzHookTimeoutMs}ms; ` +
                  'treating the pad as refused.');
};

// The first value of a header that may be a comma-separated list (X-Forwarded-*). Used only for
// protocol and hostname; get()/header() below return the raw value, as express does.
const firstHeaderValue = (value:any):string|undefined => {
  if (value == null) return undefined;
  const single = Array.isArray(value) ? value[0] : value;
  const text = String(single).split(',')[0].trim();
  return text === '' ? undefined : text;
};
// Header names that are aliases of each other, as express treats them.
const HEADER_ALIASES:MapArrayType<string> = {referer: 'referrer', referrer: 'referer'};
// Parses a Cookie header into an object. A malformed entry is skipped rather than thrown on.
const parseCookieHeader = (header:string):MapArrayType<string> => {
  const cookies:MapArrayType<string> = {};
  for (const part of String(header ?? '').split(';')) {
    const eq = part.indexOf('=');
    if (eq < 1) continue;
    const name = part.slice(0, eq).trim();
    if (name === '') continue;
    let value = part.slice(eq + 1).trim();
    try {
      value = decodeURIComponent(value);
    } catch (err) {
      // Keep the raw value: a cookie that is not percent-encoded is still readable.
    }
    cookies[name] = value;
  }
  return cookies;
};
// Strips the port from a Host header value (bracketed IPv6 literals keep their brackets).
const stripPort = (host:string):string => {
  if (host.startsWith('[')) {
    const end = host.indexOf(']');
    return end === -1 ? host : host.slice(0, end + 1);
  }
  const colon = host.lastIndexOf(':');
  return colon === -1 ? host : host.slice(0, colon);
};

// A socket.io connection has no HTTP request: its request is the engine.io handshake, whose path is
// unrelated to the pad. Build a request that looks like the browser's request for the pad, so hooks
// that read req.path/req.url/req.params see the pad. Object.create() keeps session, headers, ip and
// the rest inherited from the handshake request. The properties are defined rather than assigned
// because express defines some of them as accessors on its prototype.
const padRequestFacade = (handshakeReq:any, requestedPadId:string):any => {
  const path = padHttpPath(requestedPadId);
  const req = Object.create(handshakeReq);
  const headers = handshakeReq?.headers ?? {};
  // The fields below are what hooks read off a request in practice. They are derived from the
  // handshake request, whose cookies and session have already been stripped when the socket's
  // ambient credentials are not trusted (see credentialRequest in PadMessageHandler.ts).
  const protocol = settings.trustProxy ?
    (firstHeaderValue(headers['x-forwarded-proto']) ??
        (handshakeReq?.socket?.encrypted ? 'https' : 'http')) :
    (handshakeReq?.socket?.encrypted ? 'https' : 'http');
  const forwardedHost = settings.trustProxy ? firstHeaderValue(headers['x-forwarded-host']) : null;
  const host = forwardedHost ?? firstHeaderValue(headers.host);
  // Express's req.get()/header() return the header value unchanged (a comma-separated list stays
  // whole); only the name lookup is case-insensitive, with the referer/referrer alias.
  const getHeader = (name:string):string|undefined => {
    const lower = String(name ?? '').toLowerCase();
    const value = headers[lower];
    if (value != null) return value;
    const alias = HEADER_ALIASES[lower];
    return alias != null ? headers[alias] : undefined;
  };
  const fields:MapArrayType<any> = {
    path, url: path, originalUrl: path, method: 'GET', params: {pad: requestedPadId},
    query: {}, baseUrl: '', cookies: parseCookieHeader(headers.cookie),
    protocol, secure: protocol === 'https', hostname: host != null ? stripPort(host) : '',
    get: getHeader, header: getHeader,
  };
  for (const [name, value] of Object.entries(fields)) {
    Object.defineProperty(req, name, {value, enumerable: true, configurable: true, writable: true});
  }
  return req;
};

// Re-runs the authorization decision for one pad against the session's current user. Used by the
// socket.io message path so that a grant the authorize hook would now refuse stops being acted on by
// an already-connected socket.
//
// Revoking only: below the admin branch the hooks are called when, and only when, the session
// already holds a grant for this pad (the entry securityManager.checkAccess reads). With no stored
// grant nothing is decided and no hook runs, so the socket path can neither create a grant nor
// raise one; with a stored grant the weaker of the two levels is kept, and a refusal deletes the
// entry. Because it can only lower or delete, what it writes to this connection's copy of the
// session can never be a grant that HTTP did not give.
//
// `padId` is the real pad ID (the key the grant is stored under); `requestedPadId` is the ID the
// client asked for, which is what the pad's HTTP path is built from (a read-only join asks for the
// read-only ID).
// Returns the level now stored for the pad ('create'/'readOnly'), false when the re-check refused, or
// null when nothing was decided (no session user, no stored grant, or authorization not required).
exports.reauthorizePad = async (req:any, padId:string,
    requestedPadId:string = padId):Promise<string|false|null> => {
  // Re-check the session user against the live settings.users first: a socket must not act on
  // privileges the account does not have any more.
  if (!revalidateSessionUser(req?.session)) return false;
  const user = req?.session?.user;
  if (user == null) return null;
  if (user.is_admin) {
    // An admin is admitted by the HTTP layer, not by a stored grant: report the level the session
    // already holds for this pad, if any, and write nothing here.
    const storedForAdmin = user.padAuthorizations != null ?
        exports.normalizeAuthzLevel(user.padAuthorizations[padId]) : null;
    return storedForAdmin || null;
  }
  if (!settings.requireAuthorization) {
    // Authorization is off: leave any stored grant untouched.
    return null;
  }
  const stored = user.padAuthorizations != null ?
      exports.normalizeAuthzLevel(user.padAuthorizations[padId]) : false;
  if (!stored) {
    // No grant for this pad: there is nothing to revoke, and calling the hooks here could create a
    // grant that no HTTP request ever granted.
    return null;
  }
  const resource = padHttpPath(requestedPadId);
  const hookReq = padRequestFacade(req, requestedPadId);
  let level:string|boolean = stored;
  try {
    // preAuthorize decides before authentication; on the socket path the user is already
    // authenticated, so an explicit result here replaces the authorize hook. A plugin that only calls
    // next() provides no result, which counts as no decision.
    const hookContext = {req: hookReq, res: makeNullRes(), next: NULL_NEXT, resource};
    const preAuthorizeResults:any = await withAuthzHookTimeout(aCallFirst('preAuthorize', hookContext));
    if (preAuthorizeResults === HOOK_TIMEOUT) {
      logHookTimeout('preAuthorize');
      level = false;
    } else if (preAuthorizeResults.length > 0) {
      // Same rule as checkAccess step 1 over HTTP: an explicit result permits when every entry is
      // truthy (so a plugin may permit with e.g. 'yes' or 1), and any falsy entry refuses. A truthy
      // result keeps the stored level; it never raises it.
      if (!preAuthorizeResults.every((x: any) => x)) level = false;
    } else {
      const authorizeResult:any =
          await withAuthzHookTimeout(aCallFirst0('authorize', hookContext));
      if (authorizeResult === HOOK_TIMEOUT) {
        logHookTimeout('authorize');
        level = false;
      } else {
        level = authorizeResult;
      }
    }
  } catch (err:any) {
    httpLogger.error(`Error in authorize hook: ${err.stack || err.toString()}`);
    level = false;
  }
  const fresh = exports.normalizeAuthzLevel(level);
  // Re-read the stored level now that the hook calls have returned: a concurrent re-check may have
  // deleted or lowered this grant while the hooks ran, and writing back the level read before them
  // could resurrect it.
  const storedNow = user.padAuthorizations != null ?
      exports.normalizeAuthzLevel(user.padAuthorizations[padId]) : false;
  if (fresh && !storedNow) {
    // The grant is gone (cleared by a concurrent re-check): write nothing and refuse.
    return false;
  }
  if (!fresh) {
    // The update stays on this connection's copy of the session and is deliberately not written back
    // to the store: a socket has no HTTP response, and req.session here is the copy loaded at the
    // handshake. Saving it later could overwrite what the HTTP side changed meanwhile (grants for
    // other pads, a re-authenticated session.user) or even resurrect a session that was destroyed or
    // expired since. Nothing needs the write: each HTTP request decides for itself.
    setPadAuthorization(user, padId, false);
    httpLogger.debug(`Revoke-only re-check cleared the authorization for pad ${padId}`);
    return false;
  }
  const kept = weakerAuthzLevel(storedNow, fresh);
  setPadAuthorization(user, padId, kept);
  return kept;
};

exports.userCanModify = (padId: string, req: SocketClientRequest) => {
  if (readOnlyManager.isReadOnlyId(padId)) return false;
  if (!settings.requireAuthentication) return true;
  const {session: {user} = {}} = req;
  if (!user || user.readOnly) return false;
  // padAuthorizations is normally populated by checkAccess, but it can be missing (e.g. a session
  // whose user object was replaced during authentication). Treat that as no access instead of
  // throwing.
  const padAuthorizations = user.padAuthorizations;
  if (padAuthorizations == null) return false;
  const level = exports.normalizeAuthzLevel(padAuthorizations[padId]);
  return level && level !== 'readOnly';
};

// Exported so that tests can set this to 0 to avoid unnecessary test slowness.
exports.authnFailureDelayMs = 1000;

const staticResources = [
  /^\/padbootstrap-[a-zA-Z0-9]+\.min\.js$/,
  /^\/timeSliderBootstrap-[a-zA-Z0-9]+\.min\.js$/,
  /^\/manifest.json$/
]

// Response for an authorized admin on /admin-auth/*. GET /admin-auth/socket-token
// returns the token the admin UI passes in the socket.io handshake `auth` payload
// (see utils/socketOrigin.ts). This response carries no CORS headers, so only a
// page on Etherpad's own origin can read it, however a reverse proxy rewrites
// the Host header.
const sendAdminAuthorized = (req: any, res: any) => {
  if (req.method === 'GET' && req.path.toLowerCase() === '/admin-auth/socket-token') {
    res.set('Cache-Control', 'no-store');
    res.json({token: adminSocketToken(req.sessionID)});
    return;
  }
  res.status(200).send('Authorized');
};

// GET /pad-socket-token returns the token the pad client passes in the
// socket.io handshake `auth` payload (see utils/socketOrigin.ts). The token is
// bound to the cookies this request carries, so it grants nothing those
// cookies do not already grant, and is served without an access check: a
// plugin's authorize hook that only knows pad paths must not break the pad
// socket. The response carries no CORS headers, so only a page on Etherpad's
// own origin can read it, however a reverse proxy rewrites the Host header.
const sendPadSocketToken = (req: any, res: any) => {
  res.set('Cache-Control', 'no-store');
  res.json({token: padSocketToken(padCredentialBinding(req, settings.cookie?.prefix || ''))});
};

// Socket.io namespaces whose sockets a logout disconnects: the pad namespace and the admin ones.
// A connected socket keeps the copy of the session it was opened with.
const LOGOUT_SOCKET_NAMESPACES = ['/', '/settings', '/pluginfw/installer'];

// The admin UI sends this header with the logout. Only a script can add it, and another origin
// would need a CORS preflight that Etherpad never grants, so a cross-site form cannot log anyone
// out. Requests from outside a browser (no Sec-Fetch-Site and no Origin) do not need it.
const LOGOUT_HEADER = 'x-requested-with';

const isLogoutPath = (path: string) => /^\/admin-auth\/logout\/?$/i.test(path);

// POST /admin-auth/logout ends the caller's own session, so it needs no credentials. The session
// record is replaced with a tombstone (see SessionStore.revoke) so that requests still running
// with the session cannot bring it back, the session cookie is cleared and the sockets opened
// with the session are disconnected.
const logout = async (req: any, res: any) => {
  const fromBrowser = req.headers['sec-fetch-site'] != null || req.headers.origin != null;
  if (fromBrowser && !req.headers[LOGOUT_HEADER]) {
    return res.status(403).json({error: 'missing-logout-header'});
  }
  res.set('Cache-Control', 'no-store');
  const cookieName = `${settings.cookie.prefix || ''}express_sid`;
  const presented = String(req.headers.cookie || '').split(';')
      .some((c: string) => c.trim().startsWith(`${cookieName}=`));
  const clearCookie = () => res.clearCookie(cookieName, {
    path: '/',
    httpOnly: true,
    secure: !!req.secure,
    sameSite: settings.cookie.sameSite,
  });
  if (!presented) return res.status(204).end();
  if (req.session?.user == null) {
    // Nobody is logged in with this session (or the cookie did not match a stored session).
    clearCookie();
    return res.status(204).end();
  }
  const sessionID = req.sessionID;
  const username = req.session.user?.username;
  try {
    const store = req.sessionStore;
    if (store != null && typeof store.revoke === 'function') {
      await new Promise<void>((resolve, reject) => {
        store.revoke(sessionID, (err: any) => err != null ? reject(err) : resolve());
      });
      // Nothing is left to save; without this express-session would write the session back.
      delete req.session;
    } else {
      await new Promise<void>((resolve, reject) => {
        req.session.destroy((err: any) => err != null ? reject(err) : resolve());
      });
    }
  } catch (err) {
    httpLogger.error(`failed to end the session on logout: ${err}`);
    return res.status(500).send('Internal Server Error');
  }
  const io = require('./socketio').getIo();
  for (const name of LOGOUT_SOCKET_NAMESPACES) {
    const sockets = io?.of(name)?.sockets;
    if (sockets == null) continue;
    for (const socket of Array.from(sockets.values()) as any[]) {
      if (socket?.conn?.request?.sessionID === sessionID) socket.disconnect(true);
    }
  }
  clearCookie();
  httpLogger.info(`Logout${username ? ` of user ${JSON.stringify(username)}` : ''} ` +
      `from IP ${anonymizeIp(req.ip, settings.ipLogging)}`);
  return res.status(204).end();
};

const checkAccess = async (req:any, res:any, next: Function) => {
  // A session keeps the privileges its account had at login time unless every decision re-checks
  // them against the live settings.users. Do that before anything else reads req.session.user; an
  // invalid session user is dropped and the session id rotated, so the request continues as an
  // unauthenticated one (and has to log in again).
  if (!revalidateSessionUser(req.session)) {
    httpLogger.debug('Dropped a session user whose settings.users entry changed');
    if (typeof req.session.regenerate === 'function') {
      try {
        await new Promise<void>((resolve, reject) => {
          req.session.regenerate((err:any) => err != null ? reject(err) : resolve());
        });
      } catch (err) {
        httpLogger.error(`failed to regenerate session after revalidation: ${err}`);
        return res.status(500).send('Internal Server Error');
      }
    }
  }
  if (req.method === 'GET' && req.path === '/pad-socket-token') return sendPadSocketToken(req, res);
  if (req.method === 'POST' && isLogoutPath(req.path)) {
    return await logout(req, res);
  }
  const requireAdmin = req.path.toLowerCase().startsWith('/admin-auth');
  for (const staticResource of staticResources) {
    if (req.path.match(staticResource)) {
      console.log(`Loading [${staticResource}] ${req.path}`);
      return next()
    }
  }


  // ///////////////////////////////////////////////////////////////////////////////////////////////
  // Step 1: Check the preAuthorize hook for early permit/deny (permit is only allowed for non-admin
  // pages). If any plugin explicitly grants or denies access, skip the remaining steps. Plugins can
  // use the preAuthzFailure hook to override the default 403 error.
  // ///////////////////////////////////////////////////////////////////////////////////////////////

  let results: null|boolean[];
  let skip = false;
  const preAuthorizeNext = (...args:any) => { skip = true; next(...args); };
  try {
    results = await aCallFirst('preAuthorize', {req, res, next: preAuthorizeNext},
        // This predicate will cause aCallFirst to call the hook functions one at a time until one
        // of them returns a non-empty list, with an exception: If the request is for an /admin
        // page, truthy entries are filtered out before checking to see whether the list is empty.
        // This prevents plugin authors from accidentally granting admin privileges to the general
        // public.
        // @ts-ignore
        (r) => (skip || (r != null && r.filter((x) => (!requireAdmin || !x)).length > 0))) as boolean[];
  } catch (err:any) {
    httpLogger.error(`Error in preAuthorize hook: ${err.stack || err.toString()}`);
    if (!skip) res.status(500).send('Internal Server Error');
    return;
  }
  if (skip) return;
  if (requireAdmin) {
    // Filter out all 'true' entries to prevent plugin authors from accidentally granting admin
    // privileges to the general public.
    results = results.filter((x) => !x);
  }
  if (results.length > 0) {
    // Access was explicitly granted or denied. If any value is false then access is denied.
    if (results.every((x) => x)) return next();
    if (await aCallFirst0('preAuthzFailure', {req, res})) return;
    // No plugin handled the pre-authentication authorization failure.
    return res.status(403).send('Forbidden');
  }

  // This helper is used in steps 2 and 4 below, so it may be called twice per access: once before
  // authentication is checked and once after (if settings.requireAuthorization is true).
  const authorize = async () => {
    // Drop the grant stored in the session for the pad this request is about, if there is one.
    // Called when authorization is denied, so that a grant stored by an earlier request does not
    // outlive the denial (socket.io CLIENT_READY reads the stored grants).
    const clearGrant = async () => {
      const user = req.session.user;
      if (user == null) return;
      const encodedPadId = (req.path.match(/^\/p\/([^/]*)/) || [])[1];
      if (encodedPadId == null) return;
      let padId:string;
      try {
        padId = decodeURIComponent(encodedPadId);
      } catch (err) {
        // Malformed percent-encoding: no pad ID can be derived, so there is nothing to clear.
        return;
      }
      if (readOnlyManager.isReadOnlyId(padId)) {
        // Grants are stored under the real pad ID. A read-only ID that resolves to nothing has
        // nothing to clear.
        padId = await readOnlyManager.getPadId(padId);
        if (padId == null) return;
      }
      if (user.padAuthorizations != null && user.padAuthorizations[padId] != null) {
        setPadAuthorization(user, padId, false);
        httpLogger.debug(`Cleared stale authorization for pad ${padId}`);
      }
    };
    const grant = async (level: string|false) => {
      level = exports.normalizeAuthzLevel(level);
      if (!level) {
        await clearGrant();
        return false;
      }
      const user = req.session.user;
      if (user == null) return true; // This will happen if authentication is not required.
      const encodedPadId = (req.path.match(/^\/p\/([^/]*)/) || [])[1];
      if (encodedPadId == null) return true;
      let padId = decodeURIComponent(encodedPadId);
      if (readOnlyManager.isReadOnlyId(padId)) {
        // pad is read-only, first get the real pad ID
        padId = await readOnlyManager.getPadId(padId);
        if (padId == null) return false;
      }
      // The user was granted access to a pad. Remember the authorization level in the user's
      // settings so that SecurityManager can approve or deny specific actions.
      setPadAuthorization(user, padId, level);
      return true;
    };
    const isAuthenticated = req.session && req.session.user;
    if (isAuthenticated && req.session.user.is_admin) return await grant('create');
    const requireAuthn = requireAdmin || settings.requireAuthentication;
    if (!requireAuthn) return await grant('create');
    if (!isAuthenticated) return await grant(false);
    if (requireAdmin && !req.session.user.is_admin) return await grant(false);
    if (!settings.requireAuthorization) return await grant('create');
    return await grant(await aCallFirst0('authorize', {req, res, next, resource: req.path}));
  };

  // ///////////////////////////////////////////////////////////////////////////////////////////////
  // Step 2: Try to just access the thing. If access fails (perhaps authentication has not yet
  // completed, or maybe different credentials are required), go to the next step.
  // ///////////////////////////////////////////////////////////////////////////////////////////////

  if (await authorize()) {
    if (requireAdmin) return sendAdminAuthorized(req, res);
    return next();
  }

  // ///////////////////////////////////////////////////////////////////////////////////////////////
  // Step 3: Authenticate the user. (Or, if already logged in, reauthenticate with different
  // credentials if supported by the authn scheme.) If authentication fails, give the user a 401
  // error to request new credentials. Otherwise, go to the next step. Plugins can use the
  // authnFailure hook to override the default error handling behavior (e.g., to redirect to a login
  // page).
  // ///////////////////////////////////////////////////////////////////////////////////////////////

  if (settings.users == null) settings.users = {};
  const ctx:WebAccessTypes = {req, res, users: settings.users, next};
  // Identity carried by the session BEFORE the authenticate step runs. Used
  // below to decide whether authentication changed the principal (anonymous ->
  // user, or a privilege/identity change such as non-admin -> admin), which is
  // the point at which the session id must be rotated (see below).
  const prevUser = req.session != null ? req.session.user : null;
  // If the HTTP basic auth header is present, extract the username and password so it can be given
  // to authn plugins.
  const httpBasicAuth = req.headers.authorization && req.headers.authorization.startsWith('Basic ');
  if (httpBasicAuth) {
    const userpass =
        Buffer.from(req.headers.authorization.split(' ')[1], 'base64').toString().split(':');
    ctx.username = userpass.shift();
    // Prevent prototype pollution vulnerabilities in plugins. This also silences a prototype
    // pollution warning below (when setting settings.users[ctx.username]) that isn't actually a
    // problem unless the attacker can also set Object.prototype.password.
    if (ctx.username === '__proto__') ctx.username = null;
    ctx.password = userpass.join(':');
    // Refuse once this IP or account has too many failed logins, before any
    // credential check (including an authenticate plugin's).
    const retryAfter = await loginFailureLimiter.attempt(req.ip, ctx.username);
    if (retryAfter > 0) {
      res.set('Retry-After', String(retryAfter));
      return res.status(429).send('Too Many Requests');
    }
  }
  const authenticatedByPlugin = !!(await aCallFirst0('authenticate', ctx));
  if (authenticatedByPlugin) {
    // Record that a plugin authenticated this user, so that the settings.users re-check
    // (utils/sessionUser.ts) leaves it to the plugin. Stamp a copy: plugins often store a
    // settings.users entry itself, which must not be modified.
    if (req.session.user != null && typeof req.session.user === 'object') {
      req.session.user = {...req.session.user};
      markPluginSessionUser(req.session.user);
    }
  } else {
    // Fall back to HTTP basic auth.
    // @ts-ignore
    const {[ctx.username]: {password} = {}} = settings.users as SettingsUser;

    // An empty password is refused for the same reason a nullish one is: it
    // would let anyone in who submits nothing. Only explicit misconfiguration
    // produces `"password": ""`, but it should fail closed either way.
    if (!httpBasicAuth ||
        !ctx.username ||
        password == null || password.toString() === '' ||
        !passwordMatches(password.toString(), ctx.password)) {
      httpLogger.info(
          `Failed authentication from IP ${anonymizeIp(req.ip, settings.ipLogging)}`);
      if (await aCallFirst0('authnFailure', {req, res})) return;
      if (await aCallFirst0('authFailure', {req, res, next})) return;
      // No plugin handled the authentication failure. Fall back to basic authentication.
      if (!requireAdmin) {
        res.header('WWW-Authenticate', 'Basic realm="Protected Area"');
      }
      // Delay the error response for 1s to slow down brute force attacks.
      await new Promise((resolve) => setTimeout(resolve, exports.authnFailureDelayMs));
      res.status(401).send('Authentication Required');
      return;
    }
    if (ctx.username === '__proto__' || ctx.username === 'constructor' || ctx.username === 'prototype') {
      res.end(403);
      return;
    }
    settings.users[ctx.username].username = ctx.username;
    // Copy the account into the session WITHOUT its secret (so it never appears in logs or in the
    // session database), marked as coming from settings.users and carrying a fingerprint of the
    // password that was just checked. Every later request re-validates against settings.users
    // (see utils/sessionUser.ts), so a changed or removed account applies to the session once the
    // settings are reloaded.
    const sessionUser = buildSessionUserFromSettings(ctx.username);
    if (sessionUser == null) {
      // The account lost its password between the check above and here. Fail closed.
      httpLogger.warn(`Refusing login for user ${ctx.username}: no usable credential`);
      if (!requireAdmin) res.header('WWW-Authenticate', 'Basic realm="Protected Area"');
      return res.status(401).send('Authentication Required');
    }
    req.session.user = sessionUser;
  }
  if (req.session.user == null) {
    httpLogger.error('authenticate hook failed to add user settings to session');
    return res.status(500).send('Internal Server Error');
  }
  if (httpBasicAuth) {
    // Only clear the account's failures if that is the account that logged in.
    const same = req.session.user.username === ctx.username;
    await loginFailureLimiter.recordSuccess(req.ip, same ? ctx.username : null);
  }
  // Session fixation defense (GHSA-73h9-c5xp-gfg4): rotate the session id
  // whenever authentication changed the principal — an anonymous session
  // becoming authenticated, OR an authenticated session changing identity or
  // privilege level (e.g. non-admin -> admin re-authentication). This prevents a
  // pre-auth / lower-privilege id (which an attacker may have planted or
  // captured — e.g. one an SSO plugin persisted before redirecting to the IdP)
  // from owning the resulting session. A no-op re-authentication of the same
  // principal is left alone (no churn), and the rotation is skipped when the
  // session store doesn't expose regenerate().
  const identityChanged = prevUser == null ||
      prevUser.username !== req.session.user.username ||
      !!prevUser.is_admin !== !!req.session.user.is_admin;
  if (identityChanged && typeof req.session.regenerate === 'function') {
    try {
      await regenerateSessionPreservingData(req);
    } catch (err) {
      httpLogger.error(`failed to regenerate session on authentication: ${err}`);
      return res.status(500).send('Internal Server Error');
    }
  }
  const {username = '<no username>'} = req.session.user;
  httpLogger.info(
      `Successful authentication from IP ${anonymizeIp(req.ip, settings.ipLogging)} ` +
      `for user ${username}`);

  // ///////////////////////////////////////////////////////////////////////////////////////////////
  // Step 4: Try to access the thing again. If this fails, give the user a 403 error. Plugins can
  // use the authzFailure hook to override the default error handling behavior (e.g., to redirect to
  // a login page).
  // ///////////////////////////////////////////////////////////////////////////////////////////////

  const auth = await authorize()
  if (auth && !requireAdmin) return next();
  if (auth && requireAdmin) return sendAdminAuthorized(req, res);

  if (await aCallFirst0('authzFailure', {req, res})) return;
  if (await aCallFirst0('authFailure', {req, res, next})) return;
  // No plugin handled the authorization failure.
  res.status(403).send('Forbidden');
};

/**
 * Express middleware to authenticate the user and check authorization. Must be installed after the
 * express-session middleware.
 */
exports.checkAccess = (req:any, res:any, next:Function) => {
  checkAccess(req, res, next).catch((err) => next(err || new Error(err)));
};
