import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'fs';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';

// The home-page security-contact notice is rendered from the zustand store, and
// zustand v5 hands React the *initial* state as its server snapshot — so an SSR
// render here can never see `securityContactConfigured === false`. These checks
// therefore work on the source, in the same spirit as
// src/tests/backend-new/specs/admin-i18n-source-lint.test.ts: the action must be
// styled as a button with the shared classes, and every string it shows must
// come from src/locales/en.json.

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, '..', '..', '..', '..');
const read = (rel: string) => readFileSync(join(repoRoot, rel), 'utf8');

const NOTICE = 'admin/src/components/SecurityContactNotice.tsx';
const en = JSON.parse(read('src/locales/en.json')) as Record<string, string>;

const src = read(NOTICE);
// Comments and JSX expression containers ({...}) removed; what is left between
// tags is literal markup text.
const jsxText = src
  .replace(/\/\*[\s\S]*?\*\//g, '')
  .replace(/\/\/[^\n]*/g, '')
  .replace(/\{[^{}]*\}/g, ' ');

test('the action is a button, not a text link', () => {
  const action = /<Link\b[^>]*data-testid="security-contact-action"[^>]*>/
      .exec(src)?.[0];
  assert.ok(action, 'no element with data-testid="security-contact-action"');
  // Shared button styling used across the admin UI (pads/settings pages).
  assert.match(action, /className="pm-btn pm-btn-primary update-banner-action"/);
  // Still navigates to the settings field, and stays keyboard accessible
  // (a react-router Link renders a real anchor).
  assert.match(action, /\bto=\{settingsFocusUrl\(SECURITY_CONTACT_SETTING\)\}/);
});

test('every string the notice shows comes from en.json', () => {
  const keys = [...src.matchAll(/\bt\('([^']+)'\)/g)].map((m) => m[1]);
  assert.ok(keys.length >= 4, `expected several translated strings, found ${keys.length}`);
  const missing = keys.filter((k) => !(k in en));
  assert.deepEqual(missing, [], `missing i18n keys in en.json: ${missing.join(', ')}`);
});

test('no hardcoded user-facing prose in the notice markup', () => {
  // Text nodes are what sits between > and < once the {...} expressions (all of
  // the copy here) are removed. Anything left would be untranslated prose.
  const jsx = src.slice(src.indexOf('return ('));
  const textNodes = [...jsx.replace(/\{[^{}]*\}/g, ' ')
      .matchAll(/>([^<>]+)</g)]
      .map((m) => m[1].trim())
      .filter(Boolean);
  assert.deepEqual(textNodes, []);
});
