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
// The server only sends the boolean (flags.securityContactConfigured) and a
// reason code per rejected entry, never the contact addresses themselves.
//
// When a contact *is* set but the server rejected it, the notice says so and
// gives the reason: "No security contact is configured" would send the admin
// looking for a setting they already filled in (#8767).

// One i18n key per rejection reason code sent by the server (see
// SecurityContactRejectionReason in src/node/utils/securityContacts.ts).
export const REJECTION_REASON_I18N_KEY: Readonly<Record<string, string>> = {
  'not-a-string': 'security.contact.reason.not-a-string',
  'empty': 'security.contact.reason.empty',
  'control-characters': 'security.contact.reason.control-characters',
  'display-name': 'security.contact.reason.display-name',
  'several-in-one-string': 'security.contact.reason.several-in-one-string',
  'whitespace': 'security.contact.reason.whitespace',
  'http-not-allowed': 'security.contact.reason.http-not-allowed',
  'unsupported-scheme': 'security.contact.reason.unsupported-scheme',
  'invalid-email': 'security.contact.reason.invalid-email',
  'invalid-https': 'security.contact.reason.invalid-https',
  'invalid-tel': 'security.contact.reason.invalid-tel',
  'not-email-or-uri': 'security.contact.reason.not-email-or-uri',
};
// A code this build does not know (a newer server) still gets a sentence.
const FALLBACK_REASON_I18N_KEY = 'security.contact.reason.not-email-or-uri';

export const SecurityContactNotice = () => {
  const configured = useStore((s) => s.securityContactConfigured);
  const rejected = useStore((s) => s.securityContactRejected);
  const {t} = useTranslation();
  // null = the settings socket has not reported yet; stay quiet rather than
  // flashing a notice at every admin who does have a contact configured.
  if (configured == null) return null;
  if (configured && rejected.length === 0) return null;
  const reasonKeys = [...new Set(
      rejected.map((code) => REJECTION_REASON_I18N_KEY[code] ?? FALLBACK_REASON_I18N_KEY))];
  const reasonItems = reasonKeys.map((key) => <li key={key}>{t(key)}</li>);
  // Set but (partly) rejected: say so and why, rather than "not configured".
  const someRejected = reasonKeys.length > 0;
  const reasonList = someRejected
    ? <ul data-testid="security-contact-reasons">{reasonItems}</ul>
    : null;

  return (
    <div className="update-banner update-banner-off" role="status"
         data-testid="security-contact-notice" data-rejected={someRejected ? 'true' : 'false'}>
      <div className="update-banner-off-text">
        <strong>
          {!someRejected ? t('security.contact.notice')
            : configured ? t('security.contact.partlyRejected.notice')
            : t('security.contact.rejected.notice')}
        </strong>{' '}
        <span>
          {!someRejected ? t('security.contact.why')
            : configured ? t('security.contact.partlyRejected.why')
            : t('security.contact.rejected.why')}
          {' '}{someRejected ? null : t('security.contact.usage')}
        </span>
        {reasonList}
      </div>
      <Link
        className="pm-btn pm-btn-primary update-banner-action"
        data-testid="security-contact-action"
        to={settingsFocusUrl(SECURITY_CONTACT_SETTING)}
      >
        {someRejected ? t('security.contact.rejected.action') : t('security.contact.action')}
      </Link>
    </div>
  );
};
