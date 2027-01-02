'use strict';

/**
 * updatePadClients() sends NEW_CHANGES to sockets that need the same revision with one socket.io
 * room broadcast instead of one emit per socket (#7780). These tests check that every client still
 * gets exactly the messages it got before: every missed revision, in order, exactly once, with a
 * timeDelta computed from its own previous revision; the author gets ACCEPT_COMMIT and no
 * NEW_CHANGES for its own change; read-only clients are served too; and a client that is behind
 * catches up while the others are batched. Pad rooms and per-socket rooms share one namespace, so a
 * client on a pad named after another socket's id must not receive that socket's updates.
 */

const assert = require('assert').strict;
const common = require('../common');
const padManager = require('../../../node/db/PadManager');
const padMessageHandler = require('../../../node/handler/PadMessageHandler');
const readOnlyManager = require('../../../node/db/ReadOnlyManager').default;
const socketioHook = require('../../../node/hooks/express/socketio');
import padutils from '../../../static/js/pad_utils';

describe(__filename, function () {
  let agent: any;
  let pad: any;
  let padId: string;
  const sockets: any[] = [];
  let toCalls: string[][];
  let origBroadcast: any;

  before(async function () {
    agent = await common.init();
  });

  beforeEach(async function () {
    padId = common.randomString();
    pad = await padManager.getPad(padId, '\n');
    await pad.setText('\n');
    // Record the target rooms of every NEW_CHANGES room broadcast, so the tests can see when
    // batching was used.
    toCalls = [];
    const adapter = socketioHook.getIo().sockets.adapter;
    origBroadcast = adapter.broadcast;
    adapter.broadcast = function (packet: any, opts: any) {
      if (packet?.data?.[1]?.data?.type === 'NEW_CHANGES') toCalls.push([...opts.rooms]);
      return origBroadcast.call(this, packet, opts);
    };
  });

  afterEach(async function () {
    socketioHook.getIo().sockets.adapter.broadcast = origBroadcast;
    for (const s of sockets.splice(0)) s.close();
    if (pad != null) await pad.remove();
    pad = null;
  });

  const collect = (socket: any): any[] => {
    const msgs: any[] = [];
    socket.on('message', (msg: any) => msgs.push(msg));
    return msgs;
  };

  const waitFor = async (
      msgs: any[], pred: (msg: any) => boolean, timeoutMs = 10000): Promise<any> => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const found = msgs.find(pred);
      if (found != null) return found;
      await new Promise((r) => setTimeout(r, 20));
    }
    const seen = msgs.map((m: any) => m.type || m.data?.type || m.disconnect);
    throw new Error(`timed out waiting for a matching message (got ${JSON.stringify(seen)})`);
  };

  const newChanges = (msgs: any[]) =>
    msgs.filter((m) => m.type === 'COLLABROOM' && m.data?.type === 'NEW_CHANGES')
        .map((m) => m.data);

  /** Joins the pad (or its read-only id) and waits for CLIENT_VARS. */
  const join = async (id = padId) => {
    const res = await agent.get(`/p/${id}`).expect(200);
    const socket = await common.connect(res);
    sockets.push(socket);
    const msgs = collect(socket);
    await common.sendMessage(socket, {
      component: 'pad',
      type: 'CLIENT_READY',
      padId: id,
      sessionID: null,
      token: padutils.generateAuthorToken(),
    });
    const clientVars = await waitFor(msgs, (m) => m.type === 'CLIENT_VARS');
    return {
      socket,
      msgs,
      rev: clientVars.data.collab_client_vars.rev,
      author: clientVars.data.userId,
    };
  };

  const appendChangeset = (padText: string, text: string) => {
    const oldLen = padText.length;
    const insertPos = oldLen - 1;
    const keep = insertPos > 0 ? `=${insertPos}` : '';
    return `Z:${oldLen}>${text.length}${keep}*0+${text.length}$${text}`;
  };

  /** Appends a revision directly, without telling any client. */
  const appendSilently = async (text: string) => {
    await pad.appendRevision(appendChangeset(pad.text(), text), 'a.silent');
  };

  /** Checks one client's NEW_CHANGES: revisions from+1..to, in order, once each, valid deltas. */
  const assertReceived = async (
      session: any, from: number, to: number, startTime: number) => {
    const want = to - from;
    const deadline = Date.now() + 10000;
    while (newChanges(session.msgs).length < want && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 20));
    }
    // Give any duplicate a chance to arrive.
    await new Promise((r) => setTimeout(r, 200));
    const got = newChanges(session.msgs);
    assert.deepEqual(got.map((d) => d.newRev),
        Array.from({length: want}, (_, i) => from + 1 + i));
    let prevTime = startTime;
    for (const d of got) {
      const revision = await pad.getRevision(d.newRev);
      assert.equal(d.currentTime, revision.meta.timestamp);
      assert.equal(d.timeDelta, d.currentTime - prevTime);
      assert.equal(d.author, revision.meta.author);
      prevTime = d.currentTime;
    }
  };

  it('author gets ACCEPT_COMMIT; editors and read-only clients get one batched NEW_CHANGES',
      async function () {
        const roId = await readOnlyManager.getReadOnlyId(padId);
        const author = await join();
        const others = [await join(), await join(), await join(roId), await join(roId)];
        const base = pad.getHeadRevisionNumber();
        const baseTime = await pad.getRevisionDate(base);

        const apool = {numToAttrib: {0: ['author', author.author]}, nextNum: 1};
        await Promise.all([
          waitFor(author.msgs, (m) => m.data?.type === 'ACCEPT_COMMIT' || m.disconnect != null),
          common.sendUserChanges(author.socket, {
            baseRev: author.rev, changeset: appendChangeset(pad.text(), 'hello'), apool}),
        ]);
        const accept = author.msgs.find((m) => m.data?.type === 'ACCEPT_COMMIT');
        assert.equal(accept.data.newRev, base + 1);

        for (const o of others) await assertReceived(o, base, base + 1, baseTime);
        assert.deepEqual(newChanges(author.msgs), []);

        const ids = others.map((o) => o.socket.id).sort();
        assert(toCalls.some((c) => c.length === ids.length &&
                                  [...c].sort().join() === ids.join()),
        `expected one broadcast to all ${ids.length} other clients, got ${JSON.stringify(toCalls)}`);
      });

  it('clients that are behind catch up in order while up-to-date clients are batched',
      async function () {
        const a = await join();
        const b = await join();
        const base = pad.getHeadRevisionNumber();
        const baseTime = await pad.getRevisionDate(base);

        // a and b miss three revisions; c joins after them.
        for (const t of ['x', 'y', 'z']) await appendSilently(t);
        const c = await join();
        assert.equal(c.rev, base + 3);
        const cTime = await pad.getRevisionDate(base + 3);

        await appendSilently('w');
        await padMessageHandler.updatePadClients(pad);

        await assertReceived(a, base, base + 4, baseTime);
        await assertReceived(b, base, base + 4, baseTime);
        await assertReceived(c, base + 3, base + 4, cTime);

        // a and b share one broadcast per revision. c was already at base+3, so it got base+4 in
        // the first round, on its own.
        const ab = [a, b].map((s) => s.socket.id).sort().join();
        assert.deepEqual(toCalls.map((ids) => [...ids].sort().join()), [ab, ab, ab, ab]);
      });

  it('a single client is sent its revisions with a plain emit', async function () {
    const a = await join();
    const base = pad.getHeadRevisionNumber();
    const baseTime = await pad.getRevisionDate(base);
    await appendSilently('x');
    await appendSilently('y');
    await padMessageHandler.updatePadClients(pad);
    await assertReceived(a, base, base + 2, baseTime);
    assert.deepEqual(toCalls, []);
  });

  it('a client on a pad named after another socket id gets none of that socket\'s updates',
      async function () {
        const victim = await join();
        const other = await join();
        // Pad rooms and the per-socket rooms share one namespace in socket.io.
        const snoopPadId = victim.socket.id;
        const snoop = await join(snoopPadId);
        const base = pad.getHeadRevisionNumber();
        const baseTime = await pad.getRevisionDate(base);

        await appendSilently('secret');
        await padMessageHandler.updatePadClients(pad);

        await assertReceived(victim, base, base + 1, baseTime);
        await assertReceived(other, base, base + 1, baseTime);
        assert.deepEqual(newChanges(snoop.msgs), []);
        const snoopPad = await padManager.getPad(snoopPadId);
        await snoopPad.remove();
      });

  it('a revision that cannot be read stops only the sockets that need it', async function () {
    const a = await join();
    const b = await join();
    const base = pad.getHeadRevisionNumber();
    const baseTime = await pad.getRevisionDate(base);
    await appendSilently('x');
    await appendSilently('y');
    const c = await join();
    const cTime = await pad.getRevisionDate(base + 2);
    await appendSilently('z');

    const origGetRevision = pad.getRevision;
    pad.getRevision = async function (r: number) {
      if (r === base + 1) throw new Error('test: unreadable revision');
      return await origGetRevision.call(this, r);
    };
    try {
      // Must not reject: c does not need the unreadable revision.
      await padMessageHandler.updatePadClients(pad);
    } finally {
      pad.getRevision = origGetRevision;
    }
    await assertReceived(c, base + 2, base + 3, cTime);
    assert.deepEqual(newChanges(a.msgs), []);
    assert.deepEqual(newChanges(b.msgs), []);

    // Once the revision can be read again, a and b catch up in order.
    await padMessageHandler.updatePadClients(pad);
    await assertReceived(a, base, base + 3, baseTime);
    await assertReceived(b, base, base + 3, baseTime);
    await assertReceived(c, base + 2, base + 3, cTime);
  });

  it('a broadcast that throws partway sends no socket a revision twice', async function () {
    const clients = [await join(), await join(), await join()];
    const base = pad.getHeadRevisionNumber();
    const baseTime = await pad.getRevisionDate(base);
    await appendSilently('x');

    // Make the write to the second socket of the broadcast throw once.
    const ns = socketioHook.getIo().sockets;
    const roomOrder = [...ns.adapter.rooms.get(padMessageHandler.padRoom(padId))];
    const failing = ns.sockets.get(roomOrder[1]);
    const origWrite = failing.client.writeToEngine;
    let thrown = 0;
    failing.client.writeToEngine = function (...args: any[]) {
      if (thrown++ === 0) throw new Error('test: write failed');
      return origWrite.apply(this, args);
    };
    try {
      await padMessageHandler.updatePadClients(pad);
    } finally {
      failing.client.writeToEngine = origWrite;
    }
    assert.equal(thrown, 1);
    const failed = clients.find((cl) => cl.socket.id === failing.id);
    if (failed == null) throw new Error('the failing socket is not one of the clients');
    const others = clients.filter((cl) => cl !== failed);
    for (const cl of others) await assertReceived(cl, base, base + 1, baseTime);
    assert.deepEqual(newChanges(failed.msgs), []);

    // The next call sends the failed socket what it missed, and nobody gets a duplicate.
    await appendSilently('y');
    await padMessageHandler.updatePadClients(pad);
    for (const cl of clients) await assertReceived(cl, base, base + 2, baseTime);
  });

  it('overlapping calls still deliver each revision once', async function () {
    const clients = [await join(), await join(), await join()];
    const base = pad.getHeadRevisionNumber();
    const baseTime = await pad.getRevisionDate(base);
    for (let i = 0; i < 5; i++) {
      await appendSilently(`${i}`);
      // Do not await: the calls overlap the way they do when several USER_CHANGES arrive at once.
      padMessageHandler.updatePadClients(pad);
    }
    await padMessageHandler.updatePadClients(pad);
    for (const cl of clients) await assertReceived(cl, base, base + 5, baseTime);
  });
});
