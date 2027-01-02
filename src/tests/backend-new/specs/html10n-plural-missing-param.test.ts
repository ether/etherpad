import {describe, expect, it} from 'vitest';
import {spawnSync} from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {pathToFileURL} from 'node:url';

// A plural macro whose parameter is not among the arguments (a translation that renamed it, as
// ga.json's plural(comhair) does) used to insert the text "undefined". html10n needs a DOM-ish
// global, so the calls run in a child process.
const srcDir = path.join(__dirname, '..', '..', '..');
const html10nFile = path.join(srcDir, 'static/js/vendors/html10n.ts');

const script = `
globalThis.window = {};
globalThis.document = {addEventListener: () => {}};
const mod = await import(${JSON.stringify(pathToFileURL(html10nFile).href)});
const html10n = (mod.default && typeof mod.default.substMacros === 'function')
  ? mod.default : mod.default.default;
const [lang, calls] = JSON.parse(process.argv[1]);
html10n.language = lang;
const res = calls.map(([key, str, args]) =>
  html10n.substArguments(html10n.substMacros(key, str, args), args));
process.stdout.write(JSON.stringify(res));
`;

const run = (lang: string, calls: any[]): any[] | null => {
  const r = spawnSync(
    process.execPath,
    ['--import', 'tsx', '--input-type=module', '-e', script, JSON.stringify([lang, calls])],
    {cwd: srcDir, encoding: 'utf8', timeout: 20000},
  );
  if (r.status !== 0 || !r.stdout) {
    console.error(r.stderr);
    return null;
  }
  return JSON.parse(r.stdout);
};

describe(__filename, function () {
  it('uses the general form when the parameter is missing', function () {
    const res = run('en', [['k', '{[ plural(n) one: file, other: files ]}', {count: 3}]]);
    expect(res).not.toBeNull();
    expect(res).toEqual(['files']);
  }, 30000);

  it('inserts nothing when the parameter is missing and there is no general form', function () {
    const res = run('en', [['k', 'a{[ plural(n) one: file ]}b', {}]]);
    expect(res).not.toBeNull();
    expect(res).toEqual(['ab']);
  }, 30000);

  it('renders the shipped Irish retention strings without "undefined"', function () {
    const ga = JSON.parse(fs.readFileSync(path.join(srcDir, 'locales/ga.json'), 'utf8'));
    const keys = ['pad.retention.expiring.days', 'pad.retention.expiring.hours',
      'pad.retention.expired.text'];
    const res = run('ga', keys.map((k) => [k, ga[k], {count: 5}]));
    expect(res).not.toBeNull();
    for (const text of res!) {
      expect(text).not.toContain('undefined');
      expect(text).not.toContain('{[');
      expect(text).toContain('5 ');
    }
  }, 30000);

  it('still chooses the form by a parameter that is present', function () {
    const res = run('en', [
      ['k', '{[ plural(count) one: day, other: days ]}', {count: 1}],
      ['k', '{[ plural(count) one: day, other: days ]}', {count: 4}],
    ]);
    expect(res).not.toBeNull();
    expect(res).toEqual(['day', 'days']);
  }, 30000);
});
