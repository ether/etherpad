// @ts-nocheck


const DB = require('./DB');
import expressSession from 'express-session'

const log4js = require('log4js');
const util = require('util');

const logger = log4js.getLogger('SessionStore');

// How often to run the cleanup of expired/stale sessions.
const CLEANUP_INTERVAL_MS = 60 * 60 * 1000; // 1 hour

// Maximum number of session keys fetched from the database per cleanup
// iteration. Bounded so that instances with very large session keyspaces (see
// https://github.com/ether/etherpad/issues/7830) don't load every key into
// memory at once. Tuned for ~50 KB per page assuming ~100-char keys.
const CLEANUP_PAGE_SIZE = 500;

// Upper bound on a single cleanup run. Under sustained session creation the
// keyspace can grow faster than cleanup processes it; without a budget the
// loop would never reach an empty page and the next scheduled run would never
// fire. When the budget hits, the next scheduled run picks up where this one
// left off (the database state advances each iteration regardless).
const CLEANUP_MAX_RUNTIME_MS = 10 * 60 * 1000; // 10 minutes

// A logout replaces the session record with a tombstone instead of deleting it. A request that
// loaded the session before the logout and finishes after it would otherwise write the session
// (with its login) back when it ends, making the logged-out session ID valid again. The tombstone
// outlives any such request: Node.js gives up on a request after a few minutes.
const REVOKED_KEY = 'revokedByLogout';
const REVOKED_TTL_MS = 60 * 60 * 1000; // 1 hour

// Session IDs revoked by this process, with the time until which they stay revoked. Shared by all
// store instances (the in-process restart builds a new one) and read by isRevoked().
const revokedSessions = new Map<string, number>();

const isRevokedRecord = (sess: any) => sess != null && sess[REVOKED_KEY] === true;

class SessionStore extends expressSession.Store {
  /**
   * Whether `sid` was ended by a logout in this process. Admin socket handlers use it to drop a
   * socket whose handshake loaded the session just before the logout.
   */
  static isRevoked(sid: unknown): boolean {
    if (typeof sid !== 'string') return false;
    const until = revokedSessions.get(sid);
    if (until == null) return false;
    if (until > Date.now()) return true;
    revokedSessions.delete(sid);
    return false;
  }

  /**
   * @param {?number} [refresh] - How often (in milliseconds) `touch()` will update a session's
   *     database record with the cookie's latest expiration time. If the difference between the
   *     value saved in the database and the actual value is greater than this amount, the database
   *     record will be updated to reflect the actual value. Use this to avoid continual database
   *     writes caused by express-session's rolling=true feature (see
   *     https://github.com/expressjs/session#rolling). A good value is high enough to keep query
   *     rate low but low enough to avoid annoying premature logouts (session invalidation) if
   *     Etherpad is restarted. Use `null` to prevent `touch()` from ever updating the record.
   *     Ignored if the cookie does not expire.
   */
  constructor(refresh: number | null = null) {
    super();
    this._refresh = refresh;
    // Maps session ID to an object with the following properties:
    //   - `db`: Session expiration as recorded in the database (ms since epoch, not a Date).
    //   - `real`: Actual session expiration (ms since epoch, not a Date). Always greater than or
    //     equal to `db`.
    //   - `timeout`: Timeout ID for a timeout that will clean up the database record.
    this._expirations = new Map();
    this._cleanupTimer = null;
    this._cleanupRunning = false;
    // Source of `Date`, `setTimeout` and `clearTimeout` for the session expiration timers. Only
    // replaced by tests, which swap in a fake clock so expiry can be checked without depending on
    // wall-clock timing.
    this._timers = globalThis;
  }

  /**
   * Start periodic cleanup of expired/stale sessions from the database.
   * Uses chained setTimeout (not setInterval) to prevent overlapping runs.
   */
  startCleanup() {
    this._scheduleCleanup(5000); // First run 5s after startup.
  }

  _scheduleCleanup(delay: number) {
    this._cleanupTimer = setTimeout(async () => {
      try {
        await this._cleanup();
      } catch (err) {
        logger.error('Session cleanup error:', err);
      }
      // Schedule the next run only after this one completes.
      this._scheduleCleanup(CLEANUP_INTERVAL_MS);
    }, delay);
    // Don't prevent Node.js from exiting.
    if (this._cleanupTimer.unref) this._cleanupTimer.unref();
  }

  shutdown() {
    for (const {timeout} of this._expirations.values()) this._timers.clearTimeout(timeout);
    if (this._cleanupTimer) {
      clearTimeout(this._cleanupTimer);
      this._cleanupTimer = null;
    }
  }

  /**
   * Remove expired and empty sessions from the database.
   *
   * - Sessions with an `expires` date in the past are removed (expired).
   * - Sessions with no expiry that contain no data beyond the default cookie are removed.
   *   These are the empty sessions that accumulate indefinitely (bug #5010) — they have
   *   `{cookie: {path: "/", _expires: null, ...}}` and nothing else.
   *
   * Iterates the keyspace in fixed-size pages (CLEANUP_PAGE_SIZE) so a large
   * sessionstorage table (#7830) doesn't load every key into memory at once.
   */
  async _cleanup() {
    const now = Date.now();
    const startMs = Date.now();
    let removed = 0;
    let scanned = 0;
    let after: string | undefined;
    let budgetExhausted = false;
    // eslint-disable-next-line no-constant-condition
    while (true) {
      const page = await DB.findKeysPaged('sessionstorage:*', null, {
        limit: CLEANUP_PAGE_SIZE,
        ...(after != null ? {after} : {}),
      });
      if (!page || page.length === 0) break;
      // Defensive: a buggy backend that returns the cursor key would loop
      // forever. `after` is exclusive, so the first key of the next page must
      // be strictly greater than the previous cursor. Log so an operator can
      // notice partial cleanup caused by a pagination regression.
      if (after != null && page[0] <= after) {
        logger.error(
          `Session cleanup: paged cursor did not advance (after=${after}, ` +
          `page[0]=${page[0]}); aborting this run to prevent an infinite loop`);
        break;
      }
      for (const key of page) {
        scanned++;
        const sess = await DB.get(key);
        if (!sess) {
          await DB.remove(key);
          removed++;
          continue;
        }
        const expires = sess.cookie?.expires;
        if (expires) {
          if (new Date(expires).getTime() <= now) {
            await DB.remove(key);
            removed++;
          }
        } else {
          const hasData = Object.keys(sess).some((k) => k !== 'cookie');
          if (!hasData) {
            await DB.remove(key);
            removed++;
          }
        }
      }
      after = page[page.length - 1];
      if (Date.now() - startMs > CLEANUP_MAX_RUNTIME_MS) {
        budgetExhausted = true;
        break;
      }
      // Yield to the event loop between pages so request handlers can run and
      // the DB driver can release the previous page's buffered rows.
      await new Promise((resolve) => setImmediate(resolve));
    }
    if (budgetExhausted) {
      logger.warn(
        `Session cleanup: hit ${CLEANUP_MAX_RUNTIME_MS}ms budget after scanning ` +
        `${scanned} keys (${removed} removed); next scheduled run will continue`);
    } else if (removed > 0) {
      logger.info(`Session cleanup: removed ${removed} expired/stale sessions out of ${scanned}`);
    }
  }

  async _updateExpirations(sid: string, sess: any, updateDbExp = true) {
    const exp = this._expirations.get(sid) || {};
    this._timers.clearTimeout(exp.timeout);
    // @ts-ignore
    const {cookie: {expires} = {}} = sess || {};
    if (expires) {
      const sessExp = new Date(expires).getTime();
      if (updateDbExp) exp.db = sessExp;
      exp.real = Math.max(exp.real || 0, exp.db || 0, sessExp);
      const now = this._timers.Date.now();
      if (exp.real <= now) return await this._destroy(sid);
      // If reading from the database, update the expiration with the latest value from touch() so
      // that touch() appears to write to the database every time even though it doesn't.
      if (typeof expires === 'string') sess.cookie.expires = new Date(exp.real).toJSON();
      // Schedule cleanup when the session is expected to expire. When the timeout fires, check
      // the in-memory expiry first — touch() may have extended it without rescheduling the timeout
      // (e.g., if touch's clearTimeout raced with the timer on a slow system). If the session was
      // extended, reschedule instead of reading from the DB which may return stale cached data.
      exp.timeout = this._timers.setTimeout(() => {
        const currentExp = this._expirations.get(sid);
        if (currentExp && currentExp.real > this._timers.Date.now()) {
          // Expiry was extended (e.g., by touch). Reschedule.
          currentExp.timeout = this._timers.setTimeout(
              () => this._get(sid), currentExp.real - this._timers.Date.now());
          return;
        }
        // Use this._get(), not this._destroy(), to query the DB for the latest expiration in case
        // multiple Etherpad instances share the database. (Caveat: client-side DB caching could
        // still cause premature deletion if the cache returns a stale expiration time.)
        this._get(sid);
      }, exp.real - now);
      this._expirations.set(sid, exp);
    } else {
      this._expirations.delete(sid);
    }
    return sess;
  }

  async _write(sid: string, sess: any) {
    await DB.set(`sessionstorage:${sid}`, sess);
  }

  async _get(sid: string) {
    logger.debug(`GET ${sid}`);
    const s = await DB.get(`sessionstorage:${sid}`);
    if (isRevokedRecord(s)) return null;
    return await this._updateExpirations(sid, s);
  }

  // Whether a write to `sid` must be refused because a logout ended the session.
  async _writeRefused(sid: string) {
    if (SessionStore.isRevoked(sid)) return true;
    // Another Etherpad process sharing the database may have ended it.
    return isRevokedRecord(await DB.get(`sessionstorage:${sid}`));
  }

  async _set(sid: string, sess:any) {
    logger.debug(`SET ${sid}`);
    if (await this._writeRefused(sid)) return;
    sess = await this._updateExpirations(sid, sess);
    if (sess != null) await this._write(sid, sess);
  }

  async _destroy(sid:string) {
    logger.debug(`DESTROY ${sid}`);
    // A logout's tombstone must stay until it expires (see _revoke), even if a request that was
    // still running with the session regenerates or destroys it.
    if (await this._writeRefused(sid)) return;
    this._timers.clearTimeout((this._expirations.get(sid) || {}).timeout);
    this._expirations.delete(sid);
    await DB.remove(`sessionstorage:${sid}`);
  }

  /**
   * Ends a session for good (a logout): the record is replaced with a tombstone so that requests
   * still running with the session cannot write it back, and the session ID is remembered as
   * revoked in this process. The tombstone expires on its own and is removed by the cleanup.
   */
  async _revoke(sid: string) {
    logger.debug(`REVOKE ${sid}`);
    this._timers.clearTimeout((this._expirations.get(sid) || {}).timeout);
    this._expirations.delete(sid);
    const until = Date.now() + REVOKED_TTL_MS;
    revokedSessions.set(sid, until);
    for (const [id, t] of revokedSessions) if (t <= Date.now()) revokedSessions.delete(id);
    await this._write(sid, {cookie: {expires: new Date(until).toJSON()}, [REVOKED_KEY]: true});
  }

  // Note: express-session might call touch() before it calls set() for the first time. Ideally this
  // would behave like set() in that case but it's OK if it doesn't -- express-session will call
  // set() soon enough.
  async _touch(sid: string, sess:any) {
    logger.debug(`TOUCH ${sid}`);
    sess = await this._updateExpirations(sid, sess, false);
    if (sess == null) return; // Already expired.
    const exp = this._expirations.get(sid);
    // If the session doesn't expire, don't do anything. Ideally we would write the session to the
    // database if it didn't already exist, but we have no way of knowing that without querying the
    // database. The query overhead is not worth it because set() should be called soon anyway.
    if (exp == null) return;
    if (exp.db != null && (this._refresh == null || exp.real < exp.db + this._refresh)) return;
    if (await this._writeRefused(sid)) return;
    await this._write(sid, sess);
    exp.db = new Date(sess.cookie.expires).getTime();
  }
}

// express-session doesn't support Promise-based methods. This is where the callbackified versions
// used by express-session are defined.
for (const m of ['get', 'set', 'destroy', 'touch', 'revoke']) {
  SessionStore.prototype[m] = util.callbackify(SessionStore.prototype[`_${m}`]);
}

module.exports = SessionStore;
