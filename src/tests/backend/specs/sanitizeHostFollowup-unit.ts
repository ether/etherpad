'use strict';

// Follow-up unit tests for src/node/utils/sanitizeOrigin.ts and the Host /
// X-Forwarded-Host comparison in checkSocketOrigin(). Pure functions only —
// no server, no DB.

const assert = require('assert').strict;
import {sanitizeHost, sanitizePublicURL} from '../../../node/utils/sanitizeOrigin';
import {checkSocketOrigin} from '../../../node/utils/socketOrigin';

describe(__filename, function () {
  describe('sanitizeHost() with non-string input', function () {
    it('returns null instead of throwing', function () {
      for (const host of [123, ['example.com'], {}, true, null, undefined]) {
        assert.equal(sanitizeHost(host as any), null, String(JSON.stringify(host)));
      }
    });
  });

  describe('sanitizePublicURL() with non-string input', function () {
    it('returns null instead of throwing', function () {
      for (const raw of [123, ['https://pad.example.com'], {}, true]) {
        assert.equal(sanitizePublicURL(raw as any), null, String(JSON.stringify(raw)));
      }
    });
  });

  describe('checkSocketOrigin() with IPv6 Host headers', function () {
    const req = (headers: Record<string, string>) => ({headers});

    it('accepts a matching bracketed IPv6 origin', function () {
      const d = checkSocketOrigin(
          req({host: '[::1]:9001', origin: 'http://[::1]:9001'}), {});
      assert.equal(d.allowed, true, d.reason);
    });

    it('normalizes the default port of an https IPv6 origin', function () {
      const d = checkSocketOrigin(
          req({host: '[2001:db8::1]:443', origin: 'https://[2001:db8::1]'}), {});
      assert.equal(d.allowed, true, d.reason);
    });

    it('rejects a different IPv6 port', function () {
      const d = checkSocketOrigin(
          req({host: '[::1]:9002', origin: 'http://[::1]:9001'}), {});
      assert.equal(d.allowed, false, d.reason);
    });

    it('only counts X-Forwarded-Host when trustProxy is enabled', function () {
      const r = req({
        'host': '127.0.0.1:9001',
        'x-forwarded-host': '[::1]:9001',
        'origin': 'http://[::1]:9001',
      });
      assert.equal(checkSocketOrigin(r, {trustProxy: false}).allowed, false);
      assert.equal(checkSocketOrigin(r, {trustProxy: true}).allowed, true);
    });

    it('rejects a zero port in an IPv6 Host header', function () {
      // The old fallback regex accepted '[::1]:0'; sanitizeHost rejects it.
      const d = checkSocketOrigin(req({host: '[::1]:0', origin: 'http://[::1]:0'}), {});
      assert.equal(d.allowed, false);
    });

    it('rejects IPv6-looking Host values that are not valid hosts', function () {
      for (const host of ['[1.2.3.4]', '[:::]', '[::1]:99999', '[fe80::1%eth0]']) {
        // new URL() rejects these, so pair them with a plain http origin.
        const d = checkSocketOrigin(req({host, origin: 'http://pad.example.com'}), {});
        assert.equal(d.allowed, false, host);
      }
    });
  });
});
