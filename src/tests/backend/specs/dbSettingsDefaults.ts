'use strict';

import {strict as assert} from 'assert';
import {withDbSettingsDefaults} from '../../../node/db/dbSettingsDefaults';

describe(__filename, function () {
  it('allows public key retrieval for mysql by default', function () {
    const dbSettings = {host: 'localhost', user: 'etherpad'};
    assert.deepEqual(withDbSettingsDefaults('mysql', dbSettings),
        {host: 'localhost', user: 'etherpad', allowPublicKeyRetrieval: true});
    assert.deepEqual(dbSettings, {host: 'localhost', user: 'etherpad'}, 'input must not change');
  });

  it('keeps the value set by the admin', function () {
    const dbSettings = {host: 'localhost', allowPublicKeyRetrieval: false};
    assert.deepEqual(withDbSettingsDefaults('mysql', dbSettings), dbSettings);
  });

  describe('warning about unprotected connections', function () {
    const warnings = (dbSettings: any, dbType = 'mysql') => {
      const msgs: string[] = [];
      withDbSettingsDefaults(dbType, dbSettings, {warn: (msg) => { msgs.push(msg); }});
      return msgs.length;
    };

    it('warns when MySQL is on another host without TLS', function () {
      assert.equal(warnings({host: 'db.example.com'}), 1);
    });

    it('does not warn for local, protected or explicitly configured connections', function () {
      for (const dbSettings of [
        {},
        {host: 'localhost'},
        {host: '127.0.0.1'},
        {host: '::1'},
        {host: 'db.example.com', socketPath: '/run/mysqld.sock'},
        {host: 'db.example.com', ssl: {ca: 'x'}},
        {host: 'db.example.com', serverPublicKey: 'x'},
        {host: 'db.example.com', allowPublicKeyRetrieval: true},
        {host: 'db.example.com', allowPublicKeyRetrieval: false},
      ]) assert.equal(warnings(dbSettings), 0, JSON.stringify(dbSettings));
      assert.equal(warnings({host: 'db.example.com'}, 'postgres'), 0);
    });
  });

  it('leaves the settings of other databases alone', function () {
    for (const dbType of ['dirty', 'postgres', 'sqlite', 'rustydb']) {
      const dbSettings = {filename: 'x'};
      assert.equal(withDbSettingsDefaults(dbType, dbSettings), dbSettings);
    }
  });
});
