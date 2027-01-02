'use strict';

// Issue #8781: settings.json.template (new installs) turns on automatic
// updates with safety settings; the built-in defaults and the Docker
// settings (existing installs, containers) keep "notify".

const assert = require('assert').strict;
import path from 'path';
import process from 'process';
import {exportedForTestingOnly} from '../../../node/utils/Settings';

describe(__filename, function () {
  const root = path.join(__dirname, '../../../..');
  const templateSettings = path.join(root, 'settings.json.template');
  const dockerSettings = path.join(root, 'settings.json.docker');
  let savedTier: string | undefined;

  before(function () { savedTier = process.env.UPDATES_TIER; delete process.env.UPDATES_TIER; });
  after(function () {
    if (savedTier == null) delete process.env.UPDATES_TIER;
    else process.env.UPDATES_TIER = savedTier;
  });

  it('the template defaults new installs to auto with grace, signatures and a supervisor', function () {
    const s = exportedForTestingOnly.parseSettings(templateSettings, true);
    assert.equal(s!.updates.tier, 'auto');
    assert.equal(s!.updates.preApplyGraceMinutes, 1440);
    assert.equal(s!.updates.requireSignature, true);
    assert.equal(s!.updates.requireSupervisor, true);
  });

  it('UPDATES_TIER still overrides the template tier', function () {
    process.env.UPDATES_TIER = 'notify';
    try {
      const s = exportedForTestingOnly.parseSettings(templateSettings, true);
      assert.equal(s!.updates.tier, 'notify');
    } finally {
      delete process.env.UPDATES_TIER;
    }
  });

  it('Docker settings keep notify and do not require a supervisor', function () {
    const s = exportedForTestingOnly.parseSettings(dockerSettings, true);
    assert.equal(s!.updates.tier, 'notify');
    assert.equal(s!.updates.requireSupervisor, false);
  });
});
