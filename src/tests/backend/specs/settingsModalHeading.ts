'use strict';

import {MapArrayType} from '../../../node/types/MapType';
import settings from '../../../node/utils/Settings';

const assert = require('assert').strict;
const common = require('../common');
const path = require('node:path');
const i18n = require('../../../node/hooks/i18n');

// Regression coverage for the settings modal title. With
// `enablePadWideSettings: false` the template used to render
// `data-l10n-id="pad.settings.padSettings"` ("Pad-wide Settings") for every
// user, even though no pad-wide controls were rendered in that mode. The fix
// removes the conditional and always uses `pad.settings.title` ("Settings").
describe(__filename, function () {
  this.timeout(30000);
  let agent: any;
  const backup: MapArrayType<any> = {};

  before(async function () { agent = await common.init(); });

  beforeEach(async function () {
    backup.enablePadWideSettings = settings.enablePadWideSettings;
  });

  afterEach(async function () {
    settings.enablePadWideSettings = backup.enablePadWideSettings;
  });

  const titleH1 = (html: string): string | null => {
    const m = html.match(/<h1\s+id="settings-title"[^>]*data-l10n-id="([^"]+)"/);
    return m ? m[1] : null;
  };

  it('uses pad.settings.title with the feature enabled', async function () {
    settings.enablePadWideSettings = true;
    const res = await agent.get('/p/headingTest').expect(200);
    assert.equal(titleH1(res.text), 'pad.settings.title');
  });

  it('uses pad.settings.title with the feature disabled (no misleading "Pad-wide" label)', async function () {
    settings.enablePadWideSettings = false;
    const res = await agent.get('/p/headingTest').expect(200);
    assert.equal(titleH1(res.text), 'pad.settings.title');
  });

  it('keeps plugin and administrator overrides independent of the gear tooltip', async function () {
    const {plugins} = require('../../../static/js/pluginfw/plugin_defs');
    const {locales, availableLangs} = i18n;
    const {customLocaleStrings} = settings;
    plugins.ep_test_settings = {package: {path: path.join(__dirname, 'fixtures/ep_test_settings')}};
    try {
      Object.assign(settings, {customLocaleStrings: {
        fr: {'pad.settings.title': 'Mes préférences'},
        es: {'pad.toolbar.settings.title': 'Abrir ajustes'},
      }});
      await i18n.expressPreSession('expressPreSession', {app: require('express')()});
      const {en, es, fr} = i18n.locales;
      assert.equal(en['pad.settings.title'], 'Plugin preferences');
      assert.equal(en['pad.toolbar.settings.title'], 'Settings');
      assert.equal(fr['pad.settings.title'], 'Mes préférences');
      assert.equal(es['pad.toolbar.settings.title'], 'Abrir ajustes');
      assert.equal(es['pad.settings.title'], 'Configuración');
    } finally {
      delete plugins.ep_test_settings;
      settings.customLocaleStrings = customLocaleStrings;
      Object.assign(i18n, {locales, availableLangs});
    }
  });
});
