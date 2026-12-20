import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const here = fileURLToPath(new URL('.', import.meta.url));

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

test('loading screen keeps dialog semantics and accessible name/description', () => {
  assert.ok(componentSrc.includes('Dialog.Root'));
  assert.ok(componentSrc.includes('Dialog.Title'));
  assert.ok(componentSrc.includes('Dialog.Description'));
  assert.ok(componentSrc.includes('VisuallyHidden'));
});

test('index.css styles the loading screen overlay, content, logo and spinner', () => {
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

  // Spinner ring animates
  const spinner = css.match(/\.loading-screen-spinner\s*\{[^}]*\}/);
  assert.ok(spinner, '.loading-screen-spinner rule missing');
  assert.match(spinner![0], /border-radius:\s*50%/);
  assert.match(spinner![0], /animation:/);
  assert.match(css, /@keyframes\s+loading-screen-spin/);

  // Reduced motion: no spin
  assert.match(css, /@media\s*\(prefers-reduced-motion:\s*reduce\)\s*\{[^}]*\.loading-screen-spinner\s*\{\s*animation:\s*none/);

  // Logo is shown
  assert.ok(css.includes('.loading-screen-logo img'));
});
