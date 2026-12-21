import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

// Regression tests for the admin loading screen. The admin build has no
// Tailwind, so the component must use real CSS classes defined in index.css.
const componentSrc = readFileSync(
  fileURLToPath(new URL('../LoadingScreen.tsx', import.meta.url)), 'utf8');
const css = readFileSync(fileURLToPath(new URL('../../index.css', import.meta.url)), 'utf8');

test('loading screen does not rely on Tailwind utility classes', () => {
  for (const cls of ['animate-spin', 'inset-0', 'bg-opacity-50',
    '-translate-x-1/2', 'flex-col', 'mt-4', 'border-t-2']) {
    assert.ok(!componentSrc.includes(cls),
      `Tailwind class "${cls}" should not be used (no Tailwind in admin build)`);
  }
});

test('every className used in LoadingScreen.tsx has a rule in index.css', () => {
  const classNames = [...componentSrc.matchAll(/className="([^"]*)"/g)]
    .flatMap(m => m[1].split(/\s+/)).filter(Boolean);
  assert.ok(classNames.length > 0, 'expected at least one className in the component');
  for (const cls of classNames) {
    assert.ok(new RegExp(`\\.${cls.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\w-])`).test(css),
      `class "${cls}" is used in LoadingScreen.tsx but has no .${cls} selector in index.css`);
  }
});

test('loading screen keeps dialog semantics and accessible name/description', () => {
  assert.ok(componentSrc.includes('Dialog.Root'));
  assert.ok(componentSrc.includes('Dialog.Title'));
  assert.ok(componentSrc.includes('Dialog.Description'));
  assert.ok(componentSrc.includes('VisuallyHidden'));
});

test('loading screen shows the animated brand logo and no spinner ring', () => {
  // The SMIL-animated Etherpad logo is the only loading animation shown.
  assert.ok(componentSrc.includes("import brand from './brand.svg'"));
  assert.match(componentSrc, /<img[^>]*src=\{brand\}/);
  // No generic spinner anywhere.
  assert.ok(!componentSrc.includes('loading-screen-spinner'),
    'spinner element should be removed from the component');
  assert.ok(!css.includes('.loading-screen-spinner'),
    'spinner rule should be removed from index.css');
  assert.ok(!/@keyframes\s+loading-screen-spin/.test(css),
    'loading-screen-spin keyframes should be removed');
  assert.ok(!/prefers-reduced-motion/.test(css.slice(css.indexOf('/* Loading screen'), css.indexOf('.dialog-title'))),
    'no reduced-motion block needed once the spinner is gone');
});

test('index.css styles the loading screen overlay and content without a focus box', () => {
  // Overlay dims the page
  const overlay = css.match(/\.loading-screen\s*\{[^}]*\}/);
  assert.ok(overlay, '.loading-screen rule missing');
  assert.match(overlay![0], /position:\s*fixed/);
  assert.match(overlay![0], /background-color:\s*rgba\(0,\s*0,\s*0/);

  // Content is centred and shows no focus ring / box around the logo
  const content = css.match(/\.loading-screen-content\s*\{[^}]*\}/);
  assert.ok(content, '.loading-screen-content rule missing');
  assert.match(content![0], /top:\s*50%/);
  assert.match(content![0], /left:\s*50%/);
  assert.match(content![0], /transform:\s*translate\(-50%,\s*-50%\)/);
  assert.match(content![0], /outline:\s*none/);
  assert.match(content![0], /background:\s*transparent/);
  assert.match(content![0], /border:\s*none/);

  // Logo renders at its natural size: no width rule on it
  const logo = css.match(/\.loading-screen-logo\s*\{[^}]*\}/);
  assert.ok(logo, '.loading-screen-logo rule missing');
  assert.ok(!/width:/.test(logo![0]), 'logo must render at the SVG natural size (no width rule)');
});
