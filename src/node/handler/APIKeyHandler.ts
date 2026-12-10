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
// below is called at import time and again on every settings reload so a
// retired key cannot keep authenticating.
export let apikey:string|null = null;
const apikeyFilename = absolutePaths.makeAbsolute(argv.apikey || './APIKEY.txt');

/**
 * (Re)load the API key according to the current settings.
 *
 * Clears the key whenever the instance is not running in apikey mode, so a
 * retired key stops working as soon as the setting is applied.
 */
export const loadApiKey = () => {
  if (settings.authenticationMethod !== 'apikey') {
    apikey = null;
    return;
  }
  try {
    apikey = fs.readFileSync(apikeyFilename, 'utf8');
    apiHandlerLogger.info(`Api key file read from: "${apikeyFilename}"`);
  } catch (e) {
    apiHandlerLogger.info(
        `Api key file "${apikeyFilename}" not found.  Creating with random contents.`);
    apikey = randomString(32);
    fs.writeFileSync(apikeyFilename, apikey!, 'utf8');
  }
};

/**
 * The currently active API key, or null when apikey auth is off / no key is
 * loaded. Always read through this instead of caching the value elsewhere.
 */
export const getApiKey = (): string|null => apikey;

loadApiKey();
