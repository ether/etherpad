'use strict';

// Storage for the list of installed plugins. Normally that is
// var/installed_plugins.json (the primary). If var/ cannot be written, the list
// goes to a file on the plugin volume instead (the fallback).
//
// The fallback only exists while the primary is behind: it is written when a
// write to the primary fails and removed by the next one that succeeds. It
// therefore wins over the primary when both are there.

import log4js from 'log4js';
import {promises as fsPromises} from 'fs';
import {randomUUID} from 'crypto';
import path from 'path';
import {PackageData} from '../../../node/types/PackageInfo';

const logger = log4js.getLogger('plugins');

export type InstalledPlugins = {plugins: PackageData[]};

type StateFs = Pick<typeof fsPromises,
    'readFile' | 'writeFile' | 'mkdir' | 'unlink' | 'rename' | 'realpath'>;

const isMissing = (err: unknown) => (err as NodeJS.ErrnoException).code === 'ENOENT';

// The version may be absent: the installer then takes the latest one.
const assertValid = (state: any) => {
  if (!Array.isArray(state?.plugins)) throw new Error('"plugins" is not an array');
  state.plugins.forEach((plugin: any, i: number) => {
    if (typeof plugin?.name !== 'string' || plugin.name === '' ||
        (plugin.version != null && typeof plugin.version !== 'string')) {
      throw new Error(`invalid entry at plugins[${i}]`);
    }
  });
};

export const createInstalledPluginsState = (
  primaryPath: string, fallbackPath: string, fs: StateFs = fsPromises) => {
  /**
   * Returns null only if neither file exists. Throws if there is a file but none
   * that can be used, so that a damaged list is not mistaken for a first boot.
   */
  const read = async (): Promise<InstalledPlugins | null> => {
    const failures: string[] = [];
    for (const filename of [fallbackPath, primaryPath]) {
      try {
        const state = JSON.parse((await fs.readFile(filename)).toString());
        assertValid(state);
        for (const failure of failures) logger.warn(`Ignoring unusable plugin list ${failure}`);
        return state;
      } catch (err) {
        if (!isMissing(err)) failures.push(`${filename}: ${err}`);
      }
    }
    if (failures.length === 0) return null;
    throw new Error(`Unable to read the list of installed plugins. ${failures.join('; ')}`);
  };

  // Writes to a temporary file first, so that a full disk or a killed process
  // does not leave a truncated list behind.
  const replace = async (filename: string, contents: string) => {
    let target = filename;
    try {
      // Keep a symlink in place and replace the file it points to.
      target = await fs.realpath(filename);
    } catch (err) {
      if (!isMissing(err)) throw err;
    }
    // The leading dot keeps the file out of the plugin linking.
    const tmp = path.join(path.dirname(target), `.${path.basename(target)}.${randomUUID()}.tmp`);
    try {
      await fs.writeFile(tmp, contents);
      try {
        await fs.rename(tmp, target);
      } catch (err) {
        // A file that is a mount point of its own cannot be renamed over.
        if ((err as NodeJS.ErrnoException).code !== 'EBUSY') throw err;
        await fs.writeFile(target, contents);
        await fs.unlink(tmp);
      }
    } catch (err) {
      await fs.unlink(tmp).catch(() => {});
      throw err;
    }
  };

  // The fallback wins over the primary, so it must not stay behind with old
  // contents. Throws if it can neither be removed nor updated.
  const retireFallback = async (contents: string) => {
    try {
      await fs.unlink(fallbackPath);
    } catch (err) {
      if (isMissing(err)) return;
      // A read-only plugin volume also lands here when there is no file at all.
      try {
        await fs.readFile(fallbackPath);
      } catch (readErr) {
        if (isMissing(readErr)) return;
      }
      logger.warn(`Cannot remove ${fallbackPath}, updating it instead: ${err}`);
      await replace(fallbackPath, contents);
    }
  };

  const write = async (contents: string) => {
    try {
      await replace(primaryPath, contents);
    } catch (err) {
      logger.warn(`Cannot write ${primaryPath}; using ${fallbackPath} instead: ${err}`);
      // Installs without any plugin so far may not have the directory yet.
      await fs.mkdir(path.dirname(fallbackPath), {recursive: true});
      await replace(fallbackPath, contents);
      return;
    }
    await retireFallback(contents);
  };

  return {read, write};
};
