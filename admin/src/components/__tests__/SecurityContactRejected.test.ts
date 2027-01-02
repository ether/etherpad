import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'fs';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';

// #8767: when a security contact is set but the server rejects it, the notice
// must say so and why, instead of "No security contact is configured". The
// server sends reason codes; every code it can send needs a translated
// sentence here, and every new string must exist in en.json.

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, '..', '..', '..', '..');
const read = (rel: string) => readFileSync(join(repoRoot, rel), 'utf8');

const en = JSON.parse(read('src/locales/en.json')) as Record<string, string>;
const notice = read('admin/src/components/SecurityContactNotice.tsx');
const server = read('src/node/utils/securityContacts.ts');

// The codes in the server's SecurityContactRejectionReason union.
const unionSrc = /export type SecurityContactRejectionReason =([^;]+);/.exec(server)?.[1] ?? '';
const serverCodes = [...unionSrc.matchAll(/'([a-z-]+)'/g)].map((m) => m[1]);

// The reason → i18n key map in the notice.
const mapSrc = /REJECTION_REASON_I18N_KEY[^=]*=\s*\{([\s\S]*?)\};/.exec(notice)?.[1] ?? '';
const mapped = Object.fromEntries(
    [...mapSrc.matchAll(/'([a-z-]+)':\s*'([^']+)'/g)].map((m) => [m[1], m[2]]));

test('the server sends a known set of reason codes', () => {
  assert.ok(serverCodes.length >= 10, `found only ${serverCodes.length} codes`);
});

test('every server reason code has a translated sentence', () => {
  const missing = serverCodes.filter((code) => !(code in mapped));
  assert.deepEqual(missing, [], `no i18n key for: ${missing.join(', ')}`);
  const unknownKeys = Object.values(mapped).filter((key) => !(key in en));
  assert.deepEqual(unknownKeys, [], `missing in en.json: ${unknownKeys.join(', ')}`);
});

test('a rejected contact gets its own heading, not "no contact is configured"', () => {
  // The heading picks the plain "not configured" text only when nothing was
  // rejected, and otherwise one of the two rejected headings.
  assert.match(notice,
      /!someRejected \? t\('security\.contact\.notice'\)\s*: configured \? t\('security\.contact\.partlyRejected\.notice'\)\s*: t\('security\.contact\.rejected\.notice'\)/);
  // ...and the list of reasons is shown.
  assert.match(notice, /\{reasonList\}/);
});
