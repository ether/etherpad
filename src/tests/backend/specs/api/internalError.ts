'use strict';

const assert = require('assert').strict;
const common = require('../../common');
const api = require('../../../../node/db/API');

describe(__filename, function () {
  let agent: any;
  let getStats: Function;

  before(async function () {
    agent = await common.init();
    getStats = api.getStats;
  });

  afterEach(async function () {
    api.getStats = getStats;
  });

  it('answers an unexpected error with "internal error"', async function () {
    api.getStats = async () => { throw new Error('details for the log only'); };
    const {body: {currentVersion}} = await agent.get('/api/').expect(200);
    const res = await agent.get(`/api/${currentVersion}/getStats`)
        .set('Authorization', await common.generateJWTToken())
        .expect(500)
        .expect('Content-Type', /json/);
    assert.deepEqual(res.body, {code: 2, message: 'internal error', data: null});
  });
});
