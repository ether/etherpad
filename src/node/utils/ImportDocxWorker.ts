'use strict';
/**
 * Worker entry point of the native DOCX import.
 *
 * The conversion (reading the package, checking it against the limits and
 * handing it to mammoth) runs here and not on the main thread: a document that
 * is far larger than its upload would otherwise use the heap and the event
 * loop of the whole server. The limits arrive as plain numbers in `workerData`
 * - this module must not load Settings.ts, which reads settings.json when it
 * is imported.
 *
 * The paragraphs go to the caller, which returns the styles that plugins want for
 * them, and then the resulting HTML or the error.
 */

import {parentPort, workerData} from 'node:worker_threads';

const {convertDocxBuffer, DocxLimitError} = require('./ImportDocxNative');

const data: any = workerData || {};
const port: any = parentPort;

const report = (message: any) => {
  if (port != null) port.postMessage(message);
};

const getStyles = (paragraphs: any[]) => new Promise((resolve) => {
  port.once('message', resolve);
  report({paragraphs});
});

convertDocxBuffer(Buffer.from(data.buffer), data.limits, getStyles).then((html: string) => {
  report({html});
}, (err: any) => {
  // A limit that was hit is reported as such so the caller can refuse the
  // import with the existing "file too big" message; anything else is an
  // ordinary failure.
  const name = err instanceof DocxLimitError ? 'DocxLimitError' : 'Error';
  report({error: {name, message: String(err?.message ?? err)}});
});
