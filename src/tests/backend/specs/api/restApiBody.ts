'use strict';

import {generateJWTToken, init, randomString} from '../../common';

const assert = require('assert').strict;

let agent: any;
let token: string;

const createGroup = (contentType: string, body: string) => agent
    .post('/api/2/groups/createIfNotExistsFor')
    .set('Authorization', token)
    .set('Content-Type', contentType)
    .timeout(5000)
    .send(body);

describe(__filename, function () {
  before(async function () {
    agent = await init();
    token = await generateJWTToken();
  });

  for (const contentType of [
    'application/json',
    'application/json; charset=utf-8',
    'Application/JSON',
    'APPLICATION/JSON; charset=utf-8',
  ]) {
    it(`reads a JSON body sent with Content-Type: ${contentType}`, async function () {
      const res = await createGroup(contentType, JSON.stringify({groupMapper: 'restApiBodyJson'}))
          .expect(200);
      assert.equal(res.body.code, 0, JSON.stringify(res.body));
      assert.match(res.body.data.groupID, /^g\./);
    });
  }

  it('reads a urlencoded form body', async function () {
    const res = await createGroup('application/x-www-form-urlencoded', 'groupMapper=restApiBodyForm')
        .expect(200);
    assert.equal(res.body.code, 0, JSON.stringify(res.body));
    assert.match(res.body.data.groupID, /^g\./);
  });

  describe('PATCH endpoints', function () {
    const JSON_TYPE = 'application/json';
    const FORM_TYPE = 'application/x-www-form-urlencoded';
    let padID: string;

    const send = async (method: string, path: string, contentType: string, body: string) => {
      const res = await agent[method](`/api/2${path}`)
          .set('Authorization', token)
          .set('Content-Type', contentType)
          .timeout(5000)
          .send(body)
          .expect(200);
      assert.equal(res.body.code, 0, JSON.stringify(res.body));
      return res.body.data;
    };

    const get = async (path: string) => {
      const res = await agent.get(`/api/2${path}`)
          .query({padID})
          .set('Authorization', token)
          .expect(200);
      assert.equal(res.body.code, 0, JSON.stringify(res.body));
      return res.body.data;
    };

    beforeEach(async function () {
      padID = `restApiBodyPatch${randomString()}`;
      await send('post', '/pads', JSON_TYPE, JSON.stringify({padID, text: 'first\n'}));
    });

    it('appends text sent in a JSON body', async function () {
      await send('patch', '/pads/text', JSON_TYPE, JSON.stringify({padID, text: 'second\n'}));
      assert.match((await get('/pads/text')).text, /^first\nsecond\n/);
    });

    it('appends text sent in a urlencoded form body', async function () {
      await send('patch', '/pads/text', FORM_TYPE, `padID=${padID}&text=second%0A`);
      assert.match((await get('/pads/text')).text, /^first\nsecond\n/);
    });

    it('appends a chat message sent in a JSON body', async function () {
      await send('patch', '/chats/messages', JSON_TYPE,
          JSON.stringify({padID, text: 'hello', authorID: 'a.restApiBody'}));
      assert.equal((await get('/pads/chatHead')).chatHead, 0);
    });

    it('restores the revision sent in a JSON body', async function () {
      await send('post', '/pads/text', JSON_TYPE, JSON.stringify({padID, text: 'second\n'}));
      await send('patch', '/savedRevisions', JSON_TYPE, JSON.stringify({padID, rev: 0}));
      assert.match((await get('/pads/text')).text, /^first\n/);
    });
  });
});
