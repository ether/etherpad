'use strict';

import {strict as assert} from 'assert';

const common = require('../common');
const express = require('express');
const supertest = require('supertest');
const settings = require('../../../node/utils/Settings');
const importexport = require('../../../node/hooks/express/importexport');

// Requests over the import/export rate limit must get an answer, not be left
// waiting until the client gives up.
describe(__filename, function () {
  let backup: any;

  before(async function () {
    await common.init();
    backup = settings.importExportRateLimiting;
  });

  after(function () {
    settings.importExportRateLimiting = backup;
  });

  it('answers 429 once the limit is reached', async function () {
    this.timeout(10000);
    settings.importExportRateLimiting = {windowMs: 60000, max: 2};
    const app = express();
    importexport.expressCreateServer('expressCreateServer', {app}, () => {});
    const agent = supertest(app);
    // An unknown export type is a cheap 404 that still counts towards the limit.
    const url = `/p/${common.randomString()}/export/nosuchtype`;
    await agent.get(url).expect(404);
    await agent.get(url).expect(404);
    const res = await agent.get(url).timeout(3000);
    assert.equal(res.status, 429);
  });
});
