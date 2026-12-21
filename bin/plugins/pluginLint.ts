// Helpers for the parts of checkPlugin.ts that decide a plugin's ESLint config
// and pnpm pin. They only touch the files they are asked about, so the backend
// tests can run them against a scratch directory without installing anything.

import fs from 'node:fs';
import path from 'node:path';
import semver from 'semver';

// File names ESLint 9 reads as a flat config.
export const FLAT_CONFIG_NAMES = [
  'eslint.config.js', 'eslint.config.mjs', 'eslint.config.cjs',
  'eslint.config.ts', 'eslint.config.mts', 'eslint.config.cts',
];

// Legacy (eslintrc) config file names. ESLint 9 ignores all of them.
export const LEGACY_CONFIG_NAMES = [
  '.eslintrc', '.eslintrc.js', '.eslintrc.cjs', '.eslintrc.json', '.eslintrc.yml', '.eslintrc.yaml',
];

// The .eslintrc.cjs that checkPlugin used to write into every plugin. A plugin
// whose legacy config is exactly this can be moved to the flat config with no
// loss; anything else was customised and has to be migrated by hand.
export const STOCK_LEGACY_CONFIG = `'use strict';

// This is a workaround for https://github.com/eslint/eslint/issues/3458
require('eslint-config-etherpad/patch/modern-module-resolution');

module.exports = {
  root: true,
  extends: 'etherpad/plugin',
};
`;

// devDependencies a plugin needs for the flat config in lib/eslint.config.mjs.
export const FLAT_CONFIG_DEV_DEPS = {
  'eslint': '^9.39.5',
  'eslint-config-etherpad': '^5.0.4',
};

type Logger = {info: (m: string) => void, warn: (m: string) => void};

export type EslintConfigResult = {
  // Files that were (or, without autofix, would be) removed.
  removed: string[],
  // True when eslint.config.mjs was (or would be) written from the template.
  wroteFlatConfig: boolean,
  // True when the plugin lints with a flat config afterwards, so it needs at
  // least FLAT_CONFIG_DEV_DEPS. False while a customised legacy config waits
  // to be migrated by hand: moving that plugin to ESLint 9 would stop it
  // reading its own config.
  usesFlatConfig: boolean,
};

const normalize = (s: string) => s.replace(/\r\n/g, '\n').trim();

// Make sure the plugin uses an ESLint flat config:
// - a plugin that already has one keeps it, and a leftover stock legacy config
//   is removed because ESLint 9 ignores it;
// - a plugin with only the stock legacy config, or none at all, gets
//   lib/eslint.config.mjs;
// - a customised legacy config is never removed, only warned about.
// The caller raises the ESLint devDependencies when usesFlatConfig is true.
export const syncEslintConfig = (
    pluginPath: string, flatTemplate: string, autoFix: boolean, logger: Logger,
): EslintConfigResult => {
  const exists = (f: string) => fs.existsSync(path.join(pluginPath, f));
  const flat = FLAT_CONFIG_NAMES.filter(exists);
  const legacy = LEGACY_CONFIG_NAMES.filter(exists);
  const custom = legacy.filter((f) => normalize(
      fs.readFileSync(path.join(pluginPath, f), 'utf8')) !== normalize(STOCK_LEGACY_CONFIG));
  const stock = legacy.filter((f) => !custom.includes(f));
  const result: EslintConfigResult = {removed: [], wroteFlatConfig: false, usesFlatConfig: false};

  const remove = (f: string, why: string) => {
    logger.warn(`${f} ${why}; ${autoFix ? 'removing it' : 'please remove it'}`);
    if (autoFix) fs.rmSync(path.join(pluginPath, f));
    result.removed.push(f);
  };

  if (flat.length > 0) {
    for (const f of stock) remove(f, `is the stock legacy ESLint config and ${flat[0]} exists`);
    if (custom.length > 0) {
      logger.warn(`${custom.join(', ')} is a customised legacy ESLint config that ESLint 9 ` +
                  `ignores; move any rules it still needs into ${flat[0]} and delete it by hand`);
    }
    result.usesFlatConfig = true;
    return result;
  }

  if (custom.length > 0) {
    logger.warn(`${custom.join(', ')} is a customised legacy ESLint config; ` +
                'move it to eslint.config.mjs by hand (ESLint 9 ignores it)');
    return result;
  }

  for (const f of stock) remove(f, 'is the stock legacy ESLint config');
  logger.warn(`eslint.config.mjs not found; ${autoFix ? 'adding' : 'please add'} the template copy`);
  if (autoFix) fs.writeFileSync(path.join(pluginPath, 'eslint.config.mjs'), flatTemplate);
  result.wroteFlatConfig = true;
  result.usesFlatConfig = true;
  return result;
};

// The devDependencies a flat-config plugin is missing or has below
// FLAT_CONFIG_DEV_DEPS. Ranges that are not valid semver are left alone.
export const flatConfigDevDepBumps = (devDeps: {[pkg: string]: string} = {}) => {
  const want: {[pkg: string]: string} = {};
  for (const [pkg, ver] of Object.entries(FLAT_CONFIG_DEV_DEPS)) {
    const got = devDeps[pkg];
    if (got == null) {
      want[pkg] = ver;
    } else if (semver.validRange(got) != null &&
               semver.lt(semver.minVersion(got)!, semver.minVersion(ver)!)) {
      want[pkg] = ver;
    }
  }
  return want;
};

// Plugin CI takes its pnpm version from core's package.json, so a plugin's own
// pnpm pin only makes the plugin run an older (or different) pnpm than core.
// Returns true if the pin was found (and, with autoFix, removed from pkg).
export const dropPnpmPin = (pkg: any, autoFix: boolean, logger: Logger): boolean => {
  let found = false;
  if (typeof pkg.packageManager === 'string' && pkg.packageManager.startsWith('pnpm@')) {
    logger.warn(`package.json pins ${pkg.packageManager} via packageManager; plugin CI uses ` +
                `core's pnpm, so ${autoFix ? 'removing it' : 'please remove it'}`);
    if (autoFix) delete pkg.packageManager;
    found = true;
  }
  if (pkg.devEngines?.packageManager?.name === 'pnpm') {
    // devEngines can carry other settings, so only point it out.
    logger.warn('package.json pins pnpm via devEngines.packageManager; plugin CI uses ' +
                "core's pnpm, please remove it by hand");
  }
  return found;
};
