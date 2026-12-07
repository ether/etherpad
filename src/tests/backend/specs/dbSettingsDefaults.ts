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

  it('leaves the settings of other databases alone', function () {
    for (const dbType of ['dirty', 'postgres', 'sqlite', 'rustydb']) {
      const dbSettings = {filename: 'x'};
      assert.equal(withDbSettingsDefaults(dbType, dbSettings), dbSettings);
    }
  });
});
