'use strict';

/**
 * Both arguments of the socket.io "message" event come from the client. These specs check that the
 * router handles unexpected values without leaving an unhandled rejection behind, and that
 * well-formed messages are still routed and answered as before.
 */

const assert = require('assert').strict;
const common = require('../common');
const socketIoRouter = require('../../../node/handler/SocketIORouter');

describe(__filename, function () {
  this.timeout(60000);

  const testComponent = 'socketio-router-test';
  const sockets: any[] = [];
  let rejections: any[] = [];
  const onUnhandledRejection = (reason: any) => { rejections.push(reason); };

  const addTestComponent = (handleMessage: Function, name = testComponent) => {
    socketIoRouter.addComponent(name, {
      setSocketIO() {},
      handleConnect() {},
      handleDisconnect() {},
      handleMessage,
    });
  };

  const connect = async () => {
    const socket = await common.connect();
    sockets.push(socket);
    return socket;
  };

  const sendWithAck = (socket: any, message: any) => new Promise<any>((resolve) => {
    socket.emit('message', message, (err: any, val: any) => resolve({err, val}));
  });

  // Messages on one socket arrive in order, so once this is answered the earlier ones were received.
  // The short wait lets any late rejection surface.
  const assertStillRouting = async (socket: any) => {
    const {err} = await sendWithAck(socket, {component: 'nope'});
    assert.deepEqual(err, {name: 'Error', message: 'unknown message component: nope'});
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.deepEqual(rejections.map((r) => String(r?.stack || r)), []);
  };

  before(async function () { await common.init(); });

  beforeEach(function () {
    rejections = [];
    process.on('unhandledRejection', onUnhandledRejection);
  });

  afterEach(function () {
    process.off('unhandledRejection', onUnhandledRejection);
    while (sockets.length) sockets.pop().close();
    socketIoRouter.deleteComponent(testComponent);
  });

  it('handles a missing message', async function () {
    const socket = await connect();
    socket.emit('message');
    await assertStillRouting(socket);
  });

  for (const message of [null, 'text', 42, true, []]) {
    it(`handles a non-object message: ${JSON.stringify(message)}`, async function () {
      const socket = await connect();
      socket.emit('message', message);
      await assertStillRouting(socket);
    });
  }

  for (const component of [{toString: 1}, {}, [], 42, null]) {
    it(`handles a non-string component: ${JSON.stringify(component)}`, async function () {
      const socket = await connect();
      const {err} = await sendWithAck(socket, {component});
      assert.equal(err.name, 'Error');
      await assertStillRouting(socket);
    });
  }

  for (const ack of ['text', 42, {a: 1}, null]) {
    it(`handles a non-function ack: ${JSON.stringify(ack)}`, async function () {
      addTestComponent(() => 'ok');
      const socket = await connect();
      socket.emit('message', {component: 'nope'}, ack);
      socket.emit('message', {component: testComponent}, ack);
      await assertStillRouting(socket);
    });
  }

  for (const component of ['__proto__', 'constructor', 'toString']) {
    it(`does not treat the inherited property ${component} as a component`, async function () {
      const socket = await connect();
      const {err} = await sendWithAck(socket, {component});
      assert.deepEqual(err, {name: 'Error', message: `unknown message component: ${component}`});
      await assertStillRouting(socket);
    });
  }

  it('only routes to a component named __proto__ while it is registered', async function () {
    const component = '__proto__';
    const unknown = {name: 'Error', message: `unknown message component: ${component}`};
    const socket = await connect();
    addTestComponent(() => 'ok', component);
    try {
      assert.deepEqual(await sendWithAck(socket, {component}), {err: null, val: 'ok'});
    } finally {
      socketIoRouter.deleteComponent(component);
    }
    assert.deepEqual((await sendWithAck(socket, {component})).err, unknown);
    await assertStillRouting(socket);
  });

  it('answers when a component rejects without an Error', async function () {
    addTestComponent(() => Promise.reject(undefined));
    const socket = await connect();
    const {err} = await sendWithAck(socket, {component: testComponent});
    assert.deepEqual(err, {name: 'Error', message: 'internal error'});
    await assertStillRouting(socket);
  });

  it('routes a well-formed message and acks the result', async function () {
    const want = {component: testComponent, data: 'hello'};
    let got: any = null;
    addTestComponent((_socket: any, message: any) => { got = message; return 'ok'; });
    const socket = await connect();
    const {err, val} = await sendWithAck(socket, want);
    assert.equal(err, null);
    assert.equal(val, 'ok');
    assert.deepEqual(got, want);
    await assertStillRouting(socket);
  });
});
