'use strict';

// bin/plugins/checkPlugin.ts runs daily in `autopush` mode against every
// ether/ep_* plugin (see .github/workflows/update-plugins.yml). A push to a
// plugin's default branch triggers its release, which can only bump a valid
// semver version, so checkPlugin must refuse to change or push anything when
// the version is invalid.

import {strict as assert} from 'assert';
import * as childProcess from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  STOCK_LEGACY_CONFIG, dropPnpmPin, flatConfigDevDepBumps, syncEslintConfig,
} from '../../../../bin/plugins/pluginLint';

const REPO_ROOT = path.resolve(__dirname, '..', '..', '..', '..');
const BIN_DIR = path.join(REPO_ROOT, 'bin');

const git = (cwd: string, ...args: string[]) =>
  childProcess.execFileSync('git', args, {cwd, encoding: 'utf8'}).trim();

describe(__filename, function () {
  this.timeout(60000);
  let tmp: string;
  let plugin: string;
  let remote: string;

  beforeEach(function () {
    // Next to the core checkout rather than in os.tmpdir(): checkPlugin takes
    // the plugin as a path relative to the checkout's parent, and on Windows
    // the temp dir can be on another drive, where no relative path exists.
    tmp = fs.mkdtempSync(path.join(path.dirname(REPO_ROOT), '.checkPlugin-test-'));
    remote = path.join(tmp, 'remote.git');
    plugin = path.join(tmp, 'ep_test_invalid_version');
    git(tmp, 'init', '-q', '--bare', '-b', 'main', remote);
    git(tmp, 'clone', '-q', remote, plugin);
    git(plugin, 'config', 'user.name', 'test');
    git(plugin, 'config', 'user.email', 'test@example.com');
    git(plugin, 'checkout', '-q', '-b', 'main');
    fs.writeFileSync(path.join(plugin, 'package.json'),
        `${JSON.stringify({name: 'ep_test_invalid_version', version: '1.2'}, null, 2)}\n`);
    git(plugin, 'add', '-A');
    git(plugin, 'commit', '-q', '-m', 'init');
    git(plugin, 'push', '-q', '-u', 'origin', 'main');
  });

  afterEach(function () {
    fs.rmSync(tmp, {recursive: true, force: true});
  });

  it('autopush stops without changing or pushing a plugin with an invalid version', function () {
    const before = git(remote, 'rev-parse', 'main');
    // checkPlugin resolves the plugin as a sibling of the core checkout.
    const name = path.relative(path.dirname(REPO_ROOT), plugin);
    const res = childProcess.spawnSync(
        process.execPath, ['--import', 'tsx', './plugins/checkPlugin.ts', name, 'autopush'],
        {cwd: BIN_DIR, encoding: 'utf8'});
    assert.notEqual(res.status, 0, `checkPlugin should fail:\n${res.stdout}\n${res.stderr}`);
    assert.match(`${res.stdout}\n${res.stderr}`, /version '1\.2' is not valid semver/);
    assert.equal(git(plugin, 'status', '--porcelain'), '');
    assert.equal(git(remote, 'rev-parse', 'main'), before);
  });
});

// The plugin fleet is on ESLint 9 with a flat config (eslint.config.mjs). The
// daily sync must not put back the legacy .eslintrc.cjs, the TypeScript 7
// Dependabot ignore, or a pnpm setup that clashes with the plugin.
describe(`${__filename} templates`, function () {
  const LIB = path.join(REPO_ROOT, 'bin', 'plugins', 'lib');
  const read = (f: string) => fs.readFileSync(path.join(LIB, f), 'utf8');
  const silent = {info: () => {}, warn: () => {}};
  let dir: string;

  beforeEach(function () {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'checkPlugin-eslint-'));
  });

  afterEach(function () {
    fs.rmSync(dir, {recursive: true, force: true});
  });

  it('ships a flat ESLint config and no legacy one', function () {
    assert.match(read('eslint.config.mjs'), /eslint-config-etherpad\/flat\/plugin\.js/);
    assert.equal(fs.existsSync(path.join(LIB, 'eslintrc.cjs')), false);
  });

  it('dependabot.yml keeps TypeScript below 7', function () {
    assert.match(read('dependabot.yml'),
        /- dependency-name: "typescript"\s+versions: \[">=7"\]/);
  });

  it('no workflow pins a pnpm version', function () {
    for (const f of fs.readdirSync(LIB).filter((f) => f.endsWith('.yml'))) {
      const yml = read(f);
      const blocks = yml.split(/\n(?=\s*-)/).filter((b) => b.includes('pnpm/action-setup'));
      for (const b of blocks) {
        // `version:` together with a packageManager field fails with
        // "Multiple versions of pnpm specified".
        assert.doesNotMatch(b, /^\s*version:/m, `${f} pins pnpm:\n${b}`);
      }
    }
  });

  it('agents-rules.yml checks the shared AGENTS.md block against core', function () {
    const block = read('agents-shared-rules.md');
    assert.match(block, /^<!-- BEGIN etherpad-shared-rules -->\n/);
    assert.match(block, /\n<!-- END etherpad-shared-rules -->\n$/);
    assert.match(block, /https:\/\/github\.com\/ether\/etherpad\/blob\/develop\/AGENTS\.md/);
    const yml = read('agents-rules.yml');
    assert.match(yml, /raw\.githubusercontent\.com\/ether\/etherpad\/develop\/bin\/plugins\/lib\/agents-shared-rules\.md/);
    assert.match(yml, /diff -u/);
    // Runs from the base branch and never checks out the pull request.
    assert.match(yml, /^  pull_request_target:$/m);
    assert.doesNotMatch(yml, /actions\/checkout/);
  });

  it('test-and-release.yml tests pull requests but publishes only from a push', function () {
    const yml = read('test-and-release.yml');
    // Fork pull requests have no push run in the plugin repo, so the tests
    // have to run on pull_request. pull_request_target would run fork code
    // with the repo's secrets.
    assert.match(yml, /^  pull_request:$/m);
    assert.doesNotMatch(yml, /^  pull_request_target:/m);
    // The default token is read-only; only the release job may write.
    assert.match(yml, /^permissions:\n  contents: read\n\n/m);
    const release = yml.slice(yml.indexOf('\n  release:\n'));
    assert.match(release, /if: \$\{\{ github\.event_name != 'pull_request' && /);
    assert.match(release, /id-token: write/);
  });

  it('lint.yml takes pnpm from core, not from the plugin', function () {
    const yml = read('lint.yml');
    assert.match(yml, /repository: ether\/etherpad\n\s+path: core\n/);
    assert.match(yml, /package_json_file: \.\/core\/package\.json/);
    assert.match(yml, /working-directory: plugin\n\s+run: pnpm run lint/);
  });

  it('keeps an existing flat config and removes a leftover .eslintrc.cjs', function () {
    fs.writeFileSync(path.join(dir, 'eslint.config.mjs'), 'export default [];\n');
    fs.writeFileSync(path.join(dir, '.eslintrc.cjs'), STOCK_LEGACY_CONFIG);
    const res = syncEslintConfig(dir, read('eslint.config.mjs'), true, silent);
    assert.deepEqual(res, {removed: ['.eslintrc.cjs'], wroteFlatConfig: false, usesFlatConfig: true});
    assert.equal(fs.readFileSync(path.join(dir, 'eslint.config.mjs'), 'utf8'),
        'export default [];\n');
    assert.equal(fs.existsSync(path.join(dir, '.eslintrc.cjs')), false);
  });

  it('moves a stock legacy config to the flat config', function () {
    fs.writeFileSync(path.join(dir, '.eslintrc.cjs'), STOCK_LEGACY_CONFIG);
    const res = syncEslintConfig(dir, read('eslint.config.mjs'), true, silent);
    assert.deepEqual(res, {removed: ['.eslintrc.cjs'], wroteFlatConfig: true, usesFlatConfig: true});
    assert.equal(fs.readFileSync(path.join(dir, 'eslint.config.mjs'), 'utf8'),
        read('eslint.config.mjs'));
    assert.equal(fs.existsSync(path.join(dir, '.eslintrc.cjs')), false);
  });

  it('adds the flat config to a plugin with no ESLint config', function () {
    const res = syncEslintConfig(dir, read('eslint.config.mjs'), true, silent);
    assert.deepEqual(res, {removed: [], wroteFlatConfig: true, usesFlatConfig: true});
    assert.deepEqual(fs.readdirSync(dir), ['eslint.config.mjs']);
  });

  it('leaves a customised legacy config alone', function () {
    const custom = `${STOCK_LEGACY_CONFIG}module.exports.rules = {};\n`;
    fs.writeFileSync(path.join(dir, '.eslintrc.cjs'), custom);
    const res = syncEslintConfig(dir, read('eslint.config.mjs'), true, silent);
    // Not on a flat config, so the caller must not move it to ESLint 9.
    assert.deepEqual(res, {removed: [], wroteFlatConfig: false, usesFlatConfig: false});
    assert.deepEqual(fs.readdirSync(dir), ['.eslintrc.cjs']);
  });

  it('keeps a customised legacy config next to a flat config', function () {
    const custom = `${STOCK_LEGACY_CONFIG}module.exports.rules = {};\n`;
    fs.writeFileSync(path.join(dir, 'eslint.config.mjs'), 'export default [];\n');
    fs.writeFileSync(path.join(dir, '.eslintrc.cjs'), custom);
    const res = syncEslintConfig(dir, read('eslint.config.mjs'), true, silent);
    assert.deepEqual(res, {removed: [], wroteFlatConfig: false, usesFlatConfig: true});
    assert.equal(fs.readFileSync(path.join(dir, '.eslintrc.cjs'), 'utf8'), custom);
  });

  it('raises ESLint to 9 for a flat config but keeps newer pins', function () {
    assert.deepEqual(flatConfigDevDepBumps({'eslint': '^8.57.1'}),
        {'eslint': '^9.39.5', 'eslint-config-etherpad': '^5.0.4'});
    assert.deepEqual(flatConfigDevDepBumps({
      'eslint': '^10.15.0', 'eslint-config-etherpad': '^5.0.4',
    }), {});
    assert.deepEqual(flatConfigDevDepBumps(undefined),
        {'eslint': '^9.39.5', 'eslint-config-etherpad': '^5.0.4'});
  });

  it('changes nothing without autofix', function () {
    fs.writeFileSync(path.join(dir, 'eslint.config.mjs'), 'export default [];\n');
    fs.writeFileSync(path.join(dir, '.eslintrc.cjs'), STOCK_LEGACY_CONFIG);
    syncEslintConfig(dir, read('eslint.config.mjs'), false, silent);
    assert.deepEqual(fs.readdirSync(dir).sort(), ['.eslintrc.cjs', 'eslint.config.mjs']);
  });

  it('drops a plugin pnpm pin', function () {
    const pkg: any = {name: 'ep_x', packageManager: 'pnpm@10.33.0'};
    assert.equal(dropPnpmPin(pkg, true, silent), true);
    assert.equal('packageManager' in pkg, false);
    const yarn: any = {packageManager: 'yarn@4.0.0'};
    assert.equal(dropPnpmPin(yarn, true, silent), false);
    assert.equal(yarn.packageManager, 'yarn@4.0.0');
  });
});
