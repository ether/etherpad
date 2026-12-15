'use strict';

/**
 * Regression specs for CHANGESET_REQ granularity validation. A granularity that is not a
 * positive integer (e.g. -1 or 0) must be rejected promptly instead of being accepted and
 * processed. Requests with valid granularities keep working as before.
 */

const assert = require('assert').strict;
const common = require('../common');
const padManager = require('../../../node/db/PadManager');
import {PadType} from "../../../node/types/PadType";

describe(__filename, function () {
  this.timeout(60000);

  let agent:any;
  let pad:PadType|null;
  let padId: string;
  let socket: any;

  before(async function () {
    agent = await common.init();
  });

  beforeEach(async function () {
    padId = common.randomString();
    assert(!await padManager.doesPadExist(padId));
    pad = await padManager.getPad(padId, 'dummy text\n');
    await pad!.setText('\n'); // Make sure the pad is created.
    const res = await agent.get(`/p/${padId}`).expect(200);
    socket = await common.connect(res);
    const {type} = await common.handshake(socket, padId);
    assert.equal(type, 'CLIENT_VARS');
  });

  afterEach(async function () {
    if (socket != null) socket.close();
    socket = null;
    if (pad != null) await pad.remove();
    pad = null;
  });

  describe('CHANGESET_REQ granularity', function () {
    for (const granularity of [-1, 0]) {
      it(`rejects a non-positive granularity (${granularity})`, async function () {
        let err: any = null;
        try {
          await common.sendMessage(socket, {
            component: 'pad',
            padId,
            type: 'CHANGESET_REQ',
            data: {
              granularity,
              start: 0,
              requestID: `bad-${granularity}`,
            },
          });
        } catch (e) {
          err = e;
        }
        assert.ok(err != null, 'the request should have been rejected');
        assert.match(err.message, /granularity must be a positive integer/);
      });
    }

    it('still answers a valid request (granularity 1)', async function () {
      const resP = common.waitForSocketEvent(socket, 'message', 10000);
      await common.sendMessage(socket, {
        component: 'pad',
        padId,
        type: 'CHANGESET_REQ',
        data: {
          granularity: 1,
          start: 0,
          requestID: 'valid-request',
        },
      });
      const res = await resP;
      assert.equal(res.type, 'CHANGESET_REQ');
      assert.equal(res.data.requestID, 'valid-request');
      assert.equal(res.data.granularity, 1);
    });
  });
});
