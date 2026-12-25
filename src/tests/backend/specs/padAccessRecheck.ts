'use strict';

// Access to a group pad must stop reaching a socket that is already in the pad's room as soon as it
// is withdrawn (a deleted session, an expired validUntil, a public pad turned private), and a socket
// whose own message fails the access check must be taken out of the room too.

const assert = require('assert').strict;
const common = require('../common');
const API = require('../../../node/db/API');
const sessionManager = require('../../../node/db/SessionManager');
const padMessageHandler = require('../../../node/handler/PadMessageHandler');
import settings from '../../../node/utils/Settings';
import padutils from '../../../static/js/pad_utils';

const sleep = async (ms:number) => await new Promise((resolve) => setTimeout(resolve, ms));

// Collects everything a socket receives, so that a test can both wait for one message and assert
// that nothing else arrives afterwards.
const collector = (socket:any) => {
  const msgs:any[] = [];
  const handler = (msg:any) => msgs.push(msg);
  socket.on('message', handler);
  return {
    msgs,
    detach: () => socket.off('message', handler),
    // Resolves with the first collected message satisfying `pred`, waiting for up to timeoutMs.
    waitFor: async (pred:(msg:any) => boolean, timeoutMs = 5000) => {
      const deadline = Date.now() + timeoutMs;
      for (;;) {
        const found = msgs.find(pred);
        if (found != null) return found;
        if (Date.now() > deadline) throw new Error('timed out waiting for a matching message');
        await sleep(20);
      }
    },
    // Asserts that no message satisfies `pred` within the given window.
    expectNone: async (pred:(msg:any) => boolean, windowMs = 1500) => {
      const start = msgs.length;
      await sleep(windowMs);
      assert.deepEqual(msgs.slice(start).filter(pred), [], 'unexpected message received');
    },
  };
};

const isCollabroom = (msg:any) => msg?.type === 'COLLABROOM';
const isDisconnect = (msg:any) => msg?.disconnect != null;

describe(__filename, function () {
  this.timeout(60000);
  let socket:any = null;
  let coll:any = null;
  let groupID:string|null = null;
  let padID:string|null = null;
  let sessionID:string|null = null;
  let authorID:string|null = null;
  const backups:any = {};

  before(async function () {
    await common.init();
    // The periodic sweep would run against the sockets of other specs in the same process; the tests
    // below call the exported sweep directly.
    backups.authzSweepIntervalMs = padMessageHandler.authzSweepIntervalMs;
    padMessageHandler.stopAuthzSweep?.();
    padMessageHandler.authzSweepIntervalMs = 0;
  });

  after(function () {
    padMessageHandler.authzSweepIntervalMs = backups.authzSweepIntervalMs;
    padMessageHandler.startAuthzSweep?.();
  });

  beforeEach(async function () {
    backups.requireAuthentication = settings.requireAuthentication;
    backups.requireAuthorization = settings.requireAuthorization;
    settings.requireAuthentication = false;
    settings.requireAuthorization = false;
    groupID = (await API.createGroup()).groupID;
    authorID = (await API.createAuthor('test')).authorID;
    const res = await API.createGroupPad(groupID!, `pad${Date.now()}${Math.random()}`
        .replace(/[^A-Za-z0-9]/g, ''), '\n');
    padID = res.padID;
    sessionID = null;
  });

  afterEach(async function () {
    if (coll) coll.detach();
    coll = null;
    if (socket) socket.close();
    socket = null;
    Object.assign(settings, {
      requireAuthentication: backups.requireAuthentication,
      requireAuthorization: backups.requireAuthorization,
    });
    groupID = null;
    padID = null;
    sessionID = null;
    authorID = null;
  });

  // Joins `padID` with the given session (null joins without one) and returns the collector.
  const join = async (session:string|null) => {
    socket = await common.connect();
    coll = collector(socket);
    socket.emit('message', {
      component: 'pad',
      type: 'CLIENT_READY',
      padId: padID,
      sessionID: session,
      token: padutils.generateAuthorToken(),
    });
    const reply = await coll.waitFor((m:any) => m?.type === 'CLIENT_VARS' || m?.accessStatus != null);
    assert.equal(reply.type, 'CLIENT_VARS', 'join was refused');
    return coll;
  };

  // Sends text and a chat message through the API and asserts the socket sees neither.
  const sendAndExpectSilence = async (label:string) => {
    await API.setText(padID!, `${label}\n`);
    await API.appendChatMessage(padID!, label, authorID!, Date.now());
    await coll.expectNone(isCollabroom);
  };

  it('control: a valid session keeps receiving updates across a sweep', async function () {
    sessionID = (await API.createSession(groupID!, authorID!, Math.floor(Date.now() / 1000) +
        3600)).sessionID;
    await join(sessionID);
    await padMessageHandler.sweepPadAuthorizations();
    assert.ok(!isDisconnect(coll.msgs[coll.msgs.length - 1]), 'sweep disconnected the socket');
    await API.setText(padID!, 'after-sweep\n');
    assert.ok(await coll.waitFor(isCollabroom), 'no update after the sweep');
    await API.appendChatMessage(padID!, 'chat', authorID!, Date.now());
    assert.ok(await coll.waitFor((m:any) => m?.data?.type === 'CHAT_MESSAGE'), 'no chat after the sweep');
  });

  it('deleteSession disconnects the open socket right away', async function () {
    sessionID = (await API.createSession(groupID!, authorID!, Math.floor(Date.now() / 1000) +
        3600)).sessionID;
    await join(sessionID);
    await API.deleteSession(sessionID!);
    const disc = await coll.waitFor(isDisconnect);
    assert.equal(disc.disconnect, 'unauth');
    await sendAndExpectSilence('deleted-session');
  });

  it('an expired validUntil is caught by the sweep', async function () {
    sessionID = (await API.createSession(groupID!, authorID!,
        Math.floor(Date.now() / 1000) + 2)).sessionID;
    await join(sessionID);
    // Wait until the session has expired.
    await sleep(2500);
    await padMessageHandler.sweepPadAuthorizations();
    const disc = await coll.waitFor(isDisconnect);
    assert.equal(disc.disconnect, 'unauth');
    await sendAndExpectSilence('expired-session');
  });

  it('a public group pad turned private disconnects the open socket', async function () {
    // Group pads are private by default; make this one public so that a socket without a session
    // can join it.
    await API.setPublicStatus(padID!, true);
    await join(null);
    await API.setPublicStatus(padID!, false);
    const disc = await coll.waitFor(isDisconnect);
    assert.equal(disc.disconnect, 'unauth');
    await sendAndExpectSilence('made-private');
  });

  it('the sweep rotates through sockets when more are due than fit in one round', async function () {
    const groupID2 = (await API.createGroup()).groupID;
    const padID2 = (await API.createGroupPad(groupID2, `pad${Date.now()}b`
        .replace(/[^A-Za-z0-9]/g, ''), '\n')).padID;
    const sessA = (await API.createSession(groupID!, authorID!, Math.floor(Date.now() / 1000) +
        3600)).sessionID;
    const sessB = (await API.createSession(groupID2, authorID!, Math.floor(Date.now() / 1000) +
        3600)).sessionID;
    backups.maxSweepSockets = padMessageHandler.maxSweepSockets;
    padMessageHandler.maxSweepSockets = 1;
    let sockA:any = null;
    let sockB:any = null;
    let collA:any = null;
    let collB:any = null;
    try {
      const joinPad = async (joinPadId:string, session:string|null) => {
        const s = await common.connect();
        const c = collector(s);
        s.emit('message', {
          component: 'pad',
          type: 'CLIENT_READY',
          padId: joinPadId,
          sessionID: session,
          token: padutils.generateAuthorToken(),
        });
        const reply = await c.waitFor((m:any) => m?.type === 'CLIENT_VARS' || m?.accessStatus != null);
        assert.equal(reply.type, 'CLIENT_VARS', 'join was refused');
        return {s, c};
      };
      ({s: sockA, c: collA} = await joinPad(padID!, sessA));
      ({s: sockB, c: collB} = await joinPad(padID2, sessB));
      // Delete B's session without the API wrapper, so that no immediate re-check runs.
      await sessionManager.deleteSession(sessB);
      // Only one socket fits per round: the first round must check A (oldest) and stamp it, so that
      // the second round moves on to B instead of picking A again.
      await padMessageHandler.sweepPadAuthorizations();
      await padMessageHandler.sweepPadAuthorizations();
      assert.ok(await collB.waitFor(isDisconnect), 'B was not disconnected by the sweep');
      assert.ok(!isDisconnect(collA.msgs[collA.msgs.length - 1]), 'A was disconnected');
    } finally {
      padMessageHandler.maxSweepSockets = backups.maxSweepSockets;
      sockA?.close();
      sockB?.close();
    }
  });

  it("a socket's own denied message takes it out of the pad", async function () {
    sessionID = (await API.createSession(groupID!, authorID!, Math.floor(Date.now() / 1000) +
        3600)).sessionID;
    await join(sessionID);
    // Delete the session without the API wrapper, so that no immediate re-check runs.
    await sessionManager.deleteSession(sessionID!);
    socket.emit('message', {
      component: 'pad',
      type: 'COLLABROOM',
      data: {type: 'CHAT_MESSAGE', message: {text: 'hello'}},
    });
    const disc = await coll.waitFor(isDisconnect);
    assert.equal(disc.disconnect, 'unauth');
    await sendAndExpectSilence('denied-message');
  });
  it('the sweep does not resolve authors of token-only sockets', async function () {
    // A token-only socket on a public pad: the sweep must re-check access without touching the
    // author record (no getAuthorId call, no DB writes).
    await API.setPublicStatus(padID!, true);
    await join(null);
    const authorManager = require('../../../node/db/AuthorManager');
    const origGetAuthorId = authorManager.getAuthorId;
    let calls = 0;
    authorManager.getAuthorId = async (...args:any[]) => {
      calls++;
      return await origGetAuthorId(...args);
    };
    try {
      await padMessageHandler.sweepPadAuthorizations();
    } finally {
      authorManager.getAuthorId = origGetAuthorId;
    }
    assert.equal(calls, 0, 'the sweep resolved an author');
    assert.ok(!isDisconnect(coll.msgs[coll.msgs.length - 1]), 'sweep disconnected the socket');
  });

  it('a refused join cannot monopolise the sweep', async function () {
    const groupID2 = (await API.createGroup()).groupID;
    const padID2 = (await API.createGroupPad(groupID2, `pad${Date.now()}c`
        .replace(/[^A-Za-z0-9]/g, ''), '\n')).padID;
    // A third group with a private pad that A has no session for: A's CLIENT_READY for it is refused.
    const groupID3 = (await API.createGroup()).groupID;
    const padID3 = (await API.createGroupPad(groupID3, `pad${Date.now()}d`
        .replace(/[^A-Za-z0-9]/g, ''), '\n')).padID;
    const sessA = (await API.createSession(groupID!, authorID!, Math.floor(Date.now() / 1000) +
        3600)).sessionID;
    const sessB = (await API.createSession(groupID2, authorID!, Math.floor(Date.now() / 1000) +
        3600)).sessionID;
    backups.maxSweepSockets = padMessageHandler.maxSweepSockets;
    padMessageHandler.maxSweepSockets = 1;
    let sockA:any = null;
    let sockB:any = null;
    let collA:any = null;
    let collB:any = null;
    try {
      const joinPad = async (joinPadId:string, session:string|null) => {
        const s = await common.connect();
        const c = collector(s);
        s.emit('message', {
          component: 'pad',
          type: 'CLIENT_READY',
          padId: joinPadId,
          sessionID: session,
          token: padutils.generateAuthorToken(),
        });
        const reply = await c.waitFor((m:any) => m?.type === 'CLIENT_VARS' || m?.accessStatus != null);
        assert.equal(reply.type, 'CLIENT_VARS', 'join was refused');
        return {s, c};
      };
      ({s: sockA, c: collA} = await joinPad(padID!, sessA));
      ({s: sockB, c: collB} = await joinPad(padID2, sessB));
      // Delete B's session without the API wrapper, so that no immediate re-check runs.
      await sessionManager.deleteSession(sessB);
      // Round 1 visits A (and stamps the sweep's own visit on it).
      await padMessageHandler.sweepPadAuthorizations();
      // A refused join clears A's authzCheck, which would make it the oldest again.
      sockA.emit('message', {
        component: 'pad',
        type: 'CLIENT_READY',
        padId: padID3,
        sessionID: null,
        token: padutils.generateAuthorToken(),
      });
      const deny = await collA.waitFor((m:any) => m?.accessStatus != null);
      assert.notEqual(deny.accessStatus, 'grant', 'the join for the other group was not refused');
      // Round 2 must move on to B instead of picking A again.
      await padMessageHandler.sweepPadAuthorizations();
      assert.ok(await collB.waitFor(isDisconnect), 'B was not disconnected by the sweep');
      assert.ok(!isDisconnect(collA.msgs[collA.msgs.length - 1]), 'A was disconnected');
    } finally {
      padMessageHandler.maxSweepSockets = backups.maxSweepSockets;
      sockA?.close();
      sockB?.close();
    }
  });

  it('a socket swept long ago is checked before a socket that joined later', async function () {
    // A joins and is swept once; its session is then deleted without the API wrapper (no immediate
    // re-check). B joins afterwards and has never been swept. One round must still check A first:
    // a never-swept socket sorts by its join time, not ahead of everything else.
    const sessA = (await API.createSession(groupID!, authorID!, Math.floor(Date.now() / 1000) +
        3600)).sessionID;
    // A different author, so that B joining the same pad does not look like a duplicate user.
    const authorID2 = (await API.createAuthor('test2')).authorID;
    const sessB = (await API.createSession(groupID!, authorID2, Math.floor(Date.now() / 1000) +
        3600)).sessionID;
    backups.maxSweepSockets = padMessageHandler.maxSweepSockets;
    padMessageHandler.maxSweepSockets = 1;
    let sockA:any = null;
    let sockB:any = null;
    let collA:any = null;
    try {
      sockA = await common.connect();
      collA = collector(sockA);
      sockA.emit('message', {
        component: 'pad', type: 'CLIENT_READY', padId: padID, sessionID: sessA,
        token: padutils.generateAuthorToken(),
      });
      assert.equal((await collA.waitFor((m:any) => m?.type === 'CLIENT_VARS' ||
          m?.accessStatus != null)).type, 'CLIENT_VARS', 'join was refused');
      await padMessageHandler.sweepPadAuthorizations();
      // Delete A's session directly, so that only the sweep can withdraw access.
      await sessionManager.deleteSession(sessA);
      await sleep(5);
      // B joins after A's sweep and is never swept.
      sockB = await common.connect();
      const collB = collector(sockB);
      sockB.emit('message', {
        component: 'pad', type: 'CLIENT_READY', padId: padID, sessionID: sessB,
        token: padutils.generateAuthorToken(),
      });
      await sleep(5);
      await padMessageHandler.sweepPadAuthorizations();
      assert.ok(await collA.waitFor(isDisconnect), 'A was not disconnected by the sweep');
      assert.ok(!isDisconnect(collB.msgs[collB.msgs.length - 1]), 'B was disconnected');
    } finally {
      padMessageHandler.maxSweepSockets = backups.maxSweepSockets;
      sockA?.close();
      sockB?.close();
    }
  });

  it('only the first few session IDs of a connection are considered', async function () {
    const limit = sessionManager.maxSessionIDsPerConnection;
    assert.ok(limit > 0, 'the session ID limit must be positive');
    const valid = (await API.createSession(groupID!, authorID!, Math.floor(Date.now() / 1000) +
        3600)).sessionID;
    // Joins with `valid` at position `pos` in a list of unknown session IDs and says whether the
    // join was granted.
    const joinWithList = async (pos:number) => {
      const ids:string[] = [];
      for (let i = 0; i < pos; i++) ids.push(`s.unknown${i}${Date.now()}${Math.random()}`);
      ids.push(valid);
      const s = await common.connect();
      const c = collector(s);
      s.emit('message', {
        component: 'pad', type: 'CLIENT_READY', padId: padID, sessionID: ids.join(','),
        token: padutils.generateAuthorToken(),
      });
      const reply = await c.waitFor((m:any) => m?.type === 'CLIENT_VARS' || m?.accessStatus != null);
      c.detach();
      s.close();
      return reply.type === 'CLIENT_VARS';
    };
    assert.ok(await joinWithList(limit - 1), 'a session inside the limit was not granted');
    assert.ok(!(await joinWithList(limit)), 'a session beyond the limit was granted');
  });
});
