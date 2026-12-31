import {describe, expect, it} from 'vitest';
import {spawnSync} from 'node:child_process';
import path from 'node:path';
import {pathToFileURL} from 'node:url';

// substArguments used to scan the inserted values again, so a value that contained its own
// placeholder never finished. The calls run in a child process that can be killed instead of
// hanging this test file.
const srcDir = path.join(__dirname, '..', '..', '..');
const html10nFile = path.join(srcDir, 'static/js/vendors/html10n.ts');

const script = `
globalThis.window = {};
globalThis.document = {addEventListener: () => {}};
const mod = await import(${JSON.stringify(pathToFileURL(html10nFile).href)});
// tsx may wrap the ESM default export; accept either shape.
const html10n = (mod.default && typeof mod.default.substArguments === 'function')
  ? mod.default : mod.default.default;
html10n.language = 'en';
const [translations, calls] = JSON.parse(process.argv[1]);
html10n.translations = new Map(Object.entries(translations));
// A third element asks for the macros to be applied first, as html10n.get() does.
const res = calls.map(([str, args, macros]) => html10n.substArguments(
  macros ? html10n.substMacros('k', str, args) : str, args));
process.stdout.write(JSON.stringify(res));
`;

const run = (translations: Record<string, string>, calls: any[]): any[] | null => {
  const r = spawnSync(
    process.execPath,
    ['--import', 'tsx', '--input-type=module', '-e', script, JSON.stringify([translations, calls])],
    {cwd: srcDir, encoding: 'utf8', timeout: 20000},
  );
  if (r.status !== 0 || !r.stdout) return null;
  return JSON.parse(r.stdout);
};

describe(__filename, function () {
  it('does not substitute again inside an inserted value', function () {
    const res = run({}, [
      ['Saved {{month}} {{day}}', {month: '{{month}}', day: 3}],
      ['{{appTitle}} Timeslider', {appTitle: 'My {{appTitle}}'}],
      ['{{a}} {{b}}', {a: '{{b}}', b: 'x'}],
    ]);
    expect(res).not.toBeNull();
    expect(res).toEqual([
      'Saved {{month}} 3',
      'My {{appTitle}} Timeslider',
      '{{b}} x',
    ]);
  }, 30000);

  it('still substitutes every placeholder', function () {
    const res = run({}, [
      ['{{ a }}-{{b}}-{{a}}', {a: 1, b: 'two'}],
      ['no placeholders', {a: 1}],
      ['{{count}}', {count: 0}],
    ]);
    expect(res).not.toBeNull();
    expect(res).toEqual(['1-two-1', 'no placeholders', '0']);
  }, 30000);

  it('falls back to a translation key when the argument is missing', function () {
    const res = run({'pad.name': 'Pad'}, [['Open {{pad.name}}', {}]]);
    expect(res).not.toBeNull();
    expect(res).toEqual(['Open Pad']);
  }, 30000);

  it('ignores names inherited from Object.prototype or Map.prototype', function () {
    const res = run({}, [
      ['{{constructor}}', {}],
      ['{{size}}', undefined],
      ['{{toString}} {{a}}', {a: 'x'}],
    ]);
    expect(res).not.toBeNull();
    expect(res).toEqual(['{{constructor}}', '{{size}}', '{{toString}} x']);
  }, 30000);

  it('macros take their parameter from own arguments or a translation key', function () {
    const res = run({n: '1'}, [
      ['{[ plural(n) one: file, other: files ]}', {}, true],
      ['{[ plural(n) one: file, other: files ]}', {n: 3}, true],
    ]);
    expect(res).not.toBeNull();
    expect(res).toEqual(['file', 'files']);
  }, 30000);
});
