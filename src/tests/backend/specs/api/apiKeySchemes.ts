'use strict';

import {strict as assert} from 'assert';
import fs from 'fs';
import os from 'os';
import path from 'path';
import settings from '../../../../node/utils/Settings';
import {argv} from '../../../../node/utils/Cli';
import {loadApiKey} from '../../../../node/handler/APIKeyHandler';

const common = require('../../common');

const key = 'api-key-schemes-test';

describe(__filename, function () {
  const originalAuthMethod = settings.authenticationMethod;
  const originalApikeyArg = argv.apikey;
  let agent: any;
  let tmpDir: string;

  before(async function () {
    agent = await common.init();
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'etherpad-apikey-'));
    argv.apikey = path.join(tmpDir, 'APIKEY.txt');
    fs.writeFileSync(argv.apikey, key, 'utf8');
    settings.authenticationMethod = 'apikey';
    loadApiKey();
  });

  after(async function () {
    settings.authenticationMethod = originalAuthMethod;
    if (originalApikeyArg === undefined) delete argv.apikey;
    else argv.apikey = originalApikeyArg;
    loadApiKey();
    fs.rmSync(tmpDir, {recursive: true, force: true});
  });

  for (const [doc, endpoint] of [
    ['/api-docs.json', '/api/2/checkToken'],
    ['/api/openapi.json', '/api/1.3.1/checkToken'],
  ]) {
    it(`${endpoint} accepts the key in every place that ${doc} documents`, async function () {
      const {components: {securitySchemes}} = (await agent.get(doc).expect(200)).body;
      const schemes = Object.values<any>(securitySchemes).filter((s) => s.type === 'apiKey');
      assert(schemes.some((s) => s.in === 'header'));
      for (const {name, in: where} of schemes) {
        const send = (value: string) => where === 'header'
          ? agent.get(endpoint).set(name, value) : agent.get(endpoint).query({[name]: value});
        const res = await send(key);
        assert.equal(res.status, 200, `${name} in ${where}: ${res.text}`);
        assert.equal(res.body.code, 0, `${name} in ${where}: ${res.text}`);
        assert.equal((await send('wrong')).status, 401, `wrong ${name} in ${where}`);
      }
    });
  }

  it('accepts the key next to unrelated credentials in the other header', async function () {
    const get = (headers: object) => agent.get('/api/2/checkToken').set(headers);
    await get({apikey: key, authorization: 'Basic dXNlcjpwYXNz'}).expect(200);
    await get({apikey: 'for the proxy', authorization: key}).expect(200);
    await get({apikey: 'for the proxy', authorization: 'Basic dXNlcjpwYXNz'}).expect(401);
    await get({}).expect(401);
  });
});
