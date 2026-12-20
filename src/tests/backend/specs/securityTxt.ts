'use strict';

import {strict as assert} from 'assert';
import {MapArrayType} from "../../../node/types/MapType";

const common = require('../common');
import settings, {reloadSettings} from '../../../node/utils/Settings';
import {parseSecurityContacts, hasSecurityContact} from '../../../node/utils/securityContacts';
import path from 'path';
import fs from 'fs';
import os from 'os';
const io = require('socket.io-client');
const setCookieParser = require('set-cookie-parser');

const PATHS = ['/.well-known/security.txt', '/security.txt'];

describe(__filename, function () {
  let agent:any;
  const backup:MapArrayType<any> = {};

  before(async function () {
    agent = await common.init();
  });

  beforeEach(function () {
    backup.settings = {};
    for (const setting of [
      'requireAuthentication', 'requireAuthorization', 'securityContact', 'settingsFilename',
    ]) {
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

  describe('reloadSettings() drops a removed contact', function () {
    let tmpDir:string;
    beforeEach(function () {
      tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ep-security-contact-'));
    });
    afterEach(function () {
      fs.rmSync(tmpDir, {recursive: true, force: true});
    });

    it('404 again when the reloaded settings omit securityContact', async function () {
      settings.securityContact = 'admin@example.org';
      await agent.get('/.well-known/security.txt').expect(200);
      // A settings file that does not mention securityContact at all — what an
      // operator gets after deleting the key and using the admin restart action.
      const file = path.join(tmpDir, 'settings.json');
      fs.writeFileSync(file, JSON.stringify({title: 'Etherpad'}));
      settings.settingsFilename = file;
      reloadSettings();
      assert.equal(settings.securityContact, null);
      for (const p of PATHS) await agent.get(p).expect(404);
    });

    it('still applies a contact present in the reloaded file', async function () {
      const file = path.join(tmpDir, 'settings.json');
      fs.writeFileSync(file, JSON.stringify({securityContact: 'sec@example.org'}));
      settings.settingsFilename = file;
      reloadSettings();
      const res = await agent.get('/.well-known/security.txt').expect(200);
      assert(res.text.includes('Contact: mailto:sec@example.org\n'), `bad body: ${res.text}`);
    });
  });

  describe('stricter contact validation', function () {
    it('rejects https values that are not valid URLs', function () {
      for (const bad of [
        'https://example.org:abc',
        'https://[::1',
        'https://',
        'https:///path',
        'https://user:pass@example.org/security',
        'https://user@example.org/security',
        'https:/example.org',
      ]) {
        assert.equal(parseSecurityContacts(bad).contacts.length, 0,
            `accepted ${JSON.stringify(bad)}`);
        assert.equal(parseSecurityContacts(bad).rejected.length, 1);
      }
    });

    it('accepts well-formed https values', function () {
      assert.deepEqual(parseSecurityContacts([
        'https://example.org/.well-known/contact',
        'https://example.org:8443/security.txt?a=b',
      ]).contacts, [
        'https://example.org/.well-known/contact',
        'https://example.org:8443/security.txt?a=b',
      ]);
    });

    it('rejects malformed email local parts and domains', function () {
      for (const bad of [
        'admin..ops@example.org',
        '.admin@example.org',
        'admin.@example.org',
        'a@b.co.',
        'a@.example.org',
        'a@exam ple.org',
        'a@@example.org',
        'mailto:admin..ops@example.org',
        'mailto:.admin@example.org',
        'mailto:a@b',
      ]) {
        assert.equal(parseSecurityContacts(bad).contacts.length, 0,
            `accepted ${JSON.stringify(bad)}`);
      }
    });

    it('accepts well-formed emails, bare and as mailto:', function () {
      assert.deepEqual(parseSecurityContacts([
        'admin.ops+txt@example.org',
        'mailto:sec@a-b.example.co.uk',
      ]).contacts, [
        'mailto:admin.ops+txt@example.org',
        'mailto:sec@a-b.example.co.uk',
      ]);
    });

    it('only accepts digits and separators in tel: contacts', function () {
      assert.deepEqual(parseSecurityContacts([
        'tel:+15551212345',
        'tel:+1-(555)-121.2345',
      ]).contacts, [
        'tel:+15551212345',
        'tel:+1-(555)-121.2345',
      ]);
      for (const bad of [
        'tel:+abc',
        'tel:555-121-2345x',
        'tel:%2B1555',
        'tel:+',
        'tel:-1555',
      ]) {
        assert.equal(parseSecurityContacts(bad).contacts.length, 0,
            `accepted ${JSON.stringify(bad)}`);
      }
    });

    it('does not publish invalid entries even when mixed with valid ones', async function () {
      settings.securityContact = [
        'https://example.org:abc',
        'admin..ops@example.org',
        'tel:+abc',
        'sec@example.org',
      ];
      const res = await agent.get('/.well-known/security.txt').expect(200);
      assert.equal(res.text.split('\n').filter((l:string) => l.startsWith('Contact:')).length, 1);
      assert(res.text.includes('Contact: mailto:sec@example.org\n'));
    });
  });

  describe('the admin notice flag', function () {
    let savedUsers:any;
    let savedRequireAuthentication:boolean;
    const adminSocket = async (): Promise<any> => {
      settings.users = settings.users || {};
      settings.users['test-admin'] = {password: 'test-admin-password', is_admin: true};
      settings.requireAuthentication = true;
      const res:any = await (common.agent as any)
          .get('/admin/')
          .auth('test-admin', 'test-admin-password');
      const cookies = setCookieParser.parse(res, {map: true});
      const cookieHdr = Object.entries(cookies)
          .map(([name, cookie]:[string, any]) => `${name}=${encodeURIComponent(cookie.value)}`)
          .join('; ');
      const socket = io(`${common.baseUrl}/settings`, {
        forceNew: true,
        query: {cookie: cookieHdr},
      });
      // Registered before the handshake completes: the server sends the flag
      // from within its connection handler.
      socket.flagOnConnect = waitFor(socket, 'securityContactConfigured');
      await new Promise<void>((resolve, reject) => {
        socket.once('connect', resolve);
        socket.once('connect_error', reject);
      });
      return socket;
    };
    const waitFor = (socket:any, evt:string, budgetMs = 15000):Promise<any> =>
      new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`no ${evt} within ${budgetMs}ms`)),
            budgetMs);
        socket.once(evt, (data:any) => { clearTimeout(timer); resolve(data); });
      });

    before(function () {
      savedUsers = settings.users;
      savedRequireAuthentication = settings.requireAuthentication;
    });

    after(function () {
      settings.users = savedUsers;
      settings.requireAuthentication = savedRequireAuthentication;
    });

    it('is sent on connect even when settings.json cannot be read', async function () {
      settings.settingsFilename = path.join(settings.root, 'var', 'does-not-exist.json');
      settings.securityContact = 'admin@example.org';
      const socket = await adminSocket();
      try {
        assert.deepEqual(await socket.flagOnConnect, {configured: true});
      } finally {
        socket.disconnect();
      }
    });

    it('reports false when no contact is configured', async function () {
      settings.settingsFilename = path.join(settings.root, 'var', 'does-not-exist.json');
      settings.securityContact = null;
      const socket = await adminSocket();
      try {
        assert.deepEqual(await socket.flagOnConnect, {configured: false});
      } finally {
        socket.disconnect();
      }
    });

    it('removes disconnected sockets from the registry', async function () {
      const adminsettings = require('../../../node/hooks/express/adminsettings');
      const countBefore = adminsettings._adminSocketCount();
      settings.securityContact = 'admin@example.org';
      const socket = await adminSocket();
      try {
        await socket.flagOnConnect;
        // Give the server a moment to register the socket before we drop it.
        const deadline = Date.now() + 5000;
        while (adminsettings._adminSocketCount() <= countBefore) {
          if (Date.now() > deadline) throw new Error('socket never registered');
          await new Promise((r) => setTimeout(r, 25));
        }
        socket.disconnect();
        // The cleanup must run on the socket.io socket itself (engine.io emits
        // "close", not "disconnect"); otherwise the registry leaks forever.
        const deadline2 = Date.now() + 5000;
        while (adminsettings._adminSocketCount() > countBefore) {
          if (Date.now() > deadline2) throw new Error('registry leaked the socket');
          await new Promise((r) => setTimeout(r, 25));
        }
      } finally {
        socket.disconnect();
      }
    });

    it('is refreshed on connected sockets after a settings reload', async function () {
      settings.settingsFilename = path.join(settings.root, 'var', 'does-not-exist.json');
      settings.securityContact = 'admin@example.org';
      const socket = await adminSocket();
      try {
        assert.deepEqual(await socket.flagOnConnect, {configured: true});
        // The admin "restart" action reloads settings in-process; the flag must
        // follow without the client reconnecting.
        settings.securityContact = null;
        const {restartServerInProcess} =
            require('../../../node/hooks/express/adminsettings');
        // The restartServer hook rebuilds the whole HTTP server, which would
        // take the shared test server (and its random port) down with it. Skip
        // just that hook: everything the flag depends on happens earlier.
        const pluginHooks = require('../../../static/js/pluginfw/hooks');
        const originalACallAll = pluginHooks.aCallAll;
        pluginHooks.aCallAll = async (hookName:string, ...rest:any[]) =>
            hookName === 'restartServer' ? undefined : originalACallAll(hookName, ...rest);
        try {
          const refreshed = waitFor(socket, 'securityContactConfigured');
          await restartServerInProcess();
          assert.deepEqual(await refreshed, {configured: false});
        } finally {
          pluginHooks.aCallAll = originalACallAll;
        }
      } finally {
        socket.disconnect();
      }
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
