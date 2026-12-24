'use strict';

import {MapArrayType} from "../../../node/types/MapType";
import supertest from 'supertest';
const assert = require('assert').strict;
const common = require('../common');
const padManager = require('../../../node/db/PadManager');
const plugins = require('../../../static/js/pluginfw/plugin_defs');
import readOnlyManager from '../../../node/db/ReadOnlyManager';
import settings from '../../../node/utils/Settings';
const webaccess = require('../../../node/hooks/express/webaccess');
const padMessageHandler = require('../../../node/handler/PadMessageHandler');
import padutils from '../../../static/js/pad_utils';

// A deny from the authorize hook must clear the grant that an earlier request stored in the
// session for that pad, so that a later socket.io CLIENT_READY on the same session does not act on
// a stale grant.
describe(__filename, function () {
  this.timeout(60000);
  let agent:any;
  let socket:any = null;
  const backups:MapArrayType<any> = {};
  let socketB:any = null;
  const cleanUpPads = async () => {
    const padIds = ['pad', 'padA', 'padB', 'other', 'dwi@Lit'];
    await Promise.all(padIds.map(async (padId) => {
      if (await padManager.doesPadExist(padId)) {
        const pad = await padManager.getPad(padId);
        await pad.remove();
      }
    }));
  };
  const makeHook = (hookName: string, hookFn:Function) => ({
    hook_fn: hookFn,
    hook_fn_name: `fake_plugin/${hookName}`,
    hook_name: hookName,
    part: {plugin: 'fake_plugin'},
  });

  // The answer of the fake plugin's authorize hook. Tests switch it between granting and denying.
  let answer:(req:{path: string}) => any = () => 'create';
  // Number of calls the fake plugin's authorize hook received (used to check that the socket path
  // re-checks at a bounded rate).
  let hookCalls = 0;

  before(async function () {
    await common.init();
    // A private agent so that this spec's session cookie is not shared with other specs.
    agent = supertest.agent(common.baseUrl!);
    backups.authnFailureDelayMs = webaccess.authnFailureDelayMs;
    webaccess.authnFailureDelayMs = 0;
    // The periodic authorization sweep is stopped for the duration of this spec: it would otherwise
    // run against the sockets of other specs in the same process. The tests below call the exported
    // sweep function directly.
    backups.authzSweepIntervalMs = padMessageHandler.authzSweepIntervalMs;
    padMessageHandler.stopAuthzSweep?.();
    if (padMessageHandler.authzSweepIntervalMs != null) {
      padMessageHandler.authzSweepIntervalMs = 0;
    }
  });

  after(function () {
    webaccess.authnFailureDelayMs = backups.authnFailureDelayMs;
    padMessageHandler.authzSweepIntervalMs = backups.authzSweepIntervalMs;
  });

  beforeEach(async function () {
    backups.hooks = {};
    for (const hookName of ['preAuthorize', 'authenticate', 'authorize']) {
      backups.hooks[hookName] = plugins.hooks[hookName];
      plugins.hooks[hookName] = [];
    }
    backups.settings = {};
    for (const setting of ['requireAuthentication', 'requireAuthorization', 'users']) {
      // @ts-ignore
      backups.settings[setting] = settings[setting];
    }
    settings.requireAuthentication = true;
    settings.requireAuthorization = true;
    settings.users = {user: {password: 'user-password'}};
    answer = () => 'create';
    hookCalls = 0;
    // The hook decides from `resource` (the pad path). Both the HTTP path and the socket path pass
    // the pad's HTTP path as `resource`.
    plugins.hooks.authorize = [makeHook('authorize', (_hookName:string, ctx:any, cb:Function) => {
      hookCalls++;
      return cb([answer({path: ctx.resource ?? ctx.req.path})]);
    })];
    backups.authzRecheckIntervalMs = padMessageHandler.authzRecheckIntervalMs;
    backups.authzHookTimeoutMs = webaccess.authzHookTimeoutMs;
    assert(socket == null);
    await cleanUpPads();
  });

  afterEach(async function () {
    if (socket) socket.close();
    socket = null;
    if (socketB) socketB.close();
    socketB = null;
    await cleanUpPads();
    Object.assign(plugins.hooks, backups.hooks);
    Object.assign(settings, backups.settings);
    padMessageHandler.authzRecheckIntervalMs = backups.authzRecheckIntervalMs;
    webaccess.authzHookTimeoutMs = backups.authzHookTimeoutMs;
  });

  // Creates a pad with the initial text the changesets below expect.
  const newPad = async (padId: string) => {
    const pad = await padManager.getPad(padId, '\n');
    await pad.setText('\n');
    return pad;
  };

  // Authenticates the agent and stores a grant for padId at the given authorization level.
  const grantPad = async (padId: string, level:any) => {
    answer = () => level;
    return await agent.get(`/p/${padId}`).auth('user', 'user-password').expect(200);
  };

  describe('a deny clears the stored grant', function () {
    for (const level of ['create', 'readOnly']) {
      it(`level='${level}' then deny, cookie only -> 401, CLIENT_READY denied`, async function () {
        // The pad has to exist: a read-only grant does not allow creating one.
        await padManager.getPad('pad');
        const res = await grantPad('pad', level);
        // Sanity check: while the grant is in place the pad is accessible over the socket.
        socket = await common.connect(res);
        const clientVars = await common.handshake(socket, 'pad');
        assert.equal(clientVars.type, 'CLIENT_VARS');
        assert.equal(clientVars.data.readonly, level === 'readOnly');
        socket.close();
        socket = null;

        answer = () => false;
        await agent.get('/p/pad').expect(401);

        socket = await common.connect(res);
        assert.deepEqual(await common.handshake(socket, 'pad'), {accessStatus: 'deny'});
      });
    }

    it("cookie + credentials -> 403, CLIENT_READY denied", async function () {
      const res = await grantPad('pad', 'create');
      answer = () => false;
      // Re-authentication replaces the session's user object, which has no padAuthorizations.
      await agent.get('/p/pad').auth('user', 'user-password').expect(403);

      socket = await common.connect(res);
      // This must resolve with a denial rather than hang (an exception in the pad join handler
      // leaves the client without a reply).
      assert.deepEqual(await common.handshake(socket, 'pad'), {accessStatus: 'deny'});
    });

    it('read-only ID: grant, deny via the read-only path, real pad grant is gone',
        async function () {
          const res = await grantPad('pad', 'create');
          socket = await common.connect(res);
          const clientVars = await common.handshake(socket, 'pad');
          assert.equal(clientVars.type, 'CLIENT_VARS');
          socket.close();
          socket = null;
          const readOnlyId = await readOnlyManager.getReadOnlyId('pad');
          assert(readOnlyManager.isReadOnlyId(readOnlyId));

          answer = () => false;
          await agent.get(`/p/${readOnlyId}`).expect(401);

          socket = await common.connect(res);
          assert.deepEqual(await common.handshake(socket, 'pad'), {accessStatus: 'deny'});
        });

    it('a deny for another pad does not clear the grant for this pad', async function () {
      answer = (req:{path: string}) => req.path === '/p/padA' ? 'create' : false;
      const res = await agent.get('/p/padA').auth('user', 'user-password').expect(200);
      await agent.get('/p/padB').expect(401);

      socket = await common.connect(res);
      assert.equal((await common.handshake(socket, 'padA')).type, 'CLIENT_VARS');
    });
  });

  describe('a malformed pad ID', function () {
    it('deny does not fail with an internal server error', async function () {
      answer = () => false;
      // decodeURIComponent() throws for this path; there is no pad ID to clear.
      await agent.get('/p/%E0%A4%A').auth('user', 'user-password').expect(403);
    });
  });

  describe('userCanModify without padAuthorizations', function () {
    it('returns false instead of throwing', function () {
      settings.requireAuthentication = true;
      assert.equal(webaccess.userCanModify('pad', {session: {user: {}}}), false);
    });
  });

  // A socket that is already open must not keep acting on a grant the authorize hook would now
  // refuse, even without another HTTP request.
  describe('an open socket re-checks the authorize hook', function () {
    const authorPool = (authorId:string) => ({numToAttrib: {0: ['author', authorId]}, nextNum: 1});
    // Sends a USER_CHANGES as this socket's author against the given revision.
    const sendChanges = async (socket:any, clientVars:any, baseRev:number, changeset:string) =>
        await common.sendUserChanges(socket, {
          baseRev,
          changeset,
          apool: authorPool(clientVars.data.userId),
        });

    it('a new socket on the same session is denied without any further HTTP request',
        async function () {
          await newPad('pad');
          const res = await grantPad('pad', 'create');
          answer = () => false;
          // No HTTP request: only the socket.io handshake and CLIENT_READY follow.
          socket = await common.connect(res);
          assert.deepEqual(await common.handshake(socket, 'pad'), {accessStatus: 'deny'});
        });

    it("a 'readOnly' grant stays read-only for a new socket", async function () {
      await newPad('pad');
      const res = await grantPad('pad', 'readOnly');
      socket = await common.connect(res);
      const clientVars = await common.handshake(socket, 'pad');
      assert.equal(clientVars.type, 'CLIENT_VARS');
      assert.equal(clientVars.data.readonly, true);
      await assert.rejects(sendChanges(socket, clientVars,
          clientVars.data.collab_client_vars.rev, 'Z:1>5*0+5$hello'),
          /write attempt on read-only pad/);
    });

    it('an already-open editor is disconnected when the hook starts denying', async function () {
      await newPad('pad');
      const res = await grantPad('pad', 'create');
      socket = await common.connect(res);
      const clientVars = await common.handshake(socket, 'pad');
      assert.equal(clientVars.type, 'CLIENT_VARS');
      // Re-check on every message so the test does not have to wait for the interval.
      padMessageHandler.authzRecheckIntervalMs = 0;
      answer = () => false;
      const msgP = common.waitForSocketEvent(socket, 'message');
      // The server disconnects the socket, so the acknowledgement of this message may never
      // arrive; only its outcome matters here.
      const changesP = sendChanges(socket, clientVars,
          clientVars.data.collab_client_vars.rev, 'Z:1>5*0+5$hello').catch(() => 'refused');
      assert.deepEqual(await msgP, {disconnect: 'unauth'});
      await Promise.race([changesP, new Promise((r) => setTimeout(r, 500))]);
      assert.equal((await padManager.getPad('pad')).text(), '\n');
    });

    it("an already-open editor downgraded to 'readOnly' cannot write", async function () {
      await newPad('pad');
      const res = await grantPad('pad', 'create');
      socket = await common.connect(res);
      const clientVars = await common.handshake(socket, 'pad');
      assert.equal(clientVars.type, 'CLIENT_VARS');
      padMessageHandler.authzRecheckIntervalMs = 0;
      answer = () => 'readOnly';
      const msgP = common.waitForSocketEvent(socket, 'message');
      // The server disconnects the socket, so the acknowledgement of this message may never
      // arrive; only its outcome matters here.
      const changesP = sendChanges(socket, clientVars,
          clientVars.data.collab_client_vars.rev, 'Z:1>5*0+5$hello').catch(() => 'refused');
      assert.deepEqual(await msgP, {disconnect: 'unauth'});
      await Promise.race([changesP, new Promise((r) => setTimeout(r, 500))]);
      assert.equal((await padManager.getPad('pad')).text(), '\n');
    });

    it('granted users are unaffected and the hook is called a bounded number of times',
        async function () {
          await newPad('pad');
          const res = await grantPad('pad', 'create');
          // Long interval: after CLIENT_READY no further message may re-run the hook.
          padMessageHandler.authzRecheckIntervalMs = 60 * 60 * 1000;
          socket = await common.connect(res);
          const clientVars = await common.handshake(socket, 'pad');
          assert.equal(clientVars.type, 'CLIENT_VARS');
          let rev:number = clientVars.data.collab_client_vars.rev;
          const callsAfterJoin = hookCalls;
          for (let i = 0; i < 10; i++) {
            const msgP = common.waitForSocketEvent(socket, 'message');
            // The changes below have a net effect only the first time; the server acknowledges
            // every one of them, which is what this test is about.
            await sendChanges(socket, clientVars, rev,
                i === 0 ? 'Z:1>5*0+5$hello' : 'Z:6>0-5*0+5$hello');
            const msg = await msgP;
            assert.equal(msg.data?.type, 'ACCEPT_COMMIT');
            rev = msg.data.newRev;
          }
          assert.equal((await padManager.getPad('pad')).text(), 'hello\n');
          // One call for CLIENT_READY, and none for the messages inside the interval.
          assert.ok(hookCalls - callsAfterJoin <= 2,
              `the authorize hook was called ${hookCalls - callsAfterJoin} times after the join`);
        });

    it('requireAuthorization=false: the hook is not called from the socket path',
        async function () {
          settings.requireAuthorization = false;
          await newPad('pad');
          const res = await grantPad('pad', 'create');
          socket = await common.connect(res);
          const clientVars = await common.handshake(socket, 'pad');
          assert.equal(clientVars.type, 'CLIENT_VARS');
          const callsAfterJoin = hookCalls;
          await Promise.all([
            common.waitForAcceptCommit(socket, clientVars.data.collab_client_vars.rev + 1),
            sendChanges(socket, clientVars, clientVars.data.collab_client_vars.rev,
                'Z:1>5*0+5$hello'),
          ]);
          assert.equal((await padManager.getPad('pad')).text(), 'hello\n');
          assert.equal(hookCalls, callsAfterJoin);
        });
  });
});

// The socket-side re-check revokes only: it runs the hooks for a pad the session already holds a
// grant for and can lower or delete that grant, but it never creates one and never raises one. It
// also presents the pad's HTTP path to the hooks, so a hook cannot tell a socket join from a page
// request.
describe(`${__filename} (socket re-check)`, function () {
  this.timeout(60000);
  let agent:any;
  let socket:any = null;
  let socketB:any = null;
  const backups:MapArrayType<any> = {};
  const cleanUpPads = async () => {
    const padIds = ['pad', 'padA', 'padB', 'other', 'dwi@Lit'];
    await Promise.all(padIds.map(async (padId) => {
      if (await padManager.doesPadExist(padId)) {
        const pad = await padManager.getPad(padId);
        await pad.remove();
      }
    }));
  };
  const makeHook = (hookName: string, hookFn:Function) => ({
    hook_fn: hookFn,
    hook_fn_name: `fake_plugin/${hookName}`,
    hook_name: hookName,
    part: {plugin: 'fake_plugin'},
  });

  // The answer of the fake plugin's authorize hook. Tests switch it between granting and denying.
  let answer:(ctx:any) => any = () => 'create';

  before(async function () {
    await common.init();
    agent = supertest.agent(common.baseUrl!);
    backups.authnFailureDelayMs = webaccess.authnFailureDelayMs;
    webaccess.authnFailureDelayMs = 0;
    // Stop the periodic sweep: it would run against the sockets of other specs in this process. The
    // tests below call the exported sweep function directly.
    backups.authzSweepIntervalMs = padMessageHandler.authzSweepIntervalMs;
    padMessageHandler.stopAuthzSweep?.();
    if (padMessageHandler.authzSweepIntervalMs != null) {
      padMessageHandler.authzSweepIntervalMs = 0;
    }
  });

  after(function () {
    webaccess.authnFailureDelayMs = backups.authnFailureDelayMs;
    padMessageHandler.authzSweepIntervalMs = backups.authzSweepIntervalMs;
  });

  beforeEach(async function () {
    backups.hooks = {};
    for (const hookName of ['preAuthorize', 'authenticate', 'authorize']) {
      backups.hooks[hookName] = plugins.hooks[hookName];
      plugins.hooks[hookName] = [];
    }
    backups.settings = {};
    for (const setting of ['requireAuthentication', 'requireAuthorization', 'users']) {
      // @ts-ignore
      backups.settings[setting] = settings[setting];
    }
    settings.requireAuthentication = true;
    settings.requireAuthorization = true;
    settings.users = {user: {password: 'user-password'}};
    answer = () => 'create';
    plugins.hooks.authorize = [makeHook('authorize', (_hookName:string, ctx:any, cb:Function) =>
        cb([answer(ctx)]))];
    backups.authzRecheckIntervalMs = padMessageHandler.authzRecheckIntervalMs;
    backups.authzHookTimeoutMs = webaccess.authzHookTimeoutMs;
    assert(socket == null);
    assert(socketB == null);
    await cleanUpPads();
  });

  afterEach(async function () {
    if (socket) socket.close();
    socket = null;
    if (socketB) socketB.close();
    socketB = null;
    await cleanUpPads();
    Object.assign(plugins.hooks, backups.hooks);
    Object.assign(settings, backups.settings);
    padMessageHandler.authzRecheckIntervalMs = backups.authzRecheckIntervalMs;
    webaccess.authzHookTimeoutMs = backups.authzHookTimeoutMs;
  });

  const newPad = async (padId: string) => {
    const pad = await padManager.getPad(padId, '\n');
    await pad.setText('\n');
    return pad;
  };

  // Authenticates the agent and stores a grant for padId at the given authorization level.
  const grantPad = async (padId: string, level:any) => {
    answer = () => level;
    return await agent.get(`/p/${padId}`).auth('user', 'user-password').expect(200);
  };

  const authorPool = (authorId:string) => ({numToAttrib: {0: ['author', authorId]}, nextNum: 1});
  const sendChanges = async (socket:any, clientVars:any, baseRev:number, changeset:string) =>
      await common.sendUserChanges(socket, {
        baseRev,
        changeset,
        apool: authorPool(clientVars.data.userId),
      });

  // Installs an authorize hook that records what it was asked about and answers from `decide`.
  const recordingHook = (seen:MapArrayType<any>, decide:(ctx:any) => any = () => 'create') => {
    plugins.hooks.authorize = [makeHook('authorize', (_hookName:string, ctx:any, cb:Function) => {
      seen.push({resource: ctx.resource, path: ctx.req?.path, url: ctx.req?.url});
      return cb([decide(ctx)]);
    })];
  };

  // Waits until one of the messages a socket received satisfies `pred`.
  const waitForReceived = async (received:MapArrayType<any>, pred:Function, timeoutMs = 5000) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const found = received.find(pred as Function);
      if (found != null) return found;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    throw new Error(`timed out waiting for ${JSON.stringify(received)}`);
  };

  // Two sessions (two users), each granted the pad over HTTP, each with a socket joined to it. Both
  // agents are new: an existing session would be reused instead of authenticating as the other user.
  const joinTwoUsers = async (padId:string) => {
    settings.users = {userA: {password: 'pw-a'}, userB: {password: 'pw-b'}};
    const resA = await supertest.agent(common.baseUrl!)
        .get(`/p/${padId}`).auth('userA', 'pw-a').expect(200);
    const resB = await supertest.agent(common.baseUrl!)
        .get(`/p/${padId}`).auth('userB', 'pw-b').expect(200);
    socket = await common.connect(resA);
    socketB = await common.connect(resB);
    const clientVarsA = await common.handshake(socket, padId);
    const clientVarsB = await common.handshake(socketB, padId);
    assert.equal(clientVarsA.type, 'CLIENT_VARS');
    assert.equal(clientVarsB.type, 'CLIENT_VARS');
    return {clientVarsA, clientVarsB};
  };

  it('a hook that refuses the pad path refuses the socket join as well', async function () {
    await newPad('pad');
    await newPad('padA');
    // A hook written the documented way: it decides from req.path.
    const refuse = new Set(['/p/pad']);
    recordingHook([], (ctx:any) => refuse.has(ctx.req.path) ? false : 'create');
    // Another pad is granted over HTTP, so the session is authenticated and holds a grant.
    const res = await agent.get('/p/padA').auth('user', 'user-password').expect(200);
    socket = await common.connect(res);
    // The refused pad is neither joined nor granted by the socket path.
    assert.deepEqual(await common.handshake(socket, 'pad'), {accessStatus: 'deny'});
    assert.deepEqual(await common.handshake(socket, 'pad'), {accessStatus: 'deny'});
  });

  it('the hook is not called for a pad the session holds no grant for', async function () {
    await newPad('pad');
    await newPad('other');
    const res = await grantPad('other', 'create');
    const seen:MapArrayType<any> = [];
    recordingHook(seen);
    socket = await common.connect(res);
    assert.deepEqual(await common.handshake(socket, 'pad'), {accessStatus: 'deny'});
    assert.deepEqual(seen, []);
  });

  it('a preAuthorize refusal on the socket path refuses the join', async function () {
    await newPad('pad');
    // An empty result is no decision, so the grant below comes from the authorize hook.
    let preAuthorizeResult:MapArrayType<any> = [];
    plugins.hooks.preAuthorize = [makeHook('preAuthorize',
        (_hookName:string, _ctx:any, cb:Function) => cb(preAuthorizeResult))];
    const res = await grantPad('pad', 'create');
    preAuthorizeResult = [false];
    socket = await common.connect(res);
    assert.deepEqual(await common.handshake(socket, 'pad'), {accessStatus: 'deny'});
  });

  it('a truthy preAuthorize result keeps the stored level on the socket path', async function () {
    await newPad('pad');
    let preAuthorizeResult:MapArrayType<any> = [];
    plugins.hooks.preAuthorize = [makeHook('preAuthorize',
        (_hookName:string, _ctx:any, cb:Function) => cb(preAuthorizeResult))];
    const res = await grantPad('pad', 'readOnly');
    // checkAccess step 1 over HTTP permits when every entry is truthy, so a plugin may permit with a
    // value other than true. The socket path must do the same: the stored level is kept, not raised.
    preAuthorizeResult = ['yes'];
    socket = await common.connect(res);
    const clientVars = await common.handshake(socket, 'pad');
    assert.equal(clientVars.type, 'CLIENT_VARS');
    assert.equal(clientVars.data.readonly, true);
  });

  it('the hook sees the pad path on the socket path as it does over HTTP', async function () {
    const padId = 'dwi@Lit';
    await newPad(padId);
    const seen:MapArrayType<any> = [];
    recordingHook(seen);
    const res = await agent.get(`/p/${padId}`).auth('user', 'user-password').expect(200);
    const httpSeen = {...seen[seen.length - 1]};
    assert.equal(httpSeen.path, `/p/${padId}`);
    assert.equal(httpSeen.url, `/p/${padId}`);
    seen.length = 0;
    socket = await common.connect(res);
    assert.equal((await common.handshake(socket, padId)).type, 'CLIENT_VARS');
    const socketSeen = seen.find((entry:any) => entry.resource === `/p/${padId}`);
    assert.ok(socketSeen != null, `the hook was not asked about /p/${padId}: ${JSON.stringify(seen)}`);
    assert.deepEqual(socketSeen, httpSeen);
  });

  it('a read-only join asks the hook about the read-only ID', async function () {
    await newPad('pad');
    const readOnlyId = await readOnlyManager.getReadOnlyId('pad');
    assert(readOnlyManager.isReadOnlyId(readOnlyId));
    const seen:MapArrayType<any> = [];
    recordingHook(seen);
    const res = await grantPad('pad', 'create');
    socket = await common.connect(res);
    const clientVars = await common.handshake(socket, readOnlyId);
    assert.equal(clientVars.type, 'CLIENT_VARS');
    assert.equal(clientVars.data.readonly, true);
    const socketSeen = seen.find((entry:any) => entry.resource === `/p/${readOnlyId}`);
    assert.ok(socketSeen != null,
        `the hook was not asked about /p/${readOnlyId}: ${JSON.stringify(seen)}`);
    assert.equal(socketSeen.path, `/p/${readOnlyId}`);
  });

  it("a downgrade to 'readOnly' applies to a new join", async function () {
    await newPad('pad');
    const res = await grantPad('pad', 'create');
    answer = () => 'readOnly';
    socket = await common.connect(res);
    const clientVars = await common.handshake(socket, 'pad');
    assert.equal(clientVars.type, 'CLIENT_VARS');
    assert.equal(clientVars.data.readonly, true);
    await assert.rejects(sendChanges(socket, clientVars,
        clientVars.data.collab_client_vars.rev, 'Z:1>5*0+5$hello'),
    /write attempt on read-only pad/);
  });

  it('a refused CLIENT_READY for another pad leaves the socket on its own pad', async function () {
    await newPad('pad');
    await newPad('padB');
    const res = await grantPad('pad', 'create');
    await agent.get('/p/padB').auth('user', 'user-password').expect(200);
    socket = await common.connect(res);
    const clientVars = await common.handshake(socket, 'pad');
    assert.equal(clientVars.type, 'CLIENT_VARS');
    answer = () => false;
    // A refused join for a different pad keeps this socket on the pad it is committed to, and does
    // not count as a re-check of that pad.
    assert.deepEqual(await common.handshake(socket, 'padB'), {accessStatus: 'deny'});
    const msgP = common.waitForSocketEvent(socket, 'message', 5000);
    const changesP = sendChanges(socket, clientVars,
        clientVars.data.collab_client_vars.rev, 'Z:1>5*0+5$hello').catch(() => 'refused');
    assert.deepEqual(await msgP, {disconnect: 'unauth'});
    await Promise.race([changesP, new Promise((resolve) => setTimeout(resolve, 500))]);
    assert.equal((await padManager.getPad('pad')).text(), '\n');
  });

  it('an idle socket is disconnected by the sweep when the hook starts refusing', async function () {
    await newPad('pad');
    const {clientVarsB} = await joinTwoUsers('pad');
    // Only the first user is refused from now on.
    answer = (ctx:any) => ctx.req?.session?.user?.username === 'userA' ? false : 'create';
    const received:MapArrayType<any> = [];
    socket.on('message', (msg:any) => received.push(msg));
    await padMessageHandler.sweepPadAuthorizations();
    assert.deepEqual(await waitForReceived(received, ((m:any) => m?.disconnect != null)),
        {disconnect: 'unauth'});
    // The other user stays in the pad and its edits are broadcast, but not to the removed socket.
    await Promise.all([
      common.waitForAcceptCommit(socketB, clientVarsB.data.collab_client_vars.rev + 1),
      sendChanges(socketB, clientVarsB, clientVarsB.data.collab_client_vars.rev, 'Z:1>5*0+5$hello'),
    ]);
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.ok(!received.some((m:any) => m?.data?.type === 'NEW_CHANGES'),
        'the removed socket still received updates');
  });

  it('a CLIENT_READY for the committed pad after a refusal disconnects the socket',
      async function () {
        await newPad('pad');
        const {clientVarsB} = await joinTwoUsers('pad');
        answer = (ctx:any) => ctx.req?.session?.user?.username === 'userA' ? false : 'create';
        const received:MapArrayType<any> = [];
        socket.on('message', (msg:any) => received.push(msg));
        socket.emit('message', {
          component: 'pad',
          type: 'CLIENT_READY',
          padId: 'pad',
          sessionID: null,
          token: padutils.generateAuthorToken(),
        });
        assert.deepEqual(await waitForReceived(received, (m:any) => m?.disconnect != null),
            {disconnect: 'unauth'});
        await Promise.all([
          common.waitForAcceptCommit(socketB, clientVarsB.data.collab_client_vars.rev + 1),
          sendChanges(socketB, clientVarsB, clientVarsB.data.collab_client_vars.rev,
              'Z:1>5*0+5$hello'),
        ]);
        await new Promise((resolve) => setTimeout(resolve, 300));
        assert.ok(!received.some((m:any) => m?.data?.type === 'NEW_CHANGES'),
            'the disconnected socket still received updates');
      });

  it('a hook that never answers is treated as a refusal after authzHookTimeoutMs',
      async function () {
        await newPad('pad');
        const res = await grantPad('pad', 'create');
        webaccess.authzHookTimeoutMs = 200;
        // This hook never calls back (three parameters: the hook framework waits for its callback).
        plugins.hooks.authorize =
            [makeHook('authorize', (_hookName:string, _ctx:any, _cb:Function) => {})];
        socket = await common.connect(res);
        const startedAt = Date.now();
        assert.deepEqual(await common.handshake(socket, 'pad'), {accessStatus: 'deny'});
        assert.ok(Date.now() - startedAt < 5000, 'the join did not resolve within the timeout');
      });
});
