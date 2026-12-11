'use strict';

// Covers the validation applied to a CHAT_MESSAGE before it is stored on the pad, rebroadcast to
// the other clients and replayed through GET_CHAT_MESSAGES: `text` must be a string of bounded
// length, `customMetadata` must stay small, and only server-owned fields are kept. Together these
// keep the stored records consistent with what the client's rendering code expects to read back.

const assert = require('assert').strict;
const common = require('../common');
const padManager = require('../../../node/db/PadManager');
const DB = require('../../../node/db/DB');
const ChatMessage = require('../../../static/js/ChatMessage').default;
const exportEtherpad = require('../../../node/utils/ExportEtherpad');
const {generateJWTToken} = require('../common');
const {
  MAX_CHAT_MESSAGE_TEXT_LENGTH,
  MAX_CHAT_MESSAGE_METADATA_BYTES,
  sanitizeChatMessageText,
  sanitizeChatMessageCustomMetadata,
} = require('../../../node/utils/chatMessageLimits');

// Well above both caps, so exceeding either one is observable in the result.
const OVERSIZED = 200000;

const waitForMessage = (socket: any, pred: (msg: any) => boolean, timeoutMs = 5000) =>
  new Promise<any>((resolve, reject) => {
    const timer = setTimeout(() => {
      socket.off('message', onMsg);
      reject(new Error('timed out waiting for matching message'));
    }, timeoutMs);
    const onMsg = (msg: any) => {
      if (!pred(msg)) return;
      clearTimeout(timer);
      socket.off('message', onMsg);
      resolve(msg);
    };
    socket.on('message', onMsg);
  });

describe(__filename, function () {
  let agent: any;
  let padId: string;
  const sockets: any[] = [];

  const join = async () => {
    const res = await agent.get(`/p/${padId}`).expect(200);
    const socket = await common.connect(res);
    sockets.push(socket);
    const msgP = waitForMessage(socket, (m) => m.type === 'CLIENT_VARS');
    socket.emit('message', {
      component: 'pad',
      type: 'CLIENT_READY',
      padId,
      sessionID: null,
      token: require('../../../static/js/pad_utils').default.generateAuthorToken(),
    });
    const msg = await msgP;
    assert.equal(msg.type, 'CLIENT_VARS');
    return {socket, clientVars: msg.data};
  };

  const sendChat = (socket: any, message: any) => common.sendMessage(socket, {
    type: 'COLLABROOM',
    component: 'pad',
    data: {type: 'CHAT_MESSAGE', message},
  });

  const storedMessages = async () => {
    const pad = await padManager.getPad(padId);
    const out: any[] = [];
    for (let i = 0; i <= pad.chatHead; i++) {
      const entry = await DB.db.get(`pad:${padId}:chat:${i}`);
      if (entry != null) out.push(entry);
    }
    return out;
  };

  // The server broadcasts CHAT_MESSAGE before the database write has necessarily landed, so wait
  // for the record instead of assuming the broadcast means it is stored.
  const waitForStoredMessages = async (count: number) => {
    for (let i = 0; i < 50; i++) {
      const stored = await storedMessages();
      if (stored.length >= count) return stored;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    throw new Error(`timed out waiting for ${count} stored chat message(s)`);
  };

  before(async function () {
    agent = await common.init();
  });

  beforeEach(async function () {
    padId = common.randomString();
    assert(!await padManager.doesPadExist(padId));
  });

  afterEach(async function () {
    while (sockets.length) sockets.pop().close();
    // Remove the whole pad: pad.remove() also drops its chat and revision records, so a persistent
    // test database does not accumulate unreachable entries from these random pad IDs.
    if (await padManager.doesPadExist(padId)) {
      const pad = await padManager.getPad(padId);
      await pad.remove();
    }
  });

  describe('sanitizeChatMessageText', function () {
    it('keeps ordinary text unchanged', function () {
      assert.equal(sanitizeChatMessageText('hello world'), 'hello world');
      assert.equal(sanitizeChatMessageText('  spaced  '), '  spaced  ');
      assert.equal(sanitizeChatMessageText('A'.repeat(MAX_CHAT_MESSAGE_TEXT_LENGTH)),
          'A'.repeat(MAX_CHAT_MESSAGE_TEXT_LENGTH));
    });
    it('truncates text longer than the limit', function () {
      assert.equal(sanitizeChatMessageText('A'.repeat(OVERSIZED)).length, MAX_CHAT_MESSAGE_TEXT_LENGTH);
    });
    it('does not split a surrogate pair', function () {
      const out = sanitizeChatMessageText('\u{1F600}'.repeat(OVERSIZED));
      assert.equal(Array.from(out).length, MAX_CHAT_MESSAGE_TEXT_LENGTH);
      assert.equal(out, '\u{1F600}'.repeat(MAX_CHAT_MESSAGE_TEXT_LENGTH));
    });
    for (const v of [null, undefined, 42, true, {}, ['a']]) {
      it(`returns null for ${JSON.stringify(v)}`, function () {
        assert.equal(sanitizeChatMessageText(v), null);
      });
    }
  });

  describe('sanitizeChatMessageCustomMetadata', function () {
    it('keeps small metadata', function () {
      assert.deepEqual(sanitizeChatMessageCustomMetadata({foo: 'bar'}), {foo: 'bar'});
      assert.equal(sanitizeChatMessageCustomMetadata(undefined), undefined);
    });
    it('drops metadata larger than the limit', function () {
      assert.equal(sanitizeChatMessageCustomMetadata({x: 'A'.repeat(OVERSIZED)}), undefined);
      assert.equal(sanitizeChatMessageCustomMetadata('A'.repeat(OVERSIZED)), undefined);
    });
    it('accepts metadata just under the byte limit', function () {
      const value = 'A'.repeat(MAX_CHAT_MESSAGE_METADATA_BYTES - 10);
      assert.equal(sanitizeChatMessageCustomMetadata(value), value);
    });
  });

  describe('CHAT_MESSAGE over the socket', function () {
    it('stores and broadcasts an ordinary message unchanged', async function () {
      const sender = await join();
      const receiver = await join();
      const receivedP = waitForMessage(receiver.socket,
          (m) => m.type === 'COLLABROOM' && m.data.type === 'CHAT_MESSAGE');
      await sendChat(sender.socket, {text: 'hello there'});
      const {message} = (await receivedP).data;
      assert.equal(message.text, 'hello there');
      // ChatMessage.toJSON() publishes authorId as the legacy `userId` property.
      assert.equal(message.userId, sender.clientVars.userId);
      const [stored] = await waitForStoredMessages(1);
      assert.equal(stored.text, 'hello there');
    });

    it('truncates an oversized text before storing and broadcasting it', async function () {
      const sender = await join();
      const receiver = await join();
      const receivedP = waitForMessage(receiver.socket,
          (m) => m.type === 'COLLABROOM' && m.data.type === 'CHAT_MESSAGE');
      await sendChat(sender.socket, {text: 'A'.repeat(OVERSIZED)});
      const {message} = (await receivedP).data;
      assert.equal(message.text.length, MAX_CHAT_MESSAGE_TEXT_LENGTH);
      const [stored] = await waitForStoredMessages(1);
      assert.equal(stored.text.length, MAX_CHAT_MESSAGE_TEXT_LENGTH);
    });

    // A message whose text is not a string is rejected.
    const expectRejectedWithoutStoring = async (payload: any) => {
      const sender = await join();
      const receiver = await join();
      let broadcast: any = null;
      receiver.socket.on('message', (m: any) => {
        if (m?.type === 'COLLABROOM' && m.data?.type === 'CHAT_MESSAGE') broadcast = m;
      });
      await assert.rejects(() => sendChat(sender.socket, payload), /must be a string/);
      // Give a stray broadcast a chance to arrive before checking storage.
      await new Promise((resolve) => setTimeout(resolve, 200));
      assert.equal(broadcast, null);
      assert.deepEqual(await storedMessages(), []);
      assert.equal((await padManager.getPad(padId)).chatHead, -1);
    };

    it('rejects a non-string text without storing or broadcasting it', async function () {
      await expectRejectedWithoutStoring({text: {notText: true}});
    });

    it('rejects a null text without storing or broadcasting it', async function () {
      await expectRejectedWithoutStoring({text: null});
    });

    it('rejects a missing text without storing or broadcasting it', async function () {
      await expectRejectedWithoutStoring({});
    });

    it('keeps only the server-owned fields in the stored record', async function () {
      const sender = await join();
      const receiver = await join();
      const receivedP = waitForMessage(receiver.socket,
          (m) => m.type === 'COLLABROOM' && m.data.type === 'CHAT_MESSAGE');
      const suppliedTime = 12345;
      await sendChat(sender.socket, {
        text: 'hi',
        authorId: 'a.SuppliedAAAAAAAAAAAAA',
        userId: 'a.SuppliedAAAAAAAAAAAAA',
        displayName: 'supplied',
        time: suppliedTime,
        unexpected: 'A'.repeat(OVERSIZED),
      });
      const {message} = (await receivedP).data;
      assert.equal(message.text, 'hi');
      assert.equal(message.userId, sender.clientVars.userId);
      assert.notEqual(message.time, suppliedTime);
      assert.notEqual(message.userName, 'supplied');
      assert(!('unexpected' in message));
      const [stored] = await waitForStoredMessages(1);
      assert(!('unexpected' in stored));
      assert.equal(stored.authorId, sender.clientVars.userId);
      assert(JSON.stringify(stored).length < OVERSIZED);
    });

    it('keeps small customMetadata and drops metadata over the limit', async function () {
      const sender = await join();
      const receiver = await join();
      const firstP = waitForMessage(receiver.socket,
          (m) => m.type === 'COLLABROOM' && m.data.type === 'CHAT_MESSAGE');
      await sendChat(sender.socket, {text: 'one', customMetadata: {foo: 'bar'}});
      assert.deepEqual((await firstP).data.message.customMetadata, {foo: 'bar'});

      const secondP = waitForMessage(receiver.socket,
          (m) => m.type === 'COLLABROOM' && m.data.type === 'CHAT_MESSAGE' &&
              m.data.message.text === 'two');
      await sendChat(sender.socket, {text: 'two', customMetadata: {x: 'A'.repeat(OVERSIZED)}});
      const second = (await secondP).data.message;
      assert.equal(second.text, 'two');
      assert(!('customMetadata' in second) || second.customMetadata == null);
    });

    it('lets a plugin still set text and customMetadata through chatNewMessage', async function () {
      const pluginDefs = require('../../../static/js/pluginfw/plugin_defs');
      const hooksBackup = pluginDefs.hooks.chatNewMessage;
      pluginDefs.hooks.chatNewMessage = [{
        hook_fn: async (_hookName: string, context: any) => {
          context.message.text = 'from the plugin';
          context.message.customMetadata = {plugin: true};
        },
      }];
      try {
        const sender = await join();
        const receiver = await join();
        const receivedP = waitForMessage(receiver.socket,
            (m) => m.type === 'COLLABROOM' && m.data.type === 'CHAT_MESSAGE');
        await sendChat(sender.socket, {text: 'original'});
        const {message} = (await receivedP).data;
        assert.equal(message.text, 'from the plugin');
        assert.deepEqual(message.customMetadata, {plugin: true});
      } finally {
        pluginDefs.hooks.chatNewMessage = hooksBackup;
      }
    });
  });

  describe('GET_CHAT_MESSAGES with records written before the limits existed', function () {
    it('replays truncated text and an empty string instead of a non-string', async function () {
      // Simulate two records written before the limits existed.
      const pad = await padManager.getPad(padId, 'hello\n', 'a.legacy');
      await pad.appendChatMessage(new ChatMessage('A'.repeat(OVERSIZED), 'a.legacy', Date.now()));
      await pad.appendChatMessage(new ChatMessage({notText: true} as any, 'a.legacy', Date.now()));

      const client = await join();
      const messagesP = waitForMessage(client.socket,
          (m) => m.type === 'COLLABROOM' && m.data.type === 'CHAT_MESSAGES');
      client.socket.emit('message', {
        component: 'pad',
        type: 'COLLABROOM',
        data: {type: 'GET_CHAT_MESSAGES', start: 0, end: 1},
      });
      const {messages} = (await messagesP).data;
      assert.equal(messages.length, 2);
      assert.equal(messages[0].text.length, MAX_CHAT_MESSAGE_TEXT_LENGTH);
      // The client reads this value as a string, so a stored non-string replays as ''.
      assert.equal(messages[1].text, '');
    });
  });

  // Readers of stored records must not rewrite them: only the websocket history handler bounds what
  // a client receives, so HTTP history and native exports keep the text that was saved.
  describe('stored text is preserved for readers other than the websocket history', function () {
    const appendLegacyMessage = async (text: any) => {
      const pad = await padManager.getPad(padId, 'hello\n', 'a.legacy');
      await pad.appendChatMessage(new ChatMessage(text, 'a.legacy', Date.now()));
      return pad;
    };

    it('returns the stored text unchanged in HTTP chat history', async function () {
      const oversizedText = 'A'.repeat(OVERSIZED);
      await appendLegacyMessage(oversizedText);
      const apiVersion = require('../../../node/handler/APIHandler').latestApiVersion;
      const res = await agent.get(`/api/${apiVersion}/getChatHistory`)
          .query({padID: padId, start: 0, end: 0})
          .set('authorization', await generateJWTToken())
          .expect(200);
      assert.equal(res.body.code, 0);
      assert.equal(res.body.data.messages.length, 1);
      assert.equal(res.body.data.messages[0].text, oversizedText);
    });

    it('includes the full text in a native pad export', async function () {
      const oversizedText = 'A'.repeat(OVERSIZED);
      await appendLegacyMessage(oversizedText);
      const data = await exportEtherpad.getPadRaw(padId, null);
      assert.equal(data[`pad:${padId}:chat:0`].text, oversizedText);
    });

    it('bounds the text only in the websocket replay', async function () {
      const oversizedText = 'A'.repeat(OVERSIZED);
      await appendLegacyMessage(oversizedText);

      const client = await join();
      const messagesP = waitForMessage(client.socket,
          (m) => m.type === 'COLLABROOM' && m.data.type === 'CHAT_MESSAGES');
      client.socket.emit('message', {
        component: 'pad',
        type: 'COLLABROOM',
        data: {type: 'GET_CHAT_MESSAGES', start: 0, end: 0},
      });
      const {messages} = (await messagesP).data;
      assert.equal(messages.length, 1);
      assert.equal(messages[0].text.length, MAX_CHAT_MESSAGE_TEXT_LENGTH);
      // The replay keeps the wire format clients read (authorId as the legacy userId property).
      assert.equal(messages[0].userId, 'a.legacy');

      // Replaying does not change what is stored.
      const [stored] = await storedMessages();
      assert.equal(stored.text, oversizedText);
    });
  });
});
