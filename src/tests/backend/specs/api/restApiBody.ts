'use strict';

import {generateJWTToken, init} from '../../common';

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
});
