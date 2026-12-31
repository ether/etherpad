'use strict';

import {ArgsExpressType} from "../../types/ArgsExpressType";
import {ErrorCaused} from "../../types/ErrorCaused";
import {QueryType} from "../../types/QueryType";

import {
  getAvailablePlugins,
  getBrowsablePlugins,
  getInstalledPluginWarnings,
  install,
  search,
  uninstall,
} from "../../../static/js/pluginfw/installer";
import {PackageData, PackageInfo} from "../../types/PackageInfo";
import semver from 'semver';
import log4js from 'log4js';
import {MapArrayType} from "../../types/MapType";
import settings from "../../utils/Settings";
import {revalidateSessionUser} from '../../utils/sessionUser';
const SessionStore = require('../../db/SessionStore');

const pluginDefs = require('../../../static/js/pluginfw/plugin_defs');
const logger = log4js.getLogger('adminPlugins');


// Re-checks the socket's session user against the live settings.users and reports whether it is
// still an admin (see hooks/express/adminsettings.ts for the same helper).
const stillAdmin = (socket: any): boolean => {
  const session = socket.conn?.request?.session;
  // A logout that ran while this socket's handshake was loading the session.
  if (SessionStore.isRevoked(socket.conn?.request?.sessionID)) return false;
  if (!revalidateSessionUser(session)) return false;
  return !!session?.user?.is_admin;
};

exports.socketio = (hookName:string, args:ArgsExpressType, cb:Function) => {
  const io = args.io.of('/pluginfw/installer');
  io.on('connection', (socket:any) => {
    if (!stillAdmin(socket)) {
      socket.emit('admin_auth_error',
          {message: 'Not authenticated as admin. Re-authenticate and retry.'});
      socket.disconnect(true);
      return;
    }

    // The connect check only covers the handshake: re-check before every event this namespace
    // handles, so a privilege change made while the socket is open takes effect too.
    socket.use((_packet: any, next: Function) => {
      if (!stillAdmin(socket)) {
        socket.emit('admin_auth_error',
            {message: 'Not authenticated as admin. Re-authenticate and retry.'});
        socket.disconnect(true);
        return;
      }
      next();
    });

    const checkPluginForUpdates = async () => (await checkUpdatesAgainstCatalog()).updatable;

    const checkUpdatesAgainstCatalog = async (): Promise<{
      updatable: string[], catalog: MapArrayType<PackageInfo>,
    }> => {
      let results: MapArrayType<PackageInfo>
      try {
        results = await getAvailablePlugins(/* maxCacheAge:*/ 60 * 10);
      } catch (error) {
        console.error('Error checking for plugin updates:', error);
        return {updatable: [], catalog: {}};
      }
      const updatable = Object.keys(pluginDefs.plugins).filter((plugin) => {
        if (!results[plugin]) return false;

        const latestVersion = results[plugin].version;
        const currentVersion = pluginDefs.plugins[plugin].package.version;

        return semver.gt(latestVersion, currentVersion);
      });
      return {updatable, catalog: results};
    }

    socket.on('getStats', ()=>{
      console.log("Getting stats for admin plugins");
      socket.emit('results:stats', require('../../stats').toJSON());
    })

    socket.on('getInstalled', async (query: string) => {
      // Send currently installed plugins. Shallow copies, not the live
      // package objects from the plugin registry: `updatable` and
      // `deprecated` are per-response status, and writing them onto the
      // registry left a stale badge showing after the condition had passed
      // (e.g. npm un-deprecates, a lookup fails, or the catalog is turned
      // off).
      const installed: PackageInfo[] = Object.keys(pluginDefs.plugins)
          .map((plugin) => ({...pluginDefs.plugins[plugin].package}));

      if (settings.privacy.pluginCatalog) {
        const {updatable, catalog} = await checkUpdatesAgainstCatalog();
        // An installed plugin that has since been deprecated or superseded is
        // flagged in the UI: the catalog filter only stops new installs, it
        // cannot help an admin who installed the plugin before (#8246).
        let deprecated = new Map<string, string>();
        try {
          deprecated = await getInstalledPluginWarnings(installed);
        } catch (err) {
          logger.warn(`Could not check installed plugins for deprecation: ${err}`);
        }
        installed.forEach((plugin) => {
          plugin.updatable = updatable.includes(plugin.name);
          plugin.deprecated = deprecated.get(plugin.name);
          if (plugin.updatable) {
            // The update installs the catalog's version, so the admin UI
            // needs that version and its classification to decide whether
            // to ask for confirmation first.
            plugin.latestVersion = catalog[plugin.name].version;
            plugin.official = catalog[plugin.name].official === true;
          }
        })
      }
      // When the catalog is disabled, `updatable` simply stays unset on
      // each installed plugin — the admin UI renders no "update available"
      // badge, which is correct.

      socket.emit('results:installed', {installed});
    });


    socket.on('checkUpdates', async () => {
      if (!settings.privacy.pluginCatalog) {
        socket.emit('results:catalogDisabled');
        return;
      }
      // Check plugins for updates
      try {
        const updatable = await checkPluginForUpdates();

        socket.emit('results:updatable', {updatable});
      } catch (err) {
        const errc = err as ErrorCaused
        console.warn(errc.stack || errc.toString());

        socket.emit('results:updatable', {updatable: []});
      }
    });

    socket.on('getAvailable', async (query:string) => {
      if (!settings.privacy.pluginCatalog) {
        socket.emit('results:catalogDisabled');
        return;
      }
      try {
        const results = await getBrowsablePlugins(/* maxCacheAge:*/ false);
        socket.emit('results:available', results);
      } catch (er) {
        console.error(er);
        socket.emit('results:available', {});
      }
    });

    socket.on('search', async (query: QueryType) => {
      if (!settings.privacy.pluginCatalog) {
        socket.emit('results:catalogDisabled');
        return;
      }
      try {
        if (query.searchTerm) logger.info(`Plugin search: ${query.searchTerm}'`);
        const results = await search(query.searchTerm, /* maxCacheAge:*/ 60 * 10);
        let res = Object.keys(results)
            .map((pluginName) => results[pluginName])
            .filter((plugin) => !pluginDefs.plugins[plugin.name]);
        res = sortPluginList(res, query.sortBy, query.sortDir)
            .slice(query.offset, query.offset + query.limit);
        socket.emit('results:search', {results: res, query});
      } catch (err: any) {
        logger.error(`Error searching plugins: ${err}`);
        socket.emit('results:searcherror', {error: err.message, query});
      }
    });

    // `install` takes a plugin name, or {name, version} to install the exact
    // version the catalog showed (and classified as official or third-party).
    socket.on('install', (request: string | {name?: unknown, version?: unknown}) => {
      const pluginName = typeof request === 'string' ? request
        : typeof request?.name === 'string' ? request.name : '';
      const version = typeof request === 'object' && typeof request?.version === 'string'
        ? request.version : undefined;
      if (!pluginName) return;
      install(pluginName, (err: ErrorCaused) => {
        if (err) console.warn(err.stack || err.toString());

        socket.emit('finished:install', {
          plugin: pluginName,
          code: err ? err.code : null,
          error: err ? err.message : null,
        });
      }, version);
    });


    socket.on('uninstall', (pluginName:string) => {
      uninstall(pluginName, (err:ErrorCaused) => {
        if (err) console.warn(err.stack || err.toString());

        socket.emit('finished:uninstall', {plugin: pluginName, error: err ? err.message : null});
      });
    });
  });
  return cb();
};

/**
 * Sorts  a list of plugins by a property
 * @param {Object} plugins The plugins to sort
 * @param {Object} property The property to sort by
 * @param  {String} dir The directory of the plugin
 * @return {Object[]}
 */
const sortPluginList = (plugins:PackageData[], property:string, /* ASC?*/dir:string): PackageData[] => plugins.sort((a, b) => {
  // @ts-ignore
  if (a[property] < b[property]) {
    return dir ? -1 : 1;
  }

  // @ts-ignore
  if (a[property] > b[property]) {
    return dir ? 1 : -1;
  }

  // a must be equal to b
  return 0;
});
