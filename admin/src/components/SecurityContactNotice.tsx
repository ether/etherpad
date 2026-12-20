import {Trans, useTranslation} from 'react-i18next';
import {useStore} from '../store/store';

// Informational nudge on the admin home page: this instance publishes no
// security.txt because `securityContact` is unset, so someone who finds a
// problem has no address to report it to. Not dismissible — unlike the update
// banner it is a configuration gap, not an event, and there is nothing to act
// on until the operator edits settings.json.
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
          <>
            <Trans
              i18nKey="security.contact.howto"
              components={{code: <code/>}}
            />{' '}
            <Trans
              i18nKey="security.contact.usage"
              components={{code: <code/>}}
            />
          </>
        </span>
      </div>
    </div>
  );
};
