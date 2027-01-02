'use strict';


import {PAD_FILTERS, PadFilter, PadQueryResult, PadSearchQuery} from "../../types/PadSearchQuery";
import log4js from 'log4js';
import type {Socket} from 'socket.io';

const fsp = require('fs').promises;
const hooks = require('../../../static/js/pluginfw/hooks');
const plugins = require('../../../static/js/pluginfw/plugins');
import settings, {getEpVersion, getGitCommit, reloadSettings} from '../../utils/Settings';
import {getLatestVersion} from '../../utils/UpdateCheck';
import {redactSettings} from '../../utils/AdminSettingsRedact';
import {securityContactStatus} from '../../utils/securityContacts';
import {revalidateSessionUser} from '../../utils/sessionUser';
const SessionStore = require('../../db/SessionStore');
const padManager = require('../../db/PadManager');
const db = require('../../db/DB');
const api = require('../../db/API');
import readOnlyManager from '../../db/ReadOnlyManager';
import {deleteRevisions} from '../../utils/Cleanup';
import {loadApiKey} from '../../handler/APIKeyHandler';


const queryPadLimit = 12;
// Cap on concurrent `padManager.getPad()` calls while hydrating the pad
// universe for filter chip / non-name sort. The old per-sortBy handlers
// awaited each getPad sequentially (concurrency = 1); the unified
// pipeline used to issue Promise.all over the full candidate set, which
// can fan out to thousands of in-flight DB reads on busy deployments.
// 16 is empirically enough to saturate a single ueberDB driver without
// pushing the event loop into back-pressure.
const PAD_HYDRATE_CONCURRENCY = 16;
const logger = log4js.getLogger('adminSettings');

// Errors thrown while reading a pad record can embed the raw stored value
// in their message — e.g. Pad.init's `'pool' in value` TypeError stringifies
// the offending value ("Cannot use 'in' operator to search for 'pool' in
// <value>"). For a corrupt record that value may be actual pad text, so
// logging it verbatim would leak content, bloat the log, and let embedded
// newlines forge log lines. Reduce any error to its name plus a single-line,
// length-capped message before logging.
const safeErr = (err: unknown): string => {
  const e = err as {name?: unknown, message?: unknown} | null;
  const name = (e && typeof e.name === 'string' && e.name) || 'Error';
  const msg = String((e && e.message) ?? err ?? '')
      .replace(/[\r\n\t]+/g, ' ')
      .replace(/\s{2,}/g, ' ')
      .trim()
      .slice(0, 120);
  return `${name}: ${msg}`;
};

// Admin sockets that passed the is_admin check, so a settings reload can push
// refreshed derived flags to them without waiting for the client to reconnect.
const adminSockets = new Set<Socket>();

/**
 * Tell one admin client whether /.well-known/security.txt would be served at
 * all, plus a reason code for each entry that was set but rejected. The
 * contact addresses themselves never cross the wire; they stay in
 * settings.json. Sent as its own event (not only inside the `settings`
 * payload) because `load` emits nothing when the settings file cannot be read,
 * and because nothing re-sends it after an in-process restart.
 */
const emitSecurityContactFlag = (socket: Socket) => {
  try {
    const {configured, rejected} = securityContactStatus(settings.securityContact);
    // `rejected` holds reason codes, never the rejected values, and is only
    // present when something was rejected: the notice then says that a contact
    // was set but refused, and why, instead of "no contact is configured".
    socket.emit('securityContactConfigured', {
      configured,
      ...(rejected.length > 0 ? {rejected} : {}),
    });
  } catch (err: any) {
    logger.error(`Could not send securityContact flag: ${err?.message ?? err}`);
  }
};

/**
 * Whether admin email notifications can actually reach the admin
 * (issue #8791). Only the two booleans cross the wire — the address and the
 * SMTP details stay in settings.json. Mail counts as configured only with
 * both `mail.host` and `mail.from`: without either, the updater logs
 * "(would send email)" instead of sending (see updater/index.ts).
 */
const adminNotificationFlags = () => ({
  adminEmailConfigured: typeof settings.adminEmail === 'string' &&
      settings.adminEmail.trim().length > 0,
  mailConfigured: !!(settings.mail && settings.mail.host && settings.mail.from),
});

const emitAdminNotificationFlags = (socket: Socket) => {
  try {
    socket.emit('adminNotificationConfigured', adminNotificationFlags());
  } catch (err: any) {
    logger.error(`Could not send admin notification flags: ${err?.message ?? err}`);
  }
};

// Concurrency-limited Promise.all replacement. Preserves the input
// order in the returned array (caller slices later). Used by padLoad
// to bound DB reads during hydration.
async function mapWithConcurrency<T, R>(
    items: T[], limit: number, fn: (t: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (true) {
      const i = next++;
      if (i >= items.length) return;
      out[i] = await fn(items[i]);
    }
  };
  const workers = Array.from({length: Math.min(limit, items.length)}, worker);
  await Promise.all(workers);
  return out;
}


// Re-checks the socket's session user against the live settings.users and reports whether it is
// still an admin. A session that outlived its account (password changed, is_admin lowered, account
// deleted) must not keep running admin handlers just because the socket connected while it was
// still valid.
const stillAdmin = (socket: any): boolean => {
  const session = socket.conn?.request?.session;
  // A logout that ran while this socket's handshake was loading the session.
  if (SessionStore.isRevoked(socket.conn?.request?.sessionID)) return false;
  if (!revalidateSessionUser(session)) return false;
  return !!session?.user?.is_admin;
};

exports.socketio = (hookName: string, {io}: any) => {
  io.of('/settings').on('connection', (socket: any) => {
    if (!stillAdmin(socket)) {
      // Previously this branch silently returned, so a non-admin client
      // (e.g. a misrouted Traefik / OIDC session that didn't carry the
      // admin cookie) would connect, emit load/save, and get nothing
      // back — no error toast, no way to tell the save was ignored. Emit
      // a dedicated event the SPA can surface, then drop the socket.
      socket.emit('admin_auth_error',
          {message: 'Not authenticated as admin. Re-authenticate and retry.'});
      socket.disconnect(true);
      return;
    }

    // Sent on connect, independent of `load`: `load` emits nothing when the
    // settings file can't be read (e.g. running on defaults without
    // settings.json), and the update UI waits for the tier before it does
    // anything (issue #8573).
    socket.emit('updatesTier', settings.updates.tier);

    // Same reasoning for the security-contact notice: it must appear even on a
    // bare checkout with no settings.json.
    emitSecurityContactFlag(socket);
    emitAdminNotificationFlags(socket);
    adminSockets.add(socket);
    // The engine.io socket (`socket.conn`) emits "close", never "disconnect";
    // registering there would leak the socket in `adminSockets` forever.
    socket.on('disconnect', () => adminSockets.delete(socket));

    // The connect check above only covers the handshake: re-check before every event this
    // namespace handles, so a privilege change made while the socket is open takes effect too.
    socket.use((_packet: any, next: Function) => {
      if (!stillAdmin(socket)) {
        socket.emit('admin_auth_error',
            {message: 'Not authenticated as admin. Re-authenticate and retry.'});
        socket.disconnect(true);
        return;
      }
      next();
    });

    socket.on('load', async (query: string): Promise<any> => {
      // Refreshed first, so the flag never depends on the file read below.
      emitSecurityContactFlag(socket);
      emitAdminNotificationFlags(socket);
      let data;
      try {
        data = await fsp.readFile(settings.settingsFilename, 'utf8');
      } catch (err) {
        return logger.error(`Error loading settings: ${err}`);
      }
      const contactStatus = securityContactStatus(settings.securityContact);
      const flags = {
        gdprAuthorErasure: !!(settings.gdprAuthorErasure &&
            settings.gdprAuthorErasure.enabled),
        // The admin UI reads the tier from here instead of probing
        // /admin/update/status, which is not registered when the tier is
        // "off" (issue #8573). Sent only to admin sockets.
        updatesTier: settings.updates.tier,
        // Whether /.well-known/security.txt would be served at all, and a
        // reason code for each entry that was rejected. The contact addresses
        // themselves stay in settings.json, which the admin already sees there.
        securityContactConfigured: contactStatus.configured,
        securityContactRejected: contactStatus.rejected,
        // Same reasoning for the admin-email prompt (issue #8791): only the
        // booleans cross the wire.
        ...adminNotificationFlags(),
      };
      if (settings.showSettingsInAdminPage === false) {
        socket.emit('settings', {results: 'NOT_ALLOWED', flags});
      } else {
        const resolved = redactSettings(settings);
        socket.emit('settings', {results: data, resolved, flags});
      }
    });

    socket.on('saveSettings', async (newSettings: string) => {
      logger.info('Admin request to save settings through a socket on /admin/settings');
      try {
        await fsp.writeFile(settings.settingsFilename, newSettings);
        socket.emit('saveprogress', 'saved');
      } catch (err) {
        logger.error(`Error saving settings: ${err}`);
        socket.emit('saveprogress', 'error', {message: String(err)});
      }
    });


    type ShoutMessage = {
      message: string,
      sticky: boolean,
    }

    socket.on('shout', (message: ShoutMessage) => {
      const messageToSend = {
        type: "COLLABROOM",
        data: {
          type: "shoutMessage",
          payload: {
            message: message,
            timestamp: Date.now()
          }
        }
      }

      io.of('/settings').emit('shout', messageToSend);
      io.sockets.emit('shout', messageToSend);
    })


    socket.on('help', () => {
      const gitCommit = getGitCommit();
      const epVersion = getEpVersion();

      const hooks: Map<string, Map<string, string>> = plugins.getHooks('hooks', false);
      const clientHooks: Map<string, Map<string, string>> = plugins.getHooks('client_hooks', false);

      function mapToObject(map: Map<string, any>) {
        let obj = Object.create(null);
        for (let [k, v] of map) {
          if (v instanceof Map) {
            obj[k] = mapToObject(v);
          } else {
            obj[k] = v;
          }
        }
        return obj;
      }

      socket.emit('reply:help', {
        gitCommit,
        epVersion,
        installedPlugins: plugins.getPlugins(),
        installedParts: plugins.getParts(),
        installedServerHooks: mapToObject(hooks),
        installedClientHooks: mapToObject(clientHooks),
        latestVersion: getLatestVersion(),
        // False when privacy.updateCheck is off: latestVersion is then never
        // known, so the help page must not claim the install is up to date.
        versionCheck: settings.privacy.updateCheck !== false,
      })
    });


    socket.on('padLoad', async (query: PadSearchQuery) => {
     try {
      const {padIDs} = await padManager.listAllPads();

      // ── 1. Pattern filter (cheap, by name only) ─────────────────────
      let candidateNames: string[] = padIDs;
      if (query.pattern) {
        candidateNames = candidateNames.filter(
            (padName: string) => padName.includes(query.pattern));
      }

      // ── 2. Resolve filter chip ──────────────────────────────────────
      // PadPage sends a chip id; "all" (default) means no additional
      // filtering. We accept missing values from older clients gracefully.
      const filter: PadFilter =
          (query.filter && PAD_FILTERS.includes(query.filter)) ? query.filter : 'all';

      // ── 3. Decide whether we need full metadata for every candidate ──
      // The fast path — name-sort with no filter chip — only needs to
      // hydrate metadata for the 12-row page slice. Any other path
      // (filter chip OR non-name sort) requires every candidate's revs
      // / users / lastEdited up front so we can sort and slice against
      // the right universe. The expensive call is `padManager.getPad`;
      // user counts come from an in-memory map.
      const needsFullScan = filter !== 'all' || query.sortBy !== 'padName';

      const loadMeta = async (padName: string): Promise<PadQueryResult> => {
        // A single unreadable record must not take out the whole listing.
        // `findKeys('pad:*', '*:*:*')` returns every key under the `pad:`
        // prefix, including legacy/foreign or migration-corrupted records
        // (e.g. a value stored as a JSON *string* rather than a pad object,
        // which makes Pad.init throw `'pool' in value`). Before this guard
        // one such key rejected the whole `padLoad` handler — the admin
        // "Manage pads" page then showed *no* pads at all (issue #7935) and
        // the unhandled rejection could exit the server. Surfacing the bad
        // pad with zeroed metadata lets an admin see and delete it instead.
        try {
          const pad = await padManager.getPad(padName);
          return {
            padName,
            lastEdited: await pad.getLastEdit(),
            userCount: api.padUsersCount(padName).padUsersCount,
            revisionNumber: pad.getHeadRevisionNumber(),
          };
        } catch (err) {
          logger.warn(`padLoad: skipping unreadable pad "${padName}": ${safeErr(err)}`);
          return {padName, lastEdited: 0 as any, userCount: 0, revisionNumber: 0};
        }
      };

      // Lazily lifted so we don't load every pad twice on the fast path.
      let hydrated: PadQueryResult[] | null = null;
      const hydrateAll = async () => {
        if (hydrated == null) {
          hydrated = await mapWithConcurrency(
              candidateNames, PAD_HYDRATE_CONCURRENCY, loadMeta);
        }
        return hydrated;
      };

      // ── 4. Filter chip — applied to hydrated metadata ────────────────
      // Bucket boundaries match the client chips in PadPage.tsx so the
      // counts on the stats cards keep meaning the same thing. Compute
      // `now` once per request so a pad doesn't slip between buckets
      // mid-loop.
      const now = Date.now();
      const isRecent = (lastEdited: number) => now - lastEdited < 86_400_000 * 7;
      const isStale  = (lastEdited: number) => now - lastEdited > 86_400_000 * 365;
      const matchesFilter = (m: PadQueryResult) => {
        switch (filter) {
          case 'active': return m.userCount > 0;
          case 'recent': return isRecent(Number(m.lastEdited));
          case 'empty':  return m.revisionNumber === 0;
          case 'stale':  return isStale(Number(m.lastEdited));
          default:       return true;
        }
      };

      // ── 5. Total — i.e. the count the pagination footer reflects ────
      // For the fast path this is just the pattern-filtered name list;
      // for full-scan we report the post-chip total.
      let totalNames: string[] | null = needsFullScan ? null : candidateNames;
      let postFilterMetas: PadQueryResult[] | null = null;
      if (needsFullScan) {
        postFilterMetas = (await hydrateAll()).filter(matchesFilter);
      }
      const total = needsFullScan ? postFilterMetas!.length : totalNames!.length;

      // ── 6. Clamp offset/limit ──────────────────────────────────────
      const maxOffset = Math.max(total - 1, 0);
      if (query.offset && query.offset < 0) {
        query.offset = 0;
      } else if (query.offset > maxOffset) {
        query.offset = maxOffset;
      }
      if (query.limit && query.limit < 0) {
        query.limit = 0;
      } else if (query.limit > queryPadLimit) {
        query.limit = queryPadLimit;
      }

      // ── 7. Sort + slice ────────────────────────────────────────────
      const dir = query.ascending ? 1 : -1;
      const cmpStr = (a: string, b: string) => a < b ? -dir : a > b ? dir : 0;
      const cmpNum = (a: number, b: number) => a < b ? -dir : a > b ? dir : 0;

      let results: PadQueryResult[];
      if (needsFullScan) {
        const sorted = postFilterMetas!.sort((a, b) => {
          switch (query.sortBy) {
            case 'padName':        return cmpStr(a.padName, b.padName);
            case 'revisionNumber': return cmpNum(a.revisionNumber, b.revisionNumber);
            case 'userCount':      return cmpNum(a.userCount, b.userCount);
            case 'lastEdited':     return cmpStr(String(a.lastEdited), String(b.lastEdited));
            default:               return 0;
          }
        });
        results = sorted.slice(query.offset, query.offset + query.limit);
      } else {
        const sliceNames = totalNames!.sort(cmpStr).slice(query.offset, query.offset + query.limit);
        results = await Promise.all(sliceNames.map(loadMeta));
      }

      const data: {total: number, results?: PadQueryResult[]} = {total, results};
      socket.emit('results:padLoad', data);
     } catch (err) {
      // Never leave the SPA hanging on a missing reply (it would show an
      // empty "No results" state forever) and never let this bubble up to
      // the process-level unhandledRejection handler, which would exit the
      // whole server. Always emit a terminal reply for the request.
      logger.error(`padLoad failed: ${safeErr(err)}`);
      socket.emit('results:padLoad',
          {total: 0, results: [], error: safeErr(err)});
     }
    })


    socket.on('deletePad', async (padId: string) => {
      try {
        if (await padManager.doesPadExists(padId)) {
          try {
            // Healthy pad — full relational cleanup (revs, chat, readonly,
            // authors, deletion token, hooks).
            logger.info(`Deleting pad: ${padId}`);
            const pad = await padManager.getPad(padId);
            await pad.remove();
            socket.emit('results:deletePad', padId);
            return;
          } catch (err) {
            // getPad() runs isValidPadId() and rejects ids that are no longer
            // valid — e.g. legacy '.'/'..' pads created before that validation
            // was tightened. Don't give up: fall through to the raw key purge
            // below so the orphan can still be deleted from the admin UI.
            logger.warn(`Relational cleanup failed for "${padId}" ` +
                `(${safeErr(err)}); falling back to raw key purge`);
          }
        }

        // doesPadExists() is false either because nothing is stored under
        // this id, or because the record is unreadable (a non-object value
        // leaves `value.atext` undefined). The latter is exactly what
        // padLoad now surfaces with zeroed metadata — getPad()/Pad.remove()
        // would throw on it, so fall back to a raw key purge. Without this
        // the surfaced corrupt pad is undeletable from the admin UI.
        const raw = await db.get(`pad:${padId}`);
        if (raw != null) {
          logger.info(`Deleting unreadable pad record via raw key purge: ${padId}`);
          // Best-effort sweep of sub-keys (revs/chat/deletionToken/…) and
          // the readonly mapping, then the main key + pad-list/cache entry.
          const subKeys: string[] = (await db.findKeys(`pad:${padId}:*`, null)) || [];
          await Promise.all(subKeys.map((k) => db.remove(k)));
          await readOnlyManager.removeReadOnlyId(padId);
          await padManager.removePad(padId);
        }
        // Always emit a terminal reply (even for an already-absent id) so the
        // UI clears the row instead of silently doing nothing.
        socket.emit('results:deletePad', padId);
      } catch (err) {
        logger.error(`deletePad failed for "${padId}": ${safeErr(err)}`);
      }
    })

   type PadCreationOptions = {
     padName: string,
   }

   socket.on('createPad', async (data: PadCreationOptions)=>{
    try {
     const {padName} = data;
     const padExists = await padManager.doesPadExists(padName);
     if (padExists) {
      socket.emit('results:createPad', {
       error: 'Pad already exists',
      });
      return;
     }
     // Rejects an invalid name. Unhandled, that would shut the server down.
     await padManager.getPad(padName);
     socket.emit('results:createPad', {
      success: `Pad created ${padName}`,
     });
    } catch (err: any) {
     logger.warn(`createPad failed for ${JSON.stringify(data)}: ${safeErr(err)}`);
     socket.emit('results:createPad', {
      error: String(err.message || err),
     });
    }
   })

    socket.on('cleanupPadRevisions', async (padId: string) => {
     if (!settings.cleanup.enabled) {
      socket.emit('results:cleanupPadRevisions', {
       error: 'Cleanup disabled. Enable cleanup in settings.json: cleanup.enabled => true',
      });
      return;
     }

     const padExists = await padManager.doesPadExists(padId);
     if (padExists) {
      logger.info(`Cleanup pad revisions: ${padId}`);
      try {
       const result = await deleteRevisions(padId, settings.cleanup.keepRevisions)
       if (result) {
        socket.emit('results:cleanupPadRevisions', {
         padId: padId,
         keepRevisions: settings.cleanup.keepRevisions,
        });
        logger.info('successful cleaned up pad: ', padId)
       } else {
        socket.emit('results:cleanupPadRevisions', {
         error: 'Error cleaning up pad',
        });
       }
      } catch (err: any) {
       logger.error(`Error in pad ${padId}: ${err.stack || err}`);
       socket.emit('results:cleanupPadRevisions', {
        error: err.toString(),
       });
       return;
      }
     }
    })

    const authorManager = require('../../db/AuthorManager');

    // The admin author-erasure UI (PR #7667) is gated as a single
    // feature: when gdprAuthorErasure.enabled is false, all three
    // socket handlers refuse so the page is fully off by default per
    // project rule "new features behind a feature flag, disabled by
    // default" (Qodo Compliance ID 6). The destructive
    // anonymizeAuthor stays gated as before; the read paths
    // (authorLoad / preview) are also gated so listing data isn't
    // exposed without an explicit opt-in.
    const erasureEnabled = () =>
        !!(settings.gdprAuthorErasure && settings.gdprAuthorErasure.enabled);

    socket.on('authorLoad', async (payload: any) => {
      try {
        if (!erasureEnabled()) {
          socket.emit('results:authorLoad',
              {total: 0, results: [], error: 'disabled'});
          return;
        }
        const query = payload || {};
        const data = await authorManager.searchAuthors({
          pattern: query.pattern || '',
          offset: query.offset || 0,
          limit: query.limit || 12,
          sortBy: query.sortBy === 'lastSeen' ? 'lastSeen' : 'name',
          ascending: query.ascending !== false,
          includeErased: query.includeErased === true,
        });
        socket.emit('results:authorLoad', data);
      } catch (err: any) {
        logger.error(`authorLoad failed: ${err.stack || err}`);
        socket.emit('results:authorLoad',
            {total: 0, results: [], error: String(err.message || err)});
      }
    });

    socket.on('anonymizeAuthorPreview', async (payload: any) => {
      const authorID = payload?.authorID;
      try {
        if (!erasureEnabled()) {
          socket.emit('results:anonymizeAuthorPreview',
              {authorID, error: 'disabled'});
          return;
        }
        if (!authorID) {
          socket.emit('results:anonymizeAuthorPreview',
              {authorID, error: 'authorID is required'});
          return;
        }
        const rec = await authorManager.getAuthor(authorID);
        const counters =
            await authorManager.anonymizeAuthor(authorID, {dryRun: true});
        socket.emit('results:anonymizeAuthorPreview',
            {authorID, name: rec ? rec.name : null, ...counters});
      } catch (err: any) {
        logger.error(`anonymizeAuthorPreview failed: ${err.stack || err}`);
        socket.emit('results:anonymizeAuthorPreview',
            {authorID, error: String(err.message || err)});
      }
    });

    socket.on('anonymizeAuthor', async (payload: any) => {
      const authorID = payload?.authorID;
      try {
        if (!erasureEnabled()) {
          socket.emit('results:anonymizeAuthor', {authorID, error: 'disabled'});
          return;
        }
        if (!authorID) {
          socket.emit('results:anonymizeAuthor',
              {authorID, error: 'authorID is required'});
          return;
        }
        const counters = await authorManager.anonymizeAuthor(authorID);
        logger.info(`anonymizeAuthor (admin socket): ${authorID}`);
        socket.emit('results:anonymizeAuthor', {authorID, ...counters});
      } catch (err: any) {
        logger.error(`anonymizeAuthor failed: ${err.stack || err}`);
        socket.emit('results:anonymizeAuthor',
            {authorID, error: String(err.message || err)});
      }
    });

    socket.on('restartServer', async () => {
      logger.info('Admin request to restart server through a socket on /admin/settings');
      await restartServerInProcess();
    });
  });
};


/**
 * The in-process restart triggered from the admin settings page: reload the
 * configuration and re-apply everything that depends on it.
 *
 * Settings may have changed the API auth mode or rotated the key; because this
 * restart keeps modules cached, the key binding is refreshed explicitly so a
 * retired key stops working right away. Exported so tests can drive the same
 * path the socket handler uses.
 */
const restartServerInProcess = async () => {
  reloadSettings();
  loadApiKey();
  // Derived flags (the security-contact notice among them) are computed from
  // the configuration, so push the fresh values to the connected admin clients
  // instead of making them reconnect to see the change. This happens before the
  // restartServer hook below, which rebuilds the HTTP server and drops every
  // socket — pushing afterwards would reach nobody.
  for (const socket of Array.from(adminSockets)) {
    emitSecurityContactFlag(socket);
    emitAdminNotificationFlags(socket);
  }
  await plugins.update();
  await hooks.aCallAll('loadSettings', {settings});
  await hooks.aCallAll('restartServer');
};

const searchPad = async (query: PadSearchQuery) => {

}

// Plain CommonJS export: this module's hooks are registered through
// exports.socketio, and an ES `export` would hide them from the loader.
exports.restartServerInProcess = restartServerInProcess;

// Test-only accessor: number of currently registered admin sockets.
exports._adminSocketCount = () => adminSockets.size;
