'use strict';

/**
 * A service asks /oidc/token for a token and calls the HTTP API with it, as described in
 * doc/api/http_api.md.
 */

import {strict as assert} from 'assert';
import settings from '../../../../node/utils/Settings';
import {expressCreateServer} from '../../../../node/security/OAuth2Provider';

const common = require('../../common');
const express = require('express');
const supertest = require('supertest');

describe(__filename, function () {
  const backup = {authenticationMethod: settings.authenticationMethod, clients: settings.sso.clients};
  let api: any;
  let oidc: any;

  before(async function () {
    api = await common.init();
    settings.authenticationMethod = 'sso';
    settings.sso.clients = [{
      client_id: 'service',
      client_secret: 'secret',
      grant_types: ['client_credentials'],
      response_types: [],
      redirect_uris: [],
    }] as any;
    // The clients are read when the provider is created, so the test needs its own.
    const app = express();
    await expressCreateServer('expressCreateServer', {app} as any, () => {});
    oidc = supertest(app);
  });

  after(function () {
    settings.authenticationMethod = backup.authenticationMethod;
    settings.sso.clients = backup.clients;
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
});
