'use strict';

// Pad rooms and the room socket.io gives each socket (named after its id) must stay separate: a pad
// whose name matches a socket id must not deliver that pad's messages to the socket.

const assert = require('assert').strict;
const common = require('../common');
const padManager = require('../../../node/db/PadManager');
const padMessageHandler = require('../../../node/handler/PadMessageHandler');

// Plugins may send a socket CUSTOM messages about its own pad (for example ep_set_title_on_pad
// after a join); those are not from the other pad, so they are left out.
const collectMessages = (socket: any, ownPadId: string|null = null) => {
  const msgs: any[] = [];
  const handler = (msg: any) => {
    if (ownPadId != null && msg?.data?.type === 'CUSTOM' &&
        msg.data.payload?.padId === ownPadId) return;
    msgs.push(msg);
  };
  socket.on('message', handler);
  return {msgs, stop: () => socket.off('message', handler)};
};

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe(__filename, function () {
  this.timeout(30000);
  let ownPadId: string;
  let victim: any;
  let other: any;
  let otherPadId: string;

  before(async function () {
    await common.init();
  });

  beforeEach(async function () {
    ownPadId = `padRoomIsolation_${common.randomString()}`;
    victim = await common.connect();
    await common.handshake(victim, ownPadId);
    otherPadId = victim.id;
    assert(padManager.isValidPadId(otherPadId), `socket id ${otherPadId} is not a valid pad id`);
    other = await common.connect();
  });

  afterEach(async function () {
    if (victim) victim.close();
    if (other) other.close();
    for (const id of [ownPadId, otherPadId]) {
      if (id && await padManager.doesPadExist(id)) await (await padManager.getPad(id)).remove();
    }
  });

  it('a join and chat on another pad do not reach the socket', async function () {
    const {msgs, stop} = collectMessages(victim, ownPadId);
    const otherMsgs = collectMessages(other, otherPadId);
    await common.handshake(other, otherPadId);
    other.emit('message', {
      type: 'COLLABROOM',
      component: 'pad',
      data: {type: 'CHAT_MESSAGE', message: {text: 'hello'}},
    });
    // Wait until the sender itself sees the chat message, then give the other socket time too.
    for (let i = 0; i < 50 && !otherMsgs.msgs.some((m) => m.data?.type === 'CHAT_MESSAGE'); i++) {
      await sleep(100);
    }
    await sleep(300);
    stop();
    otherMsgs.stop();
    assert.deepEqual(msgs.map((m) => m.data && m.data.type), []);
    // The joining socket is not told about users of the other room either.
    assert.deepEqual(otherMsgs.msgs.map((m) => m.type === 'CLIENT_VARS' ? m.type : m.data?.type),
        ['CLIENT_VARS', 'CHAT_MESSAGE']);
  });

  it('name updates and saved revisions on another pad do not reach the socket', async function () {
    await common.handshake(other, otherPadId);
    const {msgs, stop} = collectMessages(victim, ownPadId);
    const otherMsgs = collectMessages(other, otherPadId);
    other.emit('message', {
      type: 'COLLABROOM',
      component: 'pad',
      data: {type: 'USERINFO_UPDATE', userInfo: {name: 'someone', colorId: '#00ff00'}},
    });
    other.emit('message', {type: 'COLLABROOM', component: 'pad', data: {type: 'SAVE_REVISION'}});
    // The sender gets NEW_SAVEDREV itself, which shows both messages were handled.
    for (let i = 0; i < 50 && !otherMsgs.msgs.some((m) => m.data?.type === 'NEW_SAVEDREV'); i++) {
      await sleep(100);
    }
    await sleep(300);
    stop();
    otherMsgs.stop();
    assert(otherMsgs.msgs.some((m) => m.data?.type === 'NEW_SAVEDREV'));
    assert.deepEqual(msgs, []);
  });

  it('server-side pad broadcasts do not reach the socket', async function () {
    await common.handshake(other, otherPadId);
    const {msgs, stop} = collectMessages(victim, ownPadId);
    padMessageHandler.handleCustomMessage(otherPadId, 'customType');
    padMessageHandler.handleCustomObjectMessage(
        {type: 'COLLABROOM', data: {type: 'CUSTOM', payload: {padId: otherPadId}}}, null);
    padMessageHandler.kickSessionsFromPad(otherPadId);
    await sleep(300);
    stop();
    assert.deepEqual(msgs, []);
  });

  it('pad user lists do not include the socket', async function () {
    assert.equal(padMessageHandler.padUsersCount(otherPadId).padUsersCount, 0);
    await common.handshake(other, otherPadId);
    assert.equal(padMessageHandler.padUsersCount(otherPadId).padUsersCount, 1);
    assert.equal((await padMessageHandler.padUsers(otherPadId)).padUsers.length, 1);
    assert.equal(padMessageHandler.padUsersCount(ownPadId).padUsersCount, 1);
  });

  it('pad helpers name the pad room and list its sockets', async function () {
    await common.handshake(other, otherPadId);
    assert.notEqual(padMessageHandler.padRoom(otherPadId), otherPadId);
    const ids = padMessageHandler.getPadSockets(otherPadId).map((s: any) => s.id);
    assert.deepEqual(ids, [other.id]);
  });
});
