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

  const createPad = (name: unknown) => new Promise<any>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('no reply')), 10000);
    socket.once('results:createPad', (reply: any) => { clearTimeout(timer); resolve(reply); });
    socket.emit('createPad', {padName: name});
  });

  before(async function () {
    this.timeout(60000);
    await common.init();
    savedUsers = settings.users;
    settings.users =
        {...savedUsers, 'test-admin': {password: 'test-admin-password', is_admin: true}};
    socket = await adminSocket();
    // An authentication plugin can turn the request above into a guest's, and
    // then nothing on this socket is answered.
    try {
      await createPad(padName);
    } catch {
      console.warn('admin socket unavailable, skipping the createPad tests');
      this.skip();
    }
  });

  after(async function () {
    if (socket) socket.disconnect();
    if (await padManager.doesPadExist(padName)) await (await padManager.getPad(padName)).remove();
    settings.users = savedUsers;
  });

  it('has stored the pad when it says so', async function () {
    assert.ok(await padManager.doesPadExist(padName));
  });

  it('refuses a name that is taken', async function () {
    assert.deepEqual(await createPad(padName), {error: 'Pad already exists'});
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
