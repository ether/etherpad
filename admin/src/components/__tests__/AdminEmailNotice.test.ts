import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'fs';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';
import {
  adminEmailNoticeVariant,
  readAdminEmailNoticeDismissed,
  writeAdminEmailNoticeDismissed,
} from '../adminEmailNotice.ts';

// Issue #8791: prompt admins to set adminEmail (and mail) so they hear
// about releases and security advisories. The variant/dismissal logic is
// pure and tested directly; the component itself is checked on source, in
// the same spirit as SecurityContactNotice.test.ts (zustand's server
// snapshot makes an SSR render see only the initial state).

test('no prompt before the server reports, or when fully configured', () => {
  assert.equal(adminEmailNoticeVariant(null, null), null);
  assert.equal(adminEmailNoticeVariant(null, false), null);
  assert.equal(adminEmailNoticeVariant(true, true), null);
  // Email set, mail state not reported yet: wait rather than guess.
  assert.equal(adminEmailNoticeVariant(true, null), null);
});

test('missing adminEmail prompts for an address, whatever mail says', () => {
  assert.equal(adminEmailNoticeVariant(false, true), 'no-email');
  assert.equal(adminEmailNoticeVariant(false, false), 'no-email');
  assert.equal(adminEmailNoticeVariant(false, null), 'no-email');
});

test('adminEmail without mail prompts about log-only notifications', () => {
  assert.equal(adminEmailNoticeVariant(true, false), 'no-mail');
});

test('no prompt when updates.tier is off, since no mail is ever sent', () => {
  assert.equal(adminEmailNoticeVariant(false, false, 'off'), null);
  assert.equal(adminEmailNoticeVariant(true, false, 'off'), null);
  // Other tiers (and not-yet-reported) keep the existing behaviour.
  assert.equal(adminEmailNoticeVariant(false, false, 'notify'), 'no-email');
  assert.equal(adminEmailNoticeVariant(false, false, null), 'no-email');
});

test('dismissal is remembered per variant', () => {
  const backing = new Map<string, string>();
  const storage = {
    getItem: (k: string) => backing.get(k) ?? null,
    setItem: (k: string, v: string) => { backing.set(k, v); },
  };
  assert.equal(readAdminEmailNoticeDismissed('no-email', storage), false);
  writeAdminEmailNoticeDismissed('no-email', storage);
  assert.equal(readAdminEmailNoticeDismissed('no-email', storage), true);
  // Dismissing one gap must not silence the other.
  assert.equal(readAdminEmailNoticeDismissed('no-mail', storage), false);
  writeAdminEmailNoticeDismissed('no-mail', storage);
  assert.equal(readAdminEmailNoticeDismissed('no-mail', storage), true);
});

test('dismissal storage failures never throw', () => {
  const broken = {
    getItem: () => { throw new Error('denied'); },
    setItem: () => { throw new Error('denied'); },
  };
  assert.equal(readAdminEmailNoticeDismissed('no-email', broken), false);
  writeAdminEmailNoticeDismissed('no-email', broken);
});

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, '..', '..', '..', '..');
const read = (rel: string) => readFileSync(join(repoRoot, rel), 'utf8');
const src = read('admin/src/components/AdminEmailNotice.tsx');
const en = JSON.parse(read('src/locales/en.json')) as Record<string, string>;

test('every string the notice shows comes from en.json', () => {
  const keys = [...src.matchAll(/'((?:adminEmail|update\.off)\.[^']+)'/g)].map((m) => m[1]);
  assert.ok(keys.length >= 8, `expected several translated strings, found ${keys.length}`);
  const missing = [...new Set(keys)].filter((k) => !(k in en));
  assert.deepEqual(missing, [], `missing i18n keys in en.json: ${missing.join(', ')}`);
});

test('no hardcoded user-facing prose in the notice markup', () => {
  const jsx = src.slice(src.indexOf('return ('));
  const textNodes = [...jsx.replace(/\{[^{}]*\}/g, ' ')
      .matchAll(/>([^<>]+)</g)]
      .map((m) => m[1].trim())
      .filter(Boolean);
  assert.deepEqual(textNodes, []);
});

test('the action links to the settings field for the variant shown', () => {
  const action = /<Link\b[^>]*data-testid="admin-email-action"[^>]*>/
      .exec(src)?.[0];
  assert.ok(action, 'no element with data-testid="admin-email-action"');
  assert.match(action, /className="pm-btn pm-btn-primary update-banner-action"/);
  assert.match(action,
      /to=\{settingsFocusUrl\(noEmail \? ADMIN_EMAIL_SETTING : MAIL_HOST_SETTING\)\}/);
});

test('the notice is dismissible and links to the docs', () => {
  assert.match(src, /data-testid="admin-email-dismiss"/);
  assert.match(src, /writeAdminEmailNoticeDismissed\(variant\)/);
  assert.match(src, /href=\{ADMIN_EMAIL_DOCS_URL\}/);
});

test('the component passes updatesTier so tier "off" hides the prompt', () => {
  assert.match(src, /useStore\(\(s\) => s\.updatesTier\)/);
  assert.match(src,
      /adminEmailNoticeVariant\(adminEmailConfigured, mailConfigured, updatesTier\)/);
});

test('dismiss is a regular secondary button, same height as the action', () => {
  // Review on #8804: the old bespoke dismiss style (13px, padding 2px 8px)
  // rendered noticeably shorter than the pm-btn-primary action beside it.
  assert.match(src, /className="pm-btn pm-btn-ghost update-banner-dismiss"/);
  const off = read('admin/src/components/UpdatesOffNotice.tsx');
  assert.match(off, /className="pm-btn pm-btn-ghost update-banner-dismiss"/);
  const css = read('admin/src/index.css');
  const dismiss = /\.update-banner-dismiss \{([^}]*)\}/.exec(css)?.[1] ?? '';
  assert.doesNotMatch(dismiss, /padding|font-size|height/);
});

test('banner buttons wrap below the text on narrow screens', () => {
  const css = read('admin/src/index.css');
  assert.match(css,
      /@media \(max-width: 600px\) \{\s*\.update-banner-off \{ flex-wrap: wrap; \}\s*\}/);
});
