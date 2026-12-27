import path from 'node:path';
import {spawn as realSpawn, SpawnOptions} from 'node:child_process';
import log4js from 'log4js';
import {isValidTag, refsTagsForm} from './refSafety';

const logger = log4js.getLogger('updater');

export type SpawnFn = (cmd: string, args: string[], opts: SpawnOptions) => {
  /** Optional so test fakes that ignore stderr keep working. */
  stderr?: {on(event: 'data', cb: (chunk: Buffer) => void): void};
  on: {
    (event: 'close', cb: (code: number | null) => void): void;
    (event: 'error', cb: (err: Error) => void): void;
  };
};

export interface VerifyArgs {
  tag: string;
  repoDir: string;
  requireSignature: boolean;
  trustedKeysPath: string | null;
  /**
   * "Allowed signers" file for SSH-signed tags (gpg.ssh.allowedSignersFile).
   * Null/undefined = don't configure one.
   */
  allowedSignersPath?: string | null;
  /** Object git verifies instead of the tag name (pinned verification). */
  gitTarget?: string;
  /** Make GPG and X.509 unusable, so only SSH signatures can verify. */
  sshOnly?: boolean;
  /** Override for tests; production callers use the default `child_process.spawn`. */
  spawnFn?: SpawnFn;
}

export type VerifyResult =
  | {ok: true; reason: 'signature-verified' | 'signature-not-required'}
  | {ok: false; reason: 'signature-verification-failed'};

/** Path of the allowed-signers file shipped inside an install. */
export const defaultAllowedSignersPath = (root: string): string =>
  path.join(root, 'src', 'node', 'updater', 'allowed_signers');

/**
 * Trim git's stderr down to something a log line can carry. Control characters
 * (except newline and tab) are dropped so git output can't forge log lines.
 */
const CONTROL_CHARS = new RegExp('[\u0000-\u0008\u000B-\u001F\u007F]', 'g');

const brief = (stderr: string): string =>
  stderr.replace(CONTROL_CHARS, '').trim().slice(0, 500);

/**
 * Verify a release tag's signature via `git verify-tag <tag>`.
 *
 * git detects the signature type itself, so this checks both GPG signatures
 * (keys in $GNUPGHOME, i.e. `trustedKeysPath`) and SSH signatures (public keys
 * listed in the allowed-signers file, i.e. `allowedSignersPath`).
 *
 * With `requireSignature: false` (default) this is a documented no-op:
 * Etherpad only started signing release tags recently, and forcing
 * verification on by default would break Tier 2 for everyone. Admins who run
 * their own builds or pin to signed forks set `updates.requireSignature: true`.
 */
export const verifyReleaseTag = async (args: VerifyArgs): Promise<VerifyResult> => {
  if (!args.requireSignature) {
    logger.warn(
      `verifyReleaseTag: signature check skipped (updates.requireSignature=false) for ${args.tag}`,
    );
    return {ok: true, reason: 'signature-not-required'};
  }
  // Reject unsafe tag strings before they ever reach git. A tag starting with
  // '-' could otherwise be parsed as a git option, bypassing verification.
  if (!isValidTag(args.tag)) {
    logger.error(`verifyReleaseTag: refused unsafe tag ${JSON.stringify(args.tag)}`);
    return {ok: false, reason: 'signature-verification-failed'};
  }
  const spawnFn = args.spawnFn ?? (realSpawn as unknown as SpawnFn);
  // Ignore local refs/replace objects, which could otherwise change what git
  // verifies without changing the object id we checked.
  const env: NodeJS.ProcessEnv = {...process.env, GIT_NO_REPLACE_OBJECTS: '1'};
  if (args.trustedKeysPath) env.GNUPGHOME = args.trustedKeysPath;
  // Pass the allowed-signers file through GIT_CONFIG_* rather than extra
  // command-line arguments, so the git args stay exactly ['verify-tag','--',x].
  // Append at the inherited index instead of overwriting it, so a caller's own
  // GIT_CONFIG_COUNT entries survive.
  const baseIdx = Number(env.GIT_CONFIG_COUNT) || 0;
  let idx = baseIdx;
  const setConfig = (key: string, value: string): void => {
    env[`GIT_CONFIG_KEY_${idx}`] = key;
    env[`GIT_CONFIG_VALUE_${idx}`] = value;
    idx += 1;
  };
  if (args.allowedSignersPath) setConfig('gpg.ssh.allowedSignersFile', args.allowedSignersPath);
  // Without a configured keyring there is no GPG trust anchor, so point git's
  // GPG/X.509 helpers at a command that always fails.
  if (args.sshOnly) {
    setConfig('gpg.program', 'false');
    setConfig('gpg.x509.program', 'false');
  }
  if (idx !== baseIdx) env.GIT_CONFIG_COUNT = String(idx);
  // -- terminates options so even a future tag-validation regression can't
  // smuggle a flag past git verify-tag.
  const target = args.gitTarget ?? args.tag;
  const child = spawnFn('git', ['verify-tag', '--', target], {
    cwd: args.repoDir,
    env,
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  // Listen for both 'close' and 'error' so a missing/unexecutable git binary
  // surfaces as verification-failure rather than a hung promise.
  let stderr = '';
  child.stderr?.on('data', (b: Buffer) => { stderr += b.toString(); });
  const code: number | null = await new Promise((resolve) => {
    let settled = false;
    const settle = (c: number | null) => { if (settled) return; settled = true; resolve(c); };
    child.on('close', settle);
    child.on('error', (err: Error) => {
      logger.error(`verifyReleaseTag: git verify-tag spawn error: ${err.message}`);
      settle(1);
    });
  });
  if (code === 0) return {ok: true, reason: 'signature-verified'};
  logger.error(
    `verifyReleaseTag: git verify-tag ${target} exited ${code}${stderr ? `: ${brief(stderr)}` : ''}`,
  );
  return {ok: false, reason: 'signature-verification-failed'};
};

interface GitRunOpts {
  timeoutMs?: number;
}

/** Extra time after `timeout` before we settle ourselves, for stuck stdio pipes. */
const SETTLE_GRACE_MS = 5000;

/** Run git and capture stdout/stderr. Never throws; spawn errors report exit code 1. */
const runGitCapture = (
  repoDir: string,
  args: string[],
  opts: GitRunOpts = {},
): Promise<{code: number | null; stdout: string; stderr: string}> =>
  new Promise((resolve) => {
    let out = '';
    let err = '';
    let settled = false;
    const settle = (v: {code: number | null; stdout: string; stderr: string}) => {
      if (settled) return;
      settled = true;
      resolve(v);
    };
    const child = realSpawn('git', args, {
      cwd: repoDir,
      stdio: ['ignore', 'pipe', 'pipe'],
      // A local refs/replace object must not change what these commands see.
      env: {...process.env, GIT_NO_REPLACE_OBJECTS: '1'},
      ...(opts.timeoutMs ? {timeout: opts.timeoutMs, killSignal: 'SIGKILL'} : {}),
    });
    child.stdout?.on('data', (b: Buffer) => { out += b.toString(); });
    child.stderr?.on('data', (b: Buffer) => { err += b.toString(); });
    // 'close' waits for the stdio pipes, which a helper process (git-remote-https,
    // ssh) can hold open after the timeout SIGKILL. Settle on our own timer too.
    let safety: NodeJS.Timeout | undefined;
    if (opts.timeoutMs) {
      safety = setTimeout(() => {
        logger.error(`runGitCapture: git ${args.join(' ')} did not finish; giving up`);
        settle({code: null, stdout: out, stderr: `${err}\ngit timed out`});
      }, opts.timeoutMs + SETTLE_GRACE_MS);
      safety.unref?.();
    }
    const done = (v: {code: number | null; stdout: string; stderr: string}) => {
      if (safety) clearTimeout(safety);
      settle(v);
    };
    child.on('error', (e: Error) => {
      logger.error(`runGitCapture: git ${args.join(' ')} spawn error: ${brief(e.message)}`);
      done({code: 1, stdout: '', stderr: e.message});
    });
    child.on('close', (code) => done({code, stdout: out, stderr: err}));
  });

/** The `tag <name>` header line of a tag object, or null when absent. */
const tagNameHeader = (catFileOutput: string): string | null => {
  for (const line of catFileOutput.split('\n')) {
    if (line === '') break; // end of headers
    if (line.startsWith('tag ')) return line.slice('tag '.length);
  }
  return null;
};

/** Signature block headers git recognises in a tag object. */
const SIGNATURE_HEADERS = [
  '-----BEGIN PGP SIGNATURE-----',
  '-----BEGIN PGP MESSAGE-----',
  '-----BEGIN SIGNED MESSAGE-----',
  '-----BEGIN SSH SIGNATURE-----',
];

/**
 * The last signature header line of a tag object, or null when it has none.
 * git verifies the block started by the LAST such line, so a fake block inside
 * the message must not be mistaken for the real signature.
 */
const lastSignatureHeader = (catFileOutput: string): string | null => {
  let found: string | null = null;
  for (const line of catFileOutput.split('\n')) {
    for (const header of SIGNATURE_HEADERS) {
      if (line.startsWith(header)) found = header;
    }
  }
  return found;
};

const HEX_OID = /^[0-9a-f]{40}$|^[0-9a-f]{64}$/i;

export interface TargetTagArgs {
  tag: string;
  repoDir: string;
  requireSignature: boolean;
  trustedKeysPath: string | null;
  allowedSignersPath?: string | null;
}

export type PinResult =
  | {ok: true; commit: string}
  | {ok: false; reason: 'signature-verification-failed'};

/**
 * Fetch the target tag into a private namespace, verify it, and return the
 * commit it points at.
 *
 * The fetch uses force into `refs/etherpad-updater/tags/<tag>`, so a bad tag
 * fetched earlier (attacker-published, or re-tagged upstream later) can be
 * replaced instead of wedging every later update. All checks then run on the
 * resolved object id, and that same id is what the executor checks out — what
 * we verified and what we run are the same object.
 *
 * Without `trustedKeysPath` only SSH signatures are accepted: a GPG signature
 * from any key in the service user's default keyring must not count.
 */
export const fetchAndPinTargetTag = async (args: TargetTagArgs): Promise<PinResult> => {
  const pinnedRef = `refs/etherpad-updater/tags/${args.tag}`;
  // Set once the fetch has written pinnedRef, so failures can drop it again.
  let fetched = false;
  const fail = async (what: string): Promise<PinResult> => {
    logger.error(`fetchAndPinTargetTag: ${what} (${args.tag})`);
    // Don't keep a rejected object referenced by our private namespace.
    if (fetched) {
      await runGitCapture(args.repoDir, ['update-ref', '-d', pinnedRef], {timeoutMs: 30000});
    }
    return {ok: false, reason: 'signature-verification-failed'};
  };
  // Only ever called when a signature is required; refuse rather than pass.
  if (!args.requireSignature) return await fail('called without updates.requireSignature');
  if (!isValidTag(args.tag)) return await fail('refused unsafe tag');

  // Timeout so a stalled network can't hold the update lock forever.
  const fetchRes = await runGitCapture(args.repoDir, [
    'fetch', '--no-tags', 'origin', `+${refsTagsForm(args.tag)}:${pinnedRef}`,
  ], {timeoutMs: 120000});
  if (fetchRes.code !== 0) {
    return await fail(`could not fetch ${args.tag} from origin (exit ${fetchRes.code}): ${brief(fetchRes.stderr)}`);
  }
  fetched = true;

  const oid = await runGitCapture(args.repoDir, ['rev-parse', '--verify', pinnedRef], {timeoutMs: 30000});
  const oidValue = oid.stdout.trim();
  if (oid.code !== 0 || !HEX_OID.test(oidValue)) {
    return await fail(`could not resolve ${pinnedRef} to an object id: ${brief(oid.stderr)}`);
  }

  const type = await runGitCapture(args.repoDir, ['cat-file', '-t', oidValue], {timeoutMs: 30000});
  if (type.code !== 0 || type.stdout.trim() !== 'tag') {
    return await fail(`${pinnedRef} is not an annotated tag${brief(type.stderr) ? `: ${brief(type.stderr)}` : ''}`);
  }

  const obj = await runGitCapture(args.repoDir, ['cat-file', 'tag', oidValue], {timeoutMs: 30000});
  if (obj.code !== 0) {
    return await fail(`could not read tag object (exit ${obj.code}): ${brief(obj.stderr)}`);
  }
  const name = tagNameHeader(obj.stdout);
  if (name === null || name !== args.tag) {
    return await fail(`tag name header ${JSON.stringify(name)} does not match ${JSON.stringify(args.tag)}`);
  }
  // No configured keyring means no GPG trust anchor: accept SSH signatures only.
  const sshOnly = !args.trustedKeysPath;
  if (sshOnly) {
    const header = lastSignatureHeader(obj.stdout);
    if (header !== '-----BEGIN SSH SIGNATURE-----') {
      return await fail(
        `tag carries ${JSON.stringify(header ?? 'no')} signature, expected an SSH signature ` +
        '(updates.trustedKeysPath is not set)',
      );
    }
    if (!obj.stdout.replace(/\n$/, '').endsWith('-----END SSH SIGNATURE-----')) {
      return await fail('tag object does not end with an SSH signature block');
    }
  }

  const sig = await verifyReleaseTag({
    tag: args.tag,
    repoDir: args.repoDir,
    requireSignature: true,
    trustedKeysPath: args.trustedKeysPath,
    allowedSignersPath: args.allowedSignersPath,
    gitTarget: oidValue,
    sshOnly,
  });
  if (!sig.ok) return await fail('signature check failed');

  const commit = await runGitCapture(
    args.repoDir, ['rev-parse', '--verify', `${oidValue}^{commit}`], {timeoutMs: 30000});
  const commitValue = commit.stdout.trim();
  if (commit.code !== 0 || !HEX_OID.test(commitValue)) {
    return await fail(`could not resolve ${oidValue} to a commit: ${brief(commit.stderr)}`);
  }
  return {ok: true, commit: commitValue};
};

/** Production preflight helper: fetch + pin + verify, as a plain VerifyResult. */
export const verifyPinnedTargetTag = async (args: TargetTagArgs): Promise<VerifyResult> => {
  if (!args.requireSignature) return {ok: true, reason: 'signature-not-required'};
  const r = await fetchAndPinTargetTag(args);
  return r.ok
    ? {ok: true, reason: 'signature-verified'}
    : {ok: false, reason: 'signature-verification-failed'};
};
