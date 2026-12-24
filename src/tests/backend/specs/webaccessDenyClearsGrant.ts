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

// A deny from the authorize hook must clear the grant that an earlier request stored in the
// session for that pad, so that a later socket.io CLIENT_READY on the same session does not act on
// a stale grant.
describe(__filename, function () {
  this.timeout(60000);
  let agent:any;
  let socket:any = null;
  const backups:MapArrayType<any> = {};
  const cleanUpPads = async () => {
    const padIds = ['pad', 'padA', 'padB'];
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
  });

  after(function () {
    webaccess.authnFailureDelayMs = backups.authnFailureDelayMs;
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
    // The hook decides from `resource` (the pad path). The socket.io path passes the socket's
    // handshake request as `req`, whose path is unrelated to the pad, so `resource` is what both
    // paths have in common.
    plugins.hooks.authorize = [makeHook('authorize', (_hookName:string, ctx:any, cb:Function) => {
      hookCalls++;
      return cb([answer({path: ctx.resource ?? ctx.req.path})]);
    })];
    backups.authzRecheckIntervalMs = padMessageHandler.authzRecheckIntervalMs;
    assert(socket == null);
    await cleanUpPads();
  });

  afterEach(async function () {
    if (socket) socket.close();
    socket = null;
    await cleanUpPads();
    Object.assign(plugins.hooks, backups.hooks);
    Object.assign(settings, backups.settings);
    padMessageHandler.authzRecheckIntervalMs = backups.authzRecheckIntervalMs;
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
