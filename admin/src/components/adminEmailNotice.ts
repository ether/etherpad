// Pure state logic for the admin-email prompt (issue #8791), kept out of the
// component so it can be unit-tested without rendering.
//
// The server reports two booleans to admin sockets only — whether
// `adminEmail` is set and whether outbound mail (`mail.host` + `mail.from`)
// is configured — never the address or the SMTP details themselves. null
// means the server has not reported yet; the prompt stays hidden rather than
// flashing at admins who are already configured.

export type AdminEmailNoticeVariant = 'no-email' | 'no-mail';

export const adminEmailNoticeVariant = (
    adminEmailConfigured: boolean | null,
    mailConfigured: boolean | null,
    updatesTier?: string | null,
): AdminEmailNoticeVariant | null => {
  // With updates.tier "off" no update check runs and no notification mail
  // is ever sent, so promising release/security mail would be wrong; the
  // updates-off notice already covers that state.
  if (updatesTier === 'off') return null;
  if (adminEmailConfigured === false) return 'no-email';
  // An address without SMTP transport only ever produces log lines
  // ("would send email"), so that gap gets its own prompt.
  if (adminEmailConfigured === true && mailConfigured === false) return 'no-mail';
  return null;
};

// Dismissal is remembered per variant: dismissing "no admin email" must not
// also silence the later "email set but mail not configured" prompt, and
// vice versa.
export const adminEmailNoticeDismissKey = (variant: AdminEmailNoticeVariant): string =>
  `etherpad.admin.adminEmailNoticeDismissed.${variant}`;

type DismissStorage = Pick<Storage, 'getItem' | 'setItem'>;

export const readAdminEmailNoticeDismissed = (
    variant: AdminEmailNoticeVariant,
    storage?: DismissStorage,
): boolean => {
  try {
    const target = storage ??
      (typeof window === 'undefined' ? undefined : window.localStorage);
    return target?.getItem(adminEmailNoticeDismissKey(variant)) === '1';
  } catch {
    return false;
  }
};

export const writeAdminEmailNoticeDismissed = (
    variant: AdminEmailNoticeVariant,
    storage?: DismissStorage,
): void => {
  try {
    const target = storage ??
      (typeof window === 'undefined' ? undefined : window.localStorage);
    target?.setItem(adminEmailNoticeDismissKey(variant), '1');
  } catch { /* dismissal is best-effort; the prompt simply returns next visit */ }
};
