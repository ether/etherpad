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
    plugins.hooks.authorize =
        [makeHook('authorize', (_hookName:string, {req}:any, cb:Function) => cb([answer(req)]))];
    assert(socket == null);
    await cleanUpPads();
  });

  afterEach(async function () {
    if (socket) socket.close();
    socket = null;
    await cleanUpPads();
    Object.assign(plugins.hooks, backups.hooks);
    Object.assign(settings, backups.settings);
  });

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
});
