'use strict';

import {strict as assert} from 'assert';
import {execFile} from 'child_process';
import {promises as fs} from 'fs';
import os from 'os';
import path from 'path';
import {promisify} from 'util';

const binDir = path.join(__dirname, '../../../../bin');

describe(__filename, function () {
  let tmpDir: string;

  beforeEach(async function () {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'importSqlFile-'));
  });

  afterEach(async function () {
    await fs.rm(tmpDir, {recursive: true, force: true});
  });

  it('stores each row under the key from the dump', async function () {
    const dbSettings = {filename: path.join(tmpDir, 'test.sqlite')};
    const settingsFile = path.join(tmpDir, 'settings.json');
    const sqlFile = path.join(tmpDir, 'dump.sql');
    await fs.writeFile(settingsFile, JSON.stringify({dbType: 'sqlite', dbSettings}));
    await fs.writeFile(sqlFile, [
      `REPLACE INTO store VALUES ('pad:p', '{"head":1}');`,
      `REPLACE INTO store VALUES ('pad:hello:revs:0', '{"changeset":"Z:1>0$"}');`,
      `REPLACE INTO store VALUES ('globalAuthor:a.abcdefghijklmnop', '{"name":"O\\'Neil"}');`,
      '',
    ].join('\n'));

    await promisify(execFile)(process.execPath,
        ['--import', 'tsx', 'importSqlFile.ts', sqlFile, '--settings', settingsFile],
        {cwd: binDir});

    const {Database} = await import('ueberdb2');
    const db = new Database('sqlite', dbSettings);
    await db.init();
    try {
      assert.deepEqual(await db.get('pad:p'), {head: 1});
      assert.deepEqual(await db.get('pad:hello:revs:0'), {changeset: 'Z:1>0$'});
      assert.deepEqual(await db.get('globalAuthor:a.abcdefghijklmnop'), {name: "O'Neil"});
    } finally {
      await db.close();
    }
  });
});
