import {ArgsExpressType} from "../../types/ArgsExpressType";
const db = require('../../db/DB');
import crypto from 'crypto'
import settings from '../../utils/Settings';
import {anonymizeIp} from '../../utils/anonymizeIp';
import padutils from '../../../static/js/pad_utils';
const {rateLimit} = require('express-rate-limit');
const log4js = require('log4js');

const logger = log4js.getLogger('tokenTransfer');


type TokenTransferRequest = {
  token: string;
  // Decoded JSON text of the client preferences (not cookie wire bytes).
  // Named after the legacy HTTP cookie for compatibility with records and
  // clients that pre-date ether/etherpad#8171; it holds the preferences for
  // HTTP and HTTPS alike.
  prefsHttp: string,
  // Optional because legacy records from older code paths persisted
  // without it. The GET handler treats absent/non-numeric createdAt as
  // expired (safe fallback); the type reflects that.
  createdAt?: number;
}

// Key prefix of a transfer record. Kept as one constant so the handler and
// the expiry sweep below cannot drift apart.
const TOKEN_TRANSFER_KEY_PREFIX = 'tokenTransfer::';

// Keep the legacy on-the-wire key shape so any in-flight transfers
// created before this change are still redeemable.
const tokenTransferKey = (id: string) => `${TOKEN_TRANSFER_KEY_PREFIX}${id}`;

// Transfer records have a hard TTL — the legitimate flow is "scan a QR
// code on another device and click within a few minutes". A stale id
// should not be redeemable indefinitely.
const TRANSFER_TTL_MS = 5 * 60 * 1000;

// Real pad preferences are a few hundred bytes of JSON. A record is allowed
// at most this many UTF-8 bytes of canonical JSON; anything larger is dropped
// instead of being stored, so an oversized preference blob can neither bloat
// the database nor push the request body towards the express.json() limit.
// Measured in bytes rather than characters: a multi-byte character counts for
// what it costs on the wire and in the database.
const MAX_PREFS_BYTES = 4 * 1024;

// Size of a preferences string as it would be stored (canonical JSON text).
const prefsByteLength = (prefs: string): number => Buffer.byteLength(prefs, 'utf8');

// Expired records are removed by a background sweep. A sweep reads the
// transfer keys, so it runs rarely and never inside a request: an expired
// record cannot be redeemed any more, it only has to go away eventually.
const SWEEP_INTERVAL_MS = 15 * 60 * 1000;

// One run shortly after start, so records left over from before a restart are
// removed as well.
const FIRST_SWEEP_DELAY_MS = 5 * 1000;

// Keys are read in fixed-size pages so a large transfer keyspace is not loaded
// into memory at once (same pattern as SessionStore's cleanup).
const SWEEP_PAGE_SIZE = 500;

// Upper bound on a single run. When it is reached the run stops and the next
// scheduled one continues from here.
const SWEEP_MAX_RUNTIME_MS = 60 * 1000;

// Position a run stopped at, so the next run continues instead of scanning the
// same keys again. Reset once a run reaches the end of the keyspace.
let sweepCursor: string | undefined;

// A transfer code is redeemed by the welcome page only: a POST carrying
// SESSION_TRANSFER_HEADER, sent from Etherpad's own page. Any other request is
// refused before the record is read or removed, so it leaves the author cookie,
// the preferences and the code as they were. Requiring the header holds on
// plain http, behind a reverse proxy and under a path prefix, where no
// Sec-Fetch-* headers are available. Cookies written by middleware that runs
// earlier (the rolling express_sid, for example) are renewed as on any request.
export const SESSION_TRANSFER_HEADER = 'x-etherpad-session-transfer';
const SESSION_TRANSFER_HEADER_VALUE = '1';

const firstHeaderValue = (value: unknown): string | undefined => {
  const v = Array.isArray(value) ? value[0] : value;
  return typeof v === 'string' && v !== '' ? v.toLowerCase() : undefined;
};

// True when the browser reports that the request was started by a top-level
// navigation or from a different origin/site. Redundant next to the header
// check, which already rejects those, but it keeps the intent explicit.
const isForeignRequest = (req: any): boolean => {
  if (firstHeaderValue(req.headers?.['sec-fetch-mode']) === 'navigate') return true;
  const site = firstHeaderValue(req.headers?.['sec-fetch-site']);
  return site !== undefined && site !== 'same-origin' && site !== 'none';
};

// Only a request the Etherpad welcome page itself sent counts as a redemption.
const isRedeemRequest = (req: any): boolean =>
    req.get?.(SESSION_TRANSFER_HEADER) === SESSION_TRANSFER_HEADER_VALUE &&
    !isForeignRequest(req);

// The pad client (pad_cookie.ts) stores preferences in `prefs` over HTTPS and
// in `prefsHttp` over HTTP (see doc/cookies.md).
const prefsCookieName = (secure: boolean) => secure ? 'prefs' : 'prefsHttp';

// Returns canonical JSON text for a preferences object, or '' if `value` is
// not one. Accepts decoded JSON (e.g. from cookie-parser) as well as the raw
// percent-encoded cookie text that older clients read from document.cookie,
// so the value is decoded exactly once before res.cookie() re-encodes it.
const parsePrefsObject = (text: string): string => {
  try {
    const parsed = JSON.parse(text);
    if (parsed != null && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return JSON.stringify(parsed);
    }
  } catch (err) {
    // Not JSON.
  }
  return '';
};

const normalizePrefs = (value: unknown): string => {
  if (typeof value !== 'string' || value === '') return '';
  const direct = parsePrefsObject(value);
  if (direct) return direct;
  try {
    return parsePrefsObject(decodeURIComponent(value));
  } catch (err) {
    return ''; // Malformed percent-encoding.
  }
};

// AuthorManager keeps the author-token to authorID mapping under
// `token2author:<token>` (see mapAuthorWithDBKey()). Read that mapping
// directly instead of going through AuthorManager.getAuthorId(): that helper
// mints a new author for an unknown token, and a transfer must never create
// an author as a side effect.
const knownAuthorId = async (token: string): Promise<string | null> => {
  const authorId = await db.get(`token2author:${token}`);
  return typeof authorId === 'string' && authorId !== '' ? authorId : null;
};

// A record may only be stored while it is still within its TTL. Records
// without a usable createdAt are legacy ones and count as expired, matching
// the redemption check below.
const isExpired = (record: any, now: number): boolean => {
  const createdAt = record != null && typeof record.createdAt === 'number'
      ? record.createdAt : 0;
  return now - createdAt > TRANSFER_TTL_MS;
};

/**
 * Removes transfer records that have passed their TTL and were never
 * redeemed. Without this an unredeemed code would stay in the database
 * forever even though it stopped being usable after TRANSFER_TTL_MS.
 *
 * Returns the number of removed records. The transfer keys are read in
 * fixed-size pages, so neither the memory nor the work of one run grows with
 * the size of the rest of the database. A run that stops on the runtime budget
 * keeps its position and the next one continues there; once a pass reaches the
 * end of the keyspace the scan starts over.
 */
export const removeExpiredTokenTransfers = async (): Promise<number> => {
  const now = Date.now();
  const startMs = Date.now();
  let removed = 0;
  let scanned = 0;
  // Continue where a previous run stopped; undefined means from the beginning.
  let after: string | undefined = sweepCursor;
  let budgetExhausted = false;
  // eslint-disable-next-line no-constant-condition
  while (true) {
    const page: string[] = await db.findKeysPaged(
        `${TOKEN_TRANSFER_KEY_PREFIX}*`, null, {
          limit: SWEEP_PAGE_SIZE,
          ...(after != null ? {after} : {}),
        });
    if (!page || page.length === 0) {
      // The end of the keyspace was reached: the next run starts over.
      sweepCursor = undefined;
      break;
    }
    // Defensive: `after` is exclusive, so the first key of the next page must
    // be strictly greater than the cursor. Otherwise stop instead of looping.
    if (after != null && page[0] <= after) {
      logger.error(
          `token transfer cleanup: paged cursor did not advance ` +
          `(after=${after}, page[0]=${page[0]}); aborting this run`);
      // Keep the cursor so the next run retries from the same position.
      sweepCursor = after;
      break;
    }
    for (const key of page) {
      scanned++;
      const record = await db.get(key);
      // A missing record means it was redeemed or swept already.
      if (record == null) continue;
      if (isExpired(record, now)) {
        await db.remove(key);
        removed++;
      }
    }
    after = page[page.length - 1];
    if (Date.now() - startMs > SWEEP_MAX_RUNTIME_MS) {
      budgetExhausted = true;
      break;
    }
    // Yield between pages so request handlers can run.
    await new Promise((resolve) => setImmediate(resolve));
  }
  if (budgetExhausted) {
    // Keep the position so the next run continues here instead of scanning
    // the same keys again.
    sweepCursor = after;
    logger.warn(
        `token transfer cleanup: hit ${SWEEP_MAX_RUNTIME_MS}ms budget after ` +
        `scanning ${scanned} keys (${removed} removed); the next run continues`);
  }
  return removed;
};

// Only ever one sweep at a time: against a slow database overlapping runs
// would pile up. Callers get 0 back when a run is already under way.
let sweepRunning = false;

/**
 * Runs one sweep unless one is already running. Failures are logged and
 * swallowed: cleanup is best effort and must never affect a transfer.
 */
export const sweepExpiredTokenTransfers = async (): Promise<number> => {
  if (sweepRunning) return 0;
  sweepRunning = true;
  try {
    const removed = await removeExpiredTokenTransfers();
    if (removed > 0) {
      logger.info(`token transfer cleanup: removed ${removed} expired records`);
    }
    return removed;
  } catch (err) {
    logger.warn('token transfer cleanup failed', err);
    return 0;
  } finally {
    sweepRunning = false;
  }
};

let sweepTimer: ReturnType<typeof setTimeout> | null = null;

// Chained setTimeout (not setInterval) so runs cannot overlap, and unref'd so
// it never holds the event loop open.
const scheduleSweep = (delay: number): void => {
  sweepTimer = setTimeout(async () => {
    // No timer is pending any more while this run is under way.
    sweepTimer = null;
    // The database is closed during shutdown; there is nothing left to clean.
    if (db.db == null) return;
    await sweepExpiredTokenTransfers();
    scheduleSweep(SWEEP_INTERVAL_MS);
  }, delay);
  sweepTimer.unref?.();
};

// Whether a run is scheduled. Exported so the start/stop behaviour can be
// checked directly.
export const isSweepScheduled = (): boolean => sweepTimer != null;

// Started once per process, no matter how many express apps register the hook.
export const startExpirySweep = (): void => {
  if (sweepTimer != null) return;
  scheduleSweep(FIRST_SWEEP_DELAY_MS);
};

export const stopExpirySweep = (): void => {
  if (sweepTimer == null) return;
  clearTimeout(sweepTimer);
  sweepTimer = null;
};

// Registered as a `shutdown` hook (see ep.json): the chain must not keep a
// timer alive past shutdown, and a later start schedules it again.
export const shutdown = async (): Promise<void> => {
  stopExpirySweep();
};

export const expressCreateServer =  (hookName:string, {app}:ArgsExpressType) => {
  // Creating a code is rate limited per IP, in the same style as the
  // import/export routes. The default is generous for normal use (a visitor
  // transfers a session once or twice); it only bounds how fast records can
  // be created.
  const limiter = rateLimit({
    ...settings.tokenTransferRateLimiting,
    handler: (request:any, response:any, next:Function, options:any) => {
      if (request.rateLimit.current === request.rateLimit.limit + 1) {
        // when the rate limiter triggers, write a warning in the logs
        console.warn('Session transfer rate limiter triggered on ' +
            `"${request.originalUrl}" for IP address ` +
            `${anonymizeIp(request.ip, settings.ipLogging)}`);
      }
      // A custom handler replaces the library's default response, so send it
      // here; otherwise the request is left waiting with no answer.
      response.status(options.statusCode).send(options.message);
    },
  });

  startExpirySweep();

  app.post('/tokenTransfer', limiter, async (req: any, res) => {
    // The author token is HttpOnly (ether/etherpad#6701 PR3) so the browser
    // cannot read it. Read it off the request's own cookie jar instead of
    // trusting the request body. The client still supplies non-HttpOnly
    // prefs via body because `prefsHttp` is intentionally JS-readable.
    const cp = settings.cookie.prefix || '';
    const rawAuthorToken: unknown =
        req.cookies?.[`${cp}token`] ?? req.cookies?.token;
    const body = (req.body || {}) as Partial<TokenTransferRequest>;

    // The cookie value must be a plain author token in the canonical format.
    // cookie-parser turns `j:`-prefixed values into JSON, so without this check
    // a non-string value could reach the key built below.
    if (typeof rawAuthorToken !== 'string' || !padutils.isValidAuthorToken(rawAuthorToken)) {
      return res.status(400).send({error: 'No author cookie to transfer'});
    }
    const authorToken = rawAuthorToken;

    // Only a token the author database already knows about may be
    // transferred. Anything else is refused before anything is written, so a
    // record cannot be created for an arbitrary cookie value and no author is
    // created as a side effect.
    if ((await knownAuthorId(authorToken)) == null) {
      return res.status(400).send({error: 'No author cookie to transfer'});
    }

    // Prefer the preferences cookie the request itself carries (decoded by
    // cookie-parser), trying the name for the request's protocol first. The
    // client-supplied body value is only a fallback.
    const secure = Boolean(req.secure);
    const cookieCandidates = [prefsCookieName(secure), prefsCookieName(!secure)]
        .flatMap((name) => [`${cp}${name}`, name])
        .map((name) => req.cookies?.[name]);
    // The first candidate that is non-empty AND fits the cap wins, so an
    // oversized cookie does not hide a smaller valid one further down.
    // Preferences that do not fit are dropped rather than stored: the
    // transfer still happens, just without those preferences.
    const storedPrefs = [...cookieCandidates, body.prefsHttp]
        .map(normalizePrefs)
        .find((v) => v !== '' && prefsByteLength(v) <= MAX_PREFS_BYTES) ?? '';

    const id = crypto.randomUUID();
    const token: TokenTransferRequest = {
      token: authorToken,
      prefsHttp: storedPrefs,
      createdAt: Date.now(),
    };

    await db.set(tokenTransferKey(id), token);
    res.send({id});
  })

  // Redemption is a POST that additionally requires SESSION_TRANSFER_HEADER;
  // there is deliberately no GET route. A request without the header is
  // refused with 403 before the record is read or removed, so the author
  // cookie, the preferences and the code are left as they were. An unmatched
  // GET falls through to the regular 404.
  app.post('/tokenTransfer/:token', async (req: any, res) => {
    const id = req.params.token;
    if (!id) {
      return res.status(400).send({error: 'Invalid request'});
    }

    // Checked before anything is read or removed, so a refused request leaves
    // the author cookie, the preferences and the code as they were.
    if (!isRedeemRequest(req)) {
      return res.status(403).send({error: 'Invalid request'});
    }

    const key = tokenTransferKey(id);
    const tokenData: TokenTransferRequest | undefined = await db.get(key);
    if (!tokenData) {
      return res.status(404).send({error: 'Token not found'});
    }

    // Single-use: remove the record BEFORE the response is sent, so a
    // parallel request that wins the race observes an already-redeemed
    // transfer rather than a second usable copy.
    await db.remove(key);

    // Enforce the TTL. Absent/non-numeric createdAt is treated as
    // expired so legacy records that pre-date this code path are
    // rejected on the safe side.
    if (isExpired(tokenData, Date.now())) {
      return res.status(410).send({error: 'Token expired'});
    }

    const p = settings.cookie.prefix;
    // Re-issue the author token on the new device as an HttpOnly cookie to
    // match the /p/:pad path (ether/etherpad#6701 PR3). Without this, the
    // transfer would reintroduce a JS-readable copy of the token.
    res.cookie(`${p}token`, tokenData.token, {
      path: '/',
      maxAge: 1000 * 60 * 60 * 24 * 365,
      httpOnly: true,
      secure: Boolean(req.secure),
      sameSite: 'lax',
    });
    // Preferences are intentionally JS-readable — do NOT mark HttpOnly. Write
    // them under the name the pad client reads for this protocol, and pass
    // decoded JSON so res.cookie() performs the only encoding step
    // (ether/etherpad#8171). Skip the cookie when there is nothing to
    // transfer so existing preferences on this device are left untouched.
    const prefs = normalizePrefs(tokenData.prefsHttp);
    if (prefs) {
      res.cookie(`${p}${prefsCookieName(Boolean(req.secure))}`, prefs, {
        path: '/',
        maxAge: 1000 * 60 * 60 * 24 * 365,
        secure: Boolean(req.secure),
        sameSite: 'lax',
      });
    }
    // Body must NOT echo the author token — the HttpOnly cookie above
    // is the only channel. Body advertises only the non-secret prefs
    // the client needs to wire up locally.
    res.send({ok: true, prefsHttp: prefs});
  })
}
