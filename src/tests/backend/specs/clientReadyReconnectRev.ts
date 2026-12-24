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

  /** Builds a USER_CHANGES payload that appends `text` to the current pad text. */
  const userChangesMessage = (rev: number, text: string) => ({
    component: 'pad',
    type: 'COLLABROOM',
    data: {
      type: 'USER_CHANGES',
      baseRev: rev,
      changeset: appendChangeset(pad.text(), text),
      apool: {numToAttrib: {0: ['author', 'unknown']}, nextNum: 1},
    },
  });

  /** Sends a message and returns the ack error info (null when the server accepted it). */
  const sendRaw = async (socket: any, message: any): Promise<any> => {
    return await new Promise((resolve) => {
      socket.emit('message', message, (errInfo: any) => resolve(errInfo ?? null));
    });
  };

  /** Builds a CHAT_MESSAGE payload. */
  const chatMessage = (text: string) => ({
    component: 'pad',
    type: 'COLLABROOM',
    data: {type: 'CHAT_MESSAGE', message: {text}},
  });

  /** Waits until a message matching pred appears at or after msgs[fromIndex]. */
  const waitForNew = async (
      msgs: any[], pred: (msg: any) => boolean, fromIndex = 0, timeoutMs = 10000): Promise<any> => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      for (let i = fromIndex; i < msgs.length; i++) {
        if (pred(msgs[i])) return msgs[i];
      }
      await new Promise((r) => setTimeout(r, 20));
    }
    throw new Error(`timed out waiting for a new matching message (got ${msgs.length} messages)`);
  };

  /** Asserts that the pad holds no chat message and that nothing was broadcast to the observer. */
  const expectNoChat = async (observer: any) => {
    await expectNone(observer.msgs, (m) => m.data?.type === 'CHAT_MESSAGE');
    assert.deepEqual(await pad.getChatMessages(0, 10), []);
    assert.equal(pad.chatHead, -1);
  };

  /**
   * Asserts that an edit from the given socket is refused: it must not be committed (no
   * ACCEPT_COMMIT) and the pad must stay exactly as it was. The server may either answer with an
   * error (the socket has no session any more) or with a disconnect message.
   */
  const expectRefusedEdit = async (client: any, text: string) => {
    const headBefore = pad.getHeadRevisionNumber();
    const textBefore = pad.text();
    const errInfo = await sendRaw(client.socket, userChangesMessage(headBefore, text));
    // Give a wrongly accepted changeset time to land before asserting on the pad state.
    await new Promise((r) => setTimeout(r, 500));
    assert.equal(pad.getHeadRevisionNumber(), headBefore, 'the refused socket changed the pad');
    assert.equal(pad.text(), textBefore, 'the refused socket changed the pad text');
    const accepted = client.msgs.some((m: any) => m.data?.type === 'ACCEPT_COMMIT');
    assert.ok(!accepted || errInfo != null, `edit was accepted: ${JSON.stringify(errInfo)}`);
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
        await expectRefusedEdit(reconnected, 'nope');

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
      await expectRefusedEdit(reconnected, 'nope');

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

  describe('a refused reconnect leaves no pad session behind', function () {
    it('drops the pad context of a socket whose reconnect was refused', async function () {
      this.timeout(30000);
      const reconnected = await clientReady({reconnect: true, client_rev: '5'});
      const disconnect = await waitFor(reconnected.msgs, (m) => m.disconnect != null);
      assert.equal(disconnect.disconnect, 'rejected');
      // The session record is reset, like the one of a socket that never sent a CLIENT_READY.
      assert.deepEqual(padMessageHandler.sessioninfos[reconnected.socket.id], {});

      // Another client is on the pad and would receive a broadcast chat message.
      const observer = await join();

      // A chat message from the refused socket is neither stored nor broadcast.
      const err = await sendRaw(reconnected.socket, chatMessage('from a refused socket'));
      assert.ok(err != null, 'the server handled a CHAT_MESSAGE without a session');
      await expectNoChat(observer);

      // An edit from the refused socket does not change the pad.
      await expectRefusedEdit(reconnected, 'nope');

      // Other clients keep working.
      assert.equal(await edit(observer, 'hello'), pad.getHeadRevisionNumber());
      await padMessageHandler.updatePadClients(pad);
    });

    it('drops the pad context of a socket that had joined successfully before', async function () {
      this.timeout(30000);
      const {socket, msgs} = await join();
      const observer = await join();

      // A second CLIENT_READY on the same socket claiming an unusable revision is refused ...
      const badRev = await common.sendMessage(socket, {
        component: 'pad',
        type: 'CLIENT_READY',
        padId,
        sessionID: null,
        token: padutils.generateAuthorToken(),
        reconnect: true,
        client_rev: 'x',
      }).then(() => null, (err: any) => err);
      const disconnect = await waitFor(msgs, (m) => m.disconnect != null);
      assert.equal(disconnect.disconnect, 'rejected');
      assert.equal(badRev, null, `the refused CLIENT_READY answered with ${badRev}`);
      assert.equal(msgs.filter((m) => m.type === 'CLIENT_VARS').length, 1);
      assert.deepEqual(padMessageHandler.sessioninfos[socket.id], {});

      // ... so neither chat nor edits from that socket reach the pad any more.
      const err = await sendRaw(socket, chatMessage('from a former member'));
      assert.ok(err != null, 'the server handled a CHAT_MESSAGE without a session');
      await expectNoChat(observer);
      await expectRefusedEdit({socket, msgs}, 'nope');

      // A later valid CLIENT_READY on the same socket joins normally again.
      const varsBefore = msgs.filter((m) => m.type === 'CLIENT_VARS').length;
      await common.sendMessage(socket, {
        component: 'pad',
        type: 'CLIENT_READY',
        padId,
        sessionID: null,
        token: padutils.generateAuthorToken(),
      });
      const clientVars = await waitForNew(msgs, (m) => m.type === 'CLIENT_VARS', varsBefore);
      assert.equal(clientVars.data.collab_client_vars.rev, pad.getHeadRevisionNumber());

      // And that rejoined socket can write again (only messages after the rejoin are considered,
      // so the earlier 'rejected' of this socket is not mistaken for the answer).
      const rev = clientVars.data.collab_client_vars.rev;
      const author = padMessageHandler.sessioninfos[socket.id].author;
      const fromIndex = msgs.length;
      const apool = {numToAttrib: {0: ['author', author]}, nextNum: 1};
      await Promise.all([
        waitForNew(msgs, (m) => m.data?.type === 'ACCEPT_COMMIT', fromIndex),
        common.sendUserChanges(socket, {
          baseRev: rev, changeset: appendChangeset(pad.text(), 'hello'), apool}),
      ]);
      const commit = msgs.slice(fromIndex).find((m: any) => m.data?.type === 'ACCEPT_COMMIT');
      assert.equal(commit.data.newRev, pad.getHeadRevisionNumber());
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
