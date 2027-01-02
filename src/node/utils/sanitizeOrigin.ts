'use strict';

import {isIPv6} from 'node:net';

/**
 * Strict validation of the host and origin strings that get echoed into
 * server-rendered output (Open Graph/Twitter Card meta tags, OpenAPI
 * `servers[].url`). These strings may be derived from client-controlled request
 * headers (Host, X-Forwarded-Host, X-Forwarded-Proto), so they must be
 * validated before being emitted to prevent header injection, open redirects,
 * and other non-DNS-character garbage.
 */

// Strict hostname[:port] pattern. Rejects header injection (\r\n), userinfo
// (user@host), wildcards, and any non-DNS-character garbage. Length-capped so
// a giant Host header can't blow up the response. The port is captured so its
// range can be checked separately: five digits alone would accept 99999.
const HOST_RE = /^[a-z0-9]([a-z0-9.-]{0,253}[a-z0-9])?(?::(\d{1,5}))?$/i;

// Bracketed IPv6 literal with optional port, e.g. [::1] or [2001:db8::1]:9001,
// as it appears in a Host header or URL authority. The address itself is
// validated with isIPv6 below; zone IDs ([fe80::1%eth0]) stay rejected.
const IPV6_HOST_RE = /^\[([0-9a-f:.]+)\](?::(\d{1,5}))?$/i;

const isValidPort = (port: string | undefined): boolean =>
  port === undefined || (Number(port) >= 1 && Number(port) <= 65535);

/**
 * Validates a Host header value, returning it unchanged, or null when invalid.
 * Accepts a hostname, an IPv4 address, or a bracketed IPv6 literal, each with
 * an optional port in the valid 1-65535 range.
 */
export const sanitizeHost = (host: unknown): string | null => {
  if (typeof host !== 'string' || !host || host.length > 255) return null;
  const ipv6 = host.match(IPV6_HOST_RE);
  if (ipv6) return isIPv6(ipv6[1]) && isValidPort(ipv6[2]) ? host : null;
  const m = host.match(HOST_RE);
  return m && isValidPort(m[2]) ? host : null;
};

/**
 * Validates a configured public URL (e.g. `settings.publicURL`). It must be
 * `http(s)://host[:port]` (host may be a bracketed IPv6 literal) with no
 * path, query string, or fragment. Returns the
 * normalized origin (lowercased scheme, trailing slash stripped), or null when
 * invalid.
 */
export const sanitizePublicURL = (raw: string | null | undefined): string | null => {
  if (!raw || typeof raw !== 'string') return null;
  const m = raw.replace(/\/+$/, '').match(/^(https?):\/\/([^/?#]+)$/i);
  if (!m) return null;
  return sanitizeHost(m[2]) ? `${m[1].toLowerCase()}://${m[2]}` : null;
};
