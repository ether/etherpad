'use strict';

/**
 * Parsing/validation for the `securityContact` setting, which backs the
 * RFC 9116 security.txt endpoint (/.well-known/security.txt).
 *
 * The value is operator-controlled, but it ends up verbatim in a text body
 * where every line is significant, so an entry containing CR/LF could inject
 * arbitrary extra fields (or whole fake documents) into the response. This
 * module is deliberately pure — no settings import, no logging — so both the
 * route handler and the startup validation warning can use it, and so it can
 * be unit tested without booting a server.
 */

export type SecurityContactsResult = {
  /** Contact URIs ready to be written into security.txt, in configured order. */
  contacts: string[];
  /** Raw entries that were rejected, for the one-shot startup warning. */
  rejected: string[];
};

// Any C0 control character or DEL. These are what would break out of the
// "one field per line" shape of security.txt.
const CONTROL_CHARS_RE = /[\u0000-\u001F\u007F]/;

// Schemes RFC 9116 allows for a contact. Note there is deliberately no
// "http": the RFC requires HTTPS for web URIs, and accepting plaintext http
// would hand out a link nobody should trust.
const ALLOWED_SCHEMES = ['mailto', 'https', 'tel'];

// Characters an unquoted email local part may contain (RFC 5322 atext subset).
const LOCAL_PART_ALLOWED_RE = /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+$/;

// A single domain label: alphanumerics with optional internal hyphens.
const DOMAIN_LABEL_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/;

// tel: URIs carry a phone number — digits, a leading "+", and the punctuation
// people write numbers with. Nothing else (no letters, no "%35").
const TEL_NUMBER_RE = /^\+?[0-9](?:[0-9().-]*[0-9])?$/;

/**
 * Structural check for a bare email address. Deliberately stricter than a
 * loose "something@something.something" regex: a malformed address is not a
 * working contact, and publishing one would send researchers to a dead end.
 */
const isValidEmail = (value: string): boolean => {
  const at = value.indexOf('@');
  // Exactly one "@", and never as the first character.
  if (at <= 0 || at !== value.lastIndexOf('@')) return false;
  const local = value.slice(0, at);
  const domain = value.slice(at + 1);
  if (!LOCAL_PART_ALLOWED_RE.test(local)) return false;
  // No leading, trailing or doubled dots ("admin..ops@example.org").
  if (local.startsWith('.') || local.endsWith('.') || local.includes('..')) return false;
  // At least one dot, and every label well-formed (no empty label, no
  // leading/trailing hyphen) — so "a@b" and "a@-example.com" are rejected.
  const labels = domain.split('.');
  if (labels.length < 2) return false;
  return labels.every((label) => DOMAIN_LABEL_RE.test(label));
};

/**
 * Validate an https contact URI. Requires a real absolute URL: it must parse,
 * be https, have a host, and carry no embedded credentials (which would leak
 * into a public document).
 */
const isValidHttpsUri = (value: string): boolean => {
  // Canonical form only — "https:/example.org" and friends are not accepted,
  // and neither is an empty authority ("https:///path", which WHATWG URL would
  // happily turn into the host "path").
  if (!/^https:\/\/[^/]/i.test(value)) return false;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (url.protocol !== 'https:') return false;
  if (!url.hostname) return false;
  if (url.username || url.password) return false;
  return true;
};

const normalizeOne = (raw: unknown): string | null => {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  // No control characters anywhere (CR/LF injection), and no whitespace inside
  // the URI either — a space would split the field into two bogus ones.
  if (CONTROL_CHARS_RE.test(trimmed)) return null;
  if (/\s/.test(trimmed)) return null;
  if (isValidEmail(trimmed)) return `mailto:${trimmed}`;
  const match = trimmed.match(/^([A-Za-z][A-Za-z0-9+.\-]*):([\s\S]*)$/);
  if (match == null) return null;
  const scheme = match[1].toLowerCase();
  if (!ALLOWED_SCHEMES.includes(scheme)) return null;
  const rest = match[2];
  if (!rest) return null;
  if (scheme === 'mailto') {
    // Same structural rules as a bare address, since that is what gets served.
    if (!isValidEmail(rest)) return null;
    return trimmed;
  }
  if (scheme === 'https') {
    if (!isValidHttpsUri(trimmed)) return null;
    return trimmed;
  }
  // tel:
  if (!TEL_NUMBER_RE.test(rest)) return null;
  return trimmed;
};

/**
 * Turn the configured `securityContact` value (null, a string, or an array of
 * strings) into the list of contact URIs to serve. Invalid entries are dropped
 * and reported back so the caller can warn about them once.
 */
export const parseSecurityContacts = (value: unknown): SecurityContactsResult => {
  const entries = value == null ? [] : (Array.isArray(value) ? value : [value]);
  const contacts: string[] = [];
  const rejected: string[] = [];
  for (const entry of entries) {
    const normalized = normalizeOne(entry);
    if (normalized == null) {
      rejected.push(typeof entry === 'string' ? entry : JSON.stringify(entry ?? null));
      continue;
    }
    contacts.push(normalized);
  }
  return {contacts, rejected};
};

/** True when at least one usable contact is configured. */
export const hasSecurityContact = (value: unknown): boolean =>
  parseSecurityContacts(value).contacts.length > 0;
