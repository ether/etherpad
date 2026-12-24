'use strict';

/**
 * Input validation for the client_rev value of a reconnecting CLIENT_READY message.
 *
 * A reconnecting client tells the server which revision it already has. That value is stored in the
 * session record and used to compute the catch-up range, so it must be an integer within
 * [0, head]. Any other value is refused with the existing 'rejected' disconnect reason, before the
 * socket joins the pad room and before a revision baseline is adopted. updatePadClients()
 * additionally stops delivering to a single socket whose session revision is unusable instead of
 * failing for everybody on the pad.
 */

const assert = require('assert').strict;
const common = require('../common');
const padManager = require('../../../node/db/PadManager');
const padMessageHandler = require('../../../node/handler/PadMessageHandler');
import padutils from '../../../static/js/pad_utils';

describe(__filename, function () {
  let agent: any;
  let pad: any;
  let padId: string;
  const sockets: any[] = [];

  before(async function () {
    agent = await common.init();
  });

  beforeEach(async function () {
    padId = common.randomString();
    pad = await padManager.getPad(padId, '\n');
    await pad.setText('\n');
  });

  afterEach(async function () {
    for (const s of sockets.splice(0)) s.close();
    if (pad != null) await pad.remove();
    pad = null;
  });

  /** Collects every 'message' event of a socket into an array. */
  const collect = (socket: any): any[] => {
    const msgs: any[] = [];
    socket.on('message', (msg: any) => msgs.push(msg));
    return msgs;
  };

  /** Waits until one of the collected messages matches pred. */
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

  /** Asserts that no collected message matches pred within the given window. */
  const expectNone = async (
      msgs: any[], pred: (msg: any) => boolean, windowMs = 500): Promise<void> => {
    await new Promise((r) => setTimeout(r, windowMs));
    const offending = msgs.filter(pred);
    assert.deepEqual(offending, [], `unexpected message(s): ${JSON.stringify(offending)}`);
  };

  /** Sends a CLIENT_READY with the given extra fields; returns the socket and its messages. */
  const clientReady = async (extra: {[key: string]: any} = {}) => {
    const res = await agent.get(`/p/${padId}`).expect(200);
    const socket = await common.connect(res);
    sockets.push(socket);
    const msgs = collect(socket);
    await common.sendMessage(socket, {
      component: 'pad',
      type: 'CLIENT_READY',
      padId,
      sessionID: null,
      token: padutils.generateAuthorToken(),
      ...extra,
    });
    return {socket, msgs};
  };

  /** A normal (non-reconnect) join; returns the socket, its messages, its revision and author. */
  const join = async () => {
    const {socket, msgs} = await clientReady();
    const clientVars = await waitFor(msgs, (m) => m.type === 'CLIENT_VARS');
    return {
      socket,
      msgs,
      rev: clientVars.data.collab_client_vars.rev,
      author: clientVars.data.userId,
    };
  };

  /** A session handle for a socket whose join was refused; the author is known server-side only. */
  const refusedSession = (client: any, rev: number) => ({
    socket: client.socket,
    msgs: client.msgs,
    rev,
    author: padMessageHandler.sessioninfos[client.socket.id].author,
  });

  /** Builds a changeset that appends `text` in front of the trailing newline of `padText`. */
  const appendChangeset = (padText: string, text: string) => {
    const oldLen = padText.length;
    const insertPos = oldLen - 1; // in front of the trailing '\n'
    const keep = insertPos > 0 ? `=${insertPos}` : '';
    return `Z:${oldLen}>${text.length}${keep}*0+${text.length}$${text}`;
  };

  /** Applies a simple edit from the given session and waits for the outcome. */
  const edit = async (session: any, text: string) => {
    const apool = {numToAttrib: {0: ['author', session.author]}, nextNum: 1};
    const changeset = appendChangeset(pad.text(), text);
    await Promise.all([
      waitFor(session.msgs, (m) => m.data?.type === 'ACCEPT_COMMIT' || m.disconnect != null),
      common.sendUserChanges(session.socket, {baseRev: session.rev, changeset, apool}),
    ]);
    const msg = session.msgs.find(
        (m: any) => m.data?.type === 'ACCEPT_COMMIT' || m.disconnect != null);
    assert.equal(msg.disconnect, undefined, `edit was rejected: ${JSON.stringify(msg)}`);
    assert.equal(msg.data.type, 'ACCEPT_COMMIT');
    return msg.data.newRev;
  };

  /**
   * Sends a USER_CHANGES from the given session and returns the server's answer (the ACCEPT_COMMIT
   * message, a disconnect message, or null on timeout). Only messages that arrive after the call
   * are considered, so an earlier disconnect of the same socket is not mistaken for the answer.
   */
  const tryEdit = async (session: any, text: string): Promise<any> => {
    const apool = {numToAttrib: {0: ['author', session.author]}, nextNum: 1};
    const changeset = appendChangeset(pad.text(), text);
    const outcome = new Promise<any>((resolve) => {
      const handler = (msg: any) => {
        if (msg.disconnect == null && msg.data?.type !== 'ACCEPT_COMMIT') return;
        clearTimeout(timer);
        session.socket.off('message', handler);
        resolve(msg);
      };
      const timer = setTimeout(() => {
        session.socket.off('message', handler);
        resolve(null);
      }, 5000);
      session.socket.on('message', handler);
    });
    await common.sendUserChanges(session.socket, {baseRev: session.rev, changeset, apool});
    return await outcome;
  };

  /** Asserts that an edit from the given session is not accepted by the server. */
  const expectRefusedEdit = async (session: any, text: string) => {
    const outcome = await tryEdit(session, text);
    assert.ok(outcome != null, 'the server did not answer the edit at all');
    assert.notEqual(outcome.data?.type, 'ACCEPT_COMMIT',
                    `edit was accepted: ${JSON.stringify(outcome)}`);
    assert.ok(outcome.disconnect != null, `unexpected answer: ${JSON.stringify(outcome)}`);
  };

  describe('reconnect with an unusable client_rev', function () {
    // Client-supplied client_rev values that cannot be used as the start of a catch-up range.
    const unusable: Array<[string, (head: number) => any]> = [
      ['a numeric string', () => '5'],
      ['a non-integer', () => 2.5],
      ['a negative number', () => -5],
      ['null', () => null],
      ['true', () => true],
      ['an empty array', () => []],
      ['an empty object', () => ({})],
      ['1e300', () => 1e300],
      ['a value above head', (head) => head + 1],
    ];

    for (const [name, makeValue] of unusable) {
      it(`refuses the reconnect for client_rev = ${name}`, async function () {
        this.timeout(30000);
        const head = pad.getHeadRevisionNumber();
        const reconnected = await clientReady({reconnect: true, client_rev: makeValue(head)});

        // The server refuses the reconnect with an existing disconnect reason ...
        const disconnect = await waitFor(reconnected.msgs, (m) => m.disconnect != null);
        assert.equal(disconnect.disconnect, 'rejected');
        // ... and sends neither the full pad state nor a catch-up.
        await expectNone(reconnected.msgs, (m) => m.type === 'CLIENT_VARS' ||
            m.data?.type === 'CLIENT_RECONNECT');

        // The refused socket cannot commit an edit afterwards.
        await expectRefusedEdit(refusedSession(reconnected, head), 'nope');

        // Other clients on the pad keep working.
        const writer = await join();
        assert.equal(await edit(writer, 'hello'), pad.getHeadRevisionNumber());

        // And the fan-out itself resolves.
        await padMessageHandler.updatePadClients(pad);
      });
    }

    it('refuses the reconnect when client_rev is missing', async function () {
      this.timeout(30000);
      const head = pad.getHeadRevisionNumber();
      const reconnected = await clientReady({reconnect: true});

      const disconnect = await waitFor(reconnected.msgs, (m) => m.disconnect != null);
      assert.equal(disconnect.disconnect, 'rejected');
      await expectNone(reconnected.msgs, (m) => m.type === 'CLIENT_VARS' ||
          m.data?.type === 'CLIENT_RECONNECT');
      await expectRefusedEdit(refusedSession(reconnected, head), 'nope');

      const writer = await join();
      assert.equal(await edit(writer, 'hello'), pad.getHeadRevisionNumber());
      await padMessageHandler.updatePadClients(pad);
    });

    it('refuses a reconnect on a socket that had joined successfully before', async function () {
      this.timeout(30000);
      const {socket, msgs, rev, author} = await join();
      assert.ok(Number.isSafeInteger(rev));

      // A second CLIENT_READY on the same socket claiming an unusable revision is refused, and the
      // session no longer looks like a joined pad session.
      await common.sendMessage(socket, {
        component: 'pad',
        type: 'CLIENT_READY',
        padId,
        sessionID: null,
        token: padutils.generateAuthorToken(),
        reconnect: true,
        client_rev: 'x',
      });
      const disconnect = await waitFor(msgs, (m) => m.disconnect != null);
      assert.equal(disconnect.disconnect, 'rejected');
      assert.equal(msgs.filter((m) => m.type === 'CLIENT_VARS').length, 1);
      assert.equal(padMessageHandler.sessioninfos[socket.id].rev, undefined);

      // An edit from that socket is therefore not accepted.
      await expectRefusedEdit({socket, msgs, rev, author}, 'nope');

      const writer = await join();
      assert.equal(await edit(writer, 'hello'), pad.getHeadRevisionNumber());
      await padMessageHandler.updatePadClients(pad);
    });
  });

  it('a valid reconnect still gets the CLIENT_RECONNECT catch-up and later edits', async function () {
    this.timeout(30000);
    // Advance the pad so that there are revisions to catch up on.
    await pad.setText('one\n');
    await pad.setText('two\n');
    await pad.setText('three\n');
    const head = pad.getHeadRevisionNumber();
    assert.ok(head >= 3);

    const {socket, msgs} = await clientReady({reconnect: true, client_rev: head - 2});
    const catchUp = await Promise.all([
      waitFor(msgs, (m) => m.data?.type === 'CLIENT_RECONNECT' && m.data.newRev === head - 1),
      waitFor(msgs, (m) => m.data?.type === 'CLIENT_RECONNECT' && m.data.newRev === head),
    ]);
    assert.deepEqual(catchUp.map((m) => m.data.newRev), [head - 1, head]);
    for (const m of catchUp) {
      assert.ok(Number.isSafeInteger(m.data.newRev), `newRev is not an integer: ${m.data.newRev}`);
    }
    assert.equal(msgs.filter((m) => m.disconnect != null).length, 0);

    // A second client edits; the reconnected socket receives the change.
    const writer = await join();
    const newRev = await edit(writer, 'four');
    const newChanges = await waitFor(msgs, (m) => m.data?.type === 'NEW_CHANGES' &&
        m.data.newRev === newRev);
    assert.equal(newChanges.data.newRev, newRev);
  });

  describe('updatePadClients() with an unusable session revision', function () {
    it('stops at the broken socket and keeps delivering to healthy ones', async function () {
      this.timeout(30000);
      await pad.setText('one\n');
      await pad.setText('two\n');
      const head = pad.getHeadRevisionNumber();

      const broken = await join();
      const observer = await join();
      const writer = await join();
      // Force the session record into a state the delivery loop cannot advance from.
      assert.ok(head >= 2);
      padMessageHandler.sessioninfos[broken.socket.id].rev = 0.5;
      // Serve the fractional revisions the unusable session asks for, so that only the integer
      // check can stop the loop.
      const sample = await pad.getRevision(1);
      const origGetRevision = pad.getRevision.bind(pad);
      pad.getRevision = async (r: number) => (Number.isInteger(r) ? origGetRevision(r) : {...sample});

      try {
        assert.equal(await edit(writer, 'hello'), head + 1);

        // Must resolve rather than reject for the whole pad.
        await padMessageHandler.updatePadClients(pad);
      } finally {
        pad.getRevision = origGetRevision;
      }

      const delivered = observer.msgs.filter((m) => m.data?.type === 'NEW_CHANGES')
          .map((m) => m.data.newRev);
      assert.deepEqual(delivered, [head + 1]);
      assert.equal(broken.msgs.filter((m) => m.data?.type === 'NEW_CHANGES').length, 0);
    });

    it('stops at a socket whose revision is missing from the database', async function () {
      this.timeout(30000);
      await pad.setText('one\n');
      const head = pad.getHeadRevisionNumber();

      const broken = await join();
      const observer = await join();
      const writer = await join();
      // Rewind the broken session and hide one revision from the data layer.
      padMessageHandler.sessioninfos[broken.socket.id].rev = 0;
      const origGetRevision = pad.getRevision.bind(pad);
      pad.getRevision = async (r: number) => (r === 1 ? null : origGetRevision(r));

      try {
        assert.equal(await edit(writer, 'hello'), head + 1);
        await padMessageHandler.updatePadClients(pad);
      } finally {
        pad.getRevision = origGetRevision;
      }

      const delivered = observer.msgs.filter((m) => m.data?.type === 'NEW_CHANGES')
          .map((m) => m.data.newRev);
      assert.deepEqual(delivered, [head + 1]);
      assert.equal(broken.msgs.filter((m) => m.data?.type === 'NEW_CHANGES').length, 0);
    });
  });
});
