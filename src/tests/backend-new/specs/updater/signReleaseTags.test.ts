import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {afterAll, beforeAll, describe, expect, it} from 'vitest';

// Real git and ssh-keygen are slow on Windows CI.
const SLOW_MS = 60000;

const SCRIPT = path.resolve(__dirname, '../../../../../bin/sign-release-tags.sh');

const hasBin = (bin: string): boolean => {
  try {
    return !spawnSync(bin, ['--help'], {stdio: 'ignore'}).error;
  } catch {
    return false;
  }
};

const gitVersionAtLeast = (major: number, minor: number): boolean => {
  const out = spawnSync('git', ['--version'], {encoding: 'utf8'}).stdout ?? '';
  const m = /(\d+)\.(\d+)/.exec(out);
  if (!m) return false;
  return Number(m[1]) > major || (Number(m[1]) === major && Number(m[2]) >= minor);
};

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'etherpad-sign-script-'));

/**
 * Remove a temp directory. Windows leaves read-only git objects and short-lived
 * handles behind, so retry; a leftover temp dir must never fail the suite.
 */
const rmTemp = (dir: string): void => {
  try {
    fs.rmSync(dir, {recursive: true, force: true, maxRetries: 10, retryDelay: 100});
  } catch {
    // Ignored on purpose.
  }
};
const CAN_RUN = process.platform !== 'win32' && hasBin('bash') && hasBin('ssh-keygen') &&
  gitVersionAtLeast(2, 34) && fs.existsSync(SCRIPT);

const keyPath = (name: string): string => path.join(tmpRoot, name);
const keyA = keyPath('key-a');
const keyB = keyPath('key-b');
const keyC = keyPath('key-c');

const ALLOWED_SIGNERS = 'src/node/updater/allowed_signers';

const git = (args: string[], cwd: string): string => {
  const r = spawnSync('git', args, {cwd, encoding: 'utf8'});
  if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr}`);
  return r.stdout;
};

const signerLine = (principal: string, pubPath: string): string => {
  const parts = fs.readFileSync(pubPath, 'utf8').trim().split(/\s+/);
  return `${principal} namespaces="git" ${parts[0]} ${parts[1]}`;
};

/**
 * Build a repo shaped like bin/release.ts leaves behind: an older release
 * commit tagged v1.0.0, then a release commit carrying unsigned annotated tags
 * 1.1.0 and v1.1.0. `oldLines` / `newLines` are the raw allowed_signers lines
 * at that point in history (null = file absent).
 */
const buildRepo = (name: string, oldLines: string[] | null, newLines: string[] | null,
  opts: {previousTag?: boolean} = {}): string => {
  const dir = path.join(tmpRoot, name);
  fs.mkdirSync(dir, {recursive: true});
  git(['init', '-b', 'main'], dir);
  git(['config', 'user.name', 'Etherpad Test'], dir);
  git(['config', 'user.email', 'test@example.org'], dir);

  const writeSigners = (lines: string[] | null) => {
    if (!lines) return;
    fs.mkdirSync(path.join(dir, 'src', 'node', 'updater'), {recursive: true});
    fs.writeFileSync(path.join(dir, ALLOWED_SIGNERS), `${lines.join('\n')}\n`);
  };

  writeSigners(oldLines);
  fs.writeFileSync(path.join(dir, 'a.txt'), 'a\n');
  git(['add', '.'], dir);
  git(['commit', '-m', 'old release'], dir);
  if (opts.previousTag !== false) git(['tag', '-a', 'v1.0.0', '-m', 'v1.0.0'], dir);

  writeSigners(newLines);
  fs.writeFileSync(path.join(dir, 'b.txt'), 'b\n');
  git(['add', '.'], dir);
  git(['commit', '-m', 'bump version'], dir);
  // Exactly what bin/release.ts creates before signing: plain annotated tags.
  git(['tag', '-a', '1.1.0', '-m', '1.1.0'], dir);
  git(['tag', '-a', 'v1.1.0', '-m', 'v1.1.0'], dir);
  return dir;
};

const keyFile = (pubPath: string): string[] => [signerLine('release@etherpad.org', pubPath)];

const runScript = (dir: string, privateKey: string,
env: Record<string, string> = {}): {status: number | null; output: string} => {
  const r = spawnSync('bash', [SCRIPT, '1.1.0', privateKey],
    {cwd: dir, encoding: 'utf8', env: {...process.env, ...env}});
  return {status: r.status, output: `${r.stdout}${r.stderr}`};
};

const savedEnv: NodeJS.ProcessEnv = {};

describe.skipIf(!CAN_RUN)('bin/sign-release-tags.sh', {timeout: SLOW_MS}, () => {
  beforeAll(() => {
    for (const k of ['GIT_CONFIG_GLOBAL', 'GIT_CONFIG_SYSTEM', 'GIT_CONFIG_NOSYSTEM', 'HOME']) {
      savedEnv[k] = process.env[k];
    }
    process.env.GIT_CONFIG_GLOBAL = path.join(tmpRoot, 'empty-gitconfig');
    fs.writeFileSync(process.env.GIT_CONFIG_GLOBAL, '');
    process.env.GIT_CONFIG_NOSYSTEM = '1';
    delete process.env.GIT_CONFIG_SYSTEM;
    process.env.HOME = tmpRoot;

    for (const k of [keyA, keyB, keyC]) {
      const r = spawnSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', k]);
      if (r.status !== 0) throw new Error(`ssh-keygen failed for ${k}: ${r.stderr}`);
    }
  }, SLOW_MS);

  afterAll(() => {
    for (const k of Object.keys(savedEnv)) {
      if (savedEnv[k] === undefined) delete process.env[k];
      else process.env[k] = savedEnv[k];
    }
    rmTemp(tmpRoot);
  }, SLOW_MS);

  it('signs both tags when the released and previous releases trust the key', () => {
    const dir = buildRepo('ok', keyFile(`${keyA}.pub`), keyFile(`${keyA}.pub`));
    const r = runScript(dir, keyA);
    expect(r.output).toContain('signed and verified');
    expect(r.status).toBe(0);
    // Both tags now carry an SSH signature the shipped file accepts.
    const signers = path.join(dir, ALLOWED_SIGNERS);
    for (const tag of ['1.1.0', 'v1.1.0']) {
      const v = spawnSync('git', ['-c', `gpg.ssh.allowedSignersFile=${signers}`,
        'verify-tag', '--', `refs/tags/${tag}`], {cwd: dir, encoding: 'utf8'});
      expect(v.status).toBe(0);
      expect(git(['cat-file', '-t', `refs/tags/${tag}`], dir).trim()).toBe('tag');
    }
  });

  it('fails when the previous release does not trust the key', () => {
    const dir = buildRepo('rotated', keyFile(`${keyA}.pub`), keyFile(`${keyB}.pub`));
    // Past the key-change gate, so the signature check is what fails here.
    const r = runScript(dir, keyB, {ALLOW_SIGNERS_CHANGE: 'true'});
    expect(r.status).not.toBe(0);
    expect(r.output).toMatch(/previous release/i);
  });

  it('fails when no listed release trusts the key', () => {
    const dir = buildRepo('unknown', keyFile(`${keyA}.pub`), [...keyFile(`${keyA}.pub`), ...keyFile(`${keyB}.pub`)]);
    const r = runScript(dir, keyC, {ALLOW_SIGNERS_CHANGE: 'true'});
    expect(r.status).not.toBe(0);
    expect(r.output).toMatch(/does not verify/i);
  });

  it('skips the previous-release check for the bootstrap release', () => {
    const dir = buildRepo('bootstrap', null, keyFile(`${keyA}.pub`));
    // Adding the first keys is a change, so it needs the explicit override.
    const blocked = runScript(dir, keyA);
    expect(blocked.status).not.toBe(0);
    expect(blocked.output).toMatch(/ALLOW_SIGNERS_CHANGE/);
    const r = runScript(dir, keyA, {ALLOW_SIGNERS_CHANGE: 'true'});
    expect(r.status).toBe(0);
    expect(r.output).toMatch(/skipping the previous-release check/i);
  });

  it('refuses a changed allowed_signers without the override', () => {
    const dir = buildRepo('changed', keyFile(`${keyA}.pub`), keyFile(`${keyB}.pub`));
    const r = runScript(dir, keyB);
    expect(r.status).not.toBe(0);
    expect(r.output).toMatch(/key lines changed/);
  });

  it('allows an added key with ALLOW_SIGNERS_CHANGE=true', () => {
    // Rotation step one: the new key is added, the old one still signs.
    const dir = buildRepo('allowed-change', keyFile(`${keyA}.pub`),
      [...keyFile(`${keyA}.pub`), ...keyFile(`${keyB}.pub`)]);
    const blocked = runScript(dir, keyA);
    expect(blocked.status).not.toBe(0);
    const r = runScript(dir, keyA, {ALLOW_SIGNERS_CHANGE: 'true'});
    expect(r.status).toBe(0);
    expect(r.output).toMatch(/signed and verified/);
  });

  it('ignores comment-only changes to allowed_signers', () => {
    const dir = buildRepo('comments',
      ['# trusted keys', ...keyFile(`${keyA}.pub`)],
      ['# trusted keys', '# rotated once', ...keyFile(`${keyA}.pub`)]);
    const r = runScript(dir, keyA);
    expect(r.status).toBe(0);
    expect(r.output).toMatch(/signed and verified/);
  });

  it('refuses to sign when no previous release is found', () => {
    // The commit graph comes from another job's bundle, so a missing previous
    // release must fail closed rather than skip both checks.
    const dir = buildRepo('noprev', null, keyFile(`${keyA}.pub`), {previousTag: false});
    const blocked = runScript(dir, keyA);
    expect(blocked.status).not.toBe(0);
    expect(blocked.output).toMatch(/no previous release found/);
    const r = runScript(dir, keyA, {ALLOW_SIGNERS_CHANGE: 'true'});
    expect(r.status).toBe(0);
    expect(r.output).toMatch(/signed and verified/);
  });

  it('refuses to run without arguments', () => {
    const r = spawnSync('bash', [SCRIPT], {encoding: 'utf8'});
    expect(r.status).not.toBe(0);
    expect(`${r.stdout}${r.stderr}`).toMatch(/usage:/);
  });
});
