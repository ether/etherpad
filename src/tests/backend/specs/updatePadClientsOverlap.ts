'use strict';

/**
 * updatePadClients() reads each revision from the database before it emits it, and calls for the
 * same pad can overlap (for example two HTTP API writes). Each client must still get every
 * revision exactly once and in order.
 */

const assert = require('assert').strict;
const common = require('../common');
const api = require('../../../node/db/API');
const padManager = require('../../../node/db/PadManager');
const padMessageHandler = require('../../../node/handler/PadMessageHandler');

describe(__filename, function () {
  let agent: any;
  let pad: any;
  let padId: string;
  let socket: any;
  let baseRev: number;
  let newRevs: number[];

  before(async function () {
    agent = await common.init();
  });

  beforeEach(async function () {
    padId = common.randomString();
    pad = await padManager.getPad(padId, '\n');
    const res = await agent.get(`/p/${padId}`).expect(200);
    socket = await common.connect(res);
    const {type, data} = await common.handshake(socket, padId);
    assert.equal(type, 'CLIENT_VARS');
    baseRev = data.collab_client_vars.rev;
    newRevs = [];
    socket.on('message', (msg: any) => {
      if (msg.data?.type === 'NEW_CHANGES') newRevs.push(msg.data.newRev);
    });
  });

  afterEach(async function () {
    if (socket != null) socket.close();
    socket = null;
    if (pad != null) await pad.remove();
    pad = null;
  });

  const assertRevs = async (count: number) => {
    // Messages to a socket arrive in order, so once this one is here every NEW_CHANGES sent before
    // it, duplicates included, has been recorded.
    const allReceived = new Promise<void>((resolve) => {
      socket.on('message', (msg: any) => {
        if (msg.data?.type === 'fanOutsDone') resolve();
      });
    });
    await api.sendClientsMessage(padId, 'fanOutsDone');
    await allReceived;
    assert.deepEqual(newRevs, Array.from({length: count}, (_, i) => baseRev + 1 + i));
  };

  it('a run that was waiting for the database does not resend revisions', async function () {
    // Hold the first run after its read of baseRev + 1.
    let release: () => void;
    const releaseP = new Promise<void>((resolve) => { release = resolve; });
    const origGetRevision = pad.getRevision;
    pad.getRevision = async (...args: any[]) => {
      pad.getRevision = origGetRevision;
      const revision = await origGetRevision.apply(pad, args);
      await releaseP;
      return revision;
    };
    await pad.appendText('a');
    const heldRun = padMessageHandler.updatePadClients(pad);
    await pad.appendText('b');
    await pad.appendText('c');
    await padMessageHandler.updatePadClients(pad);
    release!();
    await heldRun;
    await assertRevs(3);
  });

  it('concurrent API writes send each revision once and in order', async function () {
    await Promise.all(['a', 'b', 'c'].map((text) => api.appendText(padId, text)));
    await assertRevs(3);
  });
});
