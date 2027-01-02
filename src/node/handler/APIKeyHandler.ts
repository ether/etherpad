import * as absolutePaths from '../utils/AbsolutePaths';
import fs from 'fs';
import log4js from 'log4js';
import randomString from '../utils/randomstring';
import {argv} from '../utils/Cli'
import settings from '../utils/Settings';

const apiHandlerLogger = log4js.getLogger('APIHandler');



export type APIFields = {
  apikey: string;
  api_key: string;
  padID: string;
  padName: string;
  authorization: string;
}

// The key is only valid while authenticationMethod is 'apikey'. It must never
// outlive that setting: an admin can rotate the key or switch to SSO and apply
// the change with the in-process restart, which reloads the settings but keeps
// already-imported modules (and therefore this binding) cached. loadApiKey()
// below is called once during server startup and again on every settings
// reload so a retired key cannot keep authenticating. Importing this module
// deliberately performs no file I/O: the plugin CLI and other tooling import
// shared modules that reach this one without starting a server.
export let apikey:string|null = null;

// Resolved per call rather than at import time, so importing this module does
// not touch the filesystem and a changed --apikey path takes effect on the
// next load.
const apikeyFilename = () => absolutePaths.makeAbsolute(argv.apikey || './APIKEY.txt');

/**
 * (Re)load the API key according to the current settings.
 *
 * Clears the key whenever the instance is not running in apikey mode, so a
 * retired key stops working as soon as the setting is applied.
 *
 * Never throws: a key file that cannot be read or written leaves the instance
 * without an active key (requests then fail closed) and is reported through
 * the log. Callers include the in-process restart paths, where a rejected
 * promise would surface as an unhandled rejection.
 */
export const loadApiKey = (): void => {
  if (settings.authenticationMethod !== 'apikey') {
    apikey = null;
    return;
  }
  const filename = apikeyFilename();
  try {
    apikey = fs.readFileSync(filename, 'utf8');
    apiHandlerLogger.info(`Api key file read from: "${filename}"`);
    return;
  } catch (e:any) {
    // Only a missing file justifies creating one. Any other read error (no
    // permission, wrong type, ...) leaves the instance keyless instead of
    // replacing a file we could not inspect.
    if (e?.code !== 'ENOENT') {
      apikey = null;
      apiHandlerLogger.error(
          `Could not read API key file "${filename}": ${e?.message ?? e}. ` +
          'No API key is active.');
      return;
    }
  }

  // The file is missing: generate a key locally and persist it. The key only
  // becomes active once it has been written, so a failed write cannot leave an
  // unpersisted key in memory.
  const generated = randomString(32);
  try {
    // Exclusive creation: never replace a key file that appeared in the
    // meantime (or one another process created concurrently).
    fs.writeFileSync(filename, generated, {encoding: 'utf8', flag: 'wx'});
  } catch (e:any) {
    if (e?.code === 'EEXIST') {
      // Someone else created the file first; use theirs.
      try {
        apikey = fs.readFileSync(filename, 'utf8');
        apiHandlerLogger.info(`Api key file read from: "${filename}"`);
        return;
      } catch (readErr:any) {
        apikey = null;
        apiHandlerLogger.error(
            `Could not read API key file "${filename}": ${readErr?.message ?? readErr}. ` +
            'No API key is active.');
        return;
      }
    }
    apikey = null;
    apiHandlerLogger.error(
        `Could not create API key file "${filename}": ${e?.message ?? e}. ` +
        'No API key is active.');
    return;
  }
  apikey = generated;
  apiHandlerLogger.info(
      `Api key file "${filename}" not found.  Created with random contents.`);
};

/**
 * The currently active API key, or null when apikey auth is off / no key is
 * loaded. Always read through this instead of caching the value elsewhere.
 */
export const getApiKey = (): string|null => apikey;
