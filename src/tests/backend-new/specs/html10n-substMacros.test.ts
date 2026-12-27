import {describe, expect, it} from 'vitest';
import {spawnSync} from 'node:child_process';
import path from 'node:path';
import {pathToFileURL} from 'node:url';

// substMacros loops forever on an unregistered macro name, so the calls run in a
// child process that can be killed instead of hanging this test file.
const srcDir = path.join(__dirname, '..', '..', '..');
const html10nFile = path.join(srcDir, 'static/js/vendors/html10n.ts');

const script = `
globalThis.window = {};
globalThis.document = {addEventListener: () => {}};
const mod = await import(${JSON.stringify(pathToFileURL(html10nFile).href)});
// tsx may wrap the ESM default export; accept either shape.
const html10n = (mod.default && typeof mod.default.substMacros === 'function')
  ? mod.default : mod.default.default;
html10n.language = 'en'; // needed by the plural macro
const out = JSON.parse(process.argv[1]);
const res = out.map(([key, str, args]) => html10n.substMacros(key, str, args));
process.stdout.write(JSON.stringify(res));
`;

const run = function (calls: any[]): any[] | null {
  const r = spawnSync(
    process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script, JSON.stringify(calls)],
    {cwd: srcDir, encoding: 'utf8', timeout: 20000},
  );
  if (r.status !== 0 || !r.stdout) return null;
  return JSON.parse(r.stdout);
};

describe(__filename, function () {
  it('leaves an unknown macro in the string and returns', function () {
    const res = run([['k', '{[ plurale(n) one: a, other: b ]}', {}]]);
    expect(res).not.toBeNull();
    expect(res![0]).toBe('{[ plurale(n) one: a, other: b ]}');
  }, 30000);

  it('expands known macros that follow an unknown one', function () {
    const res = run([['k', '{[ plurale(n) one: a, other: b ]} {[ plural(n) one: file, other: files ]}', {n: 2}]]);
    expect(res).not.toBeNull();
    expect(res![0]).toBe('{[ plurale(n) one: a, other: b ]} files');
  }, 30000);

  it('still expands a plain plural macro', function () {
    const res = run([
      ['k', '{[ plural(n) one: file, other: files ]}', {n: 1}],
      ['k', '{[ plural(n) one: file, other: files ]}', {n: 2}],
    ]);
    expect(res).not.toBeNull();
    expect(res).toEqual(['file', 'files']);
  }, 30000);
});
