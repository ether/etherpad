import path from 'node:path';
import {spawn as realSpawn, SpawnOptions} from 'node:child_process';
import log4js from 'log4js';
import {isValidTag, refsTagsForm} from './refSafety';

const logger = log4js.getLogger('updater');

export type SpawnFn = (cmd: string, args: string[], opts: SpawnOptions) => {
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
  const env: NodeJS.ProcessEnv = {...process.env};
  if (args.trustedKeysPath) env.GNUPGHOME = args.trustedKeysPath;
  // Pass the allowed-signers file through GIT_CONFIG_* rather than extra
  // command-line arguments, so the git args stay exactly ['verify-tag','--',tag].
  if (args.allowedSignersPath) {
    env.GIT_CONFIG_COUNT = '1';
    env.GIT_CONFIG_KEY_0 = 'gpg.ssh.allowedSignersFile';
    env.GIT_CONFIG_VALUE_0 = args.allowedSignersPath;
  } else {
    // Don't inherit a caller's config-count with our missing entry.
    delete env.GIT_CONFIG_COUNT;
    delete env.GIT_CONFIG_KEY_0;
    delete env.GIT_CONFIG_VALUE_0;
  }
  // -- terminates options so even a future tag-validation regression can't
  // smuggle a flag past git verify-tag.
  const child = spawnFn('git', ['verify-tag', '--', args.tag], {
    cwd: args.repoDir,
    env,
    stdio: 'ignore',
  });
  // Listen for both 'close' and 'error' so a missing/unexecutable git binary
  // surfaces as verification-failure rather than a hung promise.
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
  logger.error(`verifyReleaseTag: git verify-tag ${args.tag} exited ${code}`);
  return {ok: false, reason: 'signature-verification-failed'};
};

/** Run git and capture stdout. Never throws; spawn errors report exit code 1. */
const runGitCapture = (repoDir: string, args: string[]): Promise<{code: number | null; stdout: string}> =>
  new Promise((resolve) => {
    let out = '';
    let settled = false;
    const settle = (v: {code: number | null; stdout: string}) => {
      if (settled) return;
      settled = true;
      resolve(v);
    };
    const child = realSpawn('git', args, {cwd: repoDir, stdio: ['ignore', 'pipe', 'ignore']});
    child.stdout?.on('data', (b: Buffer) => { out += b.toString(); });
    child.on('error', (err: Error) => {
      logger.error(`runGitCapture: git ${args.join(' ')} spawn error: ${err.message}`);
      settle({code: 1, stdout: ''});
    });
    child.on('close', (code) => settle({code, stdout: out}));
  });

/** The `tag <name>` header line of a tag object, or null when absent. */
const tagNameHeader = (catFileOutput: string): string | null => {
  for (const line of catFileOutput.split('\n')) {
    if (line === '') break; // end of headers
    if (line.startsWith('tag ')) return line.slice('tag '.length);
  }
  return null;
};

export interface TargetTagArgs {
  tag: string;
  repoDir: string;
  requireSignature: boolean;
  trustedKeysPath: string | null;
  allowedSignersPath?: string | null;
}

/**
 * Verify the tag we are about to check out: it must exist locally, be an
 * annotated tag whose own name matches the ref name, and carry a valid
 * signature. The name check stops an attacker who controls the repository
 * from publishing an old, validly signed tag object under a new tag name.
 *
 * Never throws — every failure is `{ok: false, reason: 'signature-verification-failed'}`.
 */
export const verifyTargetTag = async (args: TargetTagArgs): Promise<VerifyResult> => {
  if (!args.requireSignature) return {ok: true, reason: 'signature-not-required'};
  const fail = (what: string): VerifyResult => {
    logger.error(`verifyTargetTag: ${what} (${args.tag})`);
    return {ok: false, reason: 'signature-verification-failed'};
  };
  if (!isValidTag(args.tag)) return fail('refused unsafe tag');
  const ref = refsTagsForm(args.tag);

  const type = await runGitCapture(args.repoDir, ['cat-file', '-t', ref]);
  if (type.code !== 0) return fail(`no such tag object (git cat-file -t exited ${type.code})`);
  if (type.stdout.trim() !== 'tag') return fail(`${ref} is not an annotated tag`);

  const obj = await runGitCapture(args.repoDir, ['cat-file', 'tag', ref]);
  if (obj.code !== 0) return fail(`could not read tag object (git cat-file tag exited ${obj.code})`);
  const name = tagNameHeader(obj.stdout);
  if (name === null || name !== args.tag) {
    return fail(`tag name header ${JSON.stringify(name)} does not match ${JSON.stringify(args.tag)}`);
  }

  return verifyReleaseTag({
    tag: args.tag,
    repoDir: args.repoDir,
    requireSignature: true,
    trustedKeysPath: args.trustedKeysPath,
    allowedSignersPath: args.allowedSignersPath,
  });
};

/**
 * Fetch only the target tag, without force: no leading '+' means an existing
 * local tag with different content is never overwritten, and a failed fetch
 * simply fails verification. Used before verifying a tag that may not be local
 * yet.
 */
export const fetchTargetTag = async (repoDir: string, tag: string): Promise<boolean> => {
  if (!isValidTag(tag)) return false;
  const r = await runGitCapture(repoDir, [
    'fetch', '--no-tags', 'origin', `${refsTagsForm(tag)}:${refsTagsForm(tag)}`,
  ]);
  return r.code === 0;
};

/** Fetch the target tag (when a signature is required), then verify it. */
export const fetchAndVerifyTargetTag = async (args: TargetTagArgs): Promise<VerifyResult> => {
  if (!args.requireSignature) return verifyTargetTag(args);
  if (!await fetchTargetTag(args.repoDir, args.tag)) {
    logger.error(`fetchAndVerifyTargetTag: could not fetch ${args.tag} from origin`);
    return {ok: false, reason: 'signature-verification-failed'};
  }
  return verifyTargetTag(args);
};
