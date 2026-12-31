import fs from 'node:fs/promises';
import {spawn} from 'node:child_process';

/**
 * Process supervisors the updater can recognise. The write tiers apply an
 * update by exiting with code 75 and rely on a supervisor to start Etherpad
 * again; without one the instance stays down.
 */
export type SupervisorKind = 'systemd' | 'pm2' | 'supervisord';

export interface SupervisorDetection {
  /** The supervisor found, or null when none was found (or it would not restart us). */
  kind: SupervisorKind | null;
  /** Short explanation for the log. */
  detail: string;
}

export interface SupervisorDeps {
  env: NodeJS.ProcessEnv;
  /** Contents of /proc/self/cgroup, or null when it can't be read. */
  readCgroup: () => Promise<string | null>;
  /** `Restart=` value of a systemd unit, or null when it can't be read. */
  systemdRestart: (unit: string) => Promise<string | null>;
}

// Restart= values under which systemd starts the service again after it
// exits with a non-zero code such as 75. on-abnormal, on-abort and
// on-watchdog only react to signals and timeouts, and "no" never restarts.
const RESTARTS_ON_EXIT_CODE: ReadonlySet<string> = new Set(['always', 'on-failure']);

/** Name of the systemd unit this process runs in, from /proc/self/cgroup. */
export const systemdUnitFromCgroup = (cgroup: string): string | null => {
  for (const line of cgroup.split('\n')) {
    const p = line.split(':').slice(2).join(':').trim();
    if (!p) continue;
    const last = p.split('/').filter(Boolean).pop() ?? '';
    if (/^[\w@.\\:-]+\.service$/.test(last)) return last;
  }
  return null;
};

/**
 * Detect a process supervisor that restarts Etherpad when it exits with
 * code 75. Fails closed: when a check can't be completed the result is
 * "no supervisor", so an automatic update never leaves an instance down
 * because of a guess.
 *
 * - pm2 sets `pm_id` in the environment of the processes it runs.
 * - supervisord sets `SUPERVISOR_ENABLED=1`; its default `autorestart=unexpected`
 *   with `exitcodes=0` restarts on 75.
 * - systemd sets `INVOCATION_ID`, but its default is `Restart=no`, so the
 *   unit's `Restart=` is read with `systemctl show`.
 */
export const detectSupervisor = async (deps: SupervisorDeps): Promise<SupervisorDetection> => {
  const {env} = deps;
  if (env.pm_id != null && env.pm_id !== '') {
    return {kind: 'pm2', detail: 'pm2 (pm_id is set)'};
  }
  if (env.SUPERVISOR_ENABLED === '1') {
    return {kind: 'supervisord', detail: 'supervisord (SUPERVISOR_ENABLED=1)'};
  }
  if (env.INVOCATION_ID) {
    const cgroup = await deps.readCgroup();
    const unit = cgroup == null ? null : systemdUnitFromCgroup(cgroup);
    if (unit == null) {
      return {kind: null, detail: 'systemd: could not tell which unit runs Etherpad'};
    }
    const restart = await deps.systemdRestart(unit);
    if (restart == null) {
      return {kind: null, detail: `systemd: could not read Restart= of ${unit}`};
    }
    if (!RESTARTS_ON_EXIT_CODE.has(restart)) {
      return {kind: null, detail: `systemd: ${unit} has Restart=${restart}, so it would not restart after exit code 75`};
    }
    return {kind: 'systemd', detail: `systemd (${unit}, Restart=${restart})`};
  }
  return {kind: null, detail: 'no process supervisor found (systemd, pm2 or supervisord)'};
};

/** Production dependencies: real environment, /proc and systemctl. */
export const realSupervisorDeps = (): SupervisorDeps => ({
  env: process.env,
  readCgroup: async () => {
    try { return await fs.readFile('/proc/self/cgroup', 'utf8'); } catch { return null; }
  },
  systemdRestart: (unit: string) => new Promise<string | null>((resolve) => {
    let out = '';
    let settled = false;
    const done = (v: string | null) => { if (!settled) { settled = true; resolve(v); } };
    try {
      const c = spawn('systemctl', ['show', '--property=Restart', '--value', '--', unit],
          {stdio: ['ignore', 'pipe', 'ignore']});
      const t = setTimeout(() => { c.kill(); done(null); }, 5000);
      c.stdout.on('data', (b) => { out += b.toString(); });
      c.on('close', (code) => { clearTimeout(t); done(code === 0 && out.trim() ? out.trim() : null); });
      c.on('error', () => { clearTimeout(t); done(null); });
    } catch {
      done(null);
    }
  }),
});
