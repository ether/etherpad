'use strict';

import {generateJWTToken, init} from '../../common';

const assert = require('assert').strict;

let agent: any;
let token: string;
let paths: any;
let authorID: string;

const bodySchema = (method: string, path: string) =>
  paths[path][method].requestBody.content['application/json'].schema;

// Calls an endpoint with its parameters named as in /api-docs.json. `values` is keyed by the
// lower case name, so it does not depend on how the documentation spells the author parameter.
const callAsDocumented = async (method: string, path: string, values: Record<string, string>) => {
  const fields: Record<string, string> = {};
  for (const name of Object.keys(bodySchema(method, path).properties)) {
    const value = values[name.toLowerCase()];
    if (value != null) fields[name] = value;
  }
  const res = await agent[method](`/api/2${path}`)
      .set('Authorization', token)
      .query(fields)
      .expect(200);
  assert.equal(res.body.code, 0, JSON.stringify(res.body));
  return res.body.data;
};

const authorsOf = async (padID: string) =>
  (await agent.get('/api/2/pads/authors')
      .set('Authorization', token)
      .query({padID})
      .expect(200)).body.data.authorIDs;

describe(__filename, function () {
  before(async function () {
    agent = await init();
    token = await generateJWTToken();
    paths = (await agent.get('/api-docs.json').expect(200)).body.paths;
    authorID = (await callAsDocumented('post', '/authors', {name: 'restApiDocs'})).authorID;
  });

  it('only requires parameters that are declared', async function () {
    for (const [path, operations] of Object.entries<any>(paths)) {
      for (const [method, {requestBody}] of Object.entries<any>(operations)) {
        if (requestBody == null) continue;
        const {properties, required = []} = bodySchema(method, path);
        for (const name of required) {
          assert(name in properties, `${method} ${path} requires undeclared parameter ${name}`);
        }
      }
    }
  });

  it('PATCH /pads/text records the author', async function () {
    const padid = `restApiDocs-append-${Date.now()}`;
    await callAsDocumented('post', '/pads', {padid, text: 'text\n'});
    await callAsDocumented('patch', '/pads/text', {padid, text: 'more', authorid: authorID});
    assert.deepEqual(await authorsOf(padid), [authorID]);
  });

  it('POST /pads/copyWithoutHistory records the author', async function () {
    const sourceid = `restApiDocs-src-${Date.now()}`;
    const destinationid = `restApiDocs-dst-${Date.now()}`;
    await callAsDocumented('post', '/pads', {padid: sourceid, text: 'text\n'});
    await callAsDocumented('post', '/pads/copyWithoutHistory',
        {sourceid, destinationid, force: 'false', authorid: authorID});
    assert.deepEqual(await authorsOf(destinationid), [authorID]);
  });

  it('POST /pads/group records the author', async function () {
    const {groupID} = await callAsDocumented(
        'post', '/groups/createIfNotExistsFor', {groupmapper: 'restApiDocs'});
    const {padID} = await callAsDocumented('post', '/pads/group',
        {groupid: groupID, padname: `pad-${Date.now()}`, text: 'text\n', authorid: authorID});
    assert.deepEqual(await authorsOf(padID), [authorID]);
  });
});
