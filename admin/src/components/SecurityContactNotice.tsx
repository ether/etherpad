import { useTranslation } from 'react-i18next';
import { Link } from 'react-router-dom';
import { useStore } from '../store/store';
import {
  SECURITY_CONTACT_SETTING,
  settingsFocusUrl,
} from './settings/fillableSettings';

// Informational nudge on the admin home page: this instance publishes no
// security.txt because `securityContact` is unset, so someone who finds a
// problem has no address to report it to. Not dismissible — unlike the update
// banner it is a configuration gap, not an event — but it offers a button that
// jumps straight to the Settings field that fills it in.
//
// The action is a react-router <Link> wearing the shared .pm-btn/.pm-btn-primary
// button styling (the same classes the pads/settings pages use), so it reads as
// a button while staying keyboard accessible and middle-clickable.
//
// The server only sends the boolean (flags.securityContactConfigured), never
// the contact addresses themselves.
export const SecurityContactNotice = () => {
  const configured = useStore((s) => s.securityContactConfigured);
  const {t} = useTranslation();
  // null = the settings socket has not reported yet; stay quiet rather than
  // flashing a notice at every admin who does have a contact configured.
  if (configured !== false) return null;
  return (
    <div className="update-banner update-banner-off" role="status" data-testid="security-contact-notice">
      <div className="update-banner-off-text">
        <strong>{t('security.contact.notice')}</strong>{' '}
        <span>
          {t('security.contact.why')} {t('security.contact.usage')}
        </span>
      </div>
      <Link
        className="pm-btn pm-btn-primary update-banner-action"
        data-testid="security-contact-action"
        to={settingsFocusUrl(SECURITY_CONTACT_SETTING)}
      >
        {t('security.contact.action')}
      </Link>
    </div>
  );
};
