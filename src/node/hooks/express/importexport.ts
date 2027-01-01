'use strict';

import {ArgsExpressType} from "../../types/ArgsExpressType";

const hasPadAccess = require('../../padaccess');
import settings, {exportAvailable} from '../../utils/Settings';
import {anonymizeIp} from '../../utils/anonymizeIp';
const exportHandler = require('../../handler/ExportHandler');
const importHandler = require('../../handler/ImportHandler');
const padManager = require('../../db/PadManager');
import readOnlyManager from '../../db/ReadOnlyManager';
const {rateLimit} = require('express-rate-limit');
const securityManager = require('../../db/SecurityManager');
const webaccess = require('./webaccess');
import {
  checkSocketOrigin, isValidPadSocketToken, padCredentialBinding,
} from '../../utils/socketOrigin';
import log4js from 'log4js';

const logger = log4js.getLogger('importExport');

exports.expressCreateServer = (hookName:string, args:ArgsExpressType, cb:Function) => {
  const limiter = rateLimit({
    ...settings.importExportRateLimiting,
    handler: (request:any, response:any, next:Function, options:any) => {
      if (request.rateLimit.current === request.rateLimit.limit + 1) {
        // when the rate limiter triggers, write a warning in the logs
        console.warn('Import/Export rate limiter triggered on ' +
            `"${request.originalUrl}" for IP address ` +
            `${anonymizeIp(request.ip, settings.ipLogging)}`);
      }
      // A custom handler replaces the library's default response, so send it
      // here; otherwise the request is left waiting with no answer.
      response.status(options.statusCode).send(options.message);
    },
  });

  // handle export requests
  args.app.use('/p/:pad{/:rev}/export/:type', limiter);
  args.app.get('/p/:pad{/:rev}/export/:type', (req:any, res:any, next:Function) => {
    (async () => {
      const types = ['pdf', 'doc', 'docx', 'txt', 'html', 'odt', 'etherpad'];
      // send a 404 if we don't support this filetype
      if (types.indexOf(req.params.type) === -1) {
        return next();
      }

      // When soffice is disabled, only block formats with no native path.
      // pdf and docx fall through to ExportHandler, which dispatches to
      // the in-process converters (issue #7538).
      if (exportAvailable() === 'no' &&
          ['odt', 'doc'].indexOf(req.params.type) !== -1) {
        console.error(`Impossible to export pad "${req.params.pad}" in ${req.params.type} format.` +
                      ' There is no converter configured');

        // ACHTUNG: do not include req.params.type in res.send() because there is
        // no HTML escaping and it would lead to an XSS
        res.send('This export is not enabled at this Etherpad instance. Set the path to soffice ' +
                 '(LibreOffice) in settings.json to enable this feature');
        return;
      }

      res.header('Access-Control-Allow-Origin', '*');

      if (await hasPadAccess(req, res)) {
        let padId = req.params.pad;

        let readOnlyId = null;
        if (readOnlyManager.isReadOnlyId(padId)) {
          readOnlyId = padId;
          padId = await readOnlyManager.getPadId(readOnlyId);
        }

        const exists = await padManager.doesPadExists(padId);
        if (!exists) {
          console.warn(`Someone tried to export a pad that doesn't exist (${padId})`);
          return next();
        }

        console.log(`Exporting pad "${req.params.pad}" in ${req.params.type} format`);
        await exportHandler.doExport(req, res, padId, readOnlyId, req.params.type);
      }
    })().catch((err) => {
      // Send a deterministic plain-text body for every export failure.
      // checkValidRev throws CustomError('...', 'apierror') for a bad :rev,
      // but conversion / fs / soffice errors also reach this handler — and
      // without an explicit response, all of them would fall through to
      // Express's default HTML error renderer, which is hostile to API
      // callers (and would be saved as a file by the browser because of
      // the attachment header set in doExport for non-apierror cases).
      if (res.headersSent) return next(err || new Error(err));
      // Clear the download header so the error body renders inline instead
      // of being saved as the requested filename.
      res.removeHeader('Content-Disposition');
      // Log the full error server-side for operators. apierrors are
      // user-facing validation errors and not worth a server-side log line.
      if (!err || err.name !== 'apierror') console.error('Export error:', err);
      const msg = (err && err.message) || 'Internal Server Error';
      return res.status(500).type('text/plain').send(msg);
    });
  });

  /**
   * The import POST is authorized from cookies alone, so the request's own
   * headers decide whether it comes from this Etherpad's UI. Cookies are
   * attached per *site*, not per origin: a page on a sibling subdomain
   * (other.example.com next to pad.example.com) is same-site, so a
   * SameSite=Lax session cookie still goes out with its request. Browser
   * requests whose `Sec-Fetch-Site` is neither same-origin nor none, and whose
   * `Origin` belongs to neither this server nor the pad socket token the
   * request carries, are therefore rejected (the rules live in
   * utils/socketOrigin.ts and are shared with the socket.io namespaces).
   * The pad client sends the same token it uses for the pad socket, so the
   * check also works when the browser sends no Fetch Metadata and a reverse
   * proxy rewrites Host. Requests carrying neither header come from
   * non-browser clients (curl, scripts, API tooling) and keep working
   * unchanged.
   */
  const checkImportOrigin = (req:any, res:any):boolean => {
    const decision = checkSocketOrigin(req, {
      trustProxy: settings.trustProxy,
      publicURL: settings.publicURL,
      tokenValid: isValidPadSocketToken(
          padCredentialBinding(req, settings.cookie.prefix), req.headers['x-pad-socket-token']),
    });
    if (decision.allowed) return true;
    // Both values come from the request; serialize them so control characters
    // cannot shape the log line.
    logger.warn(`Rejected pad import of ${JSON.stringify(String(req.params.pad).slice(0, 255))} ` +
        `from Origin ${JSON.stringify(String(decision.origin).slice(0, 255))}: ` +
        `${decision.reason}.`);
    res.status(403).send('Forbidden');
    return false;
  };

  // handle import requests
  args.app.use('/p/:pad/import', limiter);
  args.app.post('/p/:pad/import', (req:any, res:any, next:Function) => {
    (async () => {
      if (!checkImportOrigin(req, res)) return;
      // @ts-ignore
      const {session: {user} = {}} = req;
      const p = settings.cookie.prefix;
      const {accessStatus, authorID: authorId} = await securityManager.checkAccess(
          req.params.pad,
          req.cookies[`${p}sessionID`] || req.cookies.sessionID,
          req.cookies[`${p}token`] || req.cookies.token,
          user);
      if (accessStatus !== 'grant' || !webaccess.userCanModify(req.params.pad, req)) {
        return res.status(403).send('Forbidden');
      }
      await importHandler.doImport(req, res, req.params.pad, authorId);
    })().catch((err) => next(err || new Error(err)));
  });

  return cb();
};
