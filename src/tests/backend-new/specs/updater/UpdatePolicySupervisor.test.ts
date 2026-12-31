import {describe, it, expect} from 'vitest';
import {evaluatePolicy} from '../../../../node/updater/UpdatePolicy';
import {InstallMethod, Tier} from '../../../../node/updater/types';

const base = {
  installMethod: 'git' as Exclude<InstallMethod, 'auto'>,
  current: '3.5.0',
  latest: '3.5.1',
  maintenanceWindow: {start: '03:00', end: '05:00', tz: 'local' as const},
};

describe('evaluatePolicy with updates.requireSupervisor', () => {
  for (const tier of ['auto', 'autonomous'] as Tier[]) {
    it(`${tier}: no supervisor holds back automatic updates but keeps manual`, () => {
      const r = evaluatePolicy({...base, tier, requireSupervisor: true, supervised: false});
      expect(r).toEqual({
        canNotify: true, canManual: true, canAuto: false, canAutonomous: false, reason: 'no-supervisor',
      });
    });

    it(`${tier}: a detected supervisor allows automatic updates`, () => {
      const r = evaluatePolicy({...base, tier, requireSupervisor: true, supervised: true});
      expect(r.canAuto).toBe(true);
      expect(r.canAutonomous).toBe(tier === 'autonomous');
      expect(r.reason).toBe('ok');
    });

    it(`${tier}: requireSupervisor false (or missing) keeps the old behaviour`, () => {
      expect(evaluatePolicy({...base, tier, requireSupervisor: false, supervised: false}).canAuto).toBe(true);
      expect(evaluatePolicy({...base, tier, supervised: false}).canAuto).toBe(true);
    });
  }

  it('does not change manual or notify', () => {
    const manual = evaluatePolicy({...base, tier: 'manual', requireSupervisor: true, supervised: false});
    expect(manual).toEqual({
      canNotify: true, canManual: true, canAuto: false, canAutonomous: false, reason: 'ok',
    });
    const notify = evaluatePolicy({...base, tier: 'notify', requireSupervisor: true, supervised: false});
    expect(notify.canManual).toBe(false);
    expect(notify.reason).toBe('ok');
  });

  it('non-git installs still report install-method-not-writable', () => {
    const r = evaluatePolicy({
      ...base, installMethod: 'docker', tier: 'auto', requireSupervisor: true, supervised: false,
    });
    expect(r.reason).toBe('install-method-not-writable');
  });

  it('rollback-failed still wins over no-supervisor', () => {
    const r = evaluatePolicy({
      ...base, tier: 'auto', requireSupervisor: true, supervised: false, executionStatus: 'rollback-failed',
    });
    expect(r.reason).toBe('rollback-failed-terminal');
  });
});
