import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {afterAll, beforeAll, describe, expect, it, vi} from 'vitest';
import {
  defaultAllowedSignersPath, fetchAndVerifyTargetTag, verifyReleaseTag, verifyTargetTag,
} from '../../../../node/updater/trustedKeys';
import {executeUpdate, SpawnFn} from '../../../../node/updater/UpdateExecutor';
import {EMPTY_STATE, UpdateState} from '../../../../node/updater/types';

/** True when `bin` can be executed (spawnSync reports ENOENT via .error). */
const hasBin = (bin: string): boolean => {
  try {
    return !spawnSync(bin, ['--help'], {stdio: 'ignore'}).error;
  } catch {
    return false;
  }
};

const gitVersionAtLeast = (major: number, minor: number): boolean => {
  try {
    const out = spawnSync('git', ['--version'], {encoding: 'utf8'}).stdout ?? '';
    const m = /(\d+)\.(\d+)/.exec(out);
    if (!m) return false;
    const maj = Number(m[1]);
    const min = Number(m[2]);
    return maj > major || (maj === major && min >= minor);
  } catch {
    return false;
  }
};

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'etherpad-signed-tags-'));

// SSH tag signing needs git >= 2.34 and a working ssh-keygen.
const keygenWorks = (): boolean => {
  const probe = path.join(tmpRoot, 'probe');
  const r = spawnSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', probe]);
  return !r.error && r.status === 0 && fs.existsSync(`${probe}.pub`);
};
const CAN_SIGN = hasBin('ssh-keygen') && gitVersionAtLeast(2, 34) && keygenWorks();
const repoDir = path.join(tmpRoot, 'repo');
const trustedKey = path.join(tmpRoot, 'trusted');
const untrustedKey = path.join(tmpRoot, 'untrusted');
const allowedSigners = path.join(tmpRoot, 'allowed_signers');
const allowedSignersBoth = path.join(tmpRoot, 'allowed_signers_both');
const allowedSignersEmpty = path.join(tmpRoot, 'allowed_signers_empty');

const git = (args: string[], cwd: string = repoDir): string => {
  const r = spawnSync('git', args, {cwd, encoding: 'utf8'});
  if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr}`);
  return r.stdout;
};

/** First two fields of a public key file: "<keytype> <base64key>". */
const pubKeyFields = (pubPath: string): string => {
  const parts = fs.readFileSync(pubPath, 'utf8').trim().split(/\s+/);
  return `${parts[0]} ${parts[1]}`;
};

const signerLine = (principal: string, pubPath: string): string =>
  `${principal} namespaces="git" ${pubKeyFields(pubPath)}`;

const makeSignedTag = (name: string, keyPath: string, commit?: string): void => {
  git([
    '-c', 'gpg.format=ssh', '-c', `user.signingkey=${keyPath}`,
    'tag', '-s', name, '-m', `release ${name}`, ...(commit ? [commit] : []),
  ]);
};

const savedEnv: NodeJS.ProcessEnv = {};

describe.skipIf(!CAN_SIGN)('signed release tags', () => {
  beforeAll(() => {
    // Keep git away from the developer's own config while testing.
    for (const k of ['GIT_CONFIG_GLOBAL', 'GIT_CONFIG_SYSTEM', 'GIT_CONFIG_NOSYSTEM', 'HOME']) {
      savedEnv[k] = process.env[k];
    }
    process.env.GIT_CONFIG_GLOBAL = path.join(tmpRoot, 'empty-gitconfig');
    fs.writeFileSync(process.env.GIT_CONFIG_GLOBAL, '');
    process.env.GIT_CONFIG_NOSYSTEM = '1';
    delete process.env.GIT_CONFIG_SYSTEM;
    process.env.HOME = tmpRoot;

    spawnSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', trustedKey]);
    spawnSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', untrustedKey]);
    fs.writeFileSync(allowedSigners,
      `# trusted release key\n${signerLine('release@etherpad.org', `${trustedKey}.pub`)}\n`);
    fs.writeFileSync(allowedSignersBoth,
      `# rotation\n${signerLine('old@etherpad.org', `${trustedKey}.pub`)}\n` +
      `${signerLine('new@etherpad.org', `${untrustedKey}.pub`)}\n`);
    fs.writeFileSync(allowedSignersEmpty, '# no keys here\n');

    fs.mkdirSync(repoDir);
    git(['init', '-b', 'main'], repoDir);
    git(['config', 'user.name', 'Etherpad Test'], repoDir);
    git(['config', 'user.email', 'test@example.org'], repoDir);
    fs.writeFileSync(path.join(repoDir, 'a.txt'), 'a\n');
    git(['add', 'a.txt'], repoDir);
    git(['commit', '-m', 'first'], repoDir);
    fs.writeFileSync(path.join(repoDir, 'b.txt'), 'b\n');
    git(['add', 'b.txt'], repoDir);
    git(['commit', '-m', 'second'], repoDir);

    makeSignedTag('v1.0.0', trustedKey);
    makeSignedTag('v1.0.1', untrustedKey);
    makeSignedTag('v2.0.0', untrustedKey);
    git(['tag', '-a', 'v3.0.0', '-m', 'unsigned annotated']);
    git(['tag', 'v4.0.0']); // lightweight
  });

  afterAll(() => {
    for (const k of Object.keys(savedEnv)) {
      if (savedEnv[k] === undefined) delete process.env[k];
      else process.env[k] = savedEnv[k];
    }
    fs.rmSync(tmpRoot, {recursive: true, force: true});
  });

  const verify = (tag: string, overrides: Record<string, unknown> = {}) => verifyTargetTag({
    tag,
    repoDir,
    requireSignature: true,
    trustedKeysPath: null,
    allowedSignersPath: allowedSigners,
    ...overrides,
  });

  it('accepts a tag signed by a trusted key', async () => {
    expect(await verify('v1.0.0')).toEqual({ok: true, reason: 'signature-verified'});
  });

  it('rejects a tag signed by an unknown key', async () => {
    expect(await verify('v1.0.1')).toEqual({ok: false, reason: 'signature-verification-failed'});
  });

  it('rejects a signed tag whose content was tampered with', async () => {
    const obj = git(['cat-file', 'tag', 'refs/tags/v1.0.0']);
    const tampered = obj
      .replace(/^tag v1\.0\.0$/m, 'tag v1.0.2')
      .replace(/^release v1\.0\.0$/m, 'release v1.0.2 evil');
    const r = spawnSync('git', ['hash-object', '-t', 'tag', '-w', '--stdin'],
      {cwd: repoDir, encoding: 'utf8', input: tampered});
    expect(r.status).toBe(0);
    const id = String(r.stdout).trim();
    expect(tampered).not.toBe(obj);
    git(['update-ref', 'refs/tags/v1.0.2', id]);
    expect(await verify('v1.0.2')).toEqual({ok: false, reason: 'signature-verification-failed'});
  });

  it('rejects an unsigned annotated tag', async () => {
    expect(await verify('v3.0.0')).toEqual({ok: false, reason: 'signature-verification-failed'});
  });

  it('rejects a lightweight tag', async () => {
    expect(await verify('v4.0.0')).toEqual({ok: false, reason: 'signature-verification-failed'});
  });

  it('rejects a replayed tag object published under a new name', async () => {
    const id = git(['rev-parse', 'refs/tags/v1.0.0']).trim();
    git(['update-ref', 'refs/tags/v9.9.9', id]);
    expect(await verify('v9.9.9')).toEqual({ok: false, reason: 'signature-verification-failed'});
  });

  it('rejects a trusted-key tag when the allowed signers file holds no keys', async () => {
    expect(await verify('v1.0.0', {allowedSignersPath: allowedSignersEmpty}))
      .toEqual({ok: false, reason: 'signature-verification-failed'});
  });

  it('accepts a tag signed by the second key when both are listed (rotation)', async () => {
    expect(await verify('v2.0.0', {allowedSignersPath: allowedSignersBoth}))
      .toEqual({ok: true, reason: 'signature-verified'});
  });

  it('skips verification entirely when requireSignature is false', async () => {
    expect(await verify('v4.0.0', {requireSignature: false}))
      .toEqual({ok: true, reason: 'signature-not-required'});
  });

  it('refuses an unsafe tag name', async () => {
    expect(await verify('-v1')).toEqual({ok: false, reason: 'signature-verification-failed'});
  });

  it('fetches the target tag without force before verifying', async () => {
    // A local remote so the fetch is offline; the tag exists there only.
    const remoteDir = path.join(tmpRoot, 'remote.git');
    git(['init', '--bare', remoteDir], tmpRoot);
    git(['remote', 'add', 'origin', remoteDir]);
    git(['push', 'origin', 'refs/tags/v1.0.0']);
    git(['update-ref', '-d', 'refs/tags/v1.0.0']);
    expect(fs.existsSync(path.join(repoDir, '.git', 'refs', 'tags', 'v1.0.0'))).toBe(false);
    expect(await fetchAndVerifyTargetTag({
      tag: 'v1.0.0',
      repoDir,
      requireSignature: true,
      trustedKeysPath: null,
      allowedSignersPath: allowedSigners,
    })).toEqual({ok: true, reason: 'signature-verified'});
    // An unsigned tag that is not on the remote fails the fetch step.
    expect(await fetchAndVerifyTargetTag({
      tag: 'v3.0.0',
      repoDir,
      requireSignature: true,
      trustedKeysPath: null,
      allowedSignersPath: allowedSigners,
    })).toEqual({ok: false, reason: 'signature-verification-failed'});
  });

  it('the shipped allowed_signers file contains only comments', () => {
    const shipped = path.resolve(__dirname, '../../../../node/updater/allowed_signers');
    const lines = fs.readFileSync(shipped, 'utf8').split('\n').filter((l) => l.trim() !== '');
    expect(lines.length).toBeGreaterThan(0);
    expect(lines.every((l) => l.startsWith('#'))).toBe(true);
  });

  it('defaultAllowedSignersPath points inside the install', () => {
    expect(defaultAllowedSignersPath('/srv/etherpad'))
      .toBe(path.join('/srv/etherpad', 'src', 'node', 'updater', 'allowed_signers'));
  });
});

describe('verifyReleaseTag allowed signers plumbing', () => {
  const fakeChild = (exitCode: number) => ({
    on: (e: string, cb: any) => { if (e === 'close') setImmediate(() => cb(exitCode)); },
  });

  it('passes the allowed signers file through GIT_CONFIG_* and keeps the git args', async () => {
    const calls: any[] = [];
    const spawnFn = vi.fn((cmd: string, args: string[], opts: any) => {
      calls.push({cmd, args, env: opts.env});
      return fakeChild(0);
    });
    const r = await verifyReleaseTag({
      tag: 'v2.7.3',
      repoDir: '/tmp/x',
      requireSignature: true,
      trustedKeysPath: null,
      allowedSignersPath: '/srv/etherpad/src/node/updater/allowed_signers',
      spawnFn: spawnFn as any,
    });
    expect(r).toEqual({ok: true, reason: 'signature-verified'});
    expect(calls[0].args).toEqual(['verify-tag', '--', 'v2.7.3']);
    expect(calls[0].env.GIT_CONFIG_COUNT).toBe('1');
    expect(calls[0].env.GIT_CONFIG_KEY_0).toBe('gpg.ssh.allowedSignersFile');
    expect(calls[0].env.GIT_CONFIG_VALUE_0)
      .toBe('/srv/etherpad/src/node/updater/allowed_signers');
  });

  it('does not set GIT_CONFIG_* when no allowed signers path is given', async () => {
    const calls: any[] = [];
    const spawnFn = vi.fn((cmd: string, args: string[], opts: any) => {
      calls.push({cmd, args, env: opts.env});
      return fakeChild(0);
    });
    await verifyReleaseTag({
      tag: 'v2.7.3',
      repoDir: '/tmp/x',
      requireSignature: true,
      trustedKeysPath: null,
      spawnFn: spawnFn as any,
    });
    expect(calls[0].env.GIT_CONFIG_COUNT).toBeUndefined();
    expect(calls[0].env.GIT_CONFIG_KEY_0).toBeUndefined();
    expect(calls[0].env.GIT_CONFIG_VALUE_0).toBeUndefined();
  });
});

describe('executeUpdate with a failing signature check', () => {
  const spawned: string[] = [];
  const spawnFn = ((cmd: string, args: string[]) => {
    spawned.push(`${cmd} ${args.join(' ')}`);
    return {
      stdout: {on: () => {}},
      stderr: {on: () => {}},
      on: (e: string, cb: any) => { if (e === 'close') setImmediate(() => cb(0)); },
    };
  }) as unknown as SpawnFn;

  const deps = (): any => ({
    repoDir: '/srv/etherpad',
    backupDir: '/srv/etherpad/var/update-backup',
    spawnFn,
    readSha: async () => 'abc123',
    copyFile: async () => {},
    saveState: async (_s: UpdateState) => {},
    initialState: structuredClone(EMPTY_STATE),
    targetTag: 'v2.7.3',
    now: () => new Date('2026-05-08T10:00:00Z'),
    exit: () => {},
    verifyTag: async () => ({ok: false as const, reason: 'signature-verification-failed' as const}),
  });

  it('stops before checkout when the tag signature does not verify', async () => {
    spawned.length = 0;
    const r = await executeUpdate(deps());
    expect(r).toEqual({outcome: 'failed-checkout', reason: 'tag signature verification failed'});
    expect(spawned).toEqual(['git fetch --tags origin']);
  });
});
