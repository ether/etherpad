'use strict';

// Regression test for the admin /settings socket's `createPad`. It did not wait
// for getPad(), so a name that is not a valid pad id was answered with "Pad
// created" while the rejected promise shut the whole server down.

import {strict as assert} from 'assert';
import setCookieParser from 'set-cookie-parser';

const io = require('socket.io-client');
const common = require('../../common');
const settings = require('../../../../node/utils/Settings');
const padManager = require('../../../../node/db/PadManager');

const adminSocket = async () => {
  const saved = settings.requireAuthentication;
  settings.requireAuthentication = true;
  let res: any;
  try {
    res = await (common.agent as any)
        .get('/admin/').auth('test-admin', 'test-admin-password');
  } finally {
    settings.requireAuthentication = saved;
  }
  const cookie = Object.entries(setCookieParser.parse(res, {map: true}))
      .map(([name, c]: [string, any]) => `${name}=${encodeURIComponent(c.value)}`).join('; ');
  const socket = io(`${common.baseUrl}/settings`, {forceNew: true, extraHeaders: {cookie}});
  await new Promise<void>((resolve, reject) => {
    socket.once('connect', resolve);
    socket.once('connect_error', reject);
  });
  return socket;
};

describe(__filename, function () {
  const padName = `createPad-${Date.now()}`;
  let savedUsers: any;
  let socket: any;

  const ask = (event: string, ...payload: any[]) => new Promise<any>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`no reply to ${event}`)), 10000);
    socket.once(`results:${event}`, (reply: any) => { clearTimeout(timer); resolve(reply); });
    socket.emit(event, ...payload);
  });
  const createPad = (name: string) => ask('createPad', {padName: name});

  before(async function () {
    this.timeout(60000);
    await common.init();
    savedUsers = settings.users;
    settings.users =
        {...savedUsers, 'test-admin': {password: 'test-admin-password', is_admin: true}};
    // An authentication plugin can turn the admin's request into a guest's, and
    // then nothing on this socket is answered. `authorLoad` always answers an admin.
    try {
      socket = await adminSocket();
      await ask('authorLoad', {});
    } catch (err: any) {
      console.warn(`admin socket unavailable, skipping the createPad tests: ${err.message}`);
      this.skip();
    }
  });

  after(async function () {
    if (socket) socket.disconnect();
    if (await padManager.doesPadExist(padName)) await (await padManager.getPad(padName)).remove();
    settings.users = savedUsers;
  });

  it('has stored the pad when it says so', async function () {
    assert.deepEqual(await createPad(padName), {success: `Pad created ${padName}`});
    assert.ok(await padManager.doesPadExist(padName));
  });

  it('refuses a name that is taken', async function () {
    assert.deepEqual(await createPad(padName), {error: 'Pad already exists'});
  });

  it('answers a request without a name', async function () {
    const reply = await ask('createPad');
    assert.equal(reply.success, undefined);
    assert.ok(reply.error);
  });

  for (const name of ['meeting: monday', 'x'.repeat(51), 'price $5', '..', '']) {
    it(`refuses ${JSON.stringify(name)} and keeps running`, async function () {
      const reply = await createPad(name);
      assert.equal(reply.success, undefined);
      assert.match(reply.error, /is not a valid padId/);
      assert.ok(!await padManager.doesPadExist(name));
    });
  }
});
