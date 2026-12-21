'use strict';

import express from "express";

const log4js = require('log4js');
const clientLogger = log4js.getLogger('client');
const apiHandler = require('../../handler/APIHandler');
import {parseFieldsOnly, parseFailureStatus} from '../../utils/multipartForm';
const util = require('util');
import {objectAsString} from '../../utils/objectAsString';


exports.expressPreSession = async (hookName:string, {app}:any) => {
  app.use(express.json());
  // The Etherpad client side sends information about how a disconnect happened
  app.post('/ep/pad/connection-diagnostic-info', async (req:any, res:any) => {
    if (!req.body ||!req.body.diagnosticInfo || typeof req.body.diagnosticInfo !== 'object') {
      clientLogger.warn('DIAGNOSTIC-INFO: No diagnostic info provided');
      res.status(400).end('No diagnostic info provided');
      return;
    }

    clientLogger.info(`DIAGNOSTIC-INFO: ${objectAsString(req.body.diagnosticInfo)}`);
    res.end('OK');
  });

  // A real client error report is a few KB sent as a single urlencoded field;
  // the 20MB formidable defaults let one unauthenticated request stall the
  // event loop for seconds, write tens of MB to the log or buffer a body that
  // was never meant for this endpoint at all.
  const JSERROR_MAX_BYTES = 100 * 1024;

  const invalidReportError = (): Error => {
    const err: any = new Error('the request carries no error report');
    err.httpCode = 400;
    return err;
  };

  const parseJserrorForm = async (req:any) => {
    const fields = await parseFieldsOnly(req, {
      maxFieldsSize: JSERROR_MAX_BYTES,
      maxBodyBytes: JSERROR_MAX_BYTES,
    });
    // A form field arrives as a list of its values. A report without the field
    // is not a report; handing it on below would turn into a server error
    // instead of a client error.
    const value = Array.isArray(fields.errorInfo) ? fields.errorInfo[0] : fields.errorInfo;
    if (typeof value !== 'string') throw invalidReportError();
    return value;
  };

  // The Etherpad client side sends information about client side javscript errors
  app.post('/jserror', (req:any, res:any, next:Function) => {
    (async () => {
      let errorInfo;
      try {
        errorInfo = await parseJserrorForm(req);
      } catch (err:any) {
        const status = parseFailureStatus(err);
        if (status === 413) {
          clientLogger.warn('Rejected oversized client error report');
          res.status(413).end('Error report too large');
          return;
        }
        // Anything else (unsupported media type, malformed body) is a client
        // error too; it must not turn into a 500.
        clientLogger.warn(`Rejected invalid client error report (${status})`);
        res.status(status).end('Invalid error report');
        return;
      }
      const data = JSON.parse(errorInfo);
      clientLogger.warn(`${data.msg} --`, {
        [util.inspect.custom]: (depth: number, options:any) => {
          // The data is client-supplied, so keep the depth bounded.
          options = Object.assign({}, options, {depth: 10, colors: true});
          return util.inspect(data, options);
        },
      });
      res.end('OK');
    })().catch((err) => next(err || new Error(err)));
  });

  // Provide a possibility to query the latest available API version
  app.get('/api', (req:any, res:any) => {
    res.json({currentVersion: apiHandler.latestApiVersion});
  });
};
