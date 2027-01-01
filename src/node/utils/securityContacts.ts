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

// Entries longer than this are rejected outright. The admin one-line input
// cannot hold a legitimate contact anywhere near this size, and long entries
// amplify the quadratic cost of the lookahead regex in expandEntry().
const MAX_ENTRY_LEN = 4096;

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

// A comma/semicolon only separates two contacts when what follows it starts
// another contact: a mailto:/https://tel: URI or a bare email address. A
// separator inside a single contact — the ";v=1" in an https path, the
// ";ext=12" in a tel: URI — is not followed by a contact start, so it is
// never a split point and the value is never silently truncated there.
const CONTACT_SEPARATOR_RE = /\s*[,;]\s*(?=mailto:|https:\/\/|tel:|[^\s,;:\/@]+@|[A-Za-z][A-Za-z0-9+.\-]*:)/gi;

/**
 * Expand one configured entry into the contacts it holds, or null when it
 * holds none. The split form is preferred when it produces two or more
 * parts that all validate — that is also what rescues a list like
 * "https://example.org/security,admin@example.org", which parses as one
 * https URI with a comma in its path and would otherwise swallow the email
 * silently. When the split does not fully validate, the whole value is
 * treated as a single entry, so a malformed list is rejected (and warned
 * about) as written instead of serving a truncated subset of it.
 */
const expandEntry = (trimmed: string): string[] | null => {
  const parts = trimmed.split(CONTACT_SEPARATOR_RE)
      .map((part) => part.trim()).filter(Boolean);
  if (parts.length >= 2) {
    const normalized = parts.map((part) => normalizeOne(part.replace(/[,;\s]+$/, '')));
    if (normalized.every((contact) => contact != null)) {
      return normalized as string[];
    }
    // A separator was followed by something that starts like another
    // contact but does not validate (e.g. ",javascript:alert(1)" or
    // ",admin@example" after an https URI). Serving the whole value as one
    // contact would silently merge the bogus part into the served URI, so
    // reject the entry as written and let the caller warn about it. The
    // one kept trade-off: a separator followed by a *valid* contact inside
    // a single URL (",x@y" with a real domain) still splits/serves as
    // before, since that is indistinguishable from a real list.
    return null;
  }
  const single = normalizeOne(trimmed);
  return single == null ? null : [single];
};

/**
 * Turn the configured `securityContact` value (null, a string, or an array of
 * strings) into the list of contact URIs to serve. Invalid entries are dropped
 * and reported back so the caller can warn about them once.
 *
 * An entry may also hold several contacts separated by commas or semicolons:
 * the admin settings field is a one-line text input, so that is how an
 * operator naturally enters more than one contact there. Without this, the
 * whole value was rejected as one malformed entry — the admin page kept
 * showing "No security contact is configured" and security.txt answered 404
 * even though a contact was plainly set in settings.json (#8767). This
 * applies to a single string and to array elements alike. See expandEntry()
 * for how a separated string is told apart from a single contact that merely
 * contains a comma or semicolon.
 */
export const parseSecurityContacts = (value: unknown): SecurityContactsResult => {
  const entries = value == null ? [] : (Array.isArray(value) ? value : [value]);
  const contacts: string[] = [];
  const rejected: string[] = [];
  for (const entry of entries) {
    if (typeof entry !== 'string') {
      rejected.push(JSON.stringify(entry ?? null));
      continue;
    }
    const trimmed = entry.trim();
    if (trimmed.length > MAX_ENTRY_LEN) {
      rejected.push(entry);
      continue;
    }
    let expanded = trimmed ? expandEntry(trimmed) : null;
    if (expanded == null && /[,;]$/.test(trimmed)) {
      // A trailing separator ("a@b.co,") is list punctuation with nothing
      // after it, not part of the contact. Only reached when the value as
      // written does not validate, so a URI legitimately ending in a comma
      // or semicolon is still served exactly as written.
      expanded = expandEntry(trimmed.replace(/[,;\s]+$/, ''));
    }
    if (expanded == null) rejected.push(entry);
    else contacts.push(...expanded);
  }
  return {contacts, rejected};
};

/** True when at least one usable contact is configured. */
export const hasSecurityContact = (value: unknown): boolean =>
  parseSecurityContacts(value).contacts.length > 0;

/**
 * Why a configured entry was not published. The admin UI turns each code into
 * a translated sentence, and the startup warning into English, so an operator
 * who set a contact learns why the notice is still up instead of being told
 * that no contact is configured at all (#8767).
 */
export type SecurityContactRejectionReason =
  | 'not-a-string'
  | 'empty'
  | 'control-characters'
  | 'display-name'
  | 'several-in-one-string'
  | 'whitespace'
  | 'http-not-allowed'
  | 'unsupported-scheme'
  | 'invalid-email'
  | 'invalid-https'
  | 'invalid-tel'
  | 'not-email-or-uri';

/** English explanation of each reason, for the server log. */
export const SECURITY_CONTACT_REJECTION_TEXT:
    Readonly<Record<SecurityContactRejectionReason, string>> = {
      'not-a-string': 'it is not a string',
      'empty': 'it is empty',
      'control-characters': 'it contains control characters such as line breaks',
      'display-name': 'it contains a name or angle brackets; give only the address, ' +
          'e.g. "security@example.org"',
      'several-in-one-string': 'it looks like several contacts in one string, but at least ' +
          'one of them is not a valid contact; check each address',
      'whitespace': 'it contains spaces',
      'http-not-allowed': 'http:// is not allowed (RFC 9116 requires https://)',
      'unsupported-scheme': 'only mailto:, https:// and tel: URIs are allowed',
      'invalid-email': 'it is not a valid email address',
      'invalid-https': 'it is not a valid https:// URL',
      'invalid-tel': 'a tel: contact may only contain digits, "+", "-", ".", "(" and ")"',
      'not-email-or-uri': 'it is neither an email address nor a mailto:, https:// or tel: URI; ' +
          'web addresses must start with https://',
    };

/**
 * The reason one configured entry is rejected, or null when it is accepted.
 * Only explains the decision parseSecurityContacts() already made — it never
 * accepts anything that function rejects.
 */
export const securityContactRejectionReason =
    (raw: unknown): SecurityContactRejectionReason | null => {
      if (parseSecurityContacts([raw]).rejected.length === 0) return null;
      if (typeof raw !== 'string') return 'not-a-string';
      const value = raw.trim();
      if (!value) return 'empty';
      if (CONTROL_CHARS_RE.test(value)) return 'control-characters';
      // "Security Team <security@example.org>" or "<security@example.org>".
      if (/<[^<>]*@[^<>]*>/.test(value)) return 'display-name';
      // Only a list when every piece looks like a contact of its own, so a
      // comma inside one URI ("mailto:a@b.org?subject=Need,help") is not
      // mistaken for two contacts.
      const parts = value.split(/[,;]/).map((part) => part.trim()).filter(Boolean);
      if (parts.length >= 2 &&
          parts.every((part) => /^(?:mailto:|https?:\/\/|tel:)/i.test(part) ||
              (!part.includes(':') && part.includes('@')))) {
        return 'several-in-one-string';
      }
      if (/\s/.test(value)) return 'whitespace';
      const match = value.match(/^([A-Za-z][A-Za-z0-9+.\-]*):/);
      if (match != null) {
        switch (match[1].toLowerCase()) {
          case 'http': return 'http-not-allowed';
          case 'mailto': return 'invalid-email';
          case 'https': return 'invalid-https';
          case 'tel': return 'invalid-tel';
        }
        // "admin@host:25" has a colon too, but is a broken address, not a URI.
        if (!value.includes('@')) return 'unsupported-scheme';
      }
      if (value.includes('@')) return 'invalid-email';
      return 'not-email-or-uri';
    };

export type SecurityContactStatus = {
  /** Whether security.txt is served (at least one usable contact). */
  configured: boolean;
  /** One reason per rejected entry, in configured order. */
  rejected: SecurityContactRejectionReason[];
};

/**
 * What the admin UI needs to know about `securityContact`: whether anything is
 * published and why the rest was not. Carries no contact values, so it can go
 * to the admin client even when the settings page itself is hidden.
 */
export const securityContactStatus = (value: unknown): SecurityContactStatus => {
  const entries = value == null ? [] : (Array.isArray(value) ? value : [value]);
  const rejected: SecurityContactRejectionReason[] = [];
  for (const entry of entries) {
    const reason = securityContactRejectionReason(entry);
    // An empty value (e.g. a Docker SECURITY_CONTACT= left blank) means "not
    // set", not "set but rejected".
    if (reason != null && reason !== 'empty') rejected.push(reason);
  }
  return {configured: hasSecurityContact(value), rejected};
};
