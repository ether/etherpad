'use strict';

// Regression tests for https://github.com/ether/etherpad/issues/8799.
//
// The server runs through tsx, which compiles with esbuild `keepNames`. That wraps every named
// function expression in `__name(...)`, so a helper closure declared inside a hot easysync
// function costs a `defineProperty` call on every call of that function. The helpers of
// mutateAttributionLines, inverse, subattribution, splitAttributionLines and
// TextLinesMutator.removeLines were turned into prototype methods / module-level functions. These
// tests check that (1) no named closure has crept back into those functions and (2) the rewritten
// functions still give the same results as independent code paths.

import fs from 'node:fs';
import path from 'node:path';
import {transformSync} from 'esbuild';
import AttributePool from '../../../static/js/AttributePool';
import {
  applyToAttribution, inverse, joinAttributionLines, makeAttribution, mutateAttributionLines,
  mutateTextLines, splitAttributionLines, splitTextLines, subattribution,
} from '../../../static/js/Changeset';
import {randomMultiline, randomTestChangeset, poolOrArray} from '../easysync-helper.js';
import {expect, describe, it} from 'vitest';

const jsDir = path.join(__dirname, '../../../static/js');

// Returns the source of `name` (an `export const name = ...` arrow function or a class method)
// as compiled the way tsx compiles it for the server.
const compiledBody = (file: string, name: string, kind: 'const' | 'method') => {
  const src = fs.readFileSync(path.join(jsDir, file), 'utf8');
  const out = transformSync(src, {loader: 'ts', format: 'cjs', keepNames: true}).code;
  const lines = out.split('\n');
  const start = lines.findIndex((l) => (kind === 'const'
    ? l.startsWith(`const ${name} = `)
    : new RegExp(`^  ${name}\\(`).test(l)));
  expect(start, `${name} not found in compiled ${file}`).to.be.greaterThan(-1);
  const end = lines.findIndex(
      (l, i) => i > start && (kind === 'const' ? /^}/.test(l) : /^ {2}}/.test(l)));
  return lines.slice(start + 1, end).join('\n');
};

describe('easysync hot paths create no named closures per call (#8799)', function () {
  const cases: [string, string, 'const' | 'method'][] = [
    ['Changeset.ts', 'mutateAttributionLines', 'const'],
    ['Changeset.ts', 'inverse', 'const'],
    ['Changeset.ts', 'subattribution', 'const'],
    ['Changeset.ts', 'splitAttributionLines', 'const'],
    ['TextLinesMutator.ts', 'removeLines', 'method'],
  ];
  for (const [file, name, kind] of cases) {
    it(`${file} ${name}`, function () {
      expect(compiledBody(file, name, kind)).not.to.contain('__name(');
    });
  }
});

describe('hoisted easysync helpers give the same results as independent code paths', function () {
  const attribs = ['apple,', 'apple,true', 'banana,', 'banana,true'];

  // A random multi-line attributed text: its text lines, attribution lines and pool.
  const randomDoc = () => {
    const p: AttributePool = poolOrArray(attribs);
    const text = `${randomMultiline(10, 20)}\n`;
    const alines = splitAttributionLines(makeAttribution(text), text);
    const lines = splitTextLines(text)!.slice();
    const [stylifier] = randomTestChangeset(text, true);
    mutateAttributionLines(stylifier, alines, p);
    mutateTextLines(stylifier, lines);
    return {p, lines, alines};
  };

  for (let i = 0; i < 50; i++) {
    it(`mutateAttributionLines matches applyToAttribution + splitAttributionLines #${i}`,
        function () {
          const {p, lines, alines} = randomDoc();
          const [cs, newText] = randomTestChangeset(lines.join(''), true);
          const expected = splitAttributionLines(
              applyToAttribution(cs, joinAttributionLines(alines), p), newText);
          const got = alines.slice();
          mutateAttributionLines(cs, got, p);
          expect(got).to.eql(expected);
        });

    it(`inverse gives the same result for arrays and get() accessors, and every call #${i}`,
        function () {
          const {p, lines, alines} = randomDoc();
          const [cs] = randomTestChangeset(lines.join(''), true);
          const fromArrays = inverse(cs, lines, alines, p);
          const accessor = (a: string[]) => ({get: (idx: number) => a[idx], length: a.length});
          // `lines` accepts a get() accessor at run time; the type only names arrays.
          const fromGetters = inverse(cs, accessor(lines) as any, accessor(alines), p);
          expect(fromGetters).to.equal(fromArrays);
          // A second call must not see state left over from the first one.
          expect(inverse(cs, lines, alines, p)).to.equal(fromArrays);

          // Applying the changeset and then its inverse gives back the original document.
          const l2 = lines.slice();
          const a2 = alines.slice();
          mutateTextLines(cs, l2);
          mutateAttributionLines(cs, a2, p);
          mutateTextLines(fromArrays, l2);
          mutateAttributionLines(fromArrays, a2, p);
          expect(l2).to.eql(lines);
          expect(a2).to.eql(alines);
        });

    it(`subattribution matches a char-by-char slice #${i}`, function () {
      const {alines} = randomDoc();
      for (const aline of alines) {
        // Expand the line's attribution into one entry per char.
        const perChar: string[] = [];
        for (const m of aline.matchAll(/((?:\*[0-9a-z]+)*)(?:\|[0-9a-z]+)?\+([0-9a-z]+)/g)) {
          for (let c = 0; c < parseInt(m[2], 36); c++) perChar.push(m[1]);
        }
        const n = perChar.length;
        const start = Math.floor(Math.random() * (n + 1));
        const end = start + Math.floor(Math.random() * (n - start + 1));
        // Rebuild the expected slice from single-char ops; the final char of a line is the
        // newline.
        const expectedAttribution = (from: number, to: number) => {
          let out = '';
          for (let c = from; c < to; c++) out += `${perChar[c]}${c === n - 1 ? '|1' : ''}+1`;
          return out;
        };
        const sliced = subattribution(aline, start, end);
        const reExpand = (a: string) => {
          const r: string[] = [];
          for (const m of a.matchAll(/((?:\*[0-9a-z]+)*)(\|[0-9a-z]+)?\+([0-9a-z]+)/g)) {
            const len = parseInt(m[3], 36);
            for (let c = 0; c < len; c++) {
              r.push(`${m[1]}${m[2] && c === len - 1 ? '|1' : ''}+1`);
            }
          }
          return r.join('');
        };
        expect(reExpand(sliced)).to.equal(expectedAttribution(start, end));
        expect(reExpand(subattribution(aline, start))).to.equal(expectedAttribution(start, n));
      }
    });
  }
});
