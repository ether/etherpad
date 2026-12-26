'use strict';

// Unit tests for src/node/utils/sanitizeOrigin.ts. These don't touch
// HTTP/DB — they exercise the pure validators directly.

const assert = require('assert').strict;
import {sanitizeHost, sanitizePublicURL} from '../../../node/utils/sanitizeOrigin';

describe(__filename, function () {
  describe('sanitizeHost', function () {
    it('accepts hostnames, IPv4 addresses and valid ports', function () {
      for (const host of [
        'pad.example.com', 'pad.example.com:9001', 'localhost',
        '127.0.0.1', '127.0.0.1:9001', 'pad.example.com:65535',
      ]) {
        assert.equal(sanitizeHost(host), host, host);
      }
    });

    it('accepts bracketed IPv6 literals with optional port', function () {
      for (const host of [
        '[::1]', '[::1]:9001', '[2001:db8::1]:443', '[::ffff:192.0.2.1]',
      ]) {
        assert.equal(sanitizeHost(host), host, host);
      }
    });

    it('rejects ports outside 1-65535', function () {
      for (const host of [
        'pad.example.com:0', 'pad.example.com:65536', 'pad.example.com:99999',
        '[::1]:0', '[::1]:99999',
      ]) {
        assert.equal(sanitizeHost(host), null, host);
      }
    });

    it('rejects malformed IPv6 literals and unbracketed addresses', function () {
      for (const host of ['[:::]', '[1.2.3.4]', '[gggg::1]', '[fe80::1%eth0]', '::1']) {
        assert.equal(sanitizeHost(host), null, host);
      }
    });

    it('rejects userinfo, paths, wildcards and header injection', function () {
      for (const host of [
        'user@pad.example.com', 'pad.example.com/path', '*.example.com',
        'pad.example.com\r\nX-Injected: 1', '', undefined,
      ]) {
        assert.equal(sanitizeHost(host), null, String(host));
      }
    });
  });

  describe('sanitizePublicURL', function () {
    it('accepts an IPv6 public URL', function () {
      assert.equal(sanitizePublicURL('https://[2001:db8::1]:9001/'),
          'https://[2001:db8::1]:9001');
    });

    it('rejects a public URL with an out-of-range port', function () {
      assert.equal(sanitizePublicURL('https://pad.example.com:99999'), null);
    });
  });
});
