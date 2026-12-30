import {afterAll, beforeAll, describe, expect, it, vi} from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

// Loads the real locale files through html10n, the way the pad does, without a browser.
const localeDir = path.join(__dirname, '../../../locales');
const read = (code: string) =>
  JSON.parse(fs.readFileSync(path.join(localeDir, `${code}.json`), 'utf8'));
const codes = fs.readdirSync(localeDir)
    .filter((f) => f.endsWith('.json'))
    .map((f) => path.basename(f, '.json'));
// Same shape as the /locales.json served by hooks/i18n.ts.
const index = Object.fromEntries(
    codes.map((code) => [code, code === 'en' ? read('en') : `locales/${code}.json`]));

class FakeXHR {
  url = '';
  readyState = 0;
  status = 0;
  responseText = '';
  onreadystatechange = () => {};
  open(_method: string, url: string) { this.url = url; }
  send() {
    const name = path.basename(new URL(this.url).pathname, '.json');
    const body = name === 'locales' ? index : {[name]: read(name)};
    Object.assign(this, {readyState: 4, status: 200, responseText: JSON.stringify(body)});
    this.onreadystatechange();
  }
}

describe(__filename, function () {
  let Html10n: any;

  beforeAll(async function () {
    vi.stubGlobal('window', {JSON});
    vi.stubGlobal('XMLHttpRequest', FakeXHR);
    vi.stubGlobal('document', {
      addEventListener: () => {},
      documentElement: {querySelectorAll: () => [], getAttribute: () => null},
      getElementsByTagName: () =>
        [{type: 'application/l10n+json', href: 'http://pad.test/locales.json'}],
    });
    ({Html10n} = await import('../../../static/js/vendors/html10n') as any);
  });

  afterAll(function () {
    vi.unstubAllGlobals();
  });

  const localize = (...langs: (string|undefined)[]) => {
    const html10n = new Html10n();
    html10n.index();
    html10n.localize(langs);
    return html10n;
  };

  const expectLocale = (html10n: any, code: string) => {
    expect(html10n.getLanguage()).toBe(code);
    expect(html10n.translations.get('pad.toolbar.bold.title'))
        .toBe(read(code)['pad.toolbar.bold.title']);
  };

  // The language menu and ?lang= call localize([code, 'en']).
  it.each(['sr-ec', 'sr-el', 'sro', 'en', 'de', 'zh-hans', 'zh-hant', 'pt-br', 'en-gb'])(
      'loads %s when it is picked from the menu', function (code) {
        expectLocale(localize(code, 'en'), code);
      });

  // Without a language cookie l10n.ts calls localize([undefined, navigator.language, 'en']).
  it.each([
    ['sr-Cyrl-RS', 'sr-ec'],
    ['sr-Cyrl', 'sr-ec'],
    ['sr-RS', 'sr-ec'],
    ['sr', 'sr-ec'],
    ['sr-Latn-RS', 'sr-el'],
    ['sr-Latn', 'sr-el'],
    ['sr-latn-rs', 'sr-el'],
    ['sr-ME', 'sr-el'],
    ['sr-Cyrl-ME', 'sr-ec'],
    ['zh-CN', 'zh-hans'],
    ['zh-TW', 'zh-hant'],
    ['pt-BR', 'pt-br'],
    ['de-DE', 'de'],
  ])('detects the browser language %s as %s', function (browser, code) {
    expectLocale(localize(undefined, browser, 'en'), code);
  });

  it.each(['sr', 'sr-RS'])('uses the merged plugin locale for %s', function (lang) {
    index.sr = {...read('sr-ec'), 'plugin.title': 'Plugin'};
    try {
      const html10n = localize(lang, 'en');
      expect(html10n.getLanguage()).toBe('sr');
      expect(html10n.get('plugin.title')).toBe('Plugin');
      expect(localize('sr-el', lang, 'en').get('pad.settings.about'))
          .toBe(read('en')['pad.settings.about']);
    } finally {
      delete index.sr;
    }
  });

  it('falls back to sr-ec when no plugin provides sr', function () {
    expectLocale(localize('sr', 'en'), 'sr-ec');
  });

  it('keeps the menu choice over the browser language after a reload', function () {
    expectLocale(localize('sr-el', 'sr-Cyrl-RS', 'en'), 'sr-el');
    expectLocale(localize('en', 'sr-Cyrl-RS', 'en'), 'en');
  });

  // Strings missing from sr-el must fall back to English, not Cyrillic sr-ec.
  it('fills missing strings from English rather than another script variant', function () {
    const srEl = localize('sr-el', 'en');
    const enAbout = read('en')['pad.settings.about'];
    expect(srEl.get('pad.settings.about')).toBe(enAbout);
    expect(srEl.get('pad.settings.about')).not.toMatch(/[\u0400-\u04FF]/);
  });

  // Serbian rules ask for "few" (2) and "many" (5); the translations only have "one"/"other".
  it.each([
    ['sr-el', 'neimenovan(i) autor', 'neimenovan(i) autori'],
    ['sr-ec', 'неименован(и) аутор', 'неименован(и) аутори'],
    ['pt', 'autor anónimo', 'autores anónimos'],
    ['pl', 'nienazwany autor', 'nienazwanych autorów'],
    ['el', 'ανώνυμος συντάκτης', 'ανώνυμοι συντάκτες'],
  ])('renders the plural forms of %s', function (code, one, other) {
    const html10n = localize(code, 'en');
    const authors = (num: number) => html10n.get('timeslider.unnamedauthors', {num});
    expect([1, 2, 5].map(authors)).toEqual([`1 ${one}`, `2 ${other}`, `5 ${other}`]);
  });

  it('renders the Czech few form', function () {
    expect(localize('cs', 'en').get('timeslider.unnamedauthors', {num: 2}))
        .toBe('2 nejmenovaní autoři');
  });

  it('leaves an unterminated plural macro unchanged without excessive backtracking', function () {
    const html10n = localize('en');
    const text = '{[ plural(n) ' + 'a: b,'.repeat(30);
    const start = performance.now();
    const result = html10n.substMacros('test', text, {n: 2});
    const elapsed = performance.now() - start;
    expect(result).toBe(text);
    expect(elapsed).toBeLessThan(100);
  });

  // 21 is singular in Serbian and plural in English, so stale rules show up.
  it('switches plural rules together with the language', function () {
    const html10n = localize('en', 'en');
    const authors = () => html10n.get('timeslider.unnamedauthors', {num: 21});
    expect(authors()).toBe('21 unnamed authors');
    html10n.localize(['sr-el', 'en']);
    expect(authors()).toBe('21 neimenovan(i) autor');
    html10n.localize(['en', 'en']);
    expect(authors()).toBe('21 unnamed authors');
  });

  // Serbian is only partly translated, so a lost English fallback leaves strings undefined.
  it.each(['sr-ec', 'sr-el', 'zh-hans', 'zh-hant'])(
      'falls back to English for strings %s does not translate', function (code) {
        const {translations} = localize(code, 'en');
        const missing = Object.keys(read('en'))
            .filter((key) => key !== '@metadata' && translations.get(key) === undefined);
        expect(missing).toEqual([]);
      });
});
