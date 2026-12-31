import {useState} from 'react';
import {useTranslation} from 'react-i18next';
import {Link} from 'react-router-dom';
import {useStore} from '../store/store';
import {
  adminEmailNoticeVariant,
  readAdminEmailNoticeDismissed,
  writeAdminEmailNoticeDismissed,
  type AdminEmailNoticeVariant,
} from './adminEmailNotice';
import {
  ADMIN_EMAIL_SETTING,
  MAIL_HOST_SETTING,
  settingsFocusUrl,
} from './settings/fillableSettings';

// Prompt on the admin home page (issue #8791): Etherpad can email the admin
// about new releases and security advisories, but `adminEmail` and the
// `mail` SMTP block are off by default and most admins never set them, so
// they never hear about security releases. Unlike the security-contact
// notice this one is dismissible — an admin may deliberately not want mail —
// and the dismissal is remembered per variant (see adminEmailNotice.ts).
//
// The server only sends booleans (flags.adminEmailConfigured /
// flags.mailConfigured), never the address or SMTP details.
//
// The docs URL is assembled at runtime on purpose: behind a reverse proxy
// the server rewrites every literal "/admin" in the admin bundle to
// "<proxy>/admin", which would corrupt an external docs link.
export const ADMIN_EMAIL_DOCS_URL =
  new URL('admin/updates.html', 'https://docs.etherpad.org/').href;

export const AdminEmailNotice = () => {
  const adminEmailConfigured = useStore((s) => s.adminEmailConfigured);
  const mailConfigured = useStore((s) => s.mailConfigured);
  const updatesTier = useStore((s) => s.updatesTier);
  const {t} = useTranslation();
  const [dismissedVariant, setDismissedVariant] =
    useState<AdminEmailNoticeVariant | null>(null);

  const variant =
    adminEmailNoticeVariant(adminEmailConfigured, mailConfigured, updatesTier);
  if (variant === null) return null;
  if (dismissedVariant === variant) return null;
  if (readAdminEmailNoticeDismissed(variant)) return null;

  const noEmail = variant === 'no-email';
  return (
    <div className="update-banner update-banner-off" role="status" data-testid="admin-email-notice">
      <div className="update-banner-off-text">
        <strong>{t(noEmail ? 'adminEmail.notice' : 'adminEmail.mailNotice')}</strong>{' '}
        <span>{t(noEmail ? 'adminEmail.why' : 'adminEmail.mailWhy')}</span>{' '}
        <a href={ADMIN_EMAIL_DOCS_URL} rel="noreferrer noopener" target="_blank">
          {t('adminEmail.docs')}
        </a>
      </div>
      <Link
        className="pm-btn pm-btn-primary update-banner-action"
        data-testid="admin-email-action"
        to={settingsFocusUrl(noEmail ? ADMIN_EMAIL_SETTING : MAIL_HOST_SETTING)}
      >
        {t(noEmail ? 'adminEmail.action' : 'adminEmail.mailAction')}
      </Link>
      <button
        type="button"
        className="pm-btn pm-btn-ghost update-banner-dismiss"
        data-testid="admin-email-dismiss"
        onClick={() => {
          writeAdminEmailNoticeDismissed(variant);
          setDismissedVariant(variant);
        }}
      >
        {t('update.off.dismiss')}
      </button>
    </div>
  );
};
