'use strict';

// Runs the client code of the timeslider (broadcast*.ts) in jsdom, without a browser or a server.

import jsdom from 'jsdom';
import path from 'path';

const g = globalThis as any;
const clientDir = path.join(__dirname, '../../static/js/');
const clientModules = () => Object.keys(require.cache)
    .filter((file) => file.startsWith(clientDir) && !file.includes('pluginfw'));
let window: any;
let saved: {[name: string]: any} | null = null;
let savedModules: [string, any][] = [];

/**
 * @param clientVars - `collab_client_vars` as the server sends them for the latest revision.
 * @param onRequest - Gets the data of a CHANGESET_REQ message and returns the data of the answer.
 */
export const openTimeslider = (clientVars: any, onRequest: (data: any) => any) => {
  window ??= new jsdom.JSDOM('', {url: 'http://localhost/p/test/timeslider'}).window;
  window.document.documentElement.innerHTML =
      '<head><style title="dynamicsyntax"></style></head><body><div id="innerdocbody"></div></body>';
  window.requestAnimationFrame = () => {};
  window.location.hash = '';
  window.clientVars = {colorPalette: [], savedRevisions: [], collab_client_vars: clientVars};
  const names = {window, document: window.document, clientVars: window.clientVars};
  if (!saved) {
    saved = Object.fromEntries([...Object.keys(names), '$', 'jQuery'].map((name) => [name, g[name]]));
    // Modules keep the window in which they were loaded, so load them again for this one.
    savedModules = clientModules().map((file) => [file, require.cache[file]]);
    for (const [file] of savedModules) delete require.cache[file];
  }
  Object.assign(g, names);
  g.$ = g.jQuery = require('../../static/js/rjquery').jQuery;

  let loader: any;
  const onLoad: Function[] = [];
  const slider = require('../../static/js/broadcast_slider').loadBroadcastSliderJS(onLoad);
  require('../../static/js/broadcast_revisions').loadBroadcastRevisionsJS();
  const send = (type: string, data: any) => setImmediate(
      () => loader.handleMessageFromServer({type, data: {...data, ...onRequest(data)}}));
  loader = require('../../static/js/broadcast').loadBroadcastJS(null, send, onLoad, slider);
  for (const f of onLoad) f();

  return {
    slider,
    lines: () => [...window.document.getElementById('innerdocbody').children] as HTMLElement[],
    receive: (data: any) => loader.handleMessageFromServer({type: 'COLLABROOM', data}),
    /** Moves the slider like a click on it and waits until nothing is left to load. */
    goTo: async (rev: number) => {
      slider.setSliderPosition(rev);
      while (loader.running) await new Promise((resolve) => setTimeout(resolve, 5));
    },
  };
};

export const closeTimeslider = () => {
  if (!saved) return;
  Object.assign(g, saved);
  saved = null;
  for (const file of clientModules()) delete require.cache[file];
  for (const [file, module] of savedModules) require.cache[file] = module;
};
