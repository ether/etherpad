'use strict';

/**
 * A service asks /oidc/token for a token and calls the HTTP API with it, as described in
 * doc/api/http_api.md.
 */

import {strict as assert} from 'assert';
import settings from '../../../../node/utils/Settings';
import {
  expressCreateServer,
  privateKeyExported,
  publicKeyExported,
  restoreKeyPairForTests,
} from '../../../../node/security/OAuth2Provider';
import * as loginFailureLimiter from '../../../../node/security/loginFailureLimiter';

const common = require('../../common');
const express = require('express');
const supertest = require('supertest');

describe(__filename, function () {
  let backup: any;
  let keys: any;
  let api: any;
  let oidc: any;

  before(async function () {
    // Taken here and not at load time: other specs change these settings when they are loaded.
    backup = {
      authenticationMethod: settings.authenticationMethod,
      clients: settings.sso.clients,
    };
    api = await common.init();
    // Building a provider replaces the signing keys the API checks tokens against.
    keys = {publicKey: publicKeyExported, privateKey: privateKeyExported};
    settings.authenticationMethod = 'sso';
    settings.sso.clients = [{
      client_id: 'service',
      client_secret: 'secret',
      grant_types: ['client_credentials'],
      response_types: [],
      redirect_uris: [],
    }, {
      client_id: 'browser-app',
      client_secret: 'browser-app-secret',
      grant_types: ['authorization_code'],
      response_types: ['code'],
      redirect_uris: ['http://localhost/callback'],
    }] as any;
    // The clients are read when the provider is created, so the test needs its own.
    const app = express();
    await expressCreateServer('expressCreateServer', {app} as any, () => {});
    oidc = supertest(app);
  });

  after(function () {
    if (backup) {
      settings.authenticationMethod = backup.authenticationMethod;
      settings.sso.clients = backup.clients;
    }
    if (keys) restoreKeyPairForTests(keys);
    loginFailureLimiter.reset();
  });

  for (const params of [{}, {scope: 'openid'}]) {
    it(`the API accepts the token of a service, ${JSON.stringify(params)}`, async function () {
      const res = await oidc.post('/oidc/token').type('form').send({
        grant_type: 'client_credentials',
        client_id: 'service',
        client_secret: 'secret',
        ...params,
      });
      assert.equal(res.status, 200, res.text);
      await api.get('/api/1.3.0/listAllPads')
          .set('Authorization', `Bearer ${res.body.access_token}`)
          .expect(200);
    });
  }

  it('a client without the client_credentials grant gets no token', async function () {
    const res = await oidc.post('/oidc/token').type('form').send({
      grant_type: 'client_credentials',
      client_id: 'browser-app',
      client_secret: 'browser-app-secret',
    });
    assert.ok(res.status >= 400 && res.status < 500, `${res.status} ${res.text}`);
    assert.equal(res.body.error, 'unauthorized_client', res.text);
    assert.equal(res.body.access_token, undefined);
  });

  it('a wrong client secret gets no token', async function () {
    const res = await oidc.post('/oidc/token').type('form').send({
      grant_type: 'client_credentials',
      client_id: 'service',
      client_secret: 'wrong-secret',
    });
    assert.equal(res.status, 401, res.text);
    assert.equal(res.body.error, 'invalid_client', res.text);
    assert.equal(res.body.access_token, undefined);
  });
});
