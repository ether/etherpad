import { test } from 'node:test';
import assert from 'node:assert/strict';
import { getNodeValue, parseTree } from 'jsonc-parser';

import { editJsonc, hasTopLevelKey } from '../jsoncEdit.ts';

// A settings.json as an install written before `securityContact` existed looks
// like this: comments everywhere, no key for the new setting.
const OLD_FILE = `{
  /* Etherpad title */
  "title": "Etherpad",
  // database section follows
  "ssl": true
}`;

const valueOf = (text: string, key: string): unknown => {
  const tree = parseTree(text, [], { allowTrailingComma: true });
  for (const prop of tree?.children ?? []) {
    if (prop.type !== 'property') continue;
    if (String(prop.children?.[0]?.value) === key) return prop.children?.[1]?.value;
  }
  return undefined;
};

test('hasTopLevelKey reports presence', () => {
  assert.equal(hasTopLevelKey(OLD_FILE, 'title'), true);
  assert.equal(hasTopLevelKey(OLD_FILE, 'securityContact'), false);
  assert.equal(hasTopLevelKey('not json', 'title'), false);
});

test('inserts a missing key, keeping comments and indentation', () => {
  const out = editJsonc(OLD_FILE, ['securityContact'], 'admin@example.org');
  assert.match(out, /"securityContact": "admin@example\.org"/);
  // Comments and existing values survive untouched.
  assert.match(out, /\/\* Etherpad title \*\//);
  assert.match(out, /\/\/ database section follows/);
  assert.match(out, /"title": "Etherpad"/);
  assert.match(out, /"ssl": true/);
  // Still parses without errors, and the new key is readable.
  const errors: unknown[] = [];
  parseTree(out, errors, { allowTrailingComma: true });
  assert.deepEqual(errors, []);
  assert.equal(valueOf(out, 'securityContact'), 'admin@example.org');
});

test('insertion into an empty object stays valid JSON', () => {
  const out = editJsonc('{}', ['securityContact'], null);
  assert.equal(valueOf(out, 'securityContact'), null);
  const errors: unknown[] = [];
  parseTree(out, errors);
  assert.deepEqual(errors, []);
});

test('updates an existing value in place, without duplicating the key', () => {
  const withValue = `{
  // keep me
  "securityContact": "old@example.org"
}`;
  const out = editJsonc(withValue, ['securityContact'], 'new@example.org');
  assert.equal(valueOf(out, 'securityContact'), 'new@example.org');
  assert.match(out, /\/\/ keep me/);
  assert.equal(out.split('"securityContact"').length - 1, 1);
});

test('replaces null with a string and back to null when cleared', () => {
  const file = `{\n  "title": "Etherpad",\n  "securityContact": null\n}`;
  const set = editJsonc(file, ['securityContact'], 'sec@example.org');
  assert.equal(valueOf(set, 'securityContact'), 'sec@example.org');
  const cleared = editJsonc(set, ['securityContact'], null);
  assert.equal(valueOf(cleared, 'securityContact'), null);
  assert.match(cleared, /"securityContact": null/);
});

test('the inserted file parses to the expected object', () => {
  // The server reads settings.json with jsonc-parser too, so what the form
  // writes must be readable by it.
  const out = editJsonc(OLD_FILE, ['securityContact'], 'sec@example.org');
  const value = getNodeValue(parseTree(out, [], { allowTrailingComma: true })) as
      Record<string, unknown>;
  assert.equal(value.title, 'Etherpad');
  assert.equal(value.ssl, true);
  assert.equal(value.securityContact, 'sec@example.org');
});
