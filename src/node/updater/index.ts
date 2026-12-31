import path from 'node:path';
import {spawn} from 'node:child_process';
// cross-spawn resolves .cmd shims such as pnpm on Windows, which child_process.spawn cannot run.
import {spawn as crossSpawn} from 'cross-spawn';
import fs from 'node:fs/promises';
import log4js from 'log4js';
import settings, {getEpVersion} from '../utils/Settings';
import {detectInstallMethod} from './InstallMethodDetector';
import {checkLatestRelease, realFetcher} from './VersionChecker';
import {loadState, saveState} from './state';
import {isMinorOrMoreBehind} from './versionCompare';
import {evaluatePolicy} from './UpdatePolicy';
import {decideEmails, decideOutcomeEmail, FailureOutcome} from './Notifier';
import {checkPendingVerification, CheckResult, RollbackDeps, performRollback} from './RollbackHandler';
import {executeUpdate, SpawnFn} from './UpdateExecutor';
import {createSchedulerRunner, decideSchedule, decideTriggerApply, SchedulerRunner} from './Scheduler';
import {parseWindow} from './MaintenanceWindow';
import {applyUpdate, ApplyPipelineDeps} from './applyPipeline';
import {acquireLock, releaseLock} from './lock';
import {gitWorkingTreeClean, runPreflight} from './preflight';
import {defaultAllowedSignersPath, fetchAndPinTargetTag, verifyPinnedTargetTag} from './trustedKeys';
import {createDrainer} from './SessionDrainer';
import {appendLine} from './updateLog';
import {isValidTag} from './refSafety';
import {InstallMethod, UpdateState} from './types';
import {detectSupervisor, realSupervisorDeps} from './SupervisorDetector';

const logger = log4js.getLogger('updater');

let detectedMethod: Exclude<InstallMethod, 'auto'> = 'managed';
let timer: NodeJS.Timeout | null = null;
let initialTimer: NodeJS.Timeout | null = null;
let checkInFlight = false;
let pendingVerification: CheckResult | null = null;
// Set when the boot crash-loop guard kicked off a rollback. Never cleared:
// the rollback ends by exiting the process.
let bootRollbackInFlight = false;
let scheduler: SchedulerRunner | null = null;
// Set once at boot by expressCreateServer. False until then, so nothing
// automatic runs before detection when updates.requireSupervisor is on.
let supervised = false;

export const stateFilePath = () => path.join(settings.root, 'var', 'update-state.json');

/**
 * Returns the current persisted state. Always reads from disk: the HTTP
 * handlers, apply pipeline, scheduler and RollbackHandler all write the
 * file directly, so an in-process cache goes stale and writing it back
 * clobbers their transitions (#8412: the first version check overwrote
 * `verified` with the boot-time `pending-verification` snapshot).
 */
export const getCurrentState = (): Promise<UpdateState> => loadState(stateFilePath());

/**
 * True while this process is still resolving a pending-verification: the
 * boot health-check timer is armed (between boot and markBootHealthy), or
 * the crash-loop guard started a rollback that has not exited yet. Used by
 * the acknowledge route to refuse clearing a verification that is still
 * genuinely in progress.
 */
export const isVerificationArmed = (): boolean =>
  bootRollbackInFlight || pendingVerification?.armed === true;

/**
 * A `pending-verification` that is still there once the boot health check is
 * over can't resolve on its own. If this process is already running the
 * target version the update worked, so record it as verified instead of
 * making the admin clear it by hand (#8412). Returns the current state.
 */
export const resolveStalePendingVerification = async (): Promise<UpdateState> => {
  const state = await getCurrentState();
  const exec = state.execution;
  if (exec.status !== 'pending-verification' || isVerificationArmed() ||
      exec.targetTag.replace(/^v/, '') !== getEpVersion()) {
    return state;
  }
  const at = new Date().toISOString();
  const verified: UpdateState = {
    ...state,
    execution: {status: 'verified', targetTag: exec.targetTag, verifiedAt: at},
    lastResult: {
      targetTag: exec.targetTag, fromSha: exec.fromSha, outcome: 'verified', reason: null, at,
    },
    bootCount: 0,
  };
  await saveState(stateFilePath(), verified);
  logger.info(`updater: ${exec.targetTag} is running; marked the stale pending verification as verified`);
  return verified;
};

export const getDetectedInstallMethod = () => detectedMethod;

/** Supervisor inputs for evaluatePolicy (updates.requireSupervisor + boot detection). */
export const supervisorPolicyInput = () => ({
  requireSupervisor: settings.updates.requireSupervisor === true,
  supervised,
});

/**
 * Cached nodemailer transport. Built on first use when `settings.mail.host` is
 * set; never imported when mail is disabled (keeps boot costs predictable for
 * installs that don't care about outbound mail).
 *
 * The cache is keyed on the full set of SMTP options that `buildTransport`
 * consumes (host, port, secure, auth). `reloadSettings()` can mutate any of
 * these at runtime, so a host-only key would silently keep using a stale
 * transport when an operator rotates credentials or moves to a different
 * port without changing host.
 */
let transportCache: {key: string; transporter: {sendMail: (m: any) => Promise<any>}} | null = null;

/**
 * Stable string key derived from the SMTP options `buildTransport` consumes.
 * Exported as `_internal` so tests can verify that runtime mutations to
 * `port`/`secure`/`auth` (without a host change) actually invalidate the
 * cache — a regression caught by Qodo on PR #7753.
 */
export const smtpTransportKey = (mail: {
  host?: string | null;
  port?: number | string | null;
  secure?: boolean | null;
  auth?: unknown;
}): string => JSON.stringify({
  host: mail.host ?? null,
  port: Number(mail.port) || 587,
  secure: !!mail.secure,
  auth: mail.auth ?? null,
});

const buildTransport = async (host: string) => {
  const {default: nodemailer} = await import('nodemailer');
  return nodemailer.createTransport({
    host,
    port: Number(settings.mail.port) || 587,
    secure: !!settings.mail.secure,
    auth: settings.mail.auth ?? undefined,
  });
};

const sendEmailViaSmtp = async (to: string, subject: string, body: string): Promise<void> => {
  const host = settings.mail.host;
  if (!host || !settings.mail.from) {
    // Mail not configured. Log so operators running the runbook can confirm
    // the Notifier fired even without delivery, and the dedupe state still
    // advances so we don't re-evaluate the same trigger every tick.
    logger.info(`(would send email) to=${to} subject="${subject}"`);
    return;
  }
  const key = smtpTransportKey(settings.mail);
  if (!transportCache || transportCache.key !== key) {
    transportCache = {key, transporter: await buildTransport(host)};
  }
  try {
    await transportCache.transporter.sendMail({
      from: settings.mail.from, to, subject, text: body,
    });
    logger.info(`email sent to=${to} subject="${subject}"`);
  } catch (err) {
    // Never throw out of the sender — a transient SMTP failure must not
    // poison the surrounding updater state machine. The admin UI banner
    // is still the source of truth for the underlying condition.
    logger.warn(`email send failed: ${(err as Error).message}`);
  }
};

const performCheck = async (): Promise<void> => {
  if (settings.updates.tier === 'off') return;
  // Coalesce overlapping ticks. performCheck mutates shared in-memory state and writes
  // it to disk; concurrent runs would race on saveState() and could double-send emails.
  if (checkInFlight) return;
  checkInFlight = true;
  try {
    // getCurrentState() can throw on a non-ENOENT fs error from loadState();
    // it must run inside the try/finally so checkInFlight is always cleared,
    // otherwise a one-time permission error permanently disables polling.
    const before = await resolveStalePendingVerification();
    const result = await checkLatestRelease({
      fetcher: realFetcher,
      prevEtag: before.lastEtag,
      repo: settings.updates.githubRepo,
    });
    // Re-read after the network round trip so a transition persisted by
    // another writer while the fetch was in flight is not overwritten.
    const state = await getCurrentState();
    const now = new Date();
    state.lastCheckAt = now.toISOString();

    if (result.kind === 'updated') {
      state.latest = result.release;
      state.lastEtag = result.etag;
    } else if (result.kind === 'skipped-prerelease') {
      // Preserve ETag so we don't re-fetch an unchanged prerelease body next tick.
      state.lastEtag = result.etag;
    } else if (result.kind === 'notmodified') {
      // 304 — no state change.
    } else if (result.kind === 'ratelimited') {
      logger.warn('GitHub rate-limited; will retry at next interval');
    } else if (result.kind === 'error') {
      logger.warn(`GitHub fetch error status=${result.status}`);
    }

    // Notifier pass: only when we have a known latest, an admin email, and the policy allows notify.
    if (state.latest && settings.adminEmail) {
      const current = getEpVersion();
      const policy = evaluatePolicy({
        installMethod: detectedMethod,
        tier: settings.updates.tier,
        current,
        latest: state.latest.version,
        maintenanceWindow: settings.updates.maintenanceWindow,
        ...supervisorPolicyInput(),
      });
      if (policy.canNotify) {
        const decision = decideEmails({
          adminEmail: settings.adminEmail,
          current,
          latest: state.latest.version,
          latestTag: state.latest.tag,
          isSevere: isMinorOrMoreBehind(current, state.latest.version),
          state: state.email,
          now,
        });
        for (const email of decision.toSend) {
          await sendEmailViaSmtp(settings.adminEmail, email.subject, email.body);
        }
        state.email = decision.newState;
      }
    }

    // Tier 3 scheduler pass: decide whether to schedule, reschedule, or cancel.
    // Tier 4 snap-forward to next maintenance window is layered in here too.
    // Execution status the scheduler decision below was based on; null when
    // this check did not touch `execution`.
    let executionDecidedFrom: string | null = null;
    if (state.latest && scheduler) {
      const current = getEpVersion();
      const policy = evaluatePolicy({
        installMethod: detectedMethod,
        tier: settings.updates.tier,
        current,
        latest: state.latest.version,
        executionStatus: state.execution.status,
        maintenanceWindow: settings.updates.maintenanceWindow,
        ...supervisorPolicyInput(),
      });
      const decision = decideSchedule({
        state, now, policy,
        latest: state.latest, current,
        preApplyGraceMinutes: Number(settings.updates.preApplyGraceMinutes) || 0,
        adminEmail: settings.adminEmail,
        maintenanceWindow: policy.canAutonomous ? parseWindow(settings.updates.maintenanceWindow) : null,
      });
      if (decision.action === 'schedule') {
        executionDecidedFrom = state.execution.status;
        state.execution = decision.newExecution;
        state.email = decision.newEmailState;
        for (const e of decision.emails) {
          // adminEmail is guaranteed non-null by decideSchedule when emails.length>0,
          // but the type doesn't carry that — re-check to keep TS happy.
          if (settings.adminEmail) {
            await sendEmailViaSmtp(settings.adminEmail, e.subject, e.body);
          }
        }
        scheduler.arm({
          targetTag: decision.newExecution.targetTag,
          scheduledFor: decision.newExecution.scheduledFor,
        });
      } else if (decision.action === 'cancel-schedule') {
        executionDecidedFrom = state.execution.status;
        state.execution = {status: 'idle'};
        scheduler.cancel();
        logger.info(`updater: cancelled pending schedule (${decision.reason})`);
      }
    }

    // The awaits above (SMTP sends) leave room for other writers (apply,
    // acknowledge, markVerified) to persist a transition. Merge onto a fresh
    // read and write back only the fields this check owns; `execution` only
    // when the scheduler changed it and nobody else has moved it since.
    const fresh = await getCurrentState();
    const merged: UpdateState = {
      ...fresh,
      lastCheckAt: state.lastCheckAt,
      latest: state.latest,
      lastEtag: state.lastEtag,
      email: state.email,
    };
    if (executionDecidedFrom != null && fresh.execution.status === executionDecidedFrom) {
      merged.execution = state.execution;
    }
    await saveState(stateFilePath(), merged);
  } catch (err) {
    logger.warn(`Updater check failed: ${(err as Error).message}`);
  } finally {
    checkInFlight = false;
  }
};

const startPolling = (): void => {
  // Coerce in case settings.json carries a non-number (Math.max(1, NaN) === NaN,
  // which becomes a tight setInterval loop). Clamp to a sane window: at least 1h
  // (don't hammer GitHub) and at most a week (don't silently stop checking).
  const rawHours = Number(settings.updates.checkIntervalHours);
  const safeHours = Number.isFinite(rawHours) ? Math.min(168, Math.max(1, rawHours)) : 6;
  if (safeHours !== rawHours) {
    logger.warn(`updates.checkIntervalHours invalid (${settings.updates.checkIntervalHours}); using ${safeHours}h`);
  }
  const intervalMs = safeHours * 60 * 60 * 1000;
  if (timer) clearInterval(timer);
  if (initialTimer) clearTimeout(initialTimer);
  timer = setInterval(() => { void performCheck(); }, intervalMs);
  // Run an immediate first check, but don't block boot. Track the handle so shutdown()
  // can cancel it before it fires.
  initialTimer = setTimeout(() => { initialTimer = null; void performCheck(); }, 5000);
};

/** Build the dependency bundle RollbackHandler / UpdateExecutor expect. */
export const getRollbackDeps = (): RollbackDeps => ({
  repoDir: settings.root,
  backupDir: path.join(settings.root, 'var', 'update-backup'),
  spawnFn: crossSpawn as unknown as SpawnFn,
  copyFile: async (src: string, dst: string) => {
    await fs.mkdir(path.dirname(dst), {recursive: true});
    await fs.copyFile(src, dst);
  },
  saveState: (s: UpdateState) => saveState(stateFilePath(), s),
  exit: (code: number) => process.exit(code),
  now: () => new Date(),
  rollbackHealthCheckSeconds: Number(settings.updates.rollbackHealthCheckSeconds) || 60,
});

const lockPath = (): string => path.join(settings.root, 'var', 'update.lock');
const logPath = (): string => path.join(settings.root, 'var', 'log', 'update.log');

/**
 * Build the ApplyPipelineDeps the scheduler uses when its timer fires.
 * Production wiring only — no HTTP response semantics, no Socket.IO broadcast
 * (the drain announcements live in the route handler today; wiring them
 * from the scheduler path is a follow-up — for now scheduler-triggered
 * updates skip the broadcast and rely on the admin UI countdown).
 */
const buildSchedulerApplyDeps = (): ApplyPipelineDeps => ({
  loadState: () => loadState(stateFilePath()),
  saveState: (s: UpdateState) => saveState(stateFilePath(), s),
  acquireLock: () => acquireLock(lockPath()),
  releaseLock: async () => {
    try { await releaseLock(lockPath()); }
    catch (err) { logger.warn(`releaseLock: ${(err as Error).message}`); }
  },
  isValidTag,
  runPreflight: async (tag) => runPreflight(
    {
      targetTag: tag,
      diskSpaceMinMB: Number(settings.updates.diskSpaceMinMB) || 500,
      requireSignature: settings.updates.requireSignature,
      trustedKeysPath: settings.updates.trustedKeysPath,
      currentNodeVersion: process.versions.node,
    },
    {
      installMethod: detectedMethod,
      workingTreeClean: () => gitWorkingTreeClean(settings.root),
      freeDiskMB: async (): Promise<number> => {
        try {
          const s = await (fs as any).statfs?.(settings.root);
          if (!s) return Number.POSITIVE_INFINITY;
          return Math.floor((Number(s.bavail) * Number(s.bsize)) / (1024 * 1024));
        } catch {
          return Number.POSITIVE_INFINITY;
        }
      },
      pnpmOnPath: () => new Promise<boolean>((resolve) => {
        // pm_on_fail=ignore so a "packageManager" pin mismatch doesn't make pnpm
        // exit non-zero (it would otherwise try to fetch the pinned build, which
        // fails offline) and falsely report pnpm as absent. See #7911.
        const c = crossSpawn('pnpm', ['--version'],
            {stdio: 'ignore', env: {...process.env, pnpm_config_pm_on_fail: 'ignore'}});
        c.on('close', (code) => resolve(code === 0));
        c.on('error', () => resolve(false));
      }),
      lockHeld: async () => false, // pipeline already holds the lock here
      remoteHasTag: (tagName: string) => new Promise<boolean>((resolve) => {
        const c = spawn('git', ['ls-remote', '--tags', 'origin', tagName],
                        {cwd: settings.root, stdio: ['ignore', 'pipe', 'ignore']});
        let out = '';
        c.stdout.on('data', (b) => { out += b.toString(); });
        c.on('close', () => resolve(out.trim().length > 0));
        c.on('error', () => resolve(false));
      }),
      // Fetch and pin the target tag first: it may not exist locally yet.
      verifyTag: () => verifyPinnedTargetTag({
        tag,
        repoDir: settings.root,
        requireSignature: settings.updates.requireSignature,
        trustedKeysPath: settings.updates.trustedKeysPath,
        allowedSignersPath: settings.updates.allowedSignersPath ||
          defaultAllowedSignersPath(settings.root),
      }),
      readTargetEnginesNode: (tagName: string) => new Promise<string | null>((resolve) => {
        // With a required signature the tag lives only in the private namespace
        // verifyTag just filled, so read it from there.
        const spec = settings.updates.requireSignature
          ? `refs/etherpad-updater/tags/${tagName}:package.json`
          : `${tagName}:package.json`;
        // Read the target tag's package.json *without* mutating the working
        // tree: `git show <ref>:package.json` writes to stdout only. Treat
        // any failure (missing tag, missing file, malformed JSON, missing
        // engines.node) as "no constraint" — preflight already covers
        // missing-tag separately; we don't want to gate updates on a
        // package.json shape that older releases predate.
        const c = spawn('git', ['show', spec],
                        {cwd: settings.root, stdio: ['ignore', 'pipe', 'ignore']});
        let out = '';
        c.stdout.on('data', (b) => { out += b.toString(); });
        c.on('close', () => {
          try {
            const pkg = JSON.parse(out);
            const range = pkg?.engines?.node;
            resolve(typeof range === 'string' && range.trim().length > 0 ? range : null);
          } catch { resolve(null); }
        });
        c.on('error', () => resolve(null));
      }),
    },
  ),
  createDrainer: (opts) => createDrainer(opts),
  executeUpdate: async ({targetTag, initialState}) => executeUpdate({
    repoDir: settings.root,
    backupDir: path.join(settings.root, 'var', 'update-backup'),
    spawnFn: crossSpawn as unknown as SpawnFn,
    readSha: () => new Promise<string>((resolve, reject) => {
      const c = spawn('git', ['rev-parse', 'HEAD'], {cwd: settings.root, stdio: ['ignore', 'pipe', 'ignore']});
      let out = '';
      c.stdout.on('data', (b) => { out += b.toString(); });
      c.on('close', (code) => code === 0
        ? resolve(out.trim())
        : reject(new Error(`git rev-parse exit ${code}`)));
      c.on('error', reject);
    }),
    copyFile: async (src: string, dst: string) => {
      await fs.mkdir(path.dirname(dst), {recursive: true});
      await fs.copyFile(src, dst);
    },
    saveState: (s: UpdateState) => saveState(stateFilePath(), s),
    initialState,
    targetTag,
    now: () => new Date(),
    exit: (code: number) => process.exit(code),
    // Only when a signature is required: resolve the verified tag to the exact
    // commit to check out. Otherwise keep the plain fetch + checkout steps.
    ...(settings.updates.requireSignature ? {
      resolveTarget: () => fetchAndPinTargetTag({
        tag: targetTag,
        repoDir: settings.root,
        requireSignature: true,
        trustedKeysPath: settings.updates.trustedKeysPath,
        allowedSignersPath: settings.updates.allowedSignersPath ||
          defaultAllowedSignersPath(settings.root),
      }),
    } : {}),
  }),
  performRollback: (s) => performRollback(s, getRollbackDeps()),
  appendLog: (line: string) => appendLine(logPath(), line),
  now: () => new Date(),
  installMethod: detectedMethod,
  settings: {
    tier: settings.updates.tier,
    drainSeconds: Number(settings.updates.drainSeconds) || 60,
    diskSpaceMinMB: Number(settings.updates.diskSpaceMinMB) || 500,
    requireSignature: settings.updates.requireSignature,
    trustedKeysPath: settings.updates.trustedKeysPath,
    adminEmail: settings.adminEmail,
  },
});

/** Allow the cancel handler to drop the pending scheduler timer. */
export const cancelScheduler = (): void => { scheduler?.cancel(); };

/**
 * Map an `applyUpdate` outcome to a `FailureOutcome` for the Notifier, or
 * `null` when the outcome doesn't warrant an admin email. We deliberately
 * do NOT email on `cancelled` (the admin did it themselves), `busy` (UI
 * already surfaced the in-flight state), `lock-held`, `invalid-tag`, or
 * `no-known-latest` (all transient operational conditions surfaced via the
 * banner already). The terminal `rollback-failed` is emitted separately
 * from RollbackHandler's own path — applyUpdate's `rolled-back` covers the
 * auto-recovered case.
 */
const failureOutcomeFromApplyResult = (
  outcome: string,
): FailureOutcome | null => {
  if (outcome === 'preflight-failed') return 'preflight-failed';
  if (outcome === 'rolled-back') return 'rolled-back';
  return null;
};

/**
 * Load state, run Notifier.decideOutcomeEmail for the given failure, send
 * the planned mail (best-effort), and persist the updated dedupe key. Never
 * throws — a transient SMTP issue must not poison the surrounding apply
 * flow's bookkeeping.
 */
export const notifyApplyFailure = async (params: {
  outcome: FailureOutcome;
  reason: string;
  targetTag: string;
}): Promise<void> => {
  try {
    const state = await loadState(stateFilePath());
    const decision = decideOutcomeEmail({
      adminEmail: settings.adminEmail,
      outcome: params.outcome,
      reason: params.reason,
      targetTag: params.targetTag,
      currentVersion: getEpVersion(),
      state: state.email,
    });
    if (decision.toSend.length === 0) return;
    for (const e of decision.toSend) {
      if (settings.adminEmail) {
        await sendEmailViaSmtp(settings.adminEmail, e.subject, e.body);
      }
    }
    await saveState(stateFilePath(), {...state, email: decision.newState});
  } catch (err) {
    logger.warn(`notifyApplyFailure: ${(err as Error).message}`);
  }
};

/**
 * Timer-fire callback. Re-reads persisted state and re-evaluates policy
 * *before* invoking applyUpdate so a last-moment cancel, a manual Apply now
 * (which flips status away from `scheduled`), or a tier/policy flip during
 * the grace window cannot lead to an unintended auto-apply.
 *
 * SchedulerRunnerDeps.triggerApply documents this contract; doing the check
 * here keeps the runner itself pure (no state I/O). Qodo #2.
 */
const schedulerTriggerApply = async (targetTag: string): Promise<void> => {
  try {
    const state = await loadState(stateFilePath());
    const policy = state.latest
      ? evaluatePolicy({
          installMethod: detectedMethod,
          tier: settings.updates.tier,
          current: getEpVersion(),
          latest: state.latest.version,
          executionStatus: state.execution.status,
          maintenanceWindow: settings.updates.maintenanceWindow,
          ...supervisorPolicyInput(),
        })
      : {canNotify: false, canManual: false, canAuto: false, canAutonomous: false, reason: 'no-latest'};
    const window = policy.canAutonomous ? parseWindow(settings.updates.maintenanceWindow) : null;
    const decision = decideTriggerApply({
      state, targetTag, policy,
      now: new Date(), maintenanceWindow: window,
    });
    if (decision.action === 'abort') {
      logger.info(`scheduler fired for ${targetTag} but aborting (${decision.reason})`);
      return;
    }
    if (decision.action === 'clear-schedule') {
      logger.info(
        `scheduler fired for ${targetTag} but policy denies auto ` +
        `(${decision.reason}); clearing schedule`);
      await saveState(stateFilePath(), {...state, execution: {status: 'idle'}});
      return;
    }
    if (decision.action === 'defer') {
      // Tier 4: fire-time was outside the window. Re-arm for the next opening
      // and persist the new scheduledFor so a restart in the gap rehydrates.
      logger.info(`scheduler deferred ${targetTag} to next maintenance window at ${decision.nextStart}`);
      const sched = state.execution.status === 'scheduled' ? state.execution : null;
      if (sched) {
        await saveState(stateFilePath(), {
          ...state,
          execution: {...sched, scheduledFor: decision.nextStart},
        });
        scheduler?.arm({targetTag, scheduledFor: decision.nextStart});
      }
      return;
    }
    const result = await applyUpdate({targetTag, deps: buildSchedulerApplyDeps()});
    logger.info(`scheduler apply finished: ${result.outcome}`);
    const failureKind = failureOutcomeFromApplyResult(result.outcome);
    if (failureKind) {
      const reason = (result as {reason?: string}).reason ?? failureKind;
      await notifyApplyFailure({outcome: failureKind, reason, targetTag});
    }
  } catch (err) {
    logger.warn(`scheduler apply failed: ${(err as Error).message}`);
  }
};

/** Hook entry point — called by ep.json on createServer. */
export const expressCreateServer = async (): Promise<void> => {
  detectedMethod = await detectInstallMethod({
    override: settings.updates.installMethod,
    rootDir: settings.root,
  });
  logger.info(`updater: install method = ${detectedMethod}, tier = ${settings.updates.tier}`);

  // The write tiers restart Etherpad by exiting with code 75. With
  // updates.requireSupervisor on, the automatic tiers wait until a
  // supervisor that restarts on that exit code is found.
  if (settings.updates.requireSupervisor === true &&
      (settings.updates.tier === 'auto' || settings.updates.tier === 'autonomous')) {
    const found = await detectSupervisor(realSupervisorDeps());
    supervised = found.kind != null;
    if (supervised) {
      logger.info(`updater: process supervisor: ${found.detail}`);
    } else {
      logger.warn(`updater: automatic updates are paused: ${found.detail}. ` +
        'Etherpad applies an update by exiting with code 75 and needs a supervisor to start ' +
        'it again. Run it under one, or set updates.requireSupervisor to false if yours is ' +
        'not detected. See doc/admin/updates.md.');
    }
  }

  // Tier 2: if the previous boot left the state in pending-verification, arm
  // the health-check timer (or force rollback when bootCount has climbed past
  // the crash-loop threshold). This must run BEFORE polling starts so the
  // rollback can fire even if the version checker is misconfigured.
  const state = await getCurrentState();
  pendingVerification = checkPendingVerification(state, getRollbackDeps());
  if (pendingVerification.rollingBack) bootRollbackInFlight = true;

  // Boot-time failure notification. If a previous run produced a failure
  // outcome whose admin email we haven't already sent (lastFailureKey
  // dedupe), fire it now. Covers:
  //  - health-check timeout rollback on the previous boot
  //  - crash-loop forced rollback (detected on a later boot)
  //  - preflight-failed where we never got to send (e.g. process kill)
  //  - rollback-failed terminal that the operator hasn't acknowledged
  // Fire-and-forget — the rest of boot must proceed regardless.
  const failureOutcome = state.lastResult?.outcome === 'rolled-back' ? 'rolled-back'
                       : state.lastResult?.outcome === 'rollback-failed' ? 'rollback-failed'
                       : state.lastResult?.outcome === 'preflight-failed' ? 'preflight-failed'
                       : null;
  if (failureOutcome && state.lastResult) {
    void notifyApplyFailure({
      outcome: failureOutcome,
      targetTag: state.lastResult.targetTag,
      reason: state.lastResult.reason ?? failureOutcome,
    });
  }

  // Tier 3: instantiate the scheduler unless updates are entirely disabled.
  // The runner is purely in-memory — the persisted state file is the source
  // of truth for "is something scheduled." On `tier: "off"` we explicitly
  // clear any previously-persisted scheduled state to idle so a stale
  // schedule from a prior boot can't auto-fire after the operator opted
  // out (Qodo #1).
  if (settings.updates.tier === 'off') {
    if (state.execution.status === 'scheduled') {
      logger.info(
        `updater: discarding pending Tier 3 schedule for ${state.execution.targetTag} ` +
        `because updates.tier="off"`);
      state.execution = {status: 'idle'};
      await saveState(stateFilePath(), state);
    }
  } else {
    scheduler = createSchedulerRunner({
      now: () => new Date(),
      setTimer: (cb, ms) => setTimeout(cb, ms),
      clearTimer: clearTimeout,
      triggerApply: schedulerTriggerApply,
    });
    if (state.execution.status === 'scheduled') {
      logger.info(`updater: rehydrating Tier 3 schedule for ${state.execution.targetTag} at ${state.execution.scheduledFor}`);
      scheduler.arm({
        targetTag: state.execution.targetTag,
        scheduledFor: state.execution.scheduledFor,
      });
    }
  }

  if (settings.updates.tier !== 'off') startPolling();
};

/**
 * Called by the Etherpad runtime once the express stack is fully wired and
 * /health responds — that's the implicit health signal the
 * pending-verification timer is waiting for.
 */
export const markBootHealthy = (): void => {
  if (pendingVerification) {
    pendingVerification.markVerified();
    pendingVerification = null;
  }
};

/** Shutdown hook. */
export const shutdown = async (): Promise<void> => {
  if (timer) { clearInterval(timer); timer = null; }
  if (initialTimer) { clearTimeout(initialTimer); initialTimer = null; }
  if (scheduler) { scheduler.cancel(); scheduler = null; }
};

/** Exposed for tests / route handlers. */
export const _internal = {
  performCheck,
  stateFilePath,
};
