'use strict';
/**
 * The MessageHandler handles all Messages that comes from Socket.IO and controls the sessions
 */

/*
 * Copyright 2009 Google Inc., 2011 Peter 'Pita' Martischka (Primary Technology Ltd)
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *      http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS-IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

import {MapArrayType} from "../types/MapType";

import AttributeMap from '../../static/js/AttributeMap';
const padManager = require('../db/PadManager');
const padDeletionManager = require('../db/PadDeletionManager');
import {applyToText, checkRep, cloneAText, compose, deserializeOps, equalIgnoringLineSplits, follow, identity, inverse, makeAText, moveOpsToNewPool, mutateAttributionLines, mutateTextLines, oldLen, prepareForWire, splitAttributionLines, splitOpsAtLineBoundaries, splitTextLines, unpack} from '../../static/js/Changeset';
import ChatMessage from '../../static/js/ChatMessage';
import AttributePool from '../../static/js/AttributePool';
const AttributeManager = require('../../static/js/AttributeManager');
const authorManager = require('../db/AuthorManager');
import padutils from '../../static/js/pad_utils';
import readOnlyManager from '../db/ReadOnlyManager';
import settings, {
  exportAvailable,
  getPublicPrivacyBanner,
  sofficeAvailable
} from '../utils/Settings';
import {anonymizeIp} from '../utils/anonymizeIp';
import {revalidateSessionUser} from '../utils/sessionUser';
import {isAcceptingConnections} from '../updater/SessionDrainer';
import {SYSTEM_AUTHOR_ID, isSystemAuthor} from '../utils/SystemAuthor';
import {checkOnOpen as checkPadRetentionOnOpen} from '../utils/PadRetention';
const logIp = (ip: string | null | undefined) => anonymizeIp(ip, settings.ipLogging);
const securityManager = require('../db/SecurityManager');
const plugins = require('../../static/js/pluginfw/plugin_defs');
import log4js from 'log4js';
const messageLogger = log4js.getLogger('message');
const accessLogger = log4js.getLogger('access');
const hooks = require('../../static/js/pluginfw/hooks');
const stats = require('../stats')
const assert = require('assert').strict;
import {recordChangesetApply, recordSocketEmit} from '../prom-instruments';
import {BurstyRateLimiter, RateLimiterMemory} from 'rate-limiter-flexible';
import {ChangesetRequest, PadUserInfo, SocketClientRequest} from "../types/SocketClientRequest";
import {APool, AText, PadAuthor, PadType} from "../types/PadType";
import {ChangeSet} from "../types/ChangeSet";
import {ChatMessageMessage, ClientReadyMessage, ClientSaveRevisionMessage, ClientSuggestUserName, ClientUserChangesMessage, ClientVarMessage, CustomMessage, PadDeleteMessage, PadOptionsMessage, UserNewInfoMessage} from "../../static/js/types/SocketIOMessage";
import {Builder} from "../../static/js/Builder";
const webaccess = require('../hooks/express/webaccess');
import {readCookieFromHeader} from '../utils/socketOrigin';

// The pad origin check (hooks/express/socketio.ts padOriginMiddleware) marks a
// socket opened by a page that is not Etherpad with
// `socket.data.ambientCredentials = false`. Such a socket must not act on the
// cookies the browser attached to its handshake (author token, group session,
// login session): they belong to the visitor, not to the page. The middleware
// also strips the cookies and the session from the handshake request, so
// plugin hooks that get the socket cannot see them either; these helpers keep
// the core reads safe on their own as well.
const ambientCredentialsTrusted = (socket: any): boolean =>
  socket?.data?.ambientCredentials !== false;
const NO_CREDENTIALS = Object.freeze({session: Object.freeze({}), headers: Object.freeze({})});
/** The request whose session/cookies may be used for this socket. */
const credentialRequest = (socket: any): SocketClientRequest =>
  (ambientCredentialsTrusted(socket) ? socket.client.request : NO_CREDENTIALS) as any;
// How often an already-open socket re-runs the authorize hook for its pad. Bounded so that a grant
// the hook would now refuse stops being acted on quickly, without calling the hook on every
// message (a keystroke-heavy editor sends many messages per second). Exported so tests can lower it.
exports.authzRecheckIntervalMs = 10 * 1000;

// How often the server re-checks the pads of sockets that send no messages, so that an idle editor
// also loses access when the hook starts refusing it. Exported so tests can lower it; a value <= 0
// disables the periodic sweep.
exports.authzSweepIntervalMs = 30 * 1000;

// Upper bound on the number of sockets one sweep looks at, so that a server with many sockets does
// not run hooks for all of them at once. Exported so tests can lower it.
exports.maxSweepSockets = 1000;

let authzSweepTimer:any = null;

// The cache key of a re-check: the real pad ID plus the ID the client asked for. The hook decides from
// the pad's HTTP path, so an answer for one requested ID says nothing about another (a read-only join
// asks for the read-only ID).
const authzCacheKey = (padId:string, requestedPadId:string) => `${padId}\u0000${requestedPadId}`;

// Monotonic sequence number handed out with every check stamp. Two checks stamped inside the same
// millisecond would otherwise compare equal on their time alone, and the sweep below would fall back
// to the order the sockets happen to be held in, which can skip a socket twice in a row.
let authzCheckSeq = 0;

// Records when the pad this socket is committed to was last re-checked.
const stampAuthzCheck = (thisSession:any, padId:string, requestedPadId:string) => {
  thisSession.authzCheck = {key: authzCacheKey(padId, requestedPadId), at: Date.now(),
    seq: ++authzCheckSeq};
};
// Drops the recorded check. A join that does not commit leaves none behind, so that the next message
// re-checks the pad the socket is committed to instead of relying on a check of another pad.
const clearAuthzCheck = (thisSession:any) => {
  thisSession.authzCheck = null;
};

// Re-runs the authorization decision for one pad of this socket (see webaccess.reauthorizePad), which
// can only lower or delete the grant the session holds for it, so securityManager.checkAccess below
// decides with a fresh grant.
//
// The result is cached per pad and requested ID: CLIENT_READY always re-checks the pad it joins and
// leaves the timer of the pad the socket is committed to alone; other messages re-check the committed
// pad at most once per authzRecheckIntervalMs. A re-check that is already running for that pair is
// awaited instead of started again. Returns the level now stored ('create'/'readOnly'), false when the re-check refused,
// or null when nothing was decided (authorization not required, no stored grant).
// `stamp` says whether a completed re-check counts as the check of the pad the socket is committed
// to. A join that is refused or superseded must not stamp it: otherwise the next message would be
// covered by a check whose pad was never joined.
const recheckPadAuthorization = async (socket:any, thisSession:any, padId:string, force:boolean,
    requestedPadId?:string, stamp:boolean = true) => {
  if (!padId || !settings.requireAuthentication || !settings.requireAuthorization) return null;
  const reqPadId = requestedPadId ?? thisSession.auth?.padID ?? padId;
  const key = authzCacheKey(padId, reqPadId);
  const inFlight = thisSession.authzInFlight;
  if (inFlight != null && inFlight.key === key) return await inFlight.promise;
  const lastCheck = thisSession.authzCheck;
  if (!force && lastCheck != null && lastCheck.key === key &&
      Date.now() - lastCheck.at < exports.authzRecheckIntervalMs) return null;
  const promise = (async () => {
    try {
      return await webaccess.reauthorizePad(credentialRequest(socket), padId, reqPadId);
    } catch (err:any) {
      messageLogger.error(`Error while re-checking pad authorization: ${err.stack || err}`);
      // A re-check that could not be completed refuses access rather than deciding nothing.
      return false;
    }
  })();
  thisSession.authzInFlight = {key, promise};
  try {
    const level = await promise;
    // Set after the decision, so that messages arriving while the hook runs are not covered by it.
    if (stamp) thisSession.authzCheck = {key, at: Date.now(), seq: ++authzCheckSeq};
    return level;
  } finally {
    if (thisSession.authzInFlight?.promise === promise) thisSession.authzInFlight = null;
  }
};

// Whether a fresh level is below what this socket acts on: a refusal while the socket is joined, or a
// read-only level while the socket has edit rights ('modify' stays writable).
const authzLevelBelowSession = (level:string|false|null, thisSession:any):boolean =>
  level === false || (level === 'readOnly' && !thisSession.readonly);

// Takes a socket out of the room of the pad it is committed to and disconnects it. Used when a
// re-check of that pad refuses access or downgrades it to read-only.
const disconnectFromPad = (socket:any, padId:string) => {
  if (padId != null) socket.leave(padRoom(padId));
  socket.emit('message', {disconnect: 'unauth'});
  socket.disconnect(true);
};

// Re-checks the socket's session user against the live settings.users (see utils/sessionUser.ts)
// when authentication is required, whether or not requireAuthorization is set. Returns false when
// the account was removed or its password changed, or when it became read-only while `readonly` (the
// mode the socket acts in) is false.
const sessionUserStillAllowed = (socket:any, readonly:boolean):boolean => {
  if (!settings.requireAuthentication || !ambientCredentialsTrusted(socket)) return true;
  const credSession:any = credentialRequest(socket).session;
  if (!revalidateSessionUser(credSession)) return false;
  return readonly || !credSession?.user?.readOnly;
};

// Re-checks the pad of every joined socket whose committed-pad check is older than
// exports.authzSweepIntervalMs, so that a socket sending no messages also loses access. Bounded work:
// at most exports.maxSweepSockets sockets per round, oldest check first, one re-check at a time.
// Exported so tests can call it directly.
exports.sweepPadAuthorizations = async () => {
  if (socketio == null) return;
  // Sockets without a committed pad take no slot, and the ones that are due are checked oldest first,
  // so that a steady stream of active sockets cannot keep the idle ones out of the sweep.
  const due:MapArrayType<any>[] = [];
  for (const s of socketio.sockets?.sockets?.values?.() ?? []) {
    const thisSession = sessioninfos[s.id];
    if (thisSession == null || thisSession.padId == null) continue;
    const lastCheck = thisSession.authzCheck;
    if (lastCheck != null && lastCheck.key === authzCacheKey(thisSession.padId,
        thisSession.auth?.padID ?? thisSession.padId) &&
        Date.now() - lastCheck.at < exports.authzSweepIntervalMs) continue;
    // A never-swept socket sorts by its join time, so that sockets joining later cannot push an
    // idle socket out of every round.
    const swept = thisSession.sweptAt ?? thisSession.joinedAt;
    due.push({socket: s, thisSession, at: lastCheck?.at ?? 0, seq: lastCheck?.seq ?? 0,
      sweptAt: swept?.at ?? 0, sweptSeq: swept?.seq ?? 0});
  }
  // Order by the sweep's own visit stamp first (never-swept counts as the oldest), so that a socket
  // whose authzCheck was cleared by a refused join cannot monopolise every round; the authzCheck
  // order only breaks ties. Within one millisecond the most recently stamped socket goes last, so
  // that a socket just stamped by an earlier round of this sweep is not picked again before the
  // others.
  due.sort((a, b) => (a.sweptAt - b.sweptAt) || (a.sweptSeq - b.sweptSeq) ||
      (a.at - b.at) || (a.seq - b.seq));
  for (const entry of due.slice(0, exports.maxSweepSockets)) {
    const s = entry.socket;
    const thisSession = entry.thisSession;
    // Record the visit whatever the outcome, so that the next round moves on to another socket.
    thisSession.sweptAt = {at: Date.now(), seq: ++authzCheckSeq};
    // Capture the committed pad and the credentials before the await: the socket may have moved on
    // meanwhile.
    const padId = thisSession.padId;
    const auth = thisSession.auth;
    const requestedPadId = auth?.padID ?? padId;
    if (!sessionUserStillAllowed(s, !!thisSession.readonly)) {
      disconnectFromPad(s, padId);
      continue;
    }
    // force: the sweep applies its own interval above, and the per-message interval must not hide
    // the re-check from it.
    const level = await recheckPadAuthorization(s, thisSession, padId, true, requestedPadId);
    if (sessioninfos[s.id] !== thisSession || thisSession.padId !== padId) continue;
    if (authzLevelBelowSession(level, thisSession)) {
      disconnectFromPad(s, padId);
      continue;
    }
    // The hook did not refuse: still re-run the access check with the values the socket joined with,
    // so that a withdrawn session or a made-private group pad stops the updates too. resolveAuthor
    // false: the sweep only uses accessStatus and must not bump the author record.
    try {
      const {session: {user} = {}} = credentialRequest(s);
      const {accessStatus} = await securityManager.checkAccess(auth.padID, auth.sessionID,
          auth.token, user, {resolveAuthor: false});
      if (sessioninfos[s.id] !== thisSession || thisSession.padId !== padId) continue;
      // Credentials replaced during the await (a new CLIENT_READY on this socket): skip, so that a
      // denial decided on stale credentials does not disconnect a socket that now has access.
      if (thisSession.auth !== auth) continue;
      if (accessStatus !== 'grant') {
        disconnectFromPad(s, padId);
        continue;
      }
      // Nothing stamped the committed pad above (authorization not required): stamp it now, so that
      // the next round starts with another socket instead of picking the same oldest ones again.
      if (level == null) stampAuthzCheck(thisSession, padId, requestedPadId);
    } catch (err:any) {
      messageLogger.error(`Error while sweeping pad access: ${err.stack || err}`);
      // A check that could not be completed leaves the socket alone; the next round retries it.
    }
  }
};

// Re-runs the access check right away for every joined socket whose committed pad matches
// `padIdFilter`, one at a time. Used when access is withdrawn without a message from the socket
// (a deleted session, a pad turned private). Errors are logged and never escape to the caller.
// Exported so callers outside this module can trigger it.
exports.recheckPadAccess = async (padIdFilter:(padId:string, auth:{padID:string, sessionID:string|null, token:string}) => boolean) => {
  if (socketio == null) return;
  for (const s of socketio.sockets?.sockets?.values?.() ?? []) {
    const thisSession = sessioninfos[s.id];
    if (thisSession == null || thisSession.padId == null) continue;
    // Capture the committed pad and the credentials before the await: the socket may have moved on
    // meanwhile.
    const padId = thisSession.padId;
    const auth = thisSession.auth;
    if (!padIdFilter(padId, auth)) continue;
    if (!sessionUserStillAllowed(s, !!thisSession.readonly)) {
      disconnectFromPad(s, padId);
      continue;
    }
    try {
      const {session: {user} = {}} = credentialRequest(s);
      const {accessStatus} = await securityManager.checkAccess(auth.padID, auth.sessionID,
          auth.token, user, {resolveAuthor: false});
      if (sessioninfos[s.id] !== thisSession || thisSession.padId !== padId) continue;
      // Credentials replaced during the await: skip, so that a denial decided on stale credentials
      // does not disconnect a socket that now has access.
      if (thisSession.auth !== auth) continue;
      if (accessStatus !== 'grant') {
        disconnectFromPad(s, padId);
      }
    } catch (err:any) {
      messageLogger.error(`Error while re-checking pad access: ${err.stack || err}`);
      // A check that could not be completed leaves the socket alone.
    }
  }
};

// Keeps the periodic sweep running. The timer is unref'd, so it never keeps the process alive, and it
// reads the current interval on every round.
const scheduleAuthzSweep = () => {
  if (authzSweepTimer != null) return;
  const interval = exports.authzSweepIntervalMs;
  if (!(interval > 0)) return;
  authzSweepTimer = setTimeout(async () => {
    authzSweepTimer = null;
    try {
      await exports.sweepPadAuthorizations();
    } catch (err:any) {
      messageLogger.error(`Error while sweeping pad authorizations: ${err.stack || err}`);
    }
    scheduleAuthzSweep();
  }, interval);
  authzSweepTimer.unref?.();
};

exports.startAuthzSweep = () => scheduleAuthzSweep();

exports.stopAuthzSweep = () => {
  if (authzSweepTimer == null) return;
  clearTimeout(authzSweepTimer);
  authzSweepTimer = null;
};
const { checkValidRev } = require('../utils/checkValidRev');
const {sanitizeChatMessageText, sanitizeChatMessageCustomMetadata} =
  require('../utils/chatMessageLimits');

let rateLimiter:any;
let socketio: any = null;

// Name of the socket.io room that holds a pad's sockets. socket.io also puts every socket in a room
// named after its own id, so a pad's room must not use the bare pad id: a pad named after a socket
// id would then share that socket's room. Pad ids cannot contain ':' (see PadManager.isValidPadId)
// and socket ids never do, so a prefixed name cannot match either.
const padRoom = (padId: string) => `pad:${padId}`;
exports.padRoom = padRoom;

hooks.deprecationNotices.clientReady = 'use the userJoin hook instead';

const addContextToError = (err:any, pfx:string) => {
  const newErr = new Error(`${pfx}${err.message}`, {cause: err});
  if (Error.captureStackTrace) Error.captureStackTrace(newErr, addContextToError);
  // Check for https://github.com/tc39/proposal-error-cause support, available in Node.js >= v16.10.
  if (newErr.cause === err) return newErr;
  err.message = `${pfx}${err.message}`;
  return err;
};

exports.socketio = () => {
  // The rate limiter is created in this hook so that restarting the server resets the limiter.
  //
  // It is keyed on the socket.io connection, not on the client IP: behind a TCP-level proxy, NAT or
  // a shared office connection every client has the same IP, so a per-IP budget lets a few tabs
  // (or one noisy neighbour) disconnect everybody else. The steady-state budget is
  // points/duration per connection; the burst budget on top absorbs short spikes such as a plugin's
  // WebRTC negotiation on join. A connection that keeps sending faster than the steady rate drains
  // the burst budget and is still disconnected.
  // Other rate-limiter-flexible options in commitRateLimiting (e.g. blockDuration) still apply to
  // the steady limiter.
  const {burstPoints = 50, burstDuration = 10, ...steady} = settings.commitRateLimiting;
  rateLimiter = new BurstyRateLimiter(
      new RateLimiterMemory(steady),
      new RateLimiterMemory({keyPrefix: 'commitBurst', duration: burstDuration, points: burstPoints}));
};

/**
 * Contains information about socket.io connections:
 *   - key: Socket.io socket ID.
 *   - value: Object that is initially empty immediately after connect. Once the client's
 *     CLIENT_READY message is processed, it has the following properties:
 *       - auth: Object with the following properties copied from the client's CLIENT_READY message:
 *           - padID: Pad ID requested by the user. Unlike the padId property described below, this
 *             may be a read-only pad ID.
 *           - sessionID: The value returned from the createSession() HTTP API, normally set as
 *             the `sessionID` cookie by the integrator. Read from the socket.io handshake's
 *             Cookie header (so the cookie can be HttpOnly — issue #7045) and falls back to a
 *             deprecated `sessionID` field on the CLIENT_READY message for legacy clients.
 *             This will be null/undefined if createSession() isn't used or the integrator
 *             doesn't set the sessionID cookie.
 *           - token: User-supplied token.
 *       - author: The user's author ID.
 *       - padId: The real (not read-only) ID of the pad.
 *       - readOnlyPadId: The read-only ID of the pad.
 *       - readonly: Whether the client has read-only access (true) or read/write access (false).
 *       - rev: The last revision that was sent to the client.
 */
const sessioninfos:MapArrayType<any> = {};
exports.sessioninfos = sessioninfos;

function getTotalActiveUsers() {
  return socketio ? socketio.engine.clientsCount : 0;
}

exports.getTotalActiveUsers = getTotalActiveUsers;

function getActivePadCountFromSessionInfos() {
  const padIds = new Set();
  for (const {padId} of Object.values(sessioninfos)) {
    if (!padId) continue;
    padIds.add(padId);
  }
  return padIds.size;
}
exports.getActivePadCountFromSessionInfos = getActivePadCountFromSessionInfos;

// Per-pad user counts derived on demand from sessioninfos. Used by
// prometheus.ts to populate `etherpad_pad_users{padId}` so the #7756
// scaling-dive harness can confirm the pad it's pointing at actually
// has the expected concurrency.
function getPadUsersMap(): Map<string, number> {
  const out = new Map<string, number>();
  for (const {padId} of Object.values(sessioninfos)) {
    if (!padId) continue;
    out.set(padId, (out.get(padId) ?? 0) + 1);
  }
  return out;
}
exports.getPadUsersMap = getPadUsersMap;

/**
 * Build a sanitized copy of the plugins registry suitable for sending to the
 * client as part of clientVars. The shape is preserved but each plugin's
 * `package` field is reduced to `{name, version}` so internal paths (realPath,
 * path, location) are not leaked to the browser.
 *
 * CRITICAL: this function MUST NOT mutate the shared server-side registry.
 * Other components — notably `src/node/utils/Minify.ts` — read
 * `plugins.plugins[x].package.realPath` on every static asset request to
 * resolve `/static/plugins/ep_<name>/...` URLs to disk. Mutating the shared object
 * in place would clobber `realPath` and cause every such request to 500 with
 * `ERR_INVALID_ARG_TYPE: The "path" argument must be of type string`.
 */
const sanitizePluginsForWire = (
  pluginsRegistry: MapArrayType<any>,
): MapArrayType<any> => {
  const out: MapArrayType<any> = {};
  for (const [name, plugin] of Object.entries(pluginsRegistry)) {
    const p: any = plugin.package;
    out[name] = {
      ...plugin,
      package: {name: p.name, version: p.version},
    };
  }
  return out;
};
exports.sanitizePluginsForWire = sanitizePluginsForWire;

stats.gauge('totalUsers', () => getTotalActiveUsers());
stats.gauge('activePads', () => {
  return getActivePadCountFromSessionInfos();
});

/**
 * Processes one task at a time per channel.
 */
class Channels {
  private readonly _exec: (ch:any, task:any) => any;
  private _promiseChains: Map<any, Promise<any>>;
  /**
   * @param {(ch, task) => any} [exec] - Task executor. If omitted, tasks are assumed to be
   *     functions that will be executed with the channel as the only argument.
   */
  constructor(exec = (ch: string, task:any) => task(ch)) {
    this._exec = exec;
    this._promiseChains = new Map();
  }

  /**
   * Schedules a task for execution. The task will be executed once all previously enqueued tasks
   * for the named channel have completed.
   *
   * @param {any} ch - Identifies the channel.
   * @param {any} task - The task to give to the executor.
   * @returns {Promise<any>} The value returned by the executor.
   */
  async enqueue(ch:any, task:any): Promise<any> {
    const p = (this._promiseChains.get(ch) || Promise.resolve()).then(() => this._exec(ch, task));
    const pc = p
        .catch(() => {}) // Prevent rejections from halting the queue.
        .then(() => {
          // Clean up this._promiseChains if there are no more tasks for the channel.
          if (this._promiseChains.get(ch) === pc) this._promiseChains.delete(ch);
        });
    this._promiseChains.set(ch, pc);
    return await p;
  }
}

/**
 * The authorization context a single socket message was checked against,
 * pinned in handleMessage() before any await. Handlers read the target pad and
 * access mode from here, never from the mutable sessioninfos[socket.id].
 */
type MessageContext = {
  auth: {padID: string, sessionID: string|null, token: string},
  author: string,
  padId: string,
  readOnlyPadId: string,
  readonly: boolean,
};

/**
 * A changeset queue per pad that is processed by handleUserChanges()
 */
// The channel key `ch` is the pad id captured at enqueue time (see the enqueue
// call). Pass it through to handleUserChanges so the write targets the pad that
// was authorized when the message arrived — NOT whatever pad the mutable
// sessioninfos[socket.id].padId happens to point at by apply time. A concurrent
// same-socket CLIENT_READY can swap that padId between enqueue and apply, which
// otherwise redirects the queued write onto a read-only / unauthorized pad
// (GHSA-6mcx-x5h6-rpw2).
const padChannels = new Channels((ch, {socket, message}) => handleUserChanges(socket, message, ch));

/**
 * This Method is called by server.ts to tell the message handler on which socket it should send
 * @param socket_io The Socket
 */
exports.setSocketIO = (socket_io:any) => {
  socketio = socket_io;
  // Idle sockets are re-checked periodically as well (see sweepPadAuthorizations).
  scheduleAuthzSweep();
};

/**
 * Handles the connection of a new user
 * @param socket the socket.io Socket object for the new connection from the client
 */
exports.handleConnect = (socket:any) => {
  stats.meter('connects').mark();

  // Initialize sessioninfos for this new session
  sessioninfos[socket.id] = {};
};

/**
 * Kicks all sessions from a pad
 */
exports.kickSessionsFromPad = (padID: string) => {

  if(socketio.sockets == null) return;

  // skip if there is nobody on this pad
  if (_getRoomSockets(padID).length === 0) return;

  // disconnect everyone from this pad
  socketio.in(padRoom(padID)).emit('message', {disconnect: 'deleted'});
};

/**
 * Handles the disconnection of a user
 * @param socket the socket.io Socket object for the client
 */
exports.handleDisconnect = async (socket:any) => {
  stats.meter('disconnects').mark();
  const session = sessioninfos[socket.id];
  delete sessioninfos[socket.id];
  await notifyUserLeave(socket, session);
};

// Used after disconnecting or moving an already joined socket to another pad.
const notifyUserLeave = async (socket: any, session: any) => {
  // session.padId can be nullish if the user disconnects before sending CLIENT_READY.
  if (!session || !session.author || !session.padId) return;
  const {session: {user} = {}} = credentialRequest(socket);
  /* eslint-disable prefer-template -- it doesn't support breaking across multiple lines */
  accessLogger.info('[LEAVE]' +
                    ` pad:${session.padId}` +
                    ` socket:${socket.id}` +
                    ` IP:${logIp(socket.request.ip)}` +
                    ` authorID:${session.author}` +
                    (user && user.username ? ` username:${user.username}` : ''));
  /* eslint-enable prefer-template */
  // Client presence is keyed by authorID. With the #7656 fix, multiple sockets
  // can share an authorID (same authenticated identity across windows/devices),
  // so emitting USER_LEAVE on every socket disconnect would drop the author
  // from presence even when another socket of theirs is still connected. Only
  // broadcast — and only run the userLeave hook — when the *last* socket for
  // this author leaves the pad.
  const hasAuthorSocket = () => _getRoomSockets(session.padId).some(
      (s: any) => sessioninfos[s.id]?.author === session.author);
  if (!hasAuthorSocket()) {
    const colorId = await authorManager.getAuthorColorId(session.author);
    // Another socket (or a later join on this socket) may have returned while reading the author.
    if (hasAuthorSocket()) return;
    socket.broadcast.to(padRoom(session.padId)).emit('message', {
      type: 'COLLABROOM',
      data: {
        type: 'USER_LEAVE',
        userInfo: {
          colorId,
          userId: session.author,
        },
      },
    });
    await hooks.aCallAll('userLeave', {
      ...session, // For backwards compatibility.
      authorId: session.author,
      readOnly: session.readonly,
      socket,
    });
  }
};


const handlePadDelete = async (
    socket: any, padDeleteMessage: PadDeleteMessage, ctx: MessageContext) => {
  if (!ctx.author || !ctx.padId) throw new Error('session not ready');
  const padId = padDeleteMessage.data.padId;
  if (ctx.padId !== padId) throw new Error('refusing cross-pad delete');
  if (!await padManager.doesPadExist(padId)) return;

  const retrievedPad = await padManager.getPad(padId);
  const firstContributor = await retrievedPad.getRevisionAuthor(0);
  const isCreator = ctx.author === firstContributor;
  const suppliedToken = padDeleteMessage.data.deletionToken;
  const tokenSupplied = typeof suppliedToken === 'string' && suppliedToken !== '';
  const tokenOk = tokenSupplied &&
      await padDeletionManager.isValidDeletionToken(padId, suppliedToken);
  // When a token is supplied it must validate. We deliberately do NOT fall
  // back to the creator-cookie path, otherwise a creator pasting a wrong
  // recovery token into the disclosure field would still succeed — masking a
  // typo and contradicting the UI.
  // Readonly sessions can never delete via the token-less paths: they cannot
  // edit the pad, so they must not be able to destroy it just because
  // allowPadDeletionByAllUsers is on (issue #7959). A valid recovery token
  // (tokenOk) remains a sufficient credential regardless of session mode.
  const writable = !ctx.readonly;
  const creatorOk = !tokenSupplied && isCreator && writable;
  const flagOk = !tokenSupplied && !isCreator && settings.allowPadDeletionByAllUsers && writable;

  if (creatorOk || tokenOk || flagOk) {
    await retrievedPad.remove();
    return;
  }

  // tokenSupplied-but-invalid is a different user-facing message from
  // not-the-creator. The client localizes via the l10n key.
  const messageKey = tokenSupplied
      ? 'pad.deletionToken.invalid'
      : 'pad.deletionToken.notCreator';
  socket.emit('shout', {
    type: 'COLLABROOM',
    data: {
      type: 'shoutMessage',
      payload: {
        message: {
          messageKey,
          sticky: false,
        },
        timestamp: Date.now(),
      },
    },
  });
};

const isPadCreator = async (pad: any, authorId: string) => authorId === await pad.getRevisionAuthor(0);

const handlePadOptionsMessage = async (
    socket: any, message: PadOptionsMessage & {data: {payload: PadOptionsMessage}},
    ctx: MessageContext) => {
  if (!ctx.author || !ctx.padId) throw new Error('session not ready');
  if (!settings.enablePadWideSettings) return;
  if (!await padManager.doesPadExist(ctx.padId)) {
    messageLogger.warn(`Ignoring padoptions for missing pad ${ctx.padId}`);
    return;
  }
  const pad = await padManager.getPad(ctx.padId, null, ctx.author);
  if (!await isPadCreator(pad, ctx.author)) {
    socket.emit('shout', {
      type: 'COLLABROOM',
      data: {
        type: 'shoutMessage',
        payload: {
          message: {
            message: 'Only the pad creator can change pad settings',
            sticky: false,
          },
          timestamp: Date.now(),
        },
      },
    });
    return;
  }
  const options = message.data.payload.options;
  // darkMode is boolean-only. Drop anything else before it is stored or
  // broadcast, so other clients never see a malformed value.
  const view = options?.view;
  if (view != null && typeof view === 'object' && 'darkMode' in view &&
      typeof view.darkMode !== 'boolean') {
    delete view.darkMode;
  }
  pad.setPadSettings(options);
  await pad.saveToDatabase();
  _getRoomSockets(ctx.padId).forEach((socket) => {
    socket.emit('message', message);
  });
};


/**
 * Handles a message from a user
 * @param socket the socket.io Socket object for the client
 * @param message the message from the client
 */
exports.handleMessage = async (socket:any, message: ClientVarMessage) => {
  const thisSession = sessioninfos[socket.id];
  // Reserve arrival order before any await, but only supersede earlier joins after authorization.
  const joinGeneration = message?.type === 'CLIENT_READY' && thisSession
    ? (thisSession.nextJoinGeneration = (thisSession.nextJoinGeneration || 0) + 1) : undefined;
  const env = process.env.NODE_ENV || 'development';

  if (env === 'production') {
    try {
      await rateLimiter.consume(socket.id); // consume 1 point per event from this connection
    } catch (err) {
      messageLogger.warn(`Rate limited connection ${socket.id} from IP ${logIp(socket.request.ip)}. ` +
                         'To reduce the amount of rate limiting that happens edit the ' +
                         'commitRateLimiting values in settings.json');
      stats.meter('rateLimited').mark();
      socket.emit('message', {disconnect: 'rateLimited'});
      throw err;
    }
  }

  if (message == null) throw new Error('message is null');
  if (!message.type) throw new Error('message type missing');

  if (!thisSession) throw new Error('message from an unknown connection');
  const isCurrentJoin = () => sessioninfos[socket.id] === thisSession &&
      thisSession.joinGeneration === joinGeneration;

  // The pad (and access mode) this message is authorized against. For
  // CLIENT_READY it is staged here and only committed to the session once the
  // access check for that pad has passed; for every other message it is
  // pinned from the session below. Either way it is handed to the handler so a
  // concurrent same-socket CLIENT_READY cannot retarget an in-flight message
  // onto another pad (see also GHSA-6mcx-x5h6-rpw2).
  let pending: {auth: any, embed: boolean, padId: string,
                readOnlyPadId: string, readonly: boolean} | null = null;

  if (message.type === 'CLIENT_READY') {
    // Refuse new joiners while the updater drainer is running. Existing sockets
    // are unaffected — only the initial CLIENT_READY handshake is gated. The
    // pad UI will show the drain announcement separately via shoutMessage.
    // Use socket.emit('message', ...) for consistency with the other disconnect
    // paths in this file (see line ~221, 569). socket.json.send is a socket.io
    // v2/v3-era API that may not exist on v4 Socket objects.
    if (!isAcceptingConnections()) {
      socket.emit('message', {disconnect: 'updateInProgress'});
      socket.disconnect(true);
      return;
    }
    // Prefer the HttpOnly author-token cookie over the in-message token (GDPR
    // PR3). Legacy clients (pre-PR3 browsers or API consumers) still send
    // `token` in the CLIENT_READY payload — honour it one more release, warn
    // once so the migration is visible in logs. The socket.io handshake does
    // not run cookie-parser, so pull the cookie directly from the Cookie
    // header.
    //
    // The same applies to the integrator-set `sessionID` cookie (issue #7045):
    // historically the client read it from `document.cookie`, which forced the
    // cookie to be non-HttpOnly and exposed it to XSS. Now we read it from the
    // handshake Cookie header so integrators can set it `HttpOnly`.
    const cookiePrefix = settings.cookie?.prefix || '';
    // A socket opened by a page on another origin gets no cookies at all:
    // it falls back to the in-message values below.
    const cookieHeader: string = ambientCredentialsTrusted(socket) ?
      (socket.request?.headers?.cookie || '') : '';
    // A malformed value (e.g. `name=%ZZ`) counts as absent rather than
    // aborting CLIENT_READY (flagged by Qodo on #7755).
    const readCookie = (name: string): string | null => readCookieFromHeader(cookieHeader, name);
    const cookieToken = readCookie(`${cookiePrefix}token`);
    const legacyToken = typeof message.token === 'string' ? message.token : null;
    // A connection with neither the cookie nor a legacy token gets a fresh
    // token for this session only. Falling through with null would map every
    // such connection to the same `token2author:null` author.
    const resolvedToken = cookieToken || legacyToken || padutils.generateAuthorToken();
    if (!cookieToken && legacyToken && !thisSession.legacyTokenWarned) {
      messageLogger.warn(
          'client sent author token via CLIENT_READY message; cookie migration ' +
          'will take effect on next HTTP response. ' +
          'See docs/superpowers/specs/2026-04-19-gdpr-pr3-anon-identity-design.md');
      thisSession.legacyTokenWarned = true;
    }
    const cookieSessionID =
        readCookie(`${cookiePrefix}sessionID`) || readCookie('sessionID');
    const legacySessionID =
        typeof message.sessionID === 'string' ? message.sessionID : null;
    const resolvedSessionID = cookieSessionID || legacySessionID;
    if (!cookieSessionID && legacySessionID && !thisSession.legacySessionIdWarned) {
      messageLogger.warn(
          'client sent sessionID via CLIENT_READY message; integrators should ' +
          'set the sessionID cookie as HttpOnly (issue #7045). The in-message ' +
          'field is deprecated and will be removed in a future release.');
      thisSession.legacySessionIdWarned = true;
    }
    // Remember this information since we won't have the cookie in further socket.io messages. This
    // information will be used to check if the sessionId of this connection is still valid since it
    // could have been deleted by the API.
    const pendingAuth = {
      sessionID: resolvedSessionID,
      padID: message.padId,
      token: resolvedToken,
    };
    // Issue #7659: connections from the in-place history iframe must not
    // trigger the duplicate-author kick — they share the parent's author
    // by design, and kicking the parent on iframe load would tear down
    // the live editor mid-session. The iframe sets `embed=1` in its
    // socket.io handshake query.
    const embed = socket.handshake?.query?.embed === '1';

    // Pad does not exist, so we need to sanitize the id
    if (!(await padManager.doesPadExist(pendingAuth.padID))) {
      pendingAuth.padID = await padManager.sanitizePadId(pendingAuth.padID);
    }
    const padIds = await readOnlyManager.getIds(pendingAuth.padID);
    // Do NOT write these into sessioninfos[socket.id] yet: other messages on
    // this socket are still being processed against the previously authorized
    // pad, and this pad has not been access-checked. They are committed below,
    // after checkAccess() grants access.
    // `readonly` is filled in below, after the authorization re-check, so that a downgrade to
    // read-only already applies to this join.
    pending = {
      auth: pendingAuth,
      embed,
      padId: padIds.padId,
      readOnlyPadId: padIds.readOnlyPadId,
      readonly: padIds.readonly,
    };
  }
  // Outside of the checks done by this function, message.padId must not be accessed because it is
  // too easy to introduce a security vulnerability that allows malicious users to read or modify
  // pads that they should not be able to access. Code should instead use
  // the pinned `msgCtx.padId` (passed to every handler) if the real pad ID is needed or
  // `msgCtx.auth.padID` if the original user-supplied pad ID is needed.
  Object.defineProperty(message, 'padId', {get: () => {
    throw new Error('message.padId must not be accessed (for security reasons)');
  }});

  // Pin the pad this message is authorized against — together with `auth` and
  // the read-only flag — BEFORE any of the awaits below (checkAccess and the
  // handleMessageSecurity/handleMessage hooks), in one synchronous step so the
  // three always describe the same pad. Handlers must use these pinned values
  // (msgCtx), never sessioninfos[socket.id].padId/readonly, which a concurrent
  // CLIENT_READY may commit to a different pad mid-message.
  const auth = pending ? pending.auth : thisSession.auth;
  if (!auth) {
    const ip = logIp(socket.request.ip);
    const msg = JSON.stringify(message, null, 2);
    throw new Error(`pre-CLIENT_READY message from IP ${ip}: ${msg}`);
  }

  const messagePadId: string = pending ? pending.padId : thisSession.padId;
  const messageReadOnlyPadId: string =
      pending ? pending.readOnlyPadId : thisSession.readOnlyPadId;
  let messageReadonly: boolean = pending ? pending.readonly : thisSession.readonly;

  // The socket's copy of the session was loaded at the handshake: a removed account or a changed
  // password must not keep using an open socket, and an account that became read-only must not keep
  // editing. A join decides read-only itself below (userCanModify reads the refreshed flag).
  if (!sessionUserStillAllowed(socket, pending ? true : messageReadonly)) {
    if (thisSession.padId != null && thisSession.padId === messagePadId) {
      disconnectFromPad(socket, messagePadId);
    } else {
      if (pending) clearAuthzCheck(thisSession);
      socket.emit('message', {accessStatus: 'deny'});
      socket.disconnect(true);
    }
    throw new Error('access denied');
  }
  const {session: {user} = {}} = credentialRequest(socket);
  // Re-check this socket's grant for the pad before the access check below, so that a grant the
  // authorize hook would now refuse is not acted on by a socket that is already open. A join does not
  // stamp the committed pad's timer here; it is stamped once the join commits (below), so that a
  // refused or superseded join cannot cover later messages with its check.
  const isJoin = message.type === 'CLIENT_READY';
  const recheckedLevel = await recheckPadAuthorization(socket, thisSession, messagePadId, isJoin,
      auth.padID, !isJoin);
  if (thisSession.padId != null && thisSession.padId === messagePadId &&
      authzLevelBelowSession(recheckedLevel, thisSession)) {
    // The re-check of the pad this socket is committed to came back below what the socket acts on:
    // take it out of the room, whether or not this message was a join.
    disconnectFromPad(socket, messagePadId);
    throw new Error('access denied');
  }
  if (isJoin && recheckedLevel === false) {
    // The re-check refused this join: refuse without consulting the session map, which a concurrent
    // re-check may have written back with a stale level.
    clearAuthzCheck(thisSession);
    socket.emit('message', {accessStatus: 'deny'});
    throw new Error('access denied');
  }
  if (pending) {
    // Decide the access mode only now, so that a downgrade to read-only applies to this join. Use
    // the level the re-check returned when it says read-only, whatever the session map holds.
    if (recheckedLevel === 'readOnly') {
      pending.readonly = true;
    } else {
      pending.readonly = pending.readonly ||
          !webaccess.userCanModify(pending.auth.padID, credentialRequest(socket));
    }
    messageReadonly = pending.readonly;
  }
  const {accessStatus, authorID} =
      await securityManager.checkAccess(auth.padID, auth.sessionID, auth.token, user);
  if (accessStatus !== 'grant') {
    // The join did not commit: leave no check behind for the messages that follow.
    if (pending) clearAuthzCheck(thisSession);
    socket.emit('message', {accessStatus});
    if (!pending && thisSession.padId === messagePadId && thisSession.auth === auth) {
      // Access to the pad this socket is already in was withdrawn: take it out of the room, so that
      // it stops receiving updates. A refused join must not evict the socket from another pad, and a
      // socket whose credentials were replaced mid-message keeps its new access.
      disconnectFromPad(socket, messagePadId);
    }
    throw new Error('access denied');
  }
  if (sessioninfos[socket.id] !== thisSession) throw new Error('client disconnected');
  if (pending && joinGeneration! < (thisSession.joinGeneration || 0)) {
    // This join was superseded by a newer one: it commits nothing.
    clearAuthzCheck(thisSession);
    return;
  }
  if (thisSession.author != null && thisSession.author !== authorID) {
    socket.emit('message', {disconnect: 'rejected'});
    throw new Error([
      'Author ID changed mid-session. Bad or missing token or sessionID?',
      `socket:${socket.id}`,
      `IP:${logIp(socket.request.ip)}`,
      `originalAuthorID:${thisSession.author}`,
      `newAuthorID:${authorID}`,
      ...(user && user.username) ? [`username:${user.username}`] : [],
      `message:${message}`,
    ].join(' '));
  }
  thisSession.author = authorID;

  // Access to the CLIENT_READY pad is now granted: commit it to the session in
  // one synchronous step. A denied CLIENT_READY never reaches this point, so it
  // can no longer leave the session pointing at a pad the user cannot access.
  if (pending) {
    const previousSession = thisSession.padId && socket.rooms.has(padRoom(thisSession.padId))
      ? {...thisSession} : null;
    // Stop old-room updates while preparing the new snapshot, including same-pad rejoins.
    if (previousSession) socket.leave(padRoom(previousSession.padId));
    thisSession.joinGeneration = joinGeneration;
    thisSession.auth = pending.auth;
    thisSession.embed = pending.embed;
    thisSession.padId = pending.padId;
    thisSession.readOnlyPadId = pending.readOnlyPadId;
    thisSession.readonly = pending.readonly;
    // The join committed: from now on this check covers the pad the socket is committed to.
    stampAuthzCheck(thisSession, pending.padId, auth.padID);
    // When the socket joined, so that a never-swept socket does not sort ahead of one swept long ago.
    thisSession.joinedAt = {at: Date.now(), seq: ++authzCheckSeq};
    if (previousSession && previousSession.padId !== pending.padId) {
      // The socket has already left the old room, so a failing author lookup or userLeave hook
      // must not abort the new join and strand the socket outside both rooms.
      try {
        await notifyUserLeave(socket, previousSession);
      } catch (err: any) {
        messageLogger.error(
            `Failed to notify pad ${previousSession.padId} that socket ${socket.id} left: ` +
            `${err.stack || err}`);
      }
      if (!isCurrentJoin()) return;
    }
  }

  // Allow plugins to bypass the readonly message blocker. Base the decision on
  // the value pinned above so a concurrent CLIENT_READY can't flip it mid-message.
  let readOnly = messageReadonly;
  // The session's access mode as seen by handlers (e.g. CLIENT_VARS.readonly).
  // Only the deprecated `true` hook result upgrades it; "permitOnce" lifts the
  // gate for this one message without changing it.
  let sessionReadonly = messageReadonly;
  const context = {
    message,
    sessionInfo: {
      authorId: thisSession.author,
      padId: messagePadId,
      readOnly: messageReadonly,
    },
    socket,
    get client() {
      padutils.warnDeprecated(
          'the `client` context property for the handleMessageSecurity and handleMessage hooks ' +
          'is deprecated; use the `socket` property instead');
      return this.socket;
    },
  };
  const securityResults = await hooks.aCallAll('handleMessageSecurity', context);
  if (pending && !isCurrentJoin()) return;
  for (const res of securityResults) {
    switch (res) {
      case true:
        padutils.warnDeprecated(
            'returning `true` from a `handleMessageSecurity` hook function is deprecated; ' +
            'return "permitOnce" instead');
        // Only persist the upgrade for the pad this message was authorized
        // against; a concurrent CLIENT_READY may have moved the session on.
        if (thisSession.padId === messagePadId) thisSession.readonly = false;
        sessionReadonly = false;
        // Fall through:
      case 'permitOnce':
        readOnly = false;
        break;
      default:
        messageLogger.warn(
            'Ignoring unsupported return value from handleMessageSecurity hook function:', res);
    }
  }

  // Call handleMessage hook. If a plugin returns null, the message will be dropped.
  if ((await hooks.aCallAll('handleMessage', context)).some((m: null|string) => m == null)) {
    return;
  }

  // Drop the message if the client disconnected during the above processing.
  if (sessioninfos[socket.id] !== thisSession) throw new Error('client disconnected');
  if (pending && !isCurrentJoin()) return;

  const msgCtx: MessageContext = {
    auth,
    author: authorID,
    padId: messagePadId,
    readOnlyPadId: messageReadOnlyPadId,
    readonly: sessionReadonly,
  };

  const {type} = message;
  try {
    switch (type) {
      case 'CLIENT_READY': await handleClientReady(socket, message, msgCtx, isCurrentJoin); break;
      case 'CHANGESET_REQ': await handleChangesetRequest(socket, message, msgCtx); break;
      case 'COLLABROOM': {
        if (readOnly) throw new Error('write attempt on read-only pad');
        const {type} = message.data;
        try {
          switch (type) {
            case 'USER_CHANGES':
              stats.counter('pendingEdits').inc();
              // Queue key = the pinned pad, NOT the (possibly-swapped) live
              // session padId. This value is forwarded to handleUserChanges as
              // the write target (see the padChannels executor).
              await padChannels.enqueue(messagePadId, {socket, message});
              break;
            case 'PAD_DELETE': await handlePadDelete(socket, message.data as unknown as PadDeleteMessage, msgCtx); break;
            case 'USERINFO_UPDATE': await handleUserInfoUpdate(socket, message as unknown as UserNewInfoMessage, msgCtx); break;
            case 'CHAT_MESSAGE': await handleChatMessage(socket, message as unknown as ChatMessageMessage, msgCtx); break;
            case 'GET_CHAT_MESSAGES': await handleGetChatMessages(socket, message, msgCtx); break;
            case 'SAVE_REVISION': await handleSaveRevisionMessage(socket, message as unknown as ClientSaveRevisionMessage, msgCtx); break;
            case 'CLIENT_MESSAGE': {
              const {type} = message.data.payload;
              try {
                switch (type) {
                  case 'suggestUserName': handleSuggestUserName(socket, message as unknown as ClientSuggestUserName, msgCtx); break;
                  case 'padoptions':
                    await handlePadOptionsMessage(
                        socket,
                        message as unknown as PadOptionsMessage & {data: {payload: PadOptionsMessage}},
                        msgCtx);
                    break;
                  default: throw new Error('unknown message type');
                }
              } catch (err) {
                throw addContextToError(err, `${type}: `);
              }
              break;
            }
            default: throw new Error('unknown message type');
          }
        } catch (err) {
          throw addContextToError(err, `${type}: `);
        }
        break;
      }
      default: throw new Error('unknown message type');
    }
  } catch (err) {
    throw addContextToError(err, `${type}: `);
  }
};


/**
 * Handles a save revision message
 * @param socket the socket.io Socket object for the client
 * @param message the message from the client
 */
const handleSaveRevisionMessage = async (
    socket:any, message: ClientSaveRevisionMessage, ctx: MessageContext) => {
  const {padId, author: authorId} = ctx;
  const pad = await padManager.getPad(padId, null, authorId);
  const savedRevision = await pad.addSavedRevision(pad.head, authorId);
  // Notify every client in the pad room — including any open timeslider —
  // so saved-revision markers appear live instead of only on the next
  // timeslider load (#7946). The client's NEW_SAVEDREV handler existed but
  // was never reached because this broadcast was missing; live editors that
  // don't handle the type ignore it. Skip the emit for duplicate saves.
  if (savedRevision) {
    socketio.sockets.in(padRoom(padId)).emit('message', {
      type: 'COLLABROOM',
      data: {type: 'NEW_SAVEDREV', savedRev: savedRevision},
    });
  }
};

/**
 * Handles a custom message, different to the function below as it handles
 * objects not strings and you can direct the message to specific sessionID
 *
 * @param msg {Object} the message we're sending
 * @param sessionID {string} the socketIO session to which we're sending this message
 */
exports.handleCustomObjectMessage = (msg: CustomMessage, sessionID: string) => {
  if (msg.data.type === 'CUSTOM') {
    if (sessionID) {
      // a sessionID is targeted: directly to this sessionID
      socketio.sockets.socket(sessionID).emit('message', msg);
    } else {
      // broadcast to all clients on this pad
      socketio.sockets.in(padRoom(msg.data.payload.padId)).emit('message', msg);
      recordSocketEmit(msg.data.type);
    }
  }
};

/**
 * Handles a custom message (sent via HTTP API request)
 *
 * @param padID {Pad} the pad to which we're sending this message
 * @param msgString {String} the message we're sending
 */
exports.handleCustomMessage = (padID: string, msgString:string) => {
  const time = Date.now();
  const msg = {
    type: 'COLLABROOM',
    data: {
      type: msgString,
      time,
    },
  };
  socketio.sockets.in(padRoom(padID)).emit('message', msg);
  recordSocketEmit(msg.data.type);
};

/**
 * Handles a Chat Message
 * @param socket the socket.io Socket object for the client
 * @param message the message from the client
 */
const handleChatMessage = async (
    socket:any, message: ChatMessageMessage, ctx: MessageContext) => {
  const {padId, author: authorId} = ctx;
  // A CHAT_MESSAGE is stored and rebroadcast to every client of the pad, so the record is built
  // from an allowlist of validated fields instead of copying the client's object: `text` must be a
  // string of bounded length, `customMetadata` must be small, and everything else (authorId, time,
  // unknown fields) is server-owned or dropped.
  const incoming = message.data.message;
  if (incoming == null || typeof incoming !== 'object' || Array.isArray(incoming)) {
    throw new Error('missing or invalid chat message');
  }
  const rawText = (incoming as any).text;
  if (typeof rawText !== 'string') {
    throw new Error('chat message text must be a string');
  }
  const text = sanitizeChatMessageText(rawText) ?? '';
  const chatMessage = new ChatMessage(text, authorId, Date.now());
  const customMetadata = sanitizeChatMessageCustomMetadata((incoming as any).customMetadata);
  if (customMetadata !== undefined) chatMessage.customMetadata = customMetadata;
  await exports.sendChatMessageToPadClients(chatMessage, padId);
};

/**
 * Adds a new chat message to a pad and sends it to connected clients.
 *
 * @param {(ChatMessage|number)} mt - Either a chat message object (recommended) or the timestamp of
 *     the chat message in ms since epoch (deprecated).
 * @param {string} puId - If `mt` is a chat message object, this is the destination pad ID.
 *     Otherwise, this is the user's author ID (deprecated).
 * @param {string} [text] - The text of the chat message. Deprecated; use `mt.text` instead.
 * @param {string} [padId] - The destination pad ID. Deprecated; pass a chat message
 *     object as the first argument and the destination pad ID as the second argument instead.
 */
exports.sendChatMessageToPadClients = async (mt: ChatMessage|number, puId: string, text:string|null = null, padId:string|null = null) => {
  const message = mt instanceof ChatMessage ? mt : new ChatMessage(text, puId, mt);
  padId = mt instanceof ChatMessage ? puId : padId;
  const pad = await padManager.getPad(padId, null, message.authorId);
  await hooks.aCallAll('chatNewMessage', {message, pad, padId});
  // pad.appendChatMessage() ignores the displayName property so we don't need to wait for
  // authorManager.getAuthorName() to resolve before saving the message to the database.
  const promise = pad.appendChatMessage(message);
  message.displayName = await authorManager.getAuthorName(message.authorId);
  socketio.sockets.in(padRoom(padId!)).emit('message', {
    type: 'COLLABROOM',
    data: {type: 'CHAT_MESSAGE', message},
  });
  recordSocketEmit('CHAT_MESSAGE');
  await promise;
};

/**
 * Handles the clients request for more chat-messages
 * @param socket the socket.io Socket object for the client
 * @param message the message from the client
 */
const handleGetChatMessages = async (
    socket:any, {data: {start, end}}:any, ctx: MessageContext) => {
  if (!Number.isInteger(start)) throw new Error(`missing or invalid start: ${start}`);
  if (!Number.isInteger(end)) throw new Error(`missing or invalid end: ${end}`);
  const count = end - start;
  if (count < 0 || count > 100) throw new Error(`invalid number of messages: ${count}`);
  const {padId, author: authorId} = ctx;
  const pad = await padManager.getPad(padId, null, authorId);

  const chatMessages = await pad.getChatMessages(start, end);
  // Records written before the text limits existed may hold an oversized or non-string text. The
  // stored value is left untouched (HTTP history and native exports read it verbatim), so bound what
  // this client receives instead, on a copy of each message.
  const messages = chatMessages.map((message: ChatMessage|null) => {
    if (message == null) return message;
    // Keep the ChatMessage prototype so the emitted record serializes as before (userId/userName).
    const copy = Object.assign(Object.create(ChatMessage.prototype), message);
    copy.text = sanitizeChatMessageText(copy.text) ?? '';
    return copy;
  });
  const infoMsg = {
    type: 'COLLABROOM',
    data: {
      type: 'CHAT_MESSAGES',
      messages,
    },
  };

  // send the messages back to the client
  socket.emit('message', infoMsg);
};

/**
 * Handles a handleSuggestUserName, that means a user have suggest a userName for a other user
 * @param socket the socket.io Socket object for the client
 * @param message the message from the client
 */
const handleSuggestUserName = (
    socket:any, message: ClientSuggestUserName, ctx: MessageContext) => {
  const {unnamedId} = message.data.payload;
  const newName = authorManager.sanitizeAuthorName(message.data.payload.newName);
  if (newName == null) throw new Error('missing newName');
  message.data.payload.newName = newName;
  if (unnamedId == null) throw new Error('missing unnamedId');
  const padId = ctx.padId;
  // search the author and send him this message
  _getRoomSockets(padId).forEach((socket) => {
    const session = sessioninfos[socket.id];
    if (session && session.author === unnamedId) {
      socket.emit('message', message);
    }
  });
};

/**
 * Handles a USERINFO_UPDATE, that means that a user have changed his color or name.
 * Anyway, we get both informations
 * @param socket the socket.io Socket object for the client
 * @param message the message from the client
 */
const handleUserInfoUpdate = async (
    socket:any, {data: {userInfo: {name, colorId}}}: UserNewInfoMessage, ctx: MessageContext) => {
  if (colorId == null) throw new Error('missing colorId');
  // Unauthenticated input that is stored and rebroadcast: type-check and cap it (GHSA-w4w9).
  name = authorManager.sanitizeAuthorName(name);
  if (!ctx.author || !ctx.padId) throw new Error('session not ready');
  const author = ctx.author;
  if (!/(^#[0-9A-F]{6}$)|(^#[0-9A-F]{3}$)/i.test(colorId)) {
    throw new Error(`malformed color: ${colorId}`);
  }

  // Tell the authorManager about the new attributes
  const p = Promise.all([
    authorManager.setAuthorColorId(author, colorId),
    authorManager.setAuthorName(author, name),
  ]);

  const padId = ctx.padId;

  const infoMsg = {
    type: 'COLLABROOM',
    data: {
      // The Client doesn't know about USERINFO_UPDATE, use USER_NEWINFO
      type: 'USER_NEWINFO',
      userInfo: {userId: author, name, colorId},
    },
  };

  // Send the other clients on the pad the update message
  socket.broadcast.to(padRoom(padId)).emit('message',infoMsg);

  // Block until the authorManager has stored the new attributes.
  await p;
};

/**
 * Handles a USER_CHANGES message, where the client submits its local
 * edits as a changeset.
 *
 * This handler's job is to update the incoming changeset so that it applies
 * to the latest revision, then add it to the pad, broadcast the changes
 * to all other clients, and send a confirmation to the submitting client.
 *
 * This function is based on a similar one in the original Etherpad.
 *   See https://github.com/ether/pad/blob/master/etherpad/src/etherpad/collab/collab_server.js in the function applyUserChanges()
 *
 * @param socket the socket.io Socket object for the client
 * @param message the message from the client
 */
const handleUserChanges = async (socket:any, message: {
  data: ClientUserChangesMessage
}, authorizedPadId: string) => {
  // This one's no longer pending, as we're gonna process it now
  stats.counter('pendingEdits').dec();

  // The client might disconnect between our callbacks. We should still
  // finish processing the changeset, so keep a reference to the session.
  const thisSession = sessioninfos[socket.id];

  // TODO: this might happen with other messages too => find one place to copy the session
  // and always use the copy. atm a message will be ignored if the session is gone even
  // if the session was valid when the message arrived in the first place
  if (!thisSession) throw new Error('client disconnected');

  // Measure time to process edit. stats.timer('edits') spans the full handler
  // (apply + fan-out) for backwards-compat; the new Prometheus histogram below
  // wraps only the apply path so the scaling-dive harness can distinguish
  // "apply is slow" from "fan-out is slow". Failed applies do not call the
  // stopper — leaving the timer un-observed keeps the success-path
  // distribution clean.
  const stopWatch = stats.timer('edits').start();
  const stopApplyHistogram = recordChangesetApply();
  try {
    const {data: {baseRev, apool, changeset}} = message;
    if (baseRev == null) throw new Error('missing baseRev');
    if (apool == null) throw new Error('missing apool');
    if (changeset == null) throw new Error('missing changeset');
    const wireApool = (new AttributePool()).fromJsonable(apool);
    // Use the pad id captured at enqueue time, not the (mutable) session padId,
    // which a concurrent CLIENT_READY may have swapped (GHSA-6mcx-x5h6-rpw2).
    const pad = await padManager.getPad(authorizedPadId, null, thisSession.author);

    // Verify that the changeset has valid syntax and is in canonical form
    checkRep(changeset);

    // Validate all added 'author' attribs to be the same value as the current user.
    // Exception: '=' ops (attribute changes on existing text) are allowed to restore other authors'
    // IDs, but only if that author already exists in the pad's pool (i.e., they genuinely
    // contributed to this pad). This is necessary for undoing "clear authorship colors", which
    // re-applies the original author attributes for all authors.
    // See https://github.com/ether/etherpad-lite/issues/2802
    for (const op of deserializeOps(unpack(changeset).ops)) {
      // + can add text with attribs
      // = can change or add attribs
      // - can have attribs, but they are discarded and don't show up in the attribs -
      // but do show up in the pool

      // Besides verifying the author attribute, this serves a second purpose:
      // AttributeMap.fromString() ensures that all attribute numbers are valid (it will throw if
      // an attribute number isn't in the pool).
      const opAuthorId = AttributeMap.fromString(op.attribs, wireApool).get('author');
      if (opAuthorId && opAuthorId !== thisSession.author) {
        if (op.opcode === '=') {
          // Allow restoring author attributes on existing text (undo of clear authorship),
          // but only if the author ID is already known to this pad. This prevents a user
          // from attributing text to a fabricated author who never contributed to the pad.
          const knownAuthor = pad.pool.putAttrib(['author', opAuthorId], true) !== -1;
          if (!knownAuthor) {
            throw new Error(`Author ${thisSession.author} tried to set unknown author ` +
                            `${opAuthorId} on existing text in changeset ${changeset}`);
          }
        } else {
          // Reject '+' ops (inserting new text as another author) and '-' ops (deleting
          // with another author's attribs). While '-' attribs are discarded from the
          // document, they are added to the pad's attribute pool by moveOpsToNewPool,
          // which could be exploited to inject fabricated author IDs into the pool and
          // bypass the '=' op pool check above.
          throw new Error(`Author ${thisSession.author} tried to submit changes as author ` +
                          `${opAuthorId} in changeset ${changeset}`);
        }
      }
      // Reject '+' ops that do not carry the author attribute. The standard
      // JS client always tags inserts with the author; rejecting unattributed
      // inserts here keeps pad.atext.text and pad.atext.attribs in lock-step.
      // Without this check, an insert op with empty attribs grows the text
      // without contributing matching markers to the attribs string, leaving
      // the stored AText in a state where the two iterables disagree on
      // length — applyToAText then desyncs and breaks reconciliation in
      // every client that later loads the pad.
      if (op.opcode === '+' && !opAuthorId) {
        throw new Error(`Author ${thisSession.author} submitted an insert without an ` +
                        `author attribute in changeset ${changeset}`);
      }
      // Defense-in-depth: reject any wire-borne `*N` that resolves to the
      // system author. The session-author equality check above already
      // catches the case where `*N` claims a different real user as
      // author, but `Pad.SYSTEM_AUTHOR_ID` is server-internal — it's
      // only used when `spliceText` / `setText` are called with an empty
      // authorId from HTTP API or plugin paths. No legitimate
      // socket.io session ever writes as the system author, so a wire
      // op that names it is either a confused client or an attempt to
      // launder writes through a reserved attribution slot. Either way,
      // refuse.
      // `SYSTEM_AUTHOR_ID` comes from the leaf module rather than
      // `Pad.SYSTEM_AUTHOR_ID`: a `const {Pad} = require('../db/Pad')` at
      // module scope returned a partially-initialized class here (circular
      // load via padManager), so the static-field access ended up undefined
      // and short-circuited the check at runtime.
      if (opAuthorId === SYSTEM_AUTHOR_ID) {
        throw new Error(`Author ${thisSession.author} attempted to submit changes as the ` +
                        `reserved system author ${opAuthorId} in changeset ${changeset}`);
      }
    }

    // ex. adoptChangesetAttribs

    // Afaik, it copies the new attributes from the changeset, to the global Attribute Pool
    let rebasedChangeset = moveOpsToNewPool(changeset, wireApool, pad.pool);
    // Snapshot the post-pool-mapping form so the retransmission check below
    // can recognise our changeset against the stored revision form. Comparing
    // the raw client `changeset` against `c` would miss legitimate
    // retransmissions whenever moveOpsToNewPool renumbered an attribute
    // (e.g. `*0` -> `*1` because the pad pool already had something at slot 0).
    const canonicalCs = rebasedChangeset;

    // ex. applyUserChanges
    let r = baseRev;

    // The client's changeset might not be based on the latest revision,
    // since other clients are sending changes at the same time.
    // Update the changeset so that it can be applied to the latest revision.
    while (r < pad.getHeadRevisionNumber()) {
      r++;
      const {changeset: c, meta: {author: authorId}} = await pad.getRevision(r);
      // Stored revisions have their multi-line keeps/deletes split at line
      // boundaries (see splitOpsAtLineBoundaries below), so compare ignoring
      // those splits or a retried non-canonical edit would be applied twice.
      if (thisSession.author === authorId && equalIgnoringLineSplits(canonicalCs, c)) {
        // Assume this is a retransmission of an already applied changeset.
        rebasedChangeset = identity(unpack(canonicalCs).oldLen);
      }
      // At this point, both "c" (from the pad) and "changeset" (from the
      // client) are relative to revision r - 1. The follow function
      // rebases "changeset" so that it is relative to revision r
      // and can be applied after "c".
      rebasedChangeset = follow(c, rebasedChangeset, false, pad.pool);
    }

    const prevText = pad.text();

    if (oldLen(rebasedChangeset) !== prevText.length) {
      throw new Error(
          `Can't apply changeset ${rebasedChangeset} with oldLen ` +
          `${oldLen(rebasedChangeset)} to document of length ${prevText.length}`);
    }
    // Defensive: reject any rebased changeset whose application would leave
    // the pad text not ending with '\n'. Previously the server silently
    // appended a separate `nlChangeset` correction revision; that worked
    // for the stored pad but the FIRST broadcast (the malformed user
    // revision) reached browsers BEFORE the correction did, and the
    // browser's line assembler asserts "line assembler not finished" on
    // a doc that doesn't end with '\n', taking the session out. Refuse to
    // accept such changesets — clients must always preserve the
    // trailing-newline invariant.
    const projectedText = applyToText(rebasedChangeset, prevText);
    // applyToText only checks per-op newline counts. A multi-line keep/delete
    // that ends mid-line (e.g. `|5=1t` instead of `|5=1s=1`) is accepted by
    // it but misapplied by line-based clients, so every browser watching the
    // pad diverges from the stored text (#8487). Store and broadcast the
    // line-split form instead.
    rebasedChangeset = splitOpsAtLineBoundaries(rebasedChangeset, prevText);
    if (!projectedText.endsWith('\n')) {
      throw new Error(
          `Rejected USER_CHANGES whose application would leave the pad ` +
          `without a trailing '\\n' (length ${projectedText.length}). ` +
          `Every USER_CHANGES must preserve the "doc ends with \\n" invariant.`);
    }

    const newRev = await pad.appendRevision(rebasedChangeset, thisSession.author);
    // The head revision will either stay the same or increase by 1 depending on whether the
    // changeset has a net effect.
    assert([r, r + 1].includes(newRev));

    const correctionChangeset = _correctMarkersInPad(pad.atext, pad.pool);
    if (correctionChangeset) {
      await pad.appendRevision(correctionChangeset, thisSession.author);
    }

    // The client assumes that ACCEPT_COMMIT and NEW_CHANGES messages arrive in order. Make sure we
    // have already sent any previous ACCEPT_COMMIT and NEW_CHANGES messages.
    assert.equal(thisSession.rev, r);
    // End of the apply path. The Prometheus histogram observes here so that
    // fan-out (socket emit + updatePadClients) does NOT inflate the apply
    // duration. Failed applies are deliberately not recorded.
    stopApplyHistogram();
    socket.emit('message', {type: 'COLLABROOM', data: {type: 'ACCEPT_COMMIT', newRev}});
    thisSession.rev = newRev;
    if (newRev !== r) thisSession.time = await pad.getRevisionDate(newRev);
    await exports.updatePadClients(pad);
  } catch (err:any) {
    socket.emit('message', {disconnect: 'badChangeset'});
    stats.meter('failedChangesets').mark();
    messageLogger.warn(`Failed to apply USER_CHANGES from author ${thisSession.author} ` +
                       `(socket ${socket.id}) on pad ${authorizedPadId}: ${err.stack || err}`);
  } finally {
    stopWatch.end();
  }
};

exports.updatePadClients = async (pad: PadType, onlySocketId?: string) => {
  // skip this if no-one is on this pad
  let roomSockets = _getRoomSockets(pad.id);
  if (onlySocketId != null) roomSockets = roomSockets.filter((socket) => socket.id === onlySocketId);
  if (roomSockets.length === 0) return;

  // All clients usually need the same revisions, so each revision is read from the database once
  // per call.
  const revCache:MapArrayType<any> = {};

  // Sockets that may still need revisions, with the session they had when this call started.
  type Recipient = {socket: any, sessioninfo: any, joinGeneration: any};
  let recipients: Recipient[] = [];
  for (const socket of roomSockets) {
    const sessioninfo = sessioninfos[socket.id];
    // The user might have disconnected since _getRoomSockets() was called.
    if (sessioninfo == null || sessioninfo.padId !== pad.id) continue;
    recipients.push({socket, sessioninfo, joinGeneration: sessioninfo.joinGeneration});
  }

  // Each round sends every socket that is behind the head the one revision that comes next for
  // it. Sockets that need the same revision and have the same `time` get byte-identical
  // NEW_CHANGES messages. Those are sent with one room broadcast, so socket.io encodes the packet
  // once instead of once per socket (#7780). A socket that is several revisions behind gets one
  // revision per round, so it still receives every missed revision in order, exactly once.
  while (recipients.length > 0) {
    const due: {recipient: Recipient, r: number}[] = [];
    for (const recipient of recipients) {
      const {socket, sessioninfo} = recipient;
      if (!(sessioninfo.rev < pad.getHeadRevisionNumber())) continue;
      // Defensive: every round must either advance sessioninfo.rev by exactly 1 or drop the socket.
      // A revision that is not a safe integer cannot produce a meaningful next revision, so stop
      // delivering to this socket instead of throwing for everybody on the pad.
      if (!Number.isSafeInteger(sessioninfo.rev)) {
        messageLogger.warn(`Stopping NEW_CHANGES delivery to socket ${socket.id}: ` +
                           'session revision is not a safe integer');
        continue;
      }
      due.push({recipient, r: sessioninfo.rev + 1});
    }
    if (due.length === 0) return;

    // A failed read only affects the sockets that need that revision; the others keep getting
    // their changes.
    const unreadable = new Set<number>();
    const toRead = [...new Set(due.map(({r}) => r))].filter((r) => !revCache[r]);
    if (toRead.length > 0) {
      await Promise.all(toRead.map(async (r) => {
        try {
          revCache[r] = await pad.getRevision(r);
        } catch (err:any) {
          unreadable.add(r);
          messageLogger.error(`Failed to read revision ${r} of pad ${pad.id}: ${err.stack || err}`);
        }
      }));
    }

    // From here to the end of the round there is no await, so the checks below still hold when
    // the messages are sent.
    const next: Recipient[] = [];
    const batches = new Map<string, {r: number, time: any, recipients: Recipient[]}>();
    for (const {recipient, r} of due) {
      const {socket, sessioninfo, joinGeneration} = recipient;
      // A join can replace the revision baseline while this DB read is in flight, even on this pad.
      if (sessioninfos[socket.id] !== sessioninfo || sessioninfo.padId !== pad.id ||
          sessioninfo.joinGeneration !== joinGeneration) continue;
      // An overlapping updatePadClients() call may have sent this revision during the DB read.
      // Sending it again would also move sessioninfo.rev backwards.
      if (sessioninfo.rev !== r - 1) {
        next.push(recipient);
        continue;
      }
      if (unreadable.has(r)) {
        messageLogger.warn(`Stopping NEW_CHANGES delivery to socket ${socket.id}: ` +
                           `revision ${r} could not be read`);
        continue;
      }
      // Same reasoning: without the revision there is no message to build for this socket.
      if (revCache[r] == null) {
        messageLogger.warn(`Stopping NEW_CHANGES delivery to socket ${socket.id}: ` +
                           `revision ${r} is not available`);
        continue;
      }
      // timeDelta depends on the socket's `time`, so only sockets with the same `time` share a
      // message.
      const key = `${r}:${sessioninfo.time}`;
      let batch = batches.get(key);
      if (batch == null) batches.set(key, batch = {r, time: sessioninfo.time, recipients: []});
      batch.recipients.push(recipient);
    }

    for (const {r, time, recipients: batchRecipients} of batches.values()) {
      const revision = revCache[r];
      const author = revision.meta.author;
      const revChangeset = revision.changeset;
      const currentTime = revision.meta.timestamp;

      const forWire = prepareForWire(revChangeset, pad.pool);
      const msg = {
        type: 'COLLABROOM',
        data: {
          type: 'NEW_CHANGES',
          newRev: r,
          changeset: forWire.translated,
          apool: forWire.pool,
          author,
          currentTime,
          timeDelta: currentTime - time,
        },
      };
      // Every socket is in a room named after its own id. Pad rooms are prefixed (see padRoom),
      // but a plugin may still put sockets in other rooms of this namespace, so a socket-id room
      // is only used for the broadcast if that socket is its sole member. `local` keeps a
      // multi-node adapter from forwarding the broadcast to other nodes, where the same room name
      // could hold other sockets.
      const ids = batchRecipients.map(({socket}) => socket.id);
      const rooms = socketio.sockets.adapter.rooms;
      const broadcast = ids.length > 1 && ids.every((id: string) => {
        const room = rooms.get(id);
        return room != null && room.size === 1 && room.has(id);
      });
      const emitEach = (rs: Recipient[]) => rs.filter(({socket}) => {
        try {
          socket.emit('message', msg);
          return true;
        } catch (err:any) {
          messageLogger.error(`Failed to notify user of new revision: ${err.stack || err}`);
          return false;
        }
      });
      let sent = batchRecipients;
      if (broadcast) {
        // socket.io tells each socket's outgoing listeners about the packet just before writing
        // it to that socket, one socket at a time. Recording that order shows how far the
        // broadcast got if it throws, so no socket is sent the revision twice.
        const reached: string[] = [];
        const markReached = function (this: any) { reached.push(this.id); };
        for (const {socket} of batchRecipients) socket.onAnyOutgoing(markReached);
        try {
          socketio.sockets.local.to(ids).emit('message', msg);
        } catch (err:any) {
          messageLogger.error(`Failed to notify user of new revision: ${err.stack || err}`);
          // Sockets before the last one reached were written. The write to the last one threw,
          // so (as with a failed socket.emit) it is not counted as sent. Sockets not reached yet
          // get their own emit.
          const written = new Set(reached.slice(0, -1));
          const failed = reached[reached.length - 1];
          sent = [
            ...batchRecipients.filter(({socket}) => written.has(socket.id)),
            ...emitEach(batchRecipients.filter(
                ({socket}) => !written.has(socket.id) && socket.id !== failed)),
          ];
        } finally {
          for (const {socket} of batchRecipients) socket.offAnyOutgoing(markReached);
        }
      } else {
        sent = emitEach(batchRecipients);
      }
      for (const recipient of sent) {
        recordSocketEmit('NEW_CHANGES');
        recipient.sessioninfo.time = currentTime;
        recipient.sessioninfo.rev = r;
        next.push(recipient);
      }
    }
    recipients = next;
  }
};

/**
 * Copied from the Etherpad Source Code. Don't know what this method does excatly...
 */
const _correctMarkersInPad = (atext: AText, apool: AttributePool) => {
  const text = atext.text;

  // collect char positions of line markers (e.g. bullets) in new atext
  // that aren't at the start of a line
  const badMarkers = [];
  let offset = 0;
  for (const op of deserializeOps(atext.attribs)) {
    const attribs = AttributeMap.fromString(op.attribs, apool);
    const hasMarker = AttributeManager.lineAttributes.some((a: string) => attribs.has(a));
    if (hasMarker) {
      for (let i = 0; i < op.chars; i++) {
        if (offset > 0 && text.charAt(offset - 1) !== '\n') {
          badMarkers.push(offset);
        }
        offset++;
      }
    } else {
      offset += op.chars;
    }
  }

  if (badMarkers.length === 0) {
    return null;
  }

  // create changeset that removes these bad markers
  offset = 0;

  const builder = new Builder(text.length);

  badMarkers.forEach((pos) => {
    builder.keepText(text.substring(offset, pos));
    builder.remove(1);
    offset = pos + 1;
  });

  return builder.toString();
};

/**
 * Handles a CLIENT_READY. A CLIENT_READY is the first message from the client
 * to the server. The Client sends his token
 * and the pad it wants to enter. The Server answers with the inital values (clientVars) of the pad
 * @param socket the socket.io Socket object for the client
 * @param message the message from the client
 */
const handleClientReady = async (
    socket:any, message: ClientReadyMessage, ctx: MessageContext, isCurrentJoin: () => boolean) => {
  const sessionInfo = sessioninfos[socket.id];
  if (sessionInfo == null) throw new Error('client disconnected');
  assert(sessionInfo.author);

  await hooks.aCallAll('clientReady', message); // Deprecated due to awkward context.
  if (!isCurrentJoin()) return;

  let {colorId: authorColorId, name: authorName} = message.userInfo || {};
  // Unauthenticated input that is stored and rebroadcast: type-check and cap it (GHSA-w4w9).
  authorName = authorManager.sanitizeAuthorName(authorName);
  if (authorColorId && !/^#(?:[0-9A-F]{3}){1,2}$/i.test(authorColorId as string)) {
    messageLogger.warn(`Ignoring invalid colorId in CLIENT_READY message: ${authorColorId}`);
    // @ts-ignore
    authorColorId = null;
  }
  await Promise.all([
    authorName && authorManager.setAuthorName(sessionInfo.author, authorName),
    authorColorId && authorManager.setAuthorColorId(sessionInfo.author, authorColorId),
  ]);
  ({colorId: authorColorId, name: authorName} = await authorManager.getAuthor(sessionInfo.author));
  // The stored record may predate the name cap; never send an oversized name back out.
  authorName = authorManager.sanitizeAuthorName(authorName);

  // Pad retention: an overdue pad is deleted here, before it loads, so the
  // client gets a new pad rather than content that should already be gone.
  const padRetention = await checkPadRetentionOnOpen(ctx.padId);

  const padExisted = await padManager.doesPadExist(ctx.padId);
  // load the pad-object from the database
  const pad = await padManager.getPad(ctx.padId, null, sessionInfo.author);
  if (!isCurrentJoin()) return;
  if (settings.enablePadWideSettings && !padExisted && message.padSettingsDefaults) {
    pad.setPadSettings(message.padSettingsDefaults);
    await pad.saveToDatabase();
  }

  // these db requests all need the pad object (timestamp of latest revision, author data)
  //
  // The reserved system author is changeset bookkeeping, not a contributor, and
  // has no `globalAuthor:` record by design — every pad created with default
  // content carries it in the pool forever (#7885), so looking it up like a real
  // author logged a spurious ERROR on every pad open (#8044). Skip it here, the
  // same way listAuthorsOfPad keeps it out of the public API.
  const authors = pad.getAllAuthors().filter((id: string) => !isSystemAuthor(id));

  // get timestamp of latest revision needed for timeslider
  const currentTime = await pad.getRevisionDate(pad.getHeadRevisionNumber());

  // get all author data out of the database (in parallel)
  const historicalAuthorData:MapArrayType<{
    name: string;
    colorId: string;
  }> = {};
  await Promise.all(authors.map(async (authorId: string) => {
    const author = await authorManager.getAuthor(authorId);
    if (!author) {
      messageLogger.error(`There is no author for authorId: ${authorId}. ` +
          'This is possibly related to https://github.com/ether/etherpad-lite/issues/2802');
    } else {
      // Filter author attribs (e.g. don't send author's pads to all clients)
      // Re-sanitize on read so records stored before the name cap are not rebroadcast at full
      // size to every client that opens the pad (GHSA-w4w9).
      historicalAuthorData[authorId] = {
        name: authorManager.sanitizeAuthorName(author.name),
        colorId: author.colorId,
      };
    }
  }));

  // glue the clientVars together, send them and tell the other clients that a new one is there

  // A newer authorized join or a disconnect invalidates all remaining work for this join.
  if (!isCurrentJoin()) return;

  const {session: {user} = {}} = credentialRequest(socket);

  // The duplicate-author kick exists because cookie-derived authorIDs are
  // per-browser, so "same authorID, same pad" historically meant "stale tab in
  // the same browser" — see #7656. Authenticated sessions (req.session.user
  // set, e.g. via basic auth, SSO, or a getAuthorId plugin hook) carry a
  // stable identity across windows and devices, so concurrent same-author
  // sessions are legitimate and must not be kicked.
  const roomSockets = _getRoomSockets(pad.id);
  if (user == null && !sessionInfo.embed) {
    for (const otherSocket of roomSockets) {
      // The user shouldn't have joined the room yet, but check anyway just in case.
      if (otherSocket.id === socket.id) continue;
      const sinfo = sessioninfos[otherSocket.id];
      // Embedded sessions (issue #7659 — in-place history iframe) share
      // the parent's author by design, so they neither kick same-author
      // sockets nor get kicked by them. Only non-embedded same-author
      // duplicates (real stale tabs) hit the kick path.
      if (sinfo && sinfo.author === sessionInfo.author && !sinfo.embed) {
        // fix user's counter, works on page refresh or if user closes browser window and then rejoins
        sessioninfos[otherSocket.id] = {};
        otherSocket.leave(padRoom(ctx.padId));
        otherSocket.emit('message', {disconnect: 'userdup'});
      }
    }
  }

  /* eslint-disable prefer-template -- it doesn't support breaking across multiple lines */
  accessLogger.info(`[${pad.head > 0 ? 'ENTER' : 'CREATE'}]` +
                    ` pad:${ctx.padId}` +
                    ` socket:${socket.id}` +
                    ` IP:${logIp(socket.request.ip)}` +
                    ` authorID:${sessionInfo.author}` +
                    (user && user.username ? ` username:${user.username}` : ''));
  /* eslint-enable prefer-template */

  // The revision a reconnecting client claims to already have is client-supplied input. Only an
  // integer within [0, head] can be used as the start of a catch-up range; anything else (a string,
  // a non-integer, a negative number, a value above head, or no value at all) is refused here.
  // Falling back to the full join path below is not an option for a real browser: pad.ts only
  // accepts CLIENT_VARS before its first load, so on a reconnect a second CLIENT_VARS would be
  // queued and dropped by collab_client.js, leaving the client stuck in the pending-revision state
  // socketReconnecting() put it in. Emitting the existing 'rejected' disconnect instead shows the
  // modal that offers a reload, and a fresh page load performs a normal (non-reconnect) join.
  const clientRev = message.client_rev;
  const validClientRev = typeof clientRev === 'number' && Number.isSafeInteger(clientRev) &&
      clientRev >= 0 && clientRev <= pad.getHeadRevisionNumber();
  if (message.reconnect && !validClientRev) {
    messageLogger.warn(`Refusing CLIENT_READY reconnect from socket ${socket.id}: ` +
                       'client_rev is not an integer within [0, head]');
    // Refuse before joining the room and before any revision baseline is adopted. Reset the
    // session record the same way the duplicate-author kick above does, so that this socket ends up
    // in the state of a socket that never sent a CLIENT_READY: the pad context committed by
    // handleMessage() for this message (auth, padId, readonly, ...) is dropped with it, so a later
    // CHAT_MESSAGE or USER_CHANGES on this socket is refused as a pre-CLIENT_READY message instead
    // of being handled against that pad. A later valid CLIENT_READY on the same socket still works,
    // because it stages its own pending context. Like the other disconnect paths in this file
    // (userdup, badChangeset, rateLimited) the socket itself stays connected; the client reacts to
    // the message.
    const previousPadId = sessionInfo.padId;
    sessioninfos[socket.id] = {};
    if (previousPadId != null) socket.leave(padRoom(previousPadId));
    socket.emit('message', {disconnect: 'rejected'});
    return;
  }

  if (message.reconnect) {
    // If this is a reconnect, we don't have to send the client the ClientVars again
    // Join the pad and start receiving updates
    socket.join(padRoom(ctx.padId));

    // Save the revision in sessioninfos, we take the revision from the info the client send to us
    sessionInfo.rev = message.client_rev;

    // During the client reconnect, client might miss some revisions from other clients.
    // By using client revision,
    // this below code sends all the revisions missed during the client reconnect
    const revisionsNeeded = [];
    const changesets:MapArrayType<any> = {};

    let startNum = clientRev! + 1;
    let endNum = pad.getHeadRevisionNumber() + 1;

    const headNum = pad.getHeadRevisionNumber();

    if (endNum > headNum + 1) {
      endNum = headNum + 1;
    }

    if (startNum < 0) {
      startNum = 0;
    }

    for (let r = startNum; r < endNum; r++) {
      revisionsNeeded.push(r);
      changesets[r] = {};
    }

    await Promise.all(revisionsNeeded.map(async (revNum) => {
      const cs = changesets[revNum];
      [cs.changeset, cs.author, cs.timestamp] = await Promise.all([
        pad.getRevisionChangeset(revNum),
        pad.getRevisionAuthor(revNum),
        pad.getRevisionDate(revNum),
      ]);
    }));
    if (!isCurrentJoin()) return;

    // return pending changesets
    for (const r of revisionsNeeded) {
      const forWire = prepareForWire(changesets[r].changeset, pad.pool);
      const wireMsg = {type: 'COLLABROOM',
        data: {type: 'CLIENT_RECONNECT',
          headRev: pad.getHeadRevisionNumber(),
          newRev: r,
          changeset: forWire.translated,
          apool: forWire.pool,
          author: changesets[r].author,
          currentTime: changesets[r].timestamp}};
      socket.emit('message', wireMsg);
    }

    if (startNum === endNum) {
      const Msg = {type: 'COLLABROOM',
        data: {type: 'CLIENT_RECONNECT',
          noChanges: true,
          newRev: pad.getHeadRevisionNumber()}};
      socket.emit('message', Msg);
    }
  } else {
    // This is a normal first connect
    let atext;
    let apool;
    let headRev: number;
    // prepare all values for the wire, there's a chance that this throws, if the pad is corrupted
    try {
      // Capture atext AND head revision atomically to prevent a race condition where
      // concurrent edits advance the revision between these two reads. If the client
      // receives initialAttributedText from rev N but rev=N+3, the first NEW_CHANGES
      // changeset will fail with "mismatched apply" because it expects rev N+3 text.
      // See https://github.com/ether/etherpad-lite/issues/4040
      headRev = pad.getHeadRevisionNumber();
      atext = cloneAText(pad.atext);
      const attribsForWire = prepareForWire(atext.attribs, pad.pool);
      apool = attribsForWire.pool.toJsonable();
      atext.attribs = attribsForWire.translated;
    } catch (e:any) {
      messageLogger.error(e.stack || e);
      socket.emit('message', {disconnect: 'corruptPad'}); // pull the brakes
      throw new Error('corrupt pad');
    }

    const pluginsSanitized = sanitizePluginsForWire(plugins.plugins);

    // Only the original creator of the pad (revision 0 author) receives the
    // deletion token, and only on their first arrival — subsequent visits get
    // null because createDeletionTokenIfAbsent() only emits a plaintext token
    // once. Readonly sessions never see it.
    const isCreator =
        !ctx.readonly && sessionInfo.author === await pad.getRevisionAuthor(0);
    // The deletion token is a recovery handle for the one class of creator that
    // can otherwise lose the ability to delete their pad: a user whose creator
    // status lives only in a per-browser author-token cookie. It is pointless —
    // and the "Save your pad deletion token" modal only overwhelms users who
    // will never need it (issue #7926) — when either of these holds:
    //
    //   - allowPadDeletionByAllUsers: anyone can delete the pad with no token at
    //     all (see handlePadDelete's flagOk branch).
    //   - the creator has a *durable* identity: authenticated (req.session.user
    //     with a username) AND the deployment maps that identity to a stable
    //     authorID via a getAuthorId hook. Only then does `isCreator`
    //     (author === revision-0 author) survive a cookie clear or a different
    //     device, so the creator path replaces the token on any device.
    //
    // Note we deliberately do NOT treat requireAuthentication alone as durable:
    // without a getAuthorId hook the authorID still comes from the per-browser
    // token cookie (AuthorManager.getAuthorId -> getAuthor4Token), so an
    // authenticated user on a second device is NOT the creator and would be
    // stranded if we also withheld the token. The getAuthorId hook is the
    // documented way (doc/api/hooks_server-side) to pin authorID to username.
    const hasGetAuthorIdHook = (plugins.hooks.getAuthorId || []).length > 0;
    const hasDurableIdentity = hasGetAuthorIdHook && !!(user && user.username);
    const canDeleteWithoutToken = settings.allowPadDeletionByAllUsers || hasDurableIdentity;
    // Whether this session may delete the pad with no token at all: the creator
    // on this device (creator-cookie still present), or any user when the
    // instance opted everyone in. Drives the plain "Delete pad" button, which is
    // independent of enablePadWideSettings (issue #7959) — deletion is not a
    // pad-wide setting and must stay reachable when that section is disabled.
    // Readonly viewers are excluded: they cannot edit, let alone delete, so
    // allowPadDeletionByAllUsers must not hand them a delete button (the server
    // enforces the same in handlePadDelete).
    const canDeletePad =
        !ctx.readonly && (isCreator || settings.allowPadDeletionByAllUsers);
    const padDeletionToken =
        isCreator && !canDeleteWithoutToken
        ? await padDeletionManager.createDeletionTokenIfAbsent(ctx.padId)
        : null;

    // Warning: never ever send ctx.padId to the client. If the client is read only you
    // would open a security hole 1 swedish mile wide...
    const canEditPadSettings = settings.enablePadWideSettings &&
        !ctx.readonly && await isPadCreator(pad, sessionInfo.author);
    const clientVars:MapArrayType<any> = {
      skinName: settings.skinName,
      skinVariants: settings.skinVariants,
      randomVersionString: settings.randomVersionString,
      accountPrivs: {
        maxRevisions: 100,
      },
      enableDarkMode: settings.enableDarkMode,
      enablePadWideSettings: settings.enablePadWideSettings,
      enablePluginPadOptions: settings.enablePluginPadOptions,
      padDeletionToken,
      // Drives the deletion-button label/visibility in pad settings: when the
      // user can already delete without a token the recovery-token disclosure is
      // redundant, so the client labels the action "Delete Pad" instead of
      // "Delete with token" (issue #7926). See showDeletionTokenModalIfPresent.
      canDeleteWithoutToken,
      canDeletePad,
      // When true the client skips the one-time "Save your pad deletion token"
      // modal even though a token was issued (issue #7996). The token stays in
      // padDeletionToken below so a client that wants to surface it elsewhere
      // (e.g. a settings panel) still can; only the interrupting modal is
      // suppressed.
      suppressPadDeletionTokenModal: settings.suppressPadDeletionTokenModal,
      // Allow-listed copy — settings.privacyBanner could carry extra nested
      // keys from a hand-edited settings.json; sending those by reference
      // would leak them to every browser. See getPublicPrivacyBanner().
      privacyBanner: getPublicPrivacyBanner(),
      padRetention,
      // False when updates.tier is "off": the server does not register
      // GET /api/version-status in that case, so the client must not call it
      // (issue #8573). Every other tier keeps the existing check.
      updateCheck: settings.updates.tier !== 'off',
      automaticReconnectionTimeout: settings.automaticReconnectionTimeout,
      initialRevisionList: [],
      initialOptions: pad.getPadSettings(),
      savedRevisions: pad.getSavedRevisions(),
      collab_client_vars: {
        initialAttributedText: atext,
        padId: ctx.auth.padID,
        historicalAuthorData,
        apool,
        rev: headRev,
        time: currentTime,
      },
      colorPalette: authorManager.getColorPalette(),
      userColor: authorColorId,
      padId: ctx.auth.padID,
      padOptions: settings.padOptions,
      padShortcutEnabled: settings.padShortcutEnabled,
      initialTitle: `Pad: ${ctx.auth.padID}`,
      opts: {},
      // tell the client the number of the latest chat-message, which will be
      // used to request the latest 100 chat-messages later (GET_CHAT_MESSAGES)
      chatHead: pad.chatHead,
      numConnectedUsers: roomSockets.length + 1, // +1 for this user (not yet in room)
      readOnlyId: ctx.readOnlyPadId,
      readonly: ctx.readonly,
      canEditPadSettings,
      serverTimestamp: Date.now(),
      sessionRefreshInterval: settings.cookie.sessionRefreshInterval,
      userId: sessionInfo.author,
      sofficeAvailable: sofficeAvailable(),
      exportAvailable: exportAvailable(),
      docxExport: settings.docxExport,
      plugins: {
        plugins: pluginsSanitized,
        parts: plugins.parts,
      },
      indentationOnNewLine: settings.indentationOnNewLine,
      scrollWhenFocusLineIsOutOfViewport: {
        percentage: {
          editionAboveViewport:
              settings.scrollWhenFocusLineIsOutOfViewport.percentage.editionAboveViewport,
          editionBelowViewport:
              settings.scrollWhenFocusLineIsOutOfViewport.percentage.editionBelowViewport,
        },
        duration: settings.scrollWhenFocusLineIsOutOfViewport.duration,
        scrollWhenCaretIsInTheLastLineOfViewport:
            settings.scrollWhenFocusLineIsOutOfViewport.scrollWhenCaretIsInTheLastLineOfViewport,
        percentageToScrollWhenUserPressesArrowUp:
            settings.scrollWhenFocusLineIsOutOfViewport.percentageToScrollWhenUserPressesArrowUp,
      },
      initialChangesets: [], // FIXME: REMOVE THIS SHIT,
      cookiePrefix: settings.cookie.prefix,
      mode: process.env.NODE_ENV
    };

    // Add a username to the clientVars if one avaiable
    if (authorName != null) {
      clientVars.userName = authorName;
    }

    // call the clientVars-hook so plugins can modify them before they get sent to the client
    const messages = await hooks.aCallAll('clientVars', {clientVars, pad, socket});
    if (!isCurrentJoin()) return;

    // combine our old object with the new attributes from the hook
    for (const msg of messages) {
      Object.assign(clientVars, msg);
    }

    // Initialize sessionInfo.time to the timestamp of the snapshot revision so
    // that subsequent NEW_CHANGES timeDelta calculations are valid.  Without
    // this, the catch-up updatePadClients() call below would emit timeDelta=NaN
    // which breaks the client's broadcast/timeslider time tracking.
    let snapshotTime;
    try {
      snapshotTime = await pad.getRevisionDate(headRev);
    } catch (err) {
      // Fallback: if we can't read the revision timestamp, use now.
      snapshotTime = Date.now();
    }
    if (!isCurrentJoin()) return;

    // Publish the snapshot and its revision baseline without another await in between.
    socket.join(padRoom(ctx.padId));
    socket.emit('message', {type: 'CLIENT_VARS', data: clientVars});
    sessionInfo.rev = headRev;
    sessionInfo.time = snapshotTime;

    // Flush any revisions that may have been appended while we were awaiting the
    // clientVars hook (before socket.join).  Those revisions were broadcast to
    // existing room members but this socket hadn't joined yet so it missed them.
    await exports.updatePadClients(pad, socket.id);
  }
  if (!isCurrentJoin()) return;

  // Notify other users about this new user.
  socket.broadcast.to(padRoom(ctx.padId)).emit('message', {
    type: 'COLLABROOM',
    data: {
      type: 'USER_NEWINFO',
      userInfo: {
        colorId: authorColorId,
        name: authorName,
        userId: sessionInfo.author,
      },
    },
  });

  // Notify this new user about other users.
  await Promise.all(_getRoomSockets(pad.id).map(async (roomSocket) => {
    if (roomSocket.id === socket.id) return;

    // sessioninfos might change while enumerating, so check if the sessionID is still assigned to a
    // valid session.
    const sessionInfo = sessioninfos[roomSocket.id];
    if (sessionInfo == null) return;

    // get the authorname & colorId
    const authorId = sessionInfo.author;
    // The authorId of this other user might be unknown if the other user just connected and has
    // not yet sent a CLIENT_READY message.
    if (authorId == null) return;

    // reuse previously created cache of author's data
    const authorInfo = historicalAuthorData[authorId] || await authorManager.getAuthor(authorId);
    if (!isCurrentJoin()) return;
    if (authorInfo == null) {
      messageLogger.error(
          `Author ${authorId} connected via socket.io session ${roomSocket.id} is missing from ` +
            'the global author database. This should never happen because the author ID is ' +
            'generated by the same code that adds the author to the database.');
      // Don't bother telling the new user about this mystery author.
      return;
    }

    const msg = {
      type: 'COLLABROOM',
      data: {
        type: 'USER_NEWINFO',
        userInfo: {
          colorId: authorInfo.colorId,
          name: authorManager.sanitizeAuthorName(authorInfo.name),
          userId: authorId,
        },
      },
    };

    socket.emit('message', msg);
  }));

  if (!isCurrentJoin()) return;
  await hooks.aCallAll('userJoin', {
    authorId: sessionInfo.author,
    displayName: authorName,
    padId: ctx.padId,
    readOnly: ctx.readonly,
    readOnlyPadId: ctx.readOnlyPadId,
    socket,
  });
};

/**
 * Handles a request for a rough changeset, the timeslider client needs it
 */
const handleChangesetRequest = async (
    socket:any, {data: {granularity, start, requestID}}: ChangesetRequest, ctx: MessageContext) => {
  if (granularity == null) throw new Error('missing granularity');
  if (!Number.isInteger(granularity)) throw new Error('granularity is not an integer');
  if (granularity < 1) throw new Error('granularity must be a positive integer');
  if (start == null) throw new Error('missing start');
  start = checkValidRev(start);
  if (requestID == null) throw new Error('mising requestID');
  const end = start + (100 * granularity);
  const {padId, author: authorId} = ctx;
  const pad = await padManager.getPad(padId, null, authorId);
  const headRev = pad.getHeadRevisionNumber();
  if (start > headRev)
    start = headRev;
  const data:MapArrayType<any> = await getChangesetInfo(pad, start, end, granularity);
  data.requestID = requestID;
  socket.emit('message', {type: 'CHANGESET_REQ', data});
};

/**
 * Tries to rebuild the getChangestInfo function of the original Etherpad
 * https://github.com/ether/pad/blob/master/etherpad/src/etherpad/control/pad/pad_changeset_control.js#L144
 */
const getChangesetInfo = async (pad: PadType, startNum: number, endNum:number, granularity: number) => {
  // Defensive: never iterate with a non-positive step, regardless of the caller.
  if (!Number.isInteger(granularity) || granularity < 1) {
    return {forwardsChangesets: [], backwardsChangesets: [],
      apool: new AttributePool().toJsonable(), actualEndNum: startNum,
      timeDeltas: [], start: startNum, granularity};
  }

  const headRevision = pad.getHeadRevisionNumber();

  // calculate the last full endnum
  if (endNum > headRevision + 1) endNum = headRevision + 1;
  endNum = Math.floor(endNum / granularity) * granularity;

  const compositesChangesetNeeded = [];
  const revTimesNeeded = [];

  // figure out which composite Changeset and revTimes we need, to load them in bulk
  for (let start = startNum; start < endNum; start += granularity) {
    const end = start + granularity;

    // add the composite Changeset we needed
    compositesChangesetNeeded.push({start, end});

    // add the t1 time we need
    revTimesNeeded.push(start === 0 ? 0 : start - 1);

    // add the t2 time we need
    revTimesNeeded.push(end - 1);
  }

  // Get all needed db values in parallel.
  const composedChangesets:MapArrayType<any> = {};
  const revisionDate:number[] = [];
  const [lines] = await Promise.all([
    getPadLines(pad, startNum - 1),
    // Get all needed composite Changesets.
    ...compositesChangesetNeeded.map(async (item) => {
      const changeset = await exports.composePadChangesets(pad, item.start, item.end);
      composedChangesets[`${item.start}/${item.end}`] = changeset;
    }),
    // Get all needed revision Dates.
    ...revTimesNeeded.map(async (revNum) => {
      const revDate = await pad.getRevisionDate(revNum);
      revisionDate[revNum] = revDate;
    }),
  ]);

  // doesn't know what happens here exactly :/
  const timeDeltas = [];
  const forwardsChangesets = [];
  const backwardsChangesets = [];
  const apool = new AttributePool();

  for (let compositeStart = startNum; compositeStart < endNum; compositeStart += granularity) {
    const compositeEnd = compositeStart + granularity;
    if (compositeEnd > endNum || compositeEnd > headRevision + 1) break;

    const forwards = composedChangesets[`${compositeStart}/${compositeEnd}`];
    const backwards = inverse(forwards, lines.textlines, lines.alines, pad.apool());

    mutateAttributionLines(forwards, lines.alines, pad.apool());
    mutateTextLines(forwards, lines.textlines);

    const forwards2 = moveOpsToNewPool(forwards, pad.apool(), apool);
    const backwards2 = moveOpsToNewPool(backwards, pad.apool(), apool);

    const t1 = (compositeStart === 0) ? revisionDate[0] : revisionDate[compositeStart - 1];
    const t2 = revisionDate[compositeEnd - 1];

    timeDeltas.push(t2 - t1);
    forwardsChangesets.push(forwards2);
    backwardsChangesets.push(backwards2);
  }

  return {forwardsChangesets, backwardsChangesets,
    apool: apool.toJsonable(), actualEndNum: endNum,
    timeDeltas, start: startNum, granularity};
};

/**
 * Tries to rebuild the getPadLines function of the original Etherpad
 * https://github.com/ether/pad/blob/master/etherpad/src/etherpad/control/pad/pad_changeset_control.js#L263
 */
const getPadLines = async (pad: PadType, revNum: number) => {
  // get the atext
  let atext;

  if (revNum >= 0) {
    atext = await pad.getInternalRevisionAText(revNum);
  } else {
    atext = makeAText('\n');
  }

  return {
    textlines: splitTextLines(atext.text),
    alines: splitAttributionLines(atext.attribs, atext.text),
  };
};

/**
 * Tries to rebuild the composePadChangeset function of the original Etherpad
 * https://github.com/ether/pad/blob/master/etherpad/src/etherpad/control/pad/pad_changeset_control.js#L241
 */
exports.composePadChangesets = async (pad: PadType, startNum: number, endNum: number) => {
  // fetch all changesets we need
  const headNum = pad.getHeadRevisionNumber();
  endNum = Math.min(endNum, headNum + 1);
  startNum = Math.max(startNum, 0);

  // create an array for all changesets, we will
  // replace the values with the changeset later
  const changesetsNeeded = [];
  for (let r = startNum; r < endNum; r++) {
    changesetsNeeded.push(r);
  }

  // get all changesets
  const changesets:MapArrayType<ChangeSet> = {};
  await Promise.all(changesetsNeeded.map(
      (revNum) => pad.getRevisionChangeset(revNum)
          .then((changeset) => changesets[revNum] = changeset)));

  // compose Changesets
  let r;
  try {
    let changeset = changesets[startNum];
    const pool = pad.apool();

    for (r = startNum + 1; r < endNum; r++) {
      const cs = changesets[r];
      changeset = compose(changeset as string, cs as string, pool);
    }
    return changeset;
  } catch (e) {
    // r-1 indicates the rev that was build starting with startNum, applying startNum+1, +2, +3
    messageLogger.warn(
        `failed to compose cs in pad: ${pad.id} startrev: ${startNum} current rev: ${r}`);
    throw e;
  }
};

const _getRoomSockets = (padID: string) => {
  const ns = socketio.sockets; // Default namespace.
  // We could call adapter.clients(), but that method is unnecessarily asynchronous. Replicate what
  // it does here, but synchronously to avoid a race condition. This code will have to change when
  // we update to socket.io v3.
  const room = ns.adapter.rooms?.get(padRoom(padID));

  if (!room) return [];

  return Array.from(room)
    .map(socketId => ns.sockets.get(socketId))
    .filter(socket => socket);
};

/**
 * Returns the sockets that have joined a pad. Plugins should use this (and padRoom() for
 * broadcasts) instead of looking a pad id up in the socket.io adapter's rooms.
 */
exports.getPadSockets = (padID: string) => _getRoomSockets(padID);

/**
 * Get the number of users in a pad
 */
exports.padUsersCount = (padID:string) => ({
  padUsersCount: _getRoomSockets(padID).length,
});

/**
 * Get the list of users in a pad
 */
exports.padUsers = async (padID: string) => {
  const padUsers:PadAuthor[] = [];

  // iterate over all clients (in parallel)
  await Promise.all(_getRoomSockets(padID).map(async (roomSocket) => {
    const s = sessioninfos[roomSocket.id];
    if (s) {
      const author = await authorManager.getAuthor(s.author);
      // Fixes: https://github.com/ether/etherpad-lite/issues/4120
      // On restart author might not be populated?
      if (author) {
        author.id = s.author;
        padUsers.push(author);
      }
    }
  }));

  return {padUsers};
};

exports.sessioninfos = sessioninfos;
