// Settings the admin form can fill in even when settings.json predates them.
//
// An install written before a setting existed has no key for it at all, and
// the shipped template may hold `null`. Both cases used to render as a read-only
// "null" chip (or nothing), so an admin could only ever set such a value by
// hand-editing JSON in Raw mode. Listing a key here means:
//   - a missing key is added to the (unsaved) editor buffer as null so the
//     normal row renders and can be typed into, and
//   - a null value renders as a text input instead of the null chip; clearing
//     the input writes null back.
//
// Only scalar, single-string settings belong here. A setting whose value is an
// array or object keeps using the existing section/array widgets, which already
// edit those without destroying anything.

import { editJsonc, hasJsoncPath, jsoncNodeAtPath } from './jsoncEdit';

export const SECURITY_CONTACT_SETTING = 'securityContact';
export const ADMIN_EMAIL_SETTING = 'adminEmail';
// The `mail` object itself is not fillable (it is edited by the section
// widget), but its two "unset is a real state" string leaves are: the
// template ships them as null and the admin-email notice links straight to
// them (?focus=mail.host), so they must be typeable in one pass just like
// adminEmail. Listing them also lets FocusTarget add the whole block to an
// old settings.json that has no mail section at all.
export const MAIL_HOST_SETTING = 'mail.host';
export const MAIL_FROM_SETTING = 'mail.from';

// Query parameter used to point the Settings page at one field, e.g.
// /settings?focus=securityContact. Generic on purpose: any top-level key can be
// targeted, the list below only decides whether a *missing* key may be added.
// A dotted value (mail.host) targets a leaf under an object section.
export const SETTINGS_FOCUS_PARAM = 'focus';

// i18n keys for the curated strings shown on the row. The help replaces the
// comment-derived help so the wording stays in sync with the home-page notice;
// the label only replaces the humanized key name, i.e. when the file carries no
// documentation comment for the setting (an older settings.json, or a key this
// module just added) — otherwise the usual template-comment label stands.
const FIELD_HELP_I18N_KEY: Readonly<Record<string, string>> = {
  [SECURITY_CONTACT_SETTING]: 'security.contact.usage',
  [ADMIN_EMAIL_SETTING]: 'adminEmail.usage',
};
const FIELD_LABEL_I18N_KEY: Readonly<Record<string, string>> = {
  [SECURITY_CONTACT_SETTING]: 'security.contact.fieldLabel',
  [ADMIN_EMAIL_SETTING]: 'adminEmail.fieldLabel',
};

export const isFillableSetting = (key: string): boolean =>
    key === SECURITY_CONTACT_SETTING ||
    key === ADMIN_EMAIL_SETTING ||
    key === MAIL_HOST_SETTING ||
    key === MAIL_FROM_SETTING;

// Sibling leaves that must exist together under the same object: `mail.host`
// and `mail.from` are useless one without the other in the admin form (the
// mail section only renders its leaves), so adding one adds both.
const MAIL_LEAVES = ['host', 'from'] as const;
const SIBLING_SETTINGS: Readonly<Record<string, readonly string[]>> = {
  [MAIL_HOST_SETTING]: MAIL_LEAVES.map((leaf) => `mail.${leaf}`),
  [MAIL_FROM_SETTING]: MAIL_LEAVES.map((leaf) => `mail.${leaf}`),
};

/**
 * Make sure `target` exists in `text` as `null` so the admin form renders a row
 * for it, and return the (unsaved) text. Dotted targets are addressed as a
 * nested path; a literal dotted key is never written. For the mail leaves both
 * `host` and `from` are ensured, and a `"mail": null` parent (which jsonc-parser
 * cannot add a child to) is replaced with the whole object of null leaves.
 */
export const ensureFocusTargetExists = (text: string, target: string): string => {
  if (!isFillableSetting(target)) return text;
  const paths = SIBLING_SETTINGS[target] ?? [target];
  let next = text;
  const parentPath = paths[0].split('.').slice(0, -1);
  if (parentPath.length > 0 && hasJsoncPath(next, parentPath)) {
    const parent = jsoncNodeAtPath(next, parentPath);
    if (parent && parent.type !== 'object') {
      const obj: Record<string, null> = {};
      for (const p of paths) obj[p.split('.').pop() as string] = null;
      next = editJsonc(next, parentPath, obj);
    }
  }
  for (const p of paths) {
    const path = p.split('.');
    if (!hasJsoncPath(next, path)) next = editJsonc(next, path, null);
  }
  return next;
};

export const helpI18nKeyFor = (key: string): string | undefined =>
    FIELD_HELP_I18N_KEY[key];

export const labelI18nKeyFor = (key: string): string | undefined =>
    FIELD_LABEL_I18N_KEY[key];

// The URL the home-page notice links to.
export const settingsFocusUrl = (key: string): string =>
    `/settings?${SETTINGS_FOCUS_PARAM}=${encodeURIComponent(key)}`;
