'use strict';

/*
 * Pad retention: delete pads nobody has edited for `padRetention.deleteAfterDays`.
 *
 * Pads are checked by a periodic sweep and again when someone opens one, so an
 * overdue pad never loads with its old content, however long ago the last sweep
 * ran. Deletion goes through pad.remove(), the same path as the deletePad API,
 * so connected users are kicked and the padRemove hook fires for plugins.
 *
 * Off by default, and log-only (dryRun) until the operator turns that off too.
 */

import log4js from 'log4js';
import settings from './Settings';

const db = require('../db/DB');
const padManager = require('../db/PadManager');

const logger = log4js.getLogger('padRetention');

const DAY_MS = 24 * 60 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;
const FIRST_SWEEP_DELAY_MS = 60 * 1000;
// Key prefix of the small record left behind by a real deletion, so visitors
// for `expiredNoticeDays` days learn why a pad is new even when the periodic
// sweep, not an open, did the deleting.
const DELETED_KEY_PREFIX = 'padRetentionDeleted:';
// How many record keys a prune looks at in one go, so a large record set is
// not loaded into memory at once (same idea as SessionStore's cleanup).
const PRUNE_PAGE_SIZE = 500;

export type RetentionConfig = {
  dryRun: boolean,
  deleteAfterMs: number,
  deleteAfterDays: number,
  warnBeforeMs: number,
  expiredNoticeDays: number,
  sweepIntervalMs: number,
  excludeGroupPads: boolean,
  excludePattern: RegExp | null,
};

export type CheckResult =
  {action: 'skip', reason: string} |
  {action: 'keep', expiresAt: number} |
  {action: 'expire', lastEdited: number};

export type ClientRetentionInfo =
  null |
  {state: 'expiring', msRemaining: number} |
  {state: 'expired', deleteAfterDays: number};

const isPositive = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n) && n > 0;

/**
 * Validates settings.padRetention. Returns null when the feature is off, and
 * throws with a readable message when it is on but misconfigured.
 */
export const parseConfig = (raw: any = settings.padRetention): RetentionConfig | null => {
  if (raw == null || raw.enabled !== true) return null;
  if (!isPositive(raw.deleteAfterDays)) {
    throw new Error(`padRetention.deleteAfterDays must be a positive number, got ${JSON.stringify(raw.deleteAfterDays)}`);
  }
  const warnBeforeDays = raw.warnBeforeDays ?? 0;
  if (typeof warnBeforeDays !== 'number' || !Number.isFinite(warnBeforeDays) || warnBeforeDays < 0) {
    throw new Error(`padRetention.warnBeforeDays must be 0 or more, got ${JSON.stringify(raw.warnBeforeDays)}`);
  }
  const expiredNoticeDays = raw.expiredNoticeDays ?? 7;
  if (typeof expiredNoticeDays !== 'number' || !Number.isFinite(expiredNoticeDays) || expiredNoticeDays < 0) {
    throw new Error(`padRetention.expiredNoticeDays must be 0 or more, got ${JSON.stringify(raw.expiredNoticeDays)}`);
  }
  const sweepIntervalHours = raw.sweepIntervalHours ?? 1;
  if (!isPositive(sweepIntervalHours)) {
    throw new Error(`padRetention.sweepIntervalHours must be a positive number, got ${JSON.stringify(raw.sweepIntervalHours)}`);
  }
  let excludePattern: RegExp | null = null;
  if (raw.excludePattern != null && raw.excludePattern !== '') {
    if (typeof raw.excludePattern !== 'string') {
      throw new Error('padRetention.excludePattern must be a string or null');
    }
    try {
      excludePattern = new RegExp(raw.excludePattern);
    } catch (err: any) {
      throw new Error(`padRetention.excludePattern is not a valid regex: ${err.message}`);
    }
  }
  return {
    dryRun: raw.dryRun !== false,
    deleteAfterMs: raw.deleteAfterDays * DAY_MS,
    deleteAfterDays: raw.deleteAfterDays,
    warnBeforeMs: warnBeforeDays * DAY_MS,
    expiredNoticeDays,
    sweepIntervalMs: sweepIntervalHours * HOUR_MS,
    excludeGroupPads: raw.excludeGroupPads !== false,
    excludePattern,
  };
};

// The config in force, set by start(). checkOnOpen() uses it so an invalid
// config, which start() refused, can't delete anything on the open path either.
let active: RetentionConfig | null = null;

/**
 * Works out whether a pad is due for deletion. Reads the database directly
 * rather than through padManager.getPad() so a sweep doesn't pull every pad
 * into the pad cache.
 */
export const checkPad = async (
  padId: string, cfg: RetentionConfig, now: number = Date.now(),
): Promise<CheckResult> => {
  if (cfg.excludeGroupPads && padId.includes('$')) return {action: 'skip', reason: 'group pad'};
  if (cfg.excludePattern != null && cfg.excludePattern.test(padId)) {
    return {action: 'skip', reason: 'excludePattern'};
  }
  const padRecord = await db.get(`pad:${padId}`);
  if (padRecord == null || padRecord.atext == null) return {action: 'skip', reason: 'missing'};
  const head = padRecord.head;
  if (typeof head !== 'number' || head < 0) return {action: 'skip', reason: 'no head revision'};
  const lastEdited = await db.getSub(`pad:${padId}:revs:${head}`, ['meta', 'timestamp']);
  if (typeof lastEdited !== 'number' || !Number.isFinite(lastEdited)) {
    return {action: 'skip', reason: 'no timestamp on head revision'};
  }
  const expiresAt = lastEdited + cfg.deleteAfterMs;
  // A last edit in the future means clock skew; keep the pad.
  if (lastEdited > now || expiresAt > now) return {action: 'keep', expiresAt};
  return {action: 'expire', lastEdited};
};

/**
 * Reads the deletion record of a pad, or null when there is none (or it can't
 * be read: a broken record must never block a pad from opening).
 */
const readDeletedRecord = async (padId: string): Promise<{deletedAt: number, deleteAfterDays: number} | null> => {
  try {
    const record = await db.get(`${DELETED_KEY_PREFIX}${padId}`);
    if (record == null) return null;
    if (typeof record.deletedAt !== 'number' || !Number.isFinite(record.deletedAt)) return null;
    if (typeof record.deleteAfterDays !== 'number' || !Number.isFinite(record.deleteAfterDays)) return null;
    return {deletedAt: record.deletedAt, deleteAfterDays: record.deleteAfterDays};
  } catch (err: any) {
    logger.warn(`could not read the deletion record of pad ${padId}: ${err.stack || err}`);
    return null;
  }
};

/**
 * Remembers a real deletion for `expiredNoticeDays`, so every visitor within
 * that window is told the pad was deleted and is new. A failed write must not
 * turn a finished deletion into a failure.
 */
const recordDeletion = async (padId: string, cfg: RetentionConfig) => {
  if (cfg.expiredNoticeDays <= 0) return;
  try {
    await db.set(`${DELETED_KEY_PREFIX}${padId}`,
        {deletedAt: Date.now(), deleteAfterDays: cfg.deleteAfterDays});
  } catch (err: any) {
    logger.warn(`could not record the deletion of pad ${padId}: ${err.stack || err}`);
  }
};

// Deletions running right now, by pad ID. A prune must not drop the record a
// running deletion is about to write, and an open that finds no pad yet must
// still see the record that deletion leaves.
const inFlight = new Map<string, Promise<boolean>>();

/** Drops deletion records older than the notice window (all of them when it is off). */
const pruneDeletedRecords = async (cfg: RetentionConfig, cancelled: () => boolean) => {
  // Shutdown already asked us to stop: don't start at all.
  if (cancelled()) return;
  const cutoff = cfg.expiredNoticeDays > 0 ? Date.now() - cfg.expiredNoticeDays * DAY_MS : Infinity;
  let after: string | undefined;
  // Pages through the keys like SessionStore._cleanup does.
  while (true) {
    if (cancelled()) return;
    const page: string[] = await db.findKeysPaged(`${DELETED_KEY_PREFIX}*`, null, {
      limit: PRUNE_PAGE_SIZE,
      ...(after != null ? {after} : {}),
    });
    if (page == null || page.length === 0) return;
    // Defensive: `after` is exclusive, so a page that does not advance would
    // loop forever. Log so an operator can notice a partial prune.
    if (after != null && page[0] <= after) {
      logger.error(`pad retention: paged cursor did not advance (after=${after}, ` +
          `page[0]=${page[0]}); stopping this prune`);
      return;
    }
    for (const key of page) {
      if (cancelled()) return;
      try {
        const record = await db.get(key);
        const deletedAt = record?.deletedAt;
        if (typeof deletedAt !== 'number' || !Number.isFinite(deletedAt) || deletedAt < cutoff) {
          // A deletion running for this pad writes its record next, so leave
          // the old one alone. Nothing may be awaited between this check and
          // the remove below.
          if (inFlight.has(key.slice(DELETED_KEY_PREFIX.length))) continue;
          await db.remove(key);
        }
      } catch (err: any) {
        logger.warn(`could not prune ${key}: ${err.stack || err}`);
      }
    }
    after = page[page.length - 1];
    // Let pad traffic through between pages on large instances.
    await new Promise((resolve) => setImmediate(resolve));
  }
};

/**
 * Deletes a pad if it is still expired. Re-checks right before deleting so an
 * edit that landed since the caller's check saves the pad. Returns true if the
 * pad was deleted (or, in dry run, would have been).
 */
export const expirePad = async (padId: string, cfg: RetentionConfig): Promise<boolean> => {
  const running = inFlight.get(padId);
  if (running != null) return await running;
  const p = (async () => {
    const result = await checkPad(padId, cfg);
    if (result.action !== 'expire') return false;
    const lastEdited = new Date(result.lastEdited).toISOString();
    if (cfg.dryRun) {
      logger.info(`dry run: would delete pad ${padId} (last edited ${lastEdited})`);
      return true;
    }
    const pad = await padManager.getPad(padId);
    // A private group pad gets no record: nobody outside the group sees the
    // pad again, and its own visitors are told when the deletion happens on
    // that very open. Read the status before the pad goes away.
    const privateGroupPad = padId.includes('$') && pad.getPublicStatus() !== true;
    await pad.remove();
    logger.info(`deleted pad ${padId}: last edited ${lastEdited}, ` +
        `older than deleteAfterDays=${cfg.deleteAfterDays}`);
    if (!privateGroupPad) await recordDeletion(padId, cfg);
    return true;
  })();
  inFlight.set(padId, p);
  try {
    return await p;
  } finally {
    inFlight.delete(padId);
  }
};

export type SweepReport = {
  checked: number, deleted: number, skipped: number, errors: number, durationMs: number,
};

/**
 * Checks every pad once. One broken pad is logged and skipped, not fatal.
 * `cancelled` is polled between pads so shutdown doesn't wait for a full sweep.
 */
export const sweep = async (
  cfg: RetentionConfig, cancelled: () => boolean = () => false,
): Promise<SweepReport> => {
  const started = Date.now();
  const report: SweepReport = {checked: 0, deleted: 0, skipped: 0, errors: 0, durationMs: 0};
  const {padIDs} = await padManager.listAllPads();
  for (const padId of padIDs) {
    if (cancelled()) break;
    report.checked++;
    try {
      if (await expirePad(padId, cfg)) report.deleted++;
      else report.skipped++;
    } catch (err: any) {
      report.errors++;
      logger.warn(`could not check pad ${padId}: ${err.stack || err}`);
    }
    // Let pad traffic through between pads on large instances.
    await new Promise((resolve) => setImmediate(resolve));
  }
  // The records are our own bookkeeping, not pads, so a dry run prunes them
  // too. A dry run still writes none.
  try {
    await pruneDeletedRecords(cfg, cancelled);
  } catch (err: any) {
    logger.warn(`could not prune deletion records: ${err.stack || err}`);
  }
  report.durationMs = Date.now() - started;
  logger.info(`sweep${cfg.dryRun ? ' (dry run)' : ''}: checked ${report.checked}, ` +
      `${cfg.dryRun ? 'would delete' : 'deleted'} ${report.deleted}, ` +
      `kept or skipped ${report.skipped}, errors ${report.errors}, ` +
      `took ${report.durationMs}ms`);
  return report;
};

/**
 * Called when a client opens a pad, before the pad is loaded. Deletes the pad
 * if it is overdue and tells the client what happened, or how long is left
 * when the pad is inside the warning window.
 */
export const checkOnOpen = async (padId: string, now: number = Date.now()): Promise<ClientRetentionInfo> => {
  const cfg = active;
  // Dry run tells clients nothing: nothing is going to be deleted.
  if (cfg == null || cfg.dryRun) return null;
  try {
    const result = await checkPad(padId, cfg, now);
    // Pads the operator protected get no notice at all.
    if (result.action === 'skip' &&
        (result.reason === 'group pad' || result.reason === 'excludePattern')) return null;
    if (result.action === 'expire') {
      if (await expirePad(padId, cfg)) {
        // expiredNoticeDays = 0 turns every notice off, including this one.
        if (cfg.expiredNoticeDays <= 0) return null;
        return {state: 'expired', deleteAfterDays: cfg.deleteAfterDays};
      }
      return null;
    }
    if (result.action === 'keep' && cfg.warnBeforeMs > 0) {
      const msRemaining = result.expiresAt - now;
      if (msRemaining <= cfg.warnBeforeMs) return {state: 'expiring', msRemaining};
    }
    // A deletion may be running right now (another visitor's open, or a
    // sweep): checkPad said 'missing' because the pad is already gone, but the
    // record is not written yet. Wait for it so the notice isn't missed.
    const running = inFlight.get(padId);
    if (running != null) {
      try {
        await running;
      } catch (err: any) {
        // A deletion that failed leaves no record; read what there is anyway.
        logger.debug(`deletion of pad ${padId} failed while waiting for it: ${err.stack || err}`);
      }
    }
    // A recent deletion leaves a record behind, so this also covers the pad
    // the previous visitor had re-created: the notice says the old pad is gone.
    if (cfg.expiredNoticeDays > 0) {
      const record = await readDeletedRecord(padId);
      if (record != null && now - record.deletedAt < cfg.expiredNoticeDays * DAY_MS) {
        return {state: 'expired', deleteAfterDays: record.deleteAfterDays};
      }
    }
  } catch (err: any) {
    // Never block a pad from opening over retention.
    logger.warn(`could not check pad ${padId} on open: ${err.stack || err}`);
  }
  return null;
};

let timer: NodeJS.Timeout | null = null;
let sweepRunning: Promise<unknown> | null = null;

// The longest delay setTimeout() can hold (about 24.8 days). Node runs a
// longer one after 1 ms instead, so sweepIntervalHours above ~596 would start
// the next sweep as soon as the last one ended, over and over.
const MAX_TIMER_MS = 2 ** 31 - 1;

const schedule = (cfg: RetentionConfig, delay: number) => {
  if (delay > MAX_TIMER_MS) {
    // Wait in pieces a timer can hold, and sweep once the whole delay is up.
    timer = setTimeout(() => {
      if (active === cfg) schedule(cfg, delay - MAX_TIMER_MS);
    }, MAX_TIMER_MS);
    timer.unref();
    return;
  }
  timer = setTimeout(async () => {
    sweepRunning = sweep(cfg, () => active !== cfg).catch((err) => logger.error(`sweep failed: ${err.stack || err}`));
    await sweepRunning;
    sweepRunning = null;
    if (active === cfg) schedule(cfg, cfg.sweepIntervalMs);
  }, delay);
  timer.unref();
};

/** Reads settings and (re)starts the sweeper. Safe to call more than once. */
export const start = () => {
  stop();
  let cfg: RetentionConfig | null;
  try {
    cfg = parseConfig();
  } catch (err: any) {
    logger.error(`${err.message}. Pad retention is OFF until this is fixed.`);
    return;
  }
  if (cfg == null) return;
  active = cfg;
  logger.info(`pad retention ${cfg.dryRun ? 'in DRY RUN (nothing is deleted)' : 'ON'}: ` +
      `pads unedited for ${cfg.deleteAfterDays} day(s) ` +
      `${cfg.dryRun ? 'would be' : 'are'} deleted`);
  schedule(cfg, FIRST_SWEEP_DELAY_MS);
};

export const stop = () => {
  active = null;
  if (timer != null) clearTimeout(timer);
  timer = null;
};

// Hooks, registered in ep.json.
export const expressCreateServer = () => { start(); };
export const shutdown = async () => {
  stop();
  // stop() cancels the sweep at the next pad; wait for the pad in progress so
  // nothing is deleted while the database is closing.
  if (sweepRunning != null) await sweepRunning;
};
