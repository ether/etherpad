import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {afterAll, beforeAll, describe, expect, it, vi} from 'vitest';
import {
  defaultAllowedSignersPath, fetchAndPinTargetTag, verifyPinnedTargetTag, verifyReleaseTag,
} from '../../../../node/updater/trustedKeys';
import {executeUpdate, SpawnFn} from '../../../../node/updater/UpdateExecutor';
import {EMPTY_STATE, UpdateState} from '../../../../node/updater/types';

// Real git and ssh-keygen are slow on Windows CI.
const SLOW_MS = 60000;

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

// SSH tag signing needs git >= 2.34 and a working ssh-keygen.
const keygenWorks = (): boolean => {
  const probe = path.join(tmpRoot, 'probe');
  const r = spawnSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', probe]);
  return !r.error && r.status === 0 && fs.existsSync(`${probe}.pub`);
};
const CAN_SIGN = hasBin('ssh-keygen') && gitVersionAtLeast(2, 34) && keygenWorks();

/**
 * True when a throwaway GPG key can be generated and used in a temp GNUPGHOME.
 * Git for Windows' gpg does not cope with the Windows temp path, so the GPG
 * case is skipped there rather than failing the suite.
 */
const gpgKeygenWorks = (): boolean => {
  if (process.platform === 'win32' || !hasBin('gpg')) return false;
  const home = path.join(tmpRoot, 'gpg-probe');
  fs.mkdirSync(home, {mode: 0o700});
  try {
    const r = spawnSync('gpg', ['--batch', '--pinentry-mode', 'loopback', '--passphrase', '',
      '--quick-gen-key', 'Probe <p@example.org>', 'ed25519', 'sign', 'never'],
    {env: {...process.env, GNUPGHOME: home}, encoding: 'utf8'});
    return !r.error && r.status === 0;
  } finally {
    rmTemp(home);
  }
};
const CAN_GPG = gpgKeygenWorks();
const repoDir = path.join(tmpRoot, 'repo');
const remoteDir = path.join(tmpRoot, 'remote.git');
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

describe.skipIf(!CAN_SIGN)('signed release tags', {timeout: SLOW_MS}, () => {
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

    // A local bare remote, so every verification really fetches from origin.
    git(['init', '--bare', remoteDir], tmpRoot);
    git(['remote', 'add', 'origin', remoteDir], repoDir);

    makeSignedTag('v1.0.0', trustedKey);
    makeSignedTag('v1.0.1', untrustedKey);
    makeSignedTag('v2.0.0', untrustedKey);
    git(['tag', '-a', 'v3.0.0', '-m', 'unsigned annotated']);
    git(['tag', 'v4.0.0']); // lightweight
  }, SLOW_MS);

  afterAll(() => {
    for (const k of Object.keys(savedEnv)) {
      if (savedEnv[k] === undefined) delete process.env[k];
      else process.env[k] = savedEnv[k];
    }
    rmTemp(tmpRoot);
  }, SLOW_MS);

  /**
   * Publish `tag` to origin, drop the local copy and verify it through
   * fetchAndPinTargetTag — the same path production takes. The local tag is
   * restored afterwards so other tests can inspect it.
   */
  const verify = async (tag: string, overrides: Record<string, unknown> = {}) => {
    git(['push', '--force', 'origin', `refs/tags/${tag}`], repoDir);
    const oid = git(['rev-parse', `refs/tags/${tag}`], repoDir).trim();
    git(['update-ref', '-d', `refs/tags/${tag}`], repoDir);
    try {
      return await fetchAndPinTargetTag({
        tag,
        repoDir,
        requireSignature: true,
        trustedKeysPath: null,
        allowedSignersPath: allowedSigners,
        ...overrides,
      });
    } finally {
      git(['update-ref', `refs/tags/${tag}`, oid], repoDir);
    }
  };

  it('accepts a tag signed by a trusted key', async () => {
    const r = await verify('v1.0.0');
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.commit).toMatch(/^[0-9a-f]{40}$|^[0-9a-f]{64}$/);
  });

  it('rejects a tag signed by an unknown key', async () => {
    expect(await verify('v1.0.1')).toEqual({ok: false, reason: 'signature-verification-failed'});
  });

  it('rejects a signed tag whose content was tampered with', async () => {
    const objOid = git(['rev-parse', 'refs/tags/v1.0.0'], repoDir).trim();
    const obj = git(['cat-file', 'tag', objOid], repoDir);
    const tampered = obj
      .replace(/^tag v1\.0\.0$/m, 'tag v1.0.2')
      .replace(/^release v1\.0\.0$/m, 'release v1.0.2 evil');
    const r = spawnSync('git', ['hash-object', '-t', 'tag', '-w', '--stdin'],
      {cwd: repoDir, encoding: 'utf8', input: tampered});
    expect(r.status).toBe(0);
    const id = String(r.stdout).trim();
    expect(tampered).not.toBe(obj);
    git(['update-ref', 'refs/tags/v1.0.2', id], repoDir);
    expect(await verify('v1.0.2')).toEqual({ok: false, reason: 'signature-verification-failed'});
  });

  it('rejects an unsigned annotated tag', async () => {
    expect(await verify('v3.0.0')).toEqual({ok: false, reason: 'signature-verification-failed'});
  });

  it('rejects a lightweight tag', async () => {
    expect(await verify('v4.0.0')).toEqual({ok: false, reason: 'signature-verification-failed'});
  });

  it('rejects a replayed tag object published under a new name', async () => {
    const id = git(['rev-parse', 'refs/tags/v1.0.0'], repoDir).trim();
    git(['update-ref', 'refs/tags/v9.9.9', id], repoDir);
    expect(await verify('v9.9.9')).toEqual({ok: false, reason: 'signature-verification-failed'});
  });

  it('rejects a trusted-key tag when the allowed signers file holds no keys', async () => {
    expect(await verify('v1.0.0', {allowedSignersPath: allowedSignersEmpty}))
      .toEqual({ok: false, reason: 'signature-verification-failed'});
  });

  it('accepts a tag signed by the second key when both are listed (rotation)', async () => {
    expect((await verify('v2.0.0', {allowedSignersPath: allowedSignersBoth})).ok).toBe(true);
  });

  it('skips verification entirely when requireSignature is false', async () => {
    expect(await verifyPinnedTargetTag({
      tag: 'v4.0.0',
      repoDir,
      requireSignature: false,
      trustedKeysPath: null,
      allowedSignersPath: allowedSigners,
    })).toEqual({ok: true, reason: 'signature-not-required'});
  });

  it('refuses an unsafe tag name', async () => {
    expect(await fetchAndPinTargetTag({
      tag: '-v1',
      repoDir,
      requireSignature: true,
      trustedKeysPath: null,
      allowedSignersPath: allowedSigners,
    })).toEqual({ok: false, reason: 'signature-verification-failed'});
  });

  it('drops the private ref again when verification fails', async () => {
    // v1.0.1 is signed by a key that is not listed: the fetched object must
    // not stay referenced under refs/etherpad-updater.
    expect(await verify('v1.0.1'))
      .toEqual({ok: false, reason: 'signature-verification-failed'});
    expect(() => git(['rev-parse', 'refs/etherpad-updater/tags/v1.0.1'], repoDir)).toThrow();
  });

  it('pins the fetched tag and returns the commit it points at', async () => {
    makeSignedTag('v5.0.0', trustedKey);
    const tagOid = git(['rev-parse', 'refs/tags/v5.0.0'], repoDir).trim();
    const expectedCommit = git(['rev-parse', 'refs/tags/v5.0.0^{commit}'], repoDir).trim();
    git(['push', 'origin', 'refs/tags/v1.0.0', 'refs/tags/v1.0.1', 'refs/tags/v5.0.0'], repoDir);
    git(['update-ref', '-d', 'refs/tags/v5.0.0'], repoDir);

    const r = await fetchAndPinTargetTag({
      tag: 'v5.0.0',
      repoDir,
      requireSignature: true,
      trustedKeysPath: null,
      allowedSignersPath: allowedSigners,
    });
    expect(r).toEqual({ok: true, commit: expectedCommit});
    // Verified in a private namespace, not in refs/tags.
    expect(git(['rev-parse', 'refs/etherpad-updater/tags/v5.0.0'], repoDir).trim()).toBe(tagOid);

    // A stale/bogus local tag of the same name is replaced (force), not fatal.
    const stale = git(['rev-parse', 'HEAD~1'], repoDir).trim();
    git(['update-ref', 'refs/tags/v5.0.0', stale], repoDir);
    expect(await fetchAndPinTargetTag({
      tag: 'v5.0.0',
      repoDir,
      requireSignature: true,
      trustedKeysPath: null,
      allowedSignersPath: allowedSigners,
    })).toEqual({ok: true, commit: expectedCommit});

    // A tag that is not on the remote fails the fetch step.
    makeSignedTag('v6.0.0', trustedKey);
    expect(await fetchAndPinTargetTag({
      tag: 'v6.0.0',
      repoDir,
      requireSignature: true,
      trustedKeysPath: null,
      allowedSignersPath: allowedSigners,
    })).toEqual({ok: false, reason: 'signature-verification-failed'});
  });

  it('fails closed when called without requireSignature', async () => {
    // Pinning only makes sense when a signature is required.
    expect(await fetchAndPinTargetTag({
      tag: 'v4.0.0',
      repoDir,
      requireSignature: false,
      trustedKeysPath: null,
      allowedSignersPath: allowedSigners,
    })).toEqual({ok: false, reason: 'signature-verification-failed'});
  });

  it.skipIf(!CAN_GPG)('rejects a GPG-signed tag whose message fakes an SSH signature block',
    async () => {
      const home = path.join(tmpRoot, 'gnupg');
      fs.mkdirSync(home, {mode: 0o700});
      const savedGnupg = process.env.GNUPGHOME;
      process.env.GNUPGHOME = home;
      try {
        const gen = spawnSync('gpg', ['--batch', '--pinentry-mode', 'loopback',
          '--passphrase', '', '--quick-gen-key', 'Test <t@example.org>', 'ed25519', 'sign', 'never'],
        {encoding: 'utf8'});
        expect(gen.status).toBe(0);
        const listed = spawnSync('gpg', ['--list-secret-keys', '--with-colons'], {encoding: 'utf8'});
        const fpr = /^fpr:+([0-9A-F]+)/m.exec(listed.stdout ?? '')?.[1];
        expect(fpr).toBeTruthy();

        // A tag whose message carries a fake SSH signature block, GPG-signed.
        const msg = 'release v7.0.0\n-----BEGIN SSH SIGNATURE-----\nZm9v\n-----END SSH SIGNATURE-----';
        git(['-c', `user.signingkey=${fpr}`, 'tag', '-s', 'v7.0.0', '-m', msg]);
        const expectedCommit = git(['rev-parse', 'refs/tags/v7.0.0^{commit}']).trim();
        git(['push', 'origin', 'refs/tags/v7.0.0']);
        git(['update-ref', '-d', 'refs/tags/v7.0.0']);

        // Without a configured keyring: the fake block must not count as SSH.
        expect(await fetchAndPinTargetTag({
          tag: 'v7.0.0',
          repoDir,
          requireSignature: true,
          trustedKeysPath: null,
          allowedSignersPath: allowedSigners,
        })).toEqual({ok: false, reason: 'signature-verification-failed'});

        // With the keyring configured, the same tag verifies over GPG.
        expect(await fetchAndPinTargetTag({
          tag: 'v7.0.0',
          repoDir,
          requireSignature: true,
          trustedKeysPath: home,
          allowedSignersPath: allowedSigners,
        })).toEqual({ok: true, commit: expectedCommit});
      } finally {
        if (savedGnupg === undefined) delete process.env.GNUPGHOME;
        else process.env.GNUPGHOME = savedGnupg;
      }
  });

  it('maps the pinned result onto a VerifyResult', async () => {
    expect(await verifyPinnedTargetTag({
      tag: 'v1.0.0',
      repoDir,
      requireSignature: true,
      trustedKeysPath: null,
      allowedSignersPath: allowedSigners,
    })).toEqual({ok: true, reason: 'signature-verified'});
    expect(await verifyPinnedTargetTag({
      tag: 'v1.0.1',
      repoDir,
      requireSignature: true,
      trustedKeysPath: null,
      allowedSignersPath: allowedSigners,
    })).toEqual({ok: false, reason: 'signature-verification-failed'});
    expect(await verifyPinnedTargetTag({
      tag: 'v4.0.0',
      repoDir,
      requireSignature: false,
      trustedKeysPath: null,
      allowedSignersPath: allowedSigners,
    })).toEqual({ok: true, reason: 'signature-not-required'});
  });

  it('the shipped allowed_signers file holds only comments and signer lines', () => {
    const shipped = path.resolve(__dirname, '../../../../node/updater/allowed_signers');
    const lines = fs.readFileSync(shipped, 'utf8').split('\n').filter((l) => l.trim() !== '');
    expect(lines.length).toBeGreaterThan(0);
    // "<principal> [options] <ssh-keytype> <base64key>" or a '#' comment.
    const SIGNER = /^[^\s#]+(\s+[^\s#]+)*\s+(ssh-\w+|ssh-\w+-cert-v01@openssh\.com|ecdsa-\w+)\s+[A-Za-z0-9+/=]+\s*$/;
    for (const line of lines) {
      expect(line.startsWith('#') || SIGNER.test(line)).toBe(true);
    }
  });

  it('defaultAllowedSignersPath points inside the install', () => {
    expect(defaultAllowedSignersPath('/srv/etherpad'))
      .toBe(path.join('/srv/etherpad', 'src', 'node', 'updater', 'allowed_signers'));
  });
});

describe('verifyReleaseTag allowed signers plumbing', () => {
  const fakeChild = (exitCode: number) => ({
    stderr: {on: () => {}},
    on: (e: string, cb: any) => { if (e === 'close') setImmediate(() => cb(exitCode)); },
  });

  const run = async (args: Record<string, unknown>) => {
    const calls: any[] = [];
    const spawnFn = vi.fn((cmd: string, argv: string[], opts: any) => {
      calls.push({cmd, argv, env: opts.env});
      return fakeChild(0);
    });
    const r = await verifyReleaseTag({
      tag: 'v2.7.3',
      repoDir: '/tmp/x',
      requireSignature: true,
      trustedKeysPath: null,
      ...args,
      spawnFn: spawnFn as any,
    });
    return {r, calls};
  };

  it('passes the allowed signers file through GIT_CONFIG_* and keeps the git args', async () => {
    const {r, calls} = await run({
      allowedSignersPath: '/srv/etherpad/src/node/updater/allowed_signers',
    });
    expect(r).toEqual({ok: true, reason: 'signature-verified'});
    expect(calls[0].argv).toEqual(['verify-tag', '--', 'v2.7.3']);
    expect(calls[0].env.GIT_CONFIG_COUNT).toBe('1');
    expect(calls[0].env.GIT_CONFIG_KEY_0).toBe('gpg.ssh.allowedSignersFile');
    expect(calls[0].env.GIT_CONFIG_VALUE_0)
      .toBe('/srv/etherpad/src/node/updater/allowed_signers');
  });

  it('appends to an inherited GIT_CONFIG_COUNT instead of overwriting it', async () => {
    process.env.GIT_CONFIG_COUNT = '2';
    process.env.GIT_CONFIG_KEY_1 = 'core.askpass';
    try {
      const {calls} = await run({allowedSignersPath: '/srv/allowed_signers'});
      expect(calls[0].env.GIT_CONFIG_COUNT).toBe('3');
      expect(calls[0].env.GIT_CONFIG_KEY_2).toBe('gpg.ssh.allowedSignersFile');
      expect(calls[0].env.GIT_CONFIG_VALUE_2).toBe('/srv/allowed_signers');
      // The caller's own entries are untouched.
      expect(calls[0].env.GIT_CONFIG_KEY_1).toBe('core.askpass');
    } finally {
      delete process.env.GIT_CONFIG_COUNT;
      delete process.env.GIT_CONFIG_KEY_1;
    }
  });

  it('leaves GIT_CONFIG_* alone when no allowed signers path is given', async () => {
    const {calls} = await run({});
    expect(calls[0].env.GIT_CONFIG_COUNT).toBeUndefined();
    expect(calls[0].env.GIT_CONFIG_KEY_0).toBeUndefined();
    expect(calls[0].env.GIT_CONFIG_VALUE_0).toBeUndefined();
  });

  it('disables GPG and X.509 when sshOnly is set', async () => {
    const {calls} = await run({allowedSignersPath: '/srv/allowed_signers', sshOnly: true});
    expect(calls[0].argv).toEqual(['verify-tag', '--', 'v2.7.3']);
    expect(calls[0].env.GIT_CONFIG_COUNT).toBe('3');
    expect(calls[0].env.GIT_CONFIG_KEY_1).toBe('gpg.program');
    expect(calls[0].env.GIT_CONFIG_VALUE_1).toBe('false');
    expect(calls[0].env.GIT_CONFIG_KEY_2).toBe('gpg.x509.program');
    expect(calls[0].env.GIT_CONFIG_VALUE_2).toBe('false');
  });

  it('leaves GPG alone without sshOnly', async () => {
    const {calls} = await run({allowedSignersPath: '/srv/allowed_signers'});
    expect(calls[0].env.GIT_CONFIG_COUNT).toBe('1');
    expect(calls[0].env.GIT_CONFIG_KEY_1).toBeUndefined();
  });

  it('verifies the pinned object id when gitTarget is given', async () => {
    const oid = 'a'.repeat(40);
    const {calls} = await run({gitTarget: oid});
    expect(calls[0].argv).toEqual(['verify-tag', '--', oid]);
  });
});

describe('executeUpdate with signature-required resolution', () => {
  const spawned: string[] = [];
  const spawnFn = ((cmd: string, args: string[]) => {
    spawned.push(`${cmd} ${args.join(' ')}`);
    return {
      stdout: {on: () => {}},
      stderr: {on: () => {}},
      on: (e: string, cb: any) => { if (e === 'close') setImmediate(() => cb(0)); },
    };
  }) as unknown as SpawnFn;

  const deps = (extra: Record<string, unknown>): any => ({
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
    ...extra,
  });

  it('stops before checkout when the pinned verification fails', async () => {
    spawned.length = 0;
    const r = await executeUpdate(deps({
      resolveTarget: async () => ({ok: false as const, reason: 'signature-verification-failed' as const}),
    }));
    expect(r).toEqual({outcome: 'failed-checkout', reason: 'tag signature verification failed'});
    expect(spawned).toEqual([]);
  });

  it('checks out the verified commit instead of fetching all tags', async () => {
    spawned.length = 0;
    const commit = 'b'.repeat(40);
    const r = await executeUpdate(deps({resolveTarget: async () => ({ok: true as const, commit})}));
    expect(r).toEqual({outcome: 'pending-verification'});
    expect(spawned).toEqual([`git checkout --detach ${commit}`, 'pnpm install --frozen-lockfile',
      'pnpm run build:ui']);
  });

  it('refuses a non-hex commit id from the resolver', async () => {
    spawned.length = 0;
    const r = await executeUpdate(deps({resolveTarget: async () => ({ok: true as const, commit: 'not-a-sha'})}));
    expect(r.outcome).toBe('failed-checkout');
    expect(spawned).toEqual([]);
  });

  it('keeps the old fetch + checkout steps without a resolver', async () => {
    spawned.length = 0;
    const r = await executeUpdate(deps({}));
    expect(r).toEqual({outcome: 'pending-verification'});
    expect(spawned[0]).toBe('git fetch --tags origin');
    expect(spawned[1]).toBe('git checkout refs/tags/v2.7.3');
  });
});
