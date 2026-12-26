'use strict';

import {readdirSync} from 'node:fs';
import {join} from 'node:path';

const assert = require('assert').strict;
const common = require('../common');
const i18n = require('../../../node/hooks/i18n');

describe(__filename, function () {
  before(async function () {
    await common.init();
  });

  it('indexes every shipped translation and serves the original locale codes', async function () {
    const files = readdirSync(join(__dirname, '../../../locales'))
        .filter((file) => file.endsWith('.json') && file !== 'qqq.json');
    const {body: index} = await common.agent.get('/locales.json').expect(200);
    const missing = files.filter((file) => !Object.hasOwn(index, file.slice(0, -5)));
    assert.deepEqual(missing, []);

    for (const lang of ['awa', 'skr-arab', 'sh-latn']) {
      assert.equal(index[lang], `locales/${lang}.json`);
      assert.ok(i18n.availableLangs[lang].nativeName);
      const {body} = await common.agent.get(`/${index[lang]}`).expect(200);
      assert.deepEqual(body[lang], i18n.locales[lang]);
    }
    assert.equal(i18n.availableLangs['skr-arab'].direction, 'rtl');
    assert.equal(i18n.availableLangs['sh-latn'].direction, 'ltr');
    await common.agent.get('/locales/not-a-locale.json').expect(404);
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
