'use strict';

import {strict as assert} from 'assert';
import {promises as fs} from 'fs';
import os from 'os';
import path from 'path';
import {createInstalledPluginsState} from '../../../static/js/pluginfw/installedPluginsState';

const list = (...names: string[]) =>
  JSON.stringify({plugins: names.map((name) => ({name, version: '1.0.0'}))});

describe(__filename, function () {
  let root: string;
  let primary: string;
  let fallback: string;

  beforeEach(async function () {
    // realpath, because os.tmpdir() is behind a symlink on macOS.
    root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'ep-plugin-state-')));
    primary = path.join(root, 'var', 'installed_plugins.json');
    fallback = path.join(root, 'plugin_packages', '.installed_plugins.json');
    await fs.mkdir(path.dirname(primary));
  });

  afterEach(async function () {
    await fs.rm(root, {recursive: true, force: true});
  });

  // chmod does not stop root, so simulate the read-only var/ instead.
  const readOnlyPrimary = () => createInstalledPluginsState(primary, fallback, {
    ...fs,
    writeFile: (async (file: string, data: string) => {
      if (path.dirname(file) === path.dirname(primary)) throw Object.assign(new Error('read-only'), {code: 'EROFS'});
      await fs.writeFile(file, data);
    }) as typeof fs.writeFile,
  });

  const names = async (state: ReturnType<typeof createInstalledPluginsState>) =>
    (await state.read())?.plugins.map((p) => p.name);

  it('returns null if there is no list at all', async function () {
    assert.equal(await createInstalledPluginsState(primary, fallback).read(), null);
  });

  it('creates the plugin directory for the fallback if it is missing', async function () {
    const state = readOnlyPrimary();
    await state.write(list('ep_align'));
    assert.deepEqual(await names(state), ['ep_align']);
  });

  it('does not bring back a removed plugin from a read-only primary list', async function () {
    await fs.writeFile(primary, list('ep_align', 'ep_markdown'));
    await readOnlyPrimary().write(list('ep_align'));
    // A new instance stands for the restart.
    assert.deepEqual(await names(readOnlyPrimary()), ['ep_align']);
  });

  it('removes the fallback once the primary can be written again', async function () {
    await readOnlyPrimary().write(list('ep_align'));
    const state = createInstalledPluginsState(primary, fallback);
    await state.write(list('ep_markdown'));
    await assert.rejects(fs.access(fallback), {code: 'ENOENT'});
    assert.deepEqual(await names(state), ['ep_markdown']);
  });

  it('uses the primary list if the fallback is damaged', async function () {
    await fs.writeFile(primary, list('ep_align'));
    await fs.mkdir(path.dirname(fallback));
    await fs.writeFile(fallback, '{"plugins":[');
    assert.deepEqual(await names(createInstalledPluginsState(primary, fallback)), ['ep_align']);
  });

  it('keeps the previous list if a write stops half way', async function () {
    await fs.writeFile(primary, list('ep_align'));
    const fullDisk = createInstalledPluginsState(primary, fallback, {
      ...fs,
      writeFile: (async (file: string, data: string) => {
        await fs.writeFile(file, data.slice(0, 10));
        throw Object.assign(new Error('disk full'), {code: 'ENOSPC'});
      }) as typeof fs.writeFile,
    });
    await assert.rejects(fullDisk.write(list('ep_markdown')), {code: 'ENOSPC'});
    assert.deepEqual(await names(fullDisk), ['ep_align']);
    assert.deepEqual(await fs.readdir(path.dirname(primary)), ['installed_plugins.json']);
    assert.deepEqual(await fs.readdir(path.dirname(fallback)), []);
  });

  const stuckFallback = (writable: boolean) => createInstalledPluginsState(primary, fallback, {
    ...fs,
    unlink: (async (file: string) => {
      if (file === fallback) throw Object.assign(new Error('not permitted'), {code: 'EPERM'});
      await fs.unlink(file);
    }) as typeof fs.unlink,
    writeFile: (async (file: string, data: string) => {
      if (!writable && path.dirname(file) === path.dirname(fallback)) {
        throw Object.assign(new Error('read-only'), {code: 'EROFS'});
      }
      await fs.writeFile(file, data);
    }) as typeof fs.writeFile,
  });

  it('updates a fallback that cannot be removed', async function () {
    await readOnlyPrimary().write(list('ep_align'));
    const state = stuckFallback(true);
    await state.write(list('ep_markdown'));
    assert.deepEqual(await names(state), ['ep_markdown']);
  });

  it('fails a write that the next read would not see', async function () {
    await readOnlyPrimary().write(list('ep_align'));
    await assert.rejects(stuckFallback(false).write(list('ep_markdown')), {code: 'EROFS'});
  });

  it('writes through a symlinked primary', async function () {
    const real = path.join(root, 'real.json');
    await fs.writeFile(real, list('ep_align'));
    await fs.symlink(real, primary);
    await createInstalledPluginsState(primary, fallback).write(list('ep_markdown'));
    assert.equal((await fs.lstat(primary)).isSymbolicLink(), true);
    assert.equal((await fs.readFile(real)).toString(), list('ep_markdown'));
  });

  for (const entry of ['null', '{}', '{"name":""}', '{"name":"ep_align","version":1}']) {
    it(`uses the primary list if the fallback has the entry ${entry}`, async function () {
      await fs.writeFile(primary, list('ep_align'));
      await fs.mkdir(path.dirname(fallback));
      await fs.writeFile(fallback, `{"plugins":[${entry}]}`);
      assert.deepEqual(await names(createInstalledPluginsState(primary, fallback)), ['ep_align']);
    });
  }

  for (const contents of ['', '{"plugins":[', 'null', '{}', '{"plugins":[null]}']) {
    it(`throws and keeps the file if the only list is ${JSON.stringify(contents)}`,
        async function () {
          await fs.writeFile(primary, contents);
          await assert.rejects(createInstalledPluginsState(primary, fallback).read(),
              /Unable to read the list of installed plugins/);
          assert.equal((await fs.readFile(primary)).toString(), contents);
        });
  }
});
