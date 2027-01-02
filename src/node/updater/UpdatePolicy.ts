import {compareSemver} from './versionCompare';
import {parseWindow} from './MaintenanceWindow';
import {InstallMethod, MaintenanceWindow, PolicyResult, Tier} from './types';

// For PR 1 (notify only) the writable list contains only 'git'.
// PR 2+ may add 'npm' here as the executor learns to handle that path.
const WRITABLE_METHODS: ReadonlySet<Exclude<InstallMethod, 'auto'>> = new Set(['git']);

export interface PolicyInput {
  installMethod: Exclude<InstallMethod, 'auto'>;
  tier: Tier;
  current: string;
  latest: string;
  /**
   * Optional execution-status hint. Only `rollback-failed` materially changes
   * policy: while it's set, canAuto / canAutonomous are denied (an admin must
   * acknowledge first). canManual stays on because clicking Apply *is* the
   * intervention the terminal state requires.
   */
  executionStatus?: string;
  /**
   * Configured maintenance window from `updates.maintenanceWindow`. Tier 4
   * requires a non-null, parse-valid window. When null or malformed,
   * canAutonomous degrades to false with a reason of
   * `maintenance-window-missing` / `maintenance-window-invalid`; the other
   * permissions still resolve as if tier were `auto`.
   */
  maintenanceWindow?: MaintenanceWindow | unknown | null;
  /**
   * `updates.requireSupervisor`. When true, canAuto / canAutonomous also need
   * `supervised` to be true: the write tiers exit with code 75 and rely on a
   * supervisor to start Etherpad again. Missing or false keeps the old
   * behaviour (no check).
   */
  requireSupervisor?: boolean;
  /** Whether a process supervisor that restarts on exit code 75 was detected. */
  supervised?: boolean;
}

/**
 * Decide which update tiers are allowed under the given (installMethod, tier,
 * current, latest, executionStatus, maintenanceWindow). Pure function — no I/O.
 * The single source of truth for "what's allowed in this environment."
 *
 * `reason` is one of:
 *   'tier-off' | 'up-to-date' | 'install-method-not-writable'
 *   | 'rollback-failed-terminal'
 *   | 'no-supervisor'
 *   | 'maintenance-window-missing' | 'maintenance-window-invalid'
 *   | 'ok'.
 */
export const evaluatePolicy = ({
  installMethod, tier, current, latest, executionStatus, maintenanceWindow,
  requireSupervisor, supervised,
}: PolicyInput): PolicyResult => {
  if (tier === 'off') {
    return {canNotify: false, canManual: false, canAuto: false, canAutonomous: false, reason: 'tier-off'};
  }
  if (compareSemver(current, latest) >= 0) {
    return {canNotify: false, canManual: false, canAuto: false, canAutonomous: false, reason: 'up-to-date'};
  }

  const canNotify = true;
  const writable = WRITABLE_METHODS.has(installMethod);

  if (!writable) {
    return {canNotify, canManual: false, canAuto: false, canAutonomous: false, reason: 'install-method-not-writable'};
  }

  const terminal = executionStatus === 'rollback-failed';
  const canManual = tier === 'manual' || tier === 'auto' || tier === 'autonomous';
  const autoTier = tier === 'auto' || tier === 'autonomous';
  // Only the automatic tiers are held back: a manual Apply is an admin
  // action, and the admin page already says a supervisor is required.
  const noSupervisor = autoTier && requireSupervisor === true && supervised !== true;
  const canAuto = !terminal && !noSupervisor && autoTier;

  let canAutonomous = false;
  let windowReason: string | null = null;
  if (!terminal && !noSupervisor && tier === 'autonomous') {
    if (maintenanceWindow == null) {
      windowReason = 'maintenance-window-missing';
    } else if (parseWindow(maintenanceWindow) == null) {
      windowReason = 'maintenance-window-invalid';
    } else {
      canAutonomous = true;
    }
  }

  const reason = terminal
    ? 'rollback-failed-terminal'
    : noSupervisor ? 'no-supervisor' : (windowReason ?? 'ok');

  return {canNotify, canManual, canAuto, canAutonomous, reason};
};
