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
import path from 'path';
import {PackageData} from '../../../node/types/PackageInfo';

const logger = log4js.getLogger('plugins');

export type InstalledPlugins = {plugins: PackageData[]};

type StateFs = Pick<typeof fsPromises, 'readFile' | 'writeFile' | 'mkdir' | 'unlink'>;

const isMissing = (err: unknown) => (err as NodeJS.ErrnoException).code === 'ENOENT';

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
        if (!Array.isArray(state?.plugins)) throw new Error('"plugins" is not an array');
        for (const failure of failures) logger.warn(`Ignoring unusable plugin list ${failure}`);
        return state;
      } catch (err) {
        if (!isMissing(err)) failures.push(`${filename}: ${err}`);
      }
    }
    if (failures.length === 0) return null;
    throw new Error(`Unable to read the list of installed plugins. ${failures.join('; ')}`);
  };

  const removeFallback = async () => {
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
      logger.error(`Cannot remove ${fallbackPath}, which takes precedence over ` +
          `${primaryPath}. Delete it manually: ${err}`);
    }
  };

  const write = async (contents: string) => {
    try {
      await fs.writeFile(primaryPath, contents);
    } catch (err) {
      logger.warn(`Cannot write ${primaryPath}; using ${fallbackPath} instead: ${err}`);
      // Installs without any plugin so far may not have the directory yet.
      await fs.mkdir(path.dirname(fallbackPath), {recursive: true});
      await fs.writeFile(fallbackPath, contents);
      return;
    }
    await removeFallback();
  };

  return {read, write};
};
