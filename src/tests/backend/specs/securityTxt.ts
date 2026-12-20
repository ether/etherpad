'use strict';

import {strict as assert} from 'assert';
import {MapArrayType} from "../../../node/types/MapType";

const common = require('../common');
import settings from '../../../node/utils/Settings';
import {parseSecurityContacts, hasSecurityContact} from '../../../node/utils/securityContacts';

const PATHS = ['/.well-known/security.txt', '/security.txt'];

describe(__filename, function () {
  let agent:any;
  const backup:MapArrayType<any> = {};

  before(async function () {
    agent = await common.init();
  });

  beforeEach(function () {
    backup.settings = {};
    for (const setting of ['requireAuthentication', 'requireAuthorization', 'securityContact']) {
      // @ts-ignore
      backup.settings[setting] = settings[setting];
    }
  });

  afterEach(function () {
    Object.assign(settings, backup.settings);
  });

  describe('no contact configured', function () {
    it('404 on both paths when unset', async function () {
      settings.securityContact = null;
      for (const p of PATHS) await agent.get(p).expect(404);
    });

    it('404 when every entry is invalid', async function () {
      settings.securityContact = ['http://example.org/x', 'javascript:alert(1)', ''];
      for (const p of PATHS) await agent.get(p).expect(404);
    });
  });

  describe('with a contact configured', function () {
    it('serves an email address as mailto:', async function () {
      settings.securityContact = 'admin@example.org';
      for (const p of PATHS) {
        const res = await agent.get(p).expect(200);
        assert.equal(res.headers['content-type'], 'text/plain; charset=utf-8');
        assert(res.text.includes('Contact: mailto:admin@example.org\n'), `bad body: ${res.text}`);
      }
    });

    it('keeps the order of a mixed array and skips invalid entries', async function () {
      settings.securityContact = [
        'admin@example.org',
        'evil@example.org\r\nExpires: never',
        'http://example.org/contact',
        'https://example.org/.well-known/contact',
        'tel:+15551212345',
        '',
      ];
      const res = await agent.get('/.well-known/security.txt').expect(200);
      const contacts = res.text.split('\n')
          .filter((l: string) => l.startsWith('Contact: '))
          .map((l: string) => l.slice('Contact: '.length));
      assert.deepEqual(contacts, [
        'mailto:admin@example.org',
        'https://example.org/.well-known/contact',
        'tel:+15551212345',
      ]);
      // Nothing but Contact/Expires lines, and no injected extra field.
      for (const line of res.text.split('\n').filter((l: string) => l !== '')) {
        assert(/^(Contact|Expires): \S+$/.test(line), `unexpected line: ${JSON.stringify(line)}`);
      }
      assert(!res.text.includes('Expires: never'));
    });

    it('has a parseable Expires roughly 180 days out', async function () {
      settings.securityContact = 'admin@example.org';
      const res = await agent.get('/.well-known/security.txt').expect(200);
      const match = res.text.match(/^Expires: (.+)\n$/m);
      assert(match, `no Expires line in: ${res.text}`);
      const expires = new Date(match![1]);
      assert(!isNaN(expires.getTime()), `unparseable Expires: ${match![1]}`);
      const days = (expires.getTime() - Date.now()) / (24 * 60 * 60 * 1000);
      assert(days > 150 && days < 200, `Expires is ${days} days ahead`);
    });

    it('is reachable while requireAuthentication is true', async function () {
      settings.requireAuthentication = true;
      settings.requireAuthorization = true;
      settings.securityContact = 'admin@example.org';
      await agent.get('/.well-known/security.txt').expect(200);
      await agent.get('/security.txt').expect(200);
    });
  });

  describe('parseSecurityContacts()', function () {
    it('accepts a plain string or an array', function () {
      assert.deepEqual(parseSecurityContacts('a@b.co').contacts, ['mailto:a@b.co']);
      assert.deepEqual(parseSecurityContacts(['a@b.co']).contacts, ['mailto:a@b.co']);
    });

    it('passes mailto:, https:// and tel: URIs through unchanged', function () {
      assert.deepEqual(parseSecurityContacts([
        'mailto:sec@example.org',
        'https://example.org/security',
        'tel:+15551212345',
      ]).contacts, [
        'mailto:sec@example.org',
        'https://example.org/security',
        'tel:+15551212345',
      ]);
    });

    it('trims surrounding whitespace', function () {
      assert.deepEqual(parseSecurityContacts('  a@b.co  ').contacts, ['mailto:a@b.co']);
    });

    it('rejects CR/LF injection, control characters and inner spaces', function () {
      for (const bad of [
        'a@b.co\r\nExpires: never',
        'a@b.co\nContact: x@y.z',
        'a@b.co\u0000',
        'https://example.org/a b',
        'mailto:a@b.co c@d.ef',
      ]) {
        const r = parseSecurityContacts(bad);
        assert.equal(r.contacts.length, 0, `accepted ${JSON.stringify(bad)}`);
        assert.equal(r.rejected.length, 1);
      }
    });

    it('rejects http://, javascript:, other schemes and junk', function () {
      for (const bad of [
        'http://example.org/security',
        'javascript:alert(1)',
        'data:text/plain,hi',
        'ftp://example.org/x',
        'not an email',
        '@example.org',
        'a@b',
        'mailto:',
        'https:example.org',
        '',
        '   ',
      ]) {
        assert.equal(parseSecurityContacts(bad).contacts.length, 0, `accepted ${JSON.stringify(bad)}`);
      }
    });

    it('treats null/undefined/non-strings as no contacts', function () {
      for (const v of [null, undefined, {}, 42, [null, 7]]) {
        const r = parseSecurityContacts(v);
        assert.equal(r.contacts.length, 0, `accepted ${JSON.stringify(v)}`);
      }
      // Nothing configured at all means nothing to warn about either.
      assert.deepEqual(parseSecurityContacts(null), {contacts: [], rejected: []});
      assert.deepEqual(parseSecurityContacts([null, 7]), {contacts: [], rejected: ['null', '7']});
    });

    it('hasSecurityContact() reports whether anything is usable', function () {
      assert.equal(hasSecurityContact(null), false);
      assert.equal(hasSecurityContact('http://example.org'), false);
      assert.equal(hasSecurityContact('a@b.co'), true);
      assert.equal(hasSecurityContact(['a@b.co']), true);
    });
  });
});
