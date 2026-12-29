'use strict';

// If a timer or a connection is left after the shutdown, the process doesn't end on its own.
// server.ts then waits 5 seconds and exits with code 1, which systemd and Docker see as a failure.

import {strict as assert} from 'assert';
import {spawn} from 'node:child_process';
import events from 'node:events';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

const getFreePort = async () => {
  const server = net.createServer().listen(0, '127.0.0.1');
  await events.once(server, 'listening');
  const {port} = server.address() as net.AddressInfo;
  server.close();
  return port;
};

describe(__filename, function () {
  let dir: string;

  before(async function () {
    // On Windows, kill() ends the process at once.
    if (process.platform === 'win32') return this.skip();
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'etherpad-shutdown-'));
  });

  after(async function () {
    if (dir) fs.rmSync(dir, {recursive: true});
  });

  it('exits with code 0 after SIGTERM', async function () {
    const settingsFile = path.join(dir, 'settings.json');
    fs.writeFileSync(settingsFile, JSON.stringify({
      ip: '127.0.0.1',
      port: await getFreePort(),
      dbType: 'dirty',
      dbSettings: {filename: path.join(dir, 'dirty.db')},
      updates: {tier: 'off'},
      privacy: {updateCheck: false, pluginCatalog: false},
    }));
    const child = spawn(process.execPath,
        ['--require', 'tsx/cjs', 'node/server.ts', '--settings', settingsFile],
        {cwd: path.join(__dirname, '../../..'), env: {...process.env, NODE_ENV: 'production'}});
    let log = '';
    for (const stream of [child.stdout, child.stderr]) {
      stream.on('data', (data) => {
        const wasRunning = log.includes('Etherpad is running');
        log += data;
        if (!wasRunning && log.includes('Etherpad is running')) child.kill('SIGTERM');
      });
    }
    const [code] = await events.once(child, 'exit');
    assert.equal(code, 0, log);
  });
});
