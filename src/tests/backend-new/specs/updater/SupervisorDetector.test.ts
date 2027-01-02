import {describe, it, expect, vi} from 'vitest';
import {detectSupervisor, systemdUnitFromCgroup, SupervisorDeps} from '../../../../node/updater/SupervisorDetector';

const deps = (over: Partial<SupervisorDeps> = {}): SupervisorDeps => ({
  env: {},
  readCgroup: vi.fn(async () => '0::/system.slice/etherpad.service\n'),
  systemdRestart: vi.fn(async () => 'on-failure'),
  ...over,
});

describe('systemdUnitFromCgroup', () => {
  it('reads the unit from a cgroup v2 line', () => {
    expect(systemdUnitFromCgroup('0::/system.slice/etherpad.service\n')).toBe('etherpad.service');
  });

  it('reads the unit from cgroup v1 lines', () => {
    const v1 = '12:pids:/system.slice/etherpad.service\n1:name=systemd:/system.slice/etherpad.service\n';
    expect(systemdUnitFromCgroup(v1)).toBe('etherpad.service');
  });

  it('returns null outside a service unit', () => {
    expect(systemdUnitFromCgroup('0::/user.slice/user-1000.slice/session-2.scope\n')).toBeNull();
    expect(systemdUnitFromCgroup('')).toBeNull();
  });
});

describe('detectSupervisor', () => {
  it('finds nothing in a plain shell', async () => {
    const r = await detectSupervisor(deps());
    expect(r.kind).toBeNull();
  });

  it('detects pm2 from pm_id', async () => {
    expect((await detectSupervisor(deps({env: {pm_id: '0'}}))).kind).toBe('pm2');
  });

  it('detects supervisord from SUPERVISOR_ENABLED=1', async () => {
    expect((await detectSupervisor(deps({env: {SUPERVISOR_ENABLED: '1'}}))).kind).toBe('supervisord');
  });

  for (const restart of ['on-failure', 'always']) {
    it(`detects systemd with Restart=${restart}`, async () => {
      const d = deps({env: {INVOCATION_ID: 'abc'}, systemdRestart: vi.fn(async () => restart)});
      const r = await detectSupervisor(d);
      expect(r.kind).toBe('systemd');
      expect(d.systemdRestart).toHaveBeenCalledWith('etherpad.service');
    });
  }

  for (const restart of ['no', 'on-abnormal', 'on-abort', 'on-watchdog', 'on-success']) {
    it(`does not count systemd with Restart=${restart}`, async () => {
      const r = await detectSupervisor(
          deps({env: {INVOCATION_ID: 'abc'}, systemdRestart: vi.fn(async () => restart)}));
      expect(r.kind).toBeNull();
      expect(r.detail).toContain(`Restart=${restart}`);
    });
  }

  it('fails closed when systemctl can not be read', async () => {
    const r = await detectSupervisor(
        deps({env: {INVOCATION_ID: 'abc'}, systemdRestart: vi.fn(async () => null)}));
    expect(r.kind).toBeNull();
  });

  it('fails closed when the unit can not be found', async () => {
    const d = deps({env: {INVOCATION_ID: 'abc'}, readCgroup: vi.fn(async () => null)});
    const r = await detectSupervisor(d);
    expect(r.kind).toBeNull();
    expect(d.systemdRestart).not.toHaveBeenCalled();
  });
});
