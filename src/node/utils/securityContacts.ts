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

// A plain email address (local part + at least one dot-separated domain label).
const EMAIL_RE = /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)+$/;

// Any C0 control character or DEL. These are what would break out of the
// "one field per line" shape of security.txt.
const CONTROL_CHARS_RE = /[\u0000-\u001F\u007F]/;

// Schemes RFC 9116 allows for a contact. Note there is deliberately no
// "http": the RFC requires HTTPS for web URIs, and accepting plaintext http
// would hand out a link nobody should trust.
const ALLOWED_SCHEMES = ['mailto', 'https', 'tel'];

const normalizeOne = (raw: unknown): string | null => {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  // No control characters anywhere (CR/LF injection), and no whitespace inside
  // the URI either — a space would split the field into two bogus ones.
  if (CONTROL_CHARS_RE.test(trimmed)) return null;
  if (/\s/.test(trimmed)) return null;
  if (EMAIL_RE.test(trimmed)) return `mailto:${trimmed}`;
  const match = trimmed.match(/^([A-Za-z][A-Za-z0-9+.\-]*):([\s\S]*)$/);
  if (match == null) return null;
  const scheme = match[1].toLowerCase();
  if (!ALLOWED_SCHEMES.includes(scheme)) return null;
  const rest = match[2];
  if (!rest) return null;
  // https must be a real absolute URL, not e.g. "https:foo".
  if (scheme === 'https' && !/^\/\//.test(rest)) return null;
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
