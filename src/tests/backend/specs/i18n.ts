'use strict';

const assert = require('assert').strict;
const path = require('node:path');
const common = require('../common');
const i18n = require('../../../node/hooks/i18n');

describe(__filename, function () {
  before(async function () {
    await common.init();
  });

  it('keeps core Cyrillic strings when a plugin supplies sr.json', async function () {
    const {plugins} = require('../../../static/js/pluginfw/plugin_defs');
    const {locales, availableLangs} = i18n;
    plugins.ep_test_sr = {package: {path: path.join(__dirname, 'fixtures/ep_test_sr')}};
    try {
      await i18n.expressPreSession('expressPreSession', {app: require('express')()});
      const {sr, 'sr-ec': core} = i18n.locales;
      assert.equal(sr['pad.toolbar.bold.title'], core['pad.toolbar.bold.title']);
      assert.equal(sr['pad.toolbar.italic.title'], 'Plugin override');
      assert.equal(sr['plugin.title'], 'Plugin');
    } finally {
      delete plugins.ep_test_sr;
      Object.assign(i18n, {locales, availableLangs});
    }
  });

  it('availableLangs are sorted by nativeName (case-insensitive)', async function () {
    const langs = i18n.availableLangs;
    assert(langs != null, 'availableLangs should be populated after server init');

    const nativeNames: string[] = Object.values(langs).map((info: any) => info.nativeName || '');
    assert(nativeNames.length > 1, 'expected more than one language');

    for (let i = 1; i < nativeNames.length; i++) {
      const cmp = nativeNames[i - 1].localeCompare(nativeNames[i], undefined, {sensitivity: 'base'});
      assert(
        cmp <= 0,
        `languages not sorted: "${nativeNames[i - 1]}" should come before "${nativeNames[i]}" ` +
        `(index ${i - 1} vs ${i})`,
      );
    }
  });
});
