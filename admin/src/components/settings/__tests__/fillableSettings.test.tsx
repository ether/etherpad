import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { I18nextProvider } from 'react-i18next';
import i18next from 'i18next';

// templateComments.ts reads the settings.json.template that Vite inlines at
// build time; provide an empty one so the module can be imported under tsx.
(globalThis as Record<string, unknown>).__SETTINGS_TEMPLATE__ = '{}';

i18next.init({
  lng: 'en',
  resources: {
    en: {
      translation: {
        'security.contact.usage': 'PUBLIC ADDRESS WARNING',
        'security.contact.fieldLabel': 'FIELD LABEL',
        'adminEmail.usage': 'ADMIN EMAIL WARNING',
        'adminEmail.fieldLabel': 'ADMIN EMAIL LABEL',
      },
    },
  },
  interpolation: { escapeValue: false },
});

const { JsoncNode } = await import('../JsoncNode.tsx');
const { parseTree } = await import('jsonc-parser');
const { useStore } = await import('../../../store/store.ts');
const { ensureFocusTargetExists } = await import('../fillableSettings.ts');
const { editJsonc } = await import('../jsoncEdit.ts');

const renderSection = (text: string, key: string) => {
  useStore.getState().setSettings(text);
  const tree = parseTree(text, [], { allowTrailingComma: true })!;
  const prop = (tree.children ?? []).find((p) =>
      p.type === 'property' && String(p.children?.[0]?.value) === key)!;
  return renderToStaticMarkup(React.createElement(I18nextProvider, { i18n: i18next },
    React.createElement(JsoncNode, {
      node: prop.children![1],
      property: prop,
      text,
      suppressOwnHeader: true,
      onEdit: () => {},
    })));
};

const renderRow = (text: string, key: string) => {
  useStore.getState().setSettings(text);
  const tree = parseTree(text, [], { allowTrailingComma: true })!;
  const prop = (tree.children ?? []).find((p) =>
      p.type === 'property' && String(p.children?.[0]?.value) === key)!;
  return renderToStaticMarkup(React.createElement(I18nextProvider, { i18n: i18next },
    React.createElement(JsoncNode, {
      node: prop.children![1],
      property: prop,
      text,
      onEdit: () => {},
    })));
};

test('a null securityContact renders an editable input, not a read-only chip', () => {
  const html = renderRow('{\n  "securityContact": null\n}', 'securityContact');
  assert.match(html, /id="field-securityContact"/);
  assert.match(html, /class="settings-widget settings-widget-string"/);
  assert.doesNotMatch(html, /settings-widget-null/);
  // The curated warning sits next to the field.
  assert.match(html, /PUBLIC ADDRESS WARNING/);
});

test('a configured securityContact renders its value', () => {
  const html = renderRow('{\n  "securityContact": "sec@example.org"\n}', 'securityContact');
  assert.match(html, /id="field-securityContact"/);
  assert.match(html, /value="sec@example\.org"/);
});

test('the field label is translated when the file documents nothing', () => {
  const html = renderRow('{\n  "securityContact": null\n}', 'securityContact');
  // No comment in this file, so the humanized key name ("Security Contact")
  // would leak English; the i18n label takes its place instead.
  assert.match(html, />FIELD LABEL</);
  assert.doesNotMatch(html, /Security [Cc]ontact/);
});

test('the translated label wins even when the file documents the key', () => {
  // The template comment is a whole sentence — far too long for a label — so
  // this key always uses the short translated label; the comment's explanation
  // stays in the help slot below the control.
  const text = '{\n  /* Who to report security problems to. */\n  "securityContact": null\n}';
  const html = renderRow(text, 'securityContact');
  assert.match(html, />FIELD LABEL</);
  assert.doesNotMatch(html, /Who to report security problems to/);
});

test('a null adminEmail renders an editable input, not a read-only chip', () => {
  // Issue #8791: the home-page prompt links here, so the field it lands on
  // must be typeable even though the shipped template holds null.
  const html = renderRow('{\n  "adminEmail": null\n}', 'adminEmail');
  assert.match(html, /id="field-adminEmail"/);
  assert.match(html, /class="settings-widget settings-widget-string"/);
  assert.doesNotMatch(html, /settings-widget-null/);
  assert.match(html, /ADMIN EMAIL WARNING/);
  assert.match(html, />ADMIN EMAIL LABEL</);
});

test('other null settings keep the read-only chip', () => {
  const html = renderRow('{\n  "title": null\n}', 'title');
  assert.match(html, /settings-widget-null/);
  assert.doesNotMatch(html, /<input/);
});

test('null mail.host/mail.from leaves render editable inputs, not chips', () => {
  const text = '{\n  "mail": {\n    "host": null,\n    "from": null\n  }\n}';
  const html = renderSection(text, 'mail');
  assert.match(html, /id="field-mail\.host"/);
  assert.match(html, /id="field-mail\.from"/);
  assert.equal(html.match(/settings-widget-string/g)?.length, 2);
  assert.doesNotMatch(html, /settings-widget-null/);
});

test('focusing mail.host with no mail block adds nested host and from nulls', () => {
  const next = ensureFocusTargetExists('{\n  "title": "x"\n}', 'mail.host');
  assert.doesNotMatch(next, /"mail\.host"/);
  const parsed = JSON.parse(next);
  assert.deepEqual(parsed.mail, { host: null, from: null });
  assert.equal(parsed.title, 'x');
  const html = renderSection(next, 'mail');
  console.log('HTML (no block):', html);
  assert.equal(html.match(/settings-widget-string/g)?.length ?? 0, 2);
  assert.equal(html.match(/ id="field-mail\.(host|from)"/g)?.length ?? 0, 2);
});

test('focusing mail.host when mail is null replaces it with the full object', () => {
  const next = ensureFocusTargetExists('{\n  "title": "x",\n  "mail": null\n}', 'mail.host');
  assert.doesNotMatch(next, /"mail\.host"/);
  assert.deepEqual(JSON.parse(next).mail, { host: null, from: null });
  const html = renderSection(next, 'mail');
  console.log('HTML (mail null):', html);
  assert.equal(html.match(/settings-widget-string/g)?.length ?? 0, 2);
  assert.equal(html.match(/ id="field-mail\.(host|from)"/g)?.length ?? 0, 2);
});

test('focusing mail.host when mail only has one leaf adds the missing leaf', () => {
  const next = ensureFocusTargetExists(
      '{\n  "mail": {\n    "host": null\n  }\n}', 'mail.host');
  assert.deepEqual(JSON.parse(next).mail, { host: null, from: null });
  const nextFrom = ensureFocusTargetExists(
      '{\n  "mail": {\n    "host": null\n  }\n}', 'mail.from');
  assert.deepEqual(JSON.parse(nextFrom).mail, { host: null, from: null });
});

test('focusing an existing mail block leaves it untouched', () => {
  const text = '{\n  "mail": {\n    "host": "smtp.example.org",\n    "from": "x@example.org"\n  }\n}';
  assert.equal(ensureFocusTargetExists(text, 'mail.host'), text);
});

test('focusing a top-level key keeps the old behaviour', () => {
  const next = ensureFocusTargetExists('{\n  "title": "x"\n}', 'adminEmail');
  assert.deepEqual(JSON.parse(next), { title: 'x', adminEmail: null });
  assert.equal(ensureFocusTargetExists('{\n  "adminEmail": null\n}', 'adminEmail'),
      '{\n  "adminEmail": null\n}');
});

test('focusing a non-fillable key changes nothing (never writes a dotted key)', () => {
  const text = '{\n  "title": "x"\n}';
  assert.equal(ensureFocusTargetExists(text, 'some.other'), text);
});

test('typing mail.host writes the nested leaf: no root dotted key appears', () => {
  const start = ensureFocusTargetExists('{\n  "title": "x"\n}', 'mail.host');
  const edited = editJsonc(start, ['mail', 'host'], 'smtp.example.org');
  assert.doesNotMatch(edited, /"mail\.host"/);
  const parsed = JSON.parse(edited);
  assert.equal(parsed.mail.host, 'smtp.example.org');
  assert.equal(parsed.mail.from, null);
  const html = renderSection(edited, 'mail');
  assert.match(html, /value="smtp\.example\.org"/);
  assert.doesNotMatch(html, /settings-widget-null/);
});
