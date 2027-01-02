'use strict';
/**
 * The Settings module reads the settings out of settings.json and provides
 * this information to the other modules
 *
 * TODO muxator 2020-04-14:
 *
 * 1) get rid of the reloadSettings() call at module loading;
 * 2) provide a factory method that configures the settings module at runtime,
 *    reading the file name either from command line parameters, from a function
 *    argument, or falling back to a default.
 */

/*
 * 2011 Peter 'Pita' Martischka (Primary Technology Ltd)
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *      http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS-IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

import {MapArrayType} from "../types/MapType";
import {SettingsNode} from "./SettingsTree";

import * as absolutePaths from './AbsolutePaths';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {argv} from './Cli'
import {parse as parseJsonc, printParseErrorCode, ParseError} from 'jsonc-parser';
import log4js from 'log4js';
import {createHash} from 'node:crypto';
import randomString from './randomstring';
import {
  SECURITY_CONTACT_REJECTION_TEXT,
  securityContactRejectionReason,
} from './securityContacts';
import {DEFAULT_DOCX_LIMITS} from './ImportDocxLimits';
const suppressDisableMsg = ' -- To suppress these warning messages change ' +
    'suppressErrorsInPadText to true in your settings.json\n';
import _ from 'underscore';

const logger = log4js.getLogger('settings');

// Exported values that settings.json and credentials.json cannot override.
const nonSettings = [
    'credentialsFilename',
    'settingsFilename',
];

// This is a function to make it easy to create a new instance. It is important to not reuse a
// config object after passing it to log4js.configure() because that method mutates the object. :(
const defaultLogConfig = (level: string, layoutType: string) => ({
    appenders: {console: {type: 'console', layout: {type: layoutType}}},
    categories: {
        default: {appenders: ['console'], level},
    }
});
const defaultLogLevel = 'INFO';
const defaultLogLayoutType = 'colored';

const initLogging = (config: any) => {
    // log4js.configure() modifies settings.logconfig so check for equality first.
    log4js.configure(config);
    log4js.getLogger('console');

    // Overwrites for console output methods
    console.debug = logger.debug.bind(logger);
    console.log = logger.info.bind(logger);
    console.warn = logger.warn.bind(logger);
    console.error = logger.error.bind(logger);
};

// Initialize logging as early as possible with reasonable defaults. Logging will be re-initialized
// with the user's chosen log level and logger config after the settings have been loaded.
initLogging(defaultLogConfig(defaultLogLevel, defaultLogLayoutType));

// Parse func



/**
 * - reads the JSON configuration file settingsFilename from disk
 * - strips the comments
 * - replaces environment variables calling lookupEnvironmentVariables()
 * - returns a parsed Javascript object
 *
 * The isSettings variable only controls the error logging.
 */
const parseSettings = (settingsFilename: string, isSettings: boolean) => {
  let settingsStr = '';

  let settingsType, notFoundMessage, notFoundFunction;

  if (isSettings) {
    settingsType = 'settings';
    notFoundMessage = 'Continuing using defaults!';
    notFoundFunction = logger.warn.bind(logger);
  } else {
    settingsType = 'credentials';
    notFoundMessage = 'Ignoring.';
    notFoundFunction = logger.info.bind(logger);
  }

  try {
    // read the settings file
    settingsStr = fs.readFileSync(settingsFilename).toString();
  } catch (e) {
    notFoundFunction(`No ${settingsType} file found in ${settingsFilename}. ${notFoundMessage}`);

    // or maybe undefined!
    return null;
  }

  try {
    // jsonc-parser tolerates comments and trailing commas, so settings files
    // can stay annotated. Unlike the old jsonminify + naive ',]'/',}' string
    // replace, it fixes *every* trailing comma (not just the first of each
    // kind) and never mangles those sequences when they appear inside strings.
    const errors: ParseError[] = [];
    const settings = parseJsonc(settingsStr, errors, {allowTrailingComma: true});

    if (errors.length > 0) {
      const {error, offset} = errors[0];
      throw new Error(`${printParseErrorCode(error)} at offset ${offset}`);
    }
    if (settings === undefined) throw new Error('file is empty or not valid JSON');

    logger.info(`${settingsType} loaded from: ${settingsFilename}`);

    return lookupEnvironmentVariables(settings);
  } catch (e: any) {
    logger.error(`There was an error processing your ${settingsType} ` +
      `file from ${settingsFilename}: ${e.message}`);

    process.exit(1);
  }
};


// Provide git version if available
export const getGitCommit = () => {
  let version = '';
  try {
    let rootPath = absolutePaths.findEtherpadRoot();
    if (fs.lstatSync(`${rootPath}/.git`).isFile()) {
      rootPath = fs.readFileSync(`${rootPath}/.git`, 'utf8');
      rootPath = rootPath.split(' ').pop()?.trim() ?? '';
    } else {
      rootPath += '/.git';
    }
    const ref = fs.readFileSync(`${rootPath}/HEAD`, 'utf-8');
    if (ref.startsWith('ref: ')) {
      const refPath = `${rootPath}/${ref.substring(5, ref.indexOf('\n'))}`;
      version = fs.readFileSync(refPath, 'utf-8');
    } else {
      version = ref;
    }
    version = version.substring(0, 7);
  } catch (e: any) {
    logger.warn(`Can't get git version for server header\n${e.message}`);
  }
  return version;
};

export type SettingsType = {
  root: string,
  settingsFilename: string,
  credentialsFilename: string,
  title: string,
  showRecentPads: boolean,
  favicon: string | null,
  publicURL: string | null,
  socialMeta: {
    // Runtime type is wider than what an operator writes by hand: when
    // `socialMeta.description` is sourced from an env var (e.g.
    // `"${SOCIAL_META_DESCRIPTION:null}"` in settings.json.docker), the
    // settings loader's `coerceValue()` turns numeric-looking strings into
    // numbers and "true"/"false" into booleans. Downstream code stringifies
    // before use; the wider type stops callers (and tests) needing casts.
    description: string | number | boolean | null,
  },
  ttl: {
    AccessToken: number,
    AuthorizationCode: number,
    ClientCredentials: number,
    IdToken: number,
    RefreshToken: number,
  },
  updateServer: string,
  enableDarkMode: boolean,
  enablePadWideSettings: boolean,
  enablePluginPadOptions: boolean,
  allowPadDeletionByAllUsers: boolean,
  suppressPadDeletionTokenModal: boolean,
  privacyBanner: {
    enabled: boolean,
    title: string,
    body: string,
    learnMoreUrl: string | null,
    dismissal: 'dismissible' | 'sticky',
  },
  privacy: {
    updateCheck: boolean,
    pluginCatalog: boolean,
  },
  pluginCatalogThirdParty: string,
  skinName: string | null,
  skinVariants: string,
  ip: string,
  port: number | string,
  suppressErrorsInPadText: boolean,
  ssl: false |  {
    key: string,
    cert: string,
    ca: string | null,
  },
  socketTransportProtocols:  any[],
  socketIo: {
    maxHttpBufferSize: number,
    allowedOrigins: string[] | string | null,
    padAllowedOrigins: string[] | string | null,
    crossOriginPadSockets: 'anonymous' | 'reject' | 'allow',
  },
  authenticationMethod: string,
  dbType: string,
  dbSettings: any,
  defaultPadText: string,
  padOptions: {
    noColors: boolean,
    showControls: boolean,
    showChat: boolean,
    showLineNumbers: boolean,
    useMonospaceFont: boolean,
    userName: string | null,
    userColor: string | null,
    rtl: boolean,
    alwaysShowChat: boolean,
    chatAndUsers: boolean,
    lang: string | null,
    fadeInactiveAuthorColors: boolean,
    enforceReadableAuthorColors: boolean,
  },
  enableMetrics: boolean,
  padShortcutEnabled: {
    altF9: boolean,
    altC: boolean,
    delete: boolean,
    cmdShift2: boolean,
    return: boolean,
    esc: boolean,
    cmdS: boolean,
    tab: boolean,
    cmdZ: boolean,
    cmdY: boolean,
    cmdB: boolean,
    cmdI: boolean,
    cmdU: boolean,
    cmd5: boolean,
    cmdShiftL: boolean,
    cmdShiftN: boolean,
    cmdShift1: boolean,
    cmdShiftC: boolean,
    cmdShiftD: boolean,
    cmdShiftK: boolean,
    cmdH: boolean,
    ctrlHome: boolean,
    pageUp: boolean,
    pageDown: boolean,
  },
  toolbar: {
    left: string[][],
    right: string[][],
    timeslider: string[][],
  },
  requireSession: boolean,
  editOnly: boolean,
  maxAge: number,
  minify: boolean,
  soffice: string | null,
  docxExport: boolean,
  exportPdfFonts: MapArrayType<string | {
    regular?: string,
    bold?: string,
    italic?: string,
    boldItalic?: string,
    fallback?: string,
  }>,
  allowUnknownFileEnds: boolean,
  loglevel: string,
  logLayoutType: string,
  disableIPlogging: boolean,            // deprecated — see ipLogging
  ipLogging: 'full' | 'truncated' | 'anonymous',
  automaticReconnectionTimeout: number,
  loadTest: boolean,
  scalingDiveMetrics: boolean,
  dumpOnUncleanExit: boolean,
  indentationOnNewLine: boolean,
  logconfig: any | null,
  sessionKey: string | null,
  trustProxy: boolean,
  cookie: {
    keyRotationInterval: number,
    prefix: string,
    sameSite: boolean | "lax" | "strict" | "none" | undefined,
    sessionLifetime: number,
    sessionCleanup: boolean,
    sessionRefreshInterval: number,
  },
  requireAuthentication: boolean,
  requireAuthorization: boolean,
  users: Record<string, any>,
  sso: {
    issuer: string,
    clients?: {client_id: string}[]
    // Optional operator-supplied signing keys for the embedded OIDC provider's
    // cookies. When unset, a secret key is derived from the session secret.
    // Provide an ordered array `[newKey, ...oldKeys]` to rotate.
    cookieKeys?: string[]
  },
  showSettingsInAdminPage: boolean,
  cleanup: {
    enabled: boolean,
    keepRevisions: number,
  },
  padRetention: {
    enabled: boolean,
    dryRun: boolean,
    deleteAfterDays: number,
    warnBeforeDays: number,
    expiredNoticeDays: number,
    sweepIntervalHours: number,
    excludeGroupPads: boolean,
    excludePattern: string | null,
  },
  gdprAuthorErasure: {
    enabled: boolean,
  },
  scrollWhenFocusLineIsOutOfViewport: {
    percentage: {
      editionAboveViewport: number,
      editionBelowViewport: number,
    },
    duration: number,
    percentageToScrollWhenUserPressesArrowUp: number,
    scrollWhenCaretIsInTheLastLineOfViewport: boolean,
  },
  exposeVersion: boolean,
  adminFrameAncestors: string[] | string,
  customLocaleStrings: Record<string, string>,
  importExportRateLimiting: {
    windowMs?: number,
    max: number,
  },
  tokenTransferRateLimiting: {
    windowMs?: number,
    max: number,
  },
  loginFailureRateLimiting: {
    windowMs?: number,
    maxPerIp?: number,
    maxPerAccount?: number,
  },
  commitRateLimiting: {
    duration: number,
    points: number,
    burstDuration?: number,
    burstPoints?: number,
  },
  importMaxFileSize: number,
  importMaxUncompressedSize: number,
  importMaxDocumentXmlSize: number,
  importMaxDocxTextLength: number,
  importMaxDocxXmlTags: number,
  importMaxDocxImageSize: number,
  importMaxDocxConversionTime: number,
  importMaxDocxConversionMemory: number,
  apiMaxBodySize: number,
  enableAdminUITests: boolean,
  lowerCasePadIds: boolean,
  randomVersionString: string,
  gitVersion: string
  updates: {
    tier: 'off' | 'notify' | 'manual' | 'auto' | 'autonomous',
    source: 'github',
    channel: 'stable',
    installMethod: 'auto' | 'git' | 'docker' | 'npm' | 'managed',
    checkIntervalHours: number,
    githubRepo: string,
    requireAdminForStatus: boolean,
    /** Tier 2+ knobs. Default 0 in PR 2; tier 3 makes preApplyGraceMinutes meaningful. */
    preApplyGraceMinutes: number,
    drainSeconds: number,
    rollbackHealthCheckSeconds: number,
    diskSpaceMinMB: number,
    /** When true, refuse updates whose tag is not signed by a trusted key. */
    requireSignature: boolean,
    /** Override the OS keyring location (passed to git verify-tag via $GNUPGHOME). */
    trustedKeysPath: string | null,
    /** Allowed-signers file for SSH-signed tags. Null = the file shipped in src/node/updater. */
    allowedSignersPath: string | null,
    /**
     * Tier 4: nightly window during which the scheduler is allowed to fire.
     * Null = tier 4 disabled (canAutonomous is denied with reason
     * `maintenance-window-missing`). Shape validated at boot by `parseWindow`.
     */
    maintenanceWindow: {start: string; end: string; tz: 'local' | 'utc'} | null,
    /**
     * When true, tiers "auto" and "autonomous" only apply an update when a
     * process supervisor that restarts Etherpad after exit code 75 is found
     * (systemd with Restart=on-failure/always, pm2, supervisord). Otherwise
     * they behave like "manual". See src/node/updater/SupervisorDetector.ts.
     */
    requireSupervisor: boolean,
  },
  adminOpenAPI: {
    enabled: boolean,
  },
  adminEmail: string | null,
  /**
   * Contacts for the RFC 9116 security.txt endpoint (/.well-known/security.txt
   * and the legacy /security.txt). Null (the default) means no contact is
   * configured and both paths answer 404. A value is either a single entry
   * or an array of entries, and an entry may itself be a
   * comma/semicolon-separated string of contacts (what the one-line admin
   * settings field produces for several contacts);
   * each entry is a plain email address ("admin@example.org",
   * served as "mailto:admin@example.org") or a URI starting with "mailto:",
   * "https://" or "tel:". Entries containing control characters or whitespace,
   * and anything else (including http:// URLs), are skipped with a warning at
   * settings load time. See src/node/utils/securityContacts.ts.
   */
  securityContact: string | string[] | null,
  /**
   * SMTP transport for outbound admin notifications (updater + future
   * features). Null `host` disables outbound mail — the Notifier still runs
   * and dedupe state is updated, but messages only log `(would send email)`.
   * `auth` is optional; omit for unauthenticated relays.
   */
  mail: {
    host: string | null;
    port: number;
    secure: boolean;
    from: string | null;
    auth: {user: string; pass: string} | null;
  },
  getPublicSettings: () => Pick<SettingsType, "title" | "skinVariants"|"randomVersionString"|"skinName"|"toolbar"| "exposeVersion"| "gitVersion" | "enableDarkMode" | "enablePadWideSettings" | "enablePluginPadOptions" | "privacyBanner">,
}

/**
 * Built-in default for `authenticationMethod`. reloadSettings() restores this
 * before applying the configuration files, so removing an override from
 * settings.json/credentials.json has the same effect after an in-process
 * restart as it does after a fresh start.
 */
const DEFAULT_AUTHENTICATION_METHOD = 'sso';

/**
 * Built-in default for `securityContact`. reloadSettings() restores this
 * before applying the configuration files, so removing the key from
 * settings.json/credentials.json stops publishing security.txt after an
 * in-process restart instead of leaving the old address public.
 */
const DEFAULT_SECURITY_CONTACT: string | string[] | null = null;

const settings: SettingsType = {
  /* Root path of the installation */
  root: absolutePaths.findEtherpadRoot(),
  settingsFilename: absolutePaths.makeAbsolute(argv.settings || 'settings.json'),
  credentialsFilename: absolutePaths.makeAbsolute(argv.credentials || 'credentials.json'),
  /**
   * The app title, visible e.g. in the browser window
   */
  title: 'Etherpad',

  /**
   * Whether to show recent pads on the homepage
   */
  showRecentPads: true,

  /**
   * Pathname of the favicon you want to use. If null, the skin's favicon is
   * used if one is provided by the skin, otherwise the default Etherpad favicon
   * is used. If this is a relative path it is interpreted as relative to the
   * Etherpad root directory.
   */
  favicon: null,

  /**
   * Canonical public origin of this Etherpad instance, e.g. "https://pad.example.com".
   * When set, it is used to build absolute URLs in server-rendered output (currently
   * the Open Graph / Twitter Card meta tags). When null, those URLs fall back to the
   * incoming request's protocol+host, which is safe when Host/X-Forwarded-Host
   * headers are trusted but should be configured explicitly in production to avoid
   * client-controlled origin values appearing in og:url / og:image.
   *
   * No trailing slash. Must include scheme.
   */
  publicURL: null,

  /**
   * Open Graph / Twitter Card metadata, served on the homepage, pad pages and
   * timeslider for nicer previews when a pad URL is shared in chat apps.
   *
   * description: when non-null, this exact string is used as og:description /
   *   twitter:description regardless of the visitor's negotiated language. Most
   *   crawlers (WhatsApp, Signal, Telegram, Slack, Facebook) don't send an
   *   Accept-Language header, so without an override they always see the
   *   English fallback — set this if your instance serves a non-English
   *   audience and you want a fixed blurb. Leave null to use Etherpad's
   *   built-in i18n catalog (key `pad.social.description`), which honours the
   *   visitor's Accept-Language and can be overridden per-language via the
   *   standard `customLocaleStrings` mechanism below.
   */
  socialMeta: {
    description: null,
  },
  ttl: {
    AccessToken: 1 * 60 * 60, // 1 hour in seconds
    AuthorizationCode: 10 * 60, // 10 minutes in seconds
    ClientCredentials: 1 * 60 * 60, // 1 hour in seconds
    IdToken: 1 * 60 * 60, // 1 hour in seconds
    RefreshToken: 1 * 24 * 60 * 60, // 1 day in seconds
  },
  updateServer: "https://static.etherpad.org",
  enableDarkMode: true,
  enablePadWideSettings: true,
  // Lets plugins (e.g. ep_plugin_helpers' padToggle / padSelect) ride the
  // existing padoptions broadcast/persist rail to store pad-wide options
  // under ep_* keys. Operators who want to lock plugin-driven pad-wide
  // state out can set this to false in settings.json.
  enablePluginPadOptions: true,
  allowPadDeletionByAllUsers: false,
  // Hides the one-time "Save your pad deletion token" modal for creators
  // without opening deletion to all users (issue #7996). The token is still
  // issued and still works — it just stops interrupting every new creator.
  suppressPadDeletionTokenModal: false,
  privacyBanner: {
    enabled: false,
    title: 'Privacy notice',
    body: 'This instance processes pad content on our servers. ' +
        'See the linked policy for retention and how to request erasure.',
    learnMoreUrl: null,
    dismissal: 'dismissible',
  },
  privacy: {
    // Outbound calls. See PRIVACY.md.
    // Set to false to disable hourly version check (UpdateCheck.ts).
    updateCheck: true,
    // Set to false to disable plugin-catalog fetch from updateServer
    // (installer.ts). Manual install via CLI still works.
    pluginCatalog: true,
  },
  /*
   * How the admin plugin catalog treats plugins that are not published by
   * the Etherpad project (see src/static/js/pluginfw/pluginTrust.ts):
   *  - 'label' (default): list them with a "Third-party" badge and ask for
   *    confirmation before installing; placeholder packages (0.0.0-*
   *    versions, no repository) only show up on an exact-name search.
   *  - 'hide': list official plugins only (empty if npm is unreachable,
   *    since provenance cannot then be checked).
   *  - 'all': list everything, placeholders included.
   * Installs from the command line are never affected.
   */
  pluginCatalogThirdParty: 'label',
  /*
 * Skin name.
 *
 * Initialized to null, so we can spot an old configuration file and invite the
 * user to update it before falling back to the default.
 */
  skinName: null,
  skinVariants: 'super-light-toolbar super-light-editor light-background',
  /**
   * The IP ep-lite should listen to
   */
  ip: '0.0.0.0',
  /**
   * The Port ep-lite should listen to
   */
  port: process.env.PORT || 9001,
  /**
   * Should we suppress Error messages from being in Pad Contents
   */
  suppressErrorsInPadText: false,
  /**
   * The SSL signed server key and the Certificate Authority's own certificate
   * default case: ep-lite does *not* use SSL. A signed server key is not required in this case.
   */
  ssl: false,
  /**
   * socket.io transport methods
   **/
  socketTransportProtocols: ['websocket', 'polling'],
  socketIo: {
    /**
     * Maximum permitted client message size (in bytes).
     *
     * All messages from clients that are larger than this will be rejected. Large values make it
     * possible to paste large amounts of text, and plugins may require a larger value to work
     * properly, but increasing the value increases susceptibility to denial of service attacks
     * (malicious clients can exhaust memory).
     */
    maxHttpBufferSize: 1000000,
    /**
     * Extra browser origins (scheme://host[:port]) allowed to open the admin socket.io
     * namespaces (/settings, /pluginfw/installer). The admin UI on Etherpad's own origin
     * always works, behind any reverse proxy, without setting this. Only needed to let a
     * page on a different origin use the admin namespaces.
     */
    allowedOrigins: [],
    /**
     * Extra browser origins allowed to open pad sockets (the default socket.io
     * namespace) with the visitor's cookies. Etherpad's own pages, embedded
     * pads (cross-site iframes included) and non-browser clients never need
     * this. Origins in allowedOrigins are trusted here too.
     */
    padAllowedOrigins: [],
    /**
     * What to do with a pad socket opened by a page that is not Etherpad (a
     * sibling subdomain, or any site when cookies are SameSite=None):
     *   "anonymous" (default): connect, but ignore the browser's cookies, so
     *       the page gets a fresh anonymous author instead of the visitor's
     *       identity, group sessions or login.
     *   "reject": refuse the connection.
     *   "allow": trust the cookies regardless of origin (behaviour before
     *       3.3.21; not recommended).
     */
    crossOriginPadSockets: 'anonymous',
  },
  /*
  The authentication method used by the server.
  The default value is sso
  If you want to use the old authentication system, change this to apikey
 */
  authenticationMethod: DEFAULT_AUTHENTICATION_METHOD,
  /*
 * The Type of the database
 */
  dbType: 'rustydb',
  /**
   * This setting is passed with dbType to ueberDB to set up the database
   */
  dbSettings: null,
  /**
   * The default Text of a new pad
   */
  defaultPadText: [
    'Welcome to Etherpad!',
    '',
    'This pad text is synchronized as you type, so that everyone viewing this page sees the same ' +
    'text. This allows you to collaborate seamlessly on documents!',
    '',
    'Etherpad on Github: https://github.com/ether/etherpad',
  ].join('\n'),
  /**
   * The default Pad Settings for a user (Can be overridden by changing the setting
   */
  padOptions: {
    noColors: false,
    showControls: true,
    showChat: true,
    showLineNumbers: true,
    useMonospaceFont: false,
    userName: null,
    userColor: null,
    rtl: false,
    alwaysShowChat: false,
    chatAndUsers: false,
    lang: null,
    fadeInactiveAuthorColors: true,
    enforceReadableAuthorColors: true,
  },
  /**
   * Wether to enable the /stats endpoint. The functionality in the admin menu is untouched for this.
   */
  enableMetrics: true,
  /**
   * Self-update subsystem (PR 1: tier 1 only).
   * Tier "off" disables the version check entirely. Default "notify" shows a banner when behind.
   */
  updates: {
    tier: 'notify',
    source: 'github',
    channel: 'stable',
    installMethod: 'auto',
    checkIntervalHours: 6,
    githubRepo: 'ether/etherpad',
    // The /admin/update/status endpoint returns full info including currentVersion.
    // Default false matches existing behavior: the version is already exposed via /health.
    // Set true to require an authenticated admin session for the endpoint without
    // disabling the updater itself.
    requireAdminForStatus: false,
    // Tier 2+ knobs. Only meaningful at tier "manual" or higher.
    preApplyGraceMinutes: 0,
    drainSeconds: 60,
    rollbackHealthCheckSeconds: 60,
    diskSpaceMinMB: 500,
    requireSignature: false,
    trustedKeysPath: null,
    allowedSignersPath: null,
    // Tier 4: night-window during which the scheduler may fire. Null disables tier 4 only.
    // Example: { start: "03:00", end: "05:00", tz: "local" } or tz: "utc".
    maintenanceWindow: null,
    // false keeps the old behaviour for settings files that predate the
    // setting; settings.json.template sets it to true for new installs.
    requireSupervisor: false,
  },
  /**
   * Admin OpenAPI document endpoint at /admin/openapi.json.
   *
   * Disabled by default per Etherpad's "new features behind a flag, off by
   * default" policy (see CONTRIBUTING.md). The codegen pipeline imports
   * generateAdminDefinition() in-process and does not depend on the route;
   * enable this only if you want third-party tooling (Postman, swagger-ui,
   * downstream clients) to consume the spec at runtime.
   */
  adminOpenAPI: {
    enabled: false,
  },
  /**
   * Contact address for admin notifications (updates, future security advisories).
   * Null disables outbound mail from the updater.
   */
  adminEmail: null,
  /**
   * Security contacts served at /.well-known/security.txt (RFC 9116). Null
   * disables the endpoint entirely — Etherpad never invents a contact. Set to
   * an email address, a mailto:/https:// or tel: URI, or an array of those.
   */
  securityContact: DEFAULT_SECURITY_CONTACT,
  /**
   * SMTP transport for outbound admin notifications. Null `host` keeps the
   * legacy log-only behaviour. Set `host`+`from` (and optionally `auth`) to
   * deliver via nodemailer. The dependency is lazy-loaded — installs without
   * a mail.host pay no runtime cost.
   */
  mail: {
    host: null,
    port: 587,
    secure: false,
    from: null,
    auth: null,
  },
  /**
   * Whether certain shortcut keys are enabled for a user in the pad
   */
  padShortcutEnabled: {
    altF9: true,
    altC: true,
    delete: true,
    cmdShift2: true,
    return: true,
    esc: true,
    cmdS: true,
    tab: true,
    cmdZ: true,
    cmdY: true,
    cmdB: true,
    cmdI: true,
    cmdU: true,
    cmd5: true,
    cmdShiftL: true,
    cmdShiftN: true,
    cmdShift1: true,
    cmdShiftC: true,
    cmdShiftD: true, // duplicate current line(s) — issue #6433
    cmdShiftK: true, // delete current line(s) — issue #6433
    cmdH: true,
    ctrlHome: true,
    pageUp: true,
    pageDown: true,
  },
  /**
   * The toolbar buttons and order.
   */
  toolbar: {
    left: [
      ['bold', 'italic', 'underline', 'strikethrough'],
      ['orderedlist', 'unorderedlist', 'indent', 'outdent'],
      ['undo', 'redo'],
      ['clearauthorship'],
    ],
    right: [
      ['importexport', 'timeslider', 'savedrevision'],
      ['settings', 'embed', 'home'],
      ['showusers'],
    ],
    timeslider: [
      ['timeslider_export', 'timeslider_settings', 'timeslider_returnToPad'],
    ],
  },
  /**
   * A flag that requires any user to have a valid session (via the api) before accessing a pad
   */
  requireSession: false,
  /**
   * A flag that prevents users from creating new pads
   */
  editOnly: false,
  /**
   * Max age that responses will have (affects caching layer).
   */
  maxAge: 1000 * 60 * 60 * 6, // 6 hours
  /**
   * A flag that shows if minification is enabled or not
   */
  minify: true,
  /**
   * The path of the libreoffice executable
   */
  soffice: null,
  /**
   * When true, the "Microsoft Word" export button downloads a .docx file (requires soffice).
   * Set to false to revert to legacy .doc output.
   */
  docxExport: true,
  /**
   * Extra font files the built-in (no-LibreOffice) PDF exporter may embed,
   * keyed by CSS font-family name. Empty by default: without it the exporter
   * maps every family onto pdfkit's built-in Helvetica/Times/Courier.
   */
  exportPdfFonts: {},
  /**
   * Should we support none natively supported file types on import?
   */
  allowUnknownFileEnds: true,
  /**
   * The log level of log4js
   */
  loglevel: defaultLogLevel,
  /**
   * The log layout type of log4js
   */
  logLayoutType: defaultLogLayoutType,
  /**
   * Disable IP logging
   */
  disableIPlogging: false,
  ipLogging: 'anonymous',
  /**
   * Number of seconds to automatically reconnect pad
   */
  automaticReconnectionTimeout: 0,
  /**
   * Disable Load Testing
   */
  loadTest: false,
  /**
   * Expose extra Prometheus metrics designed for the scaling-dive load-test harness
   * (ether/etherpad#7756): etherpad_pad_users{padId}, etherpad_changeset_apply_duration_seconds,
   * etherpad_socket_emits_total{type}. Default false — enable only when running the harness so
   * production deployments aren't paying for instrumentation they don't use.
   */
  scalingDiveMetrics: false,
  /**
   * Disable dump of objects preventing a clean exit
   */
  dumpOnUncleanExit: false,
  /**
   * Enable indentation on new lines
   */
  indentationOnNewLine: true,
  /*
 * log4js appender configuration
 */
  logconfig: null,
  /*
 * Deprecated cookie signing key.
 */
  sessionKey: null,
  /**
   * Trust Proxy, whether or not trust the x-forwarded-for header.
   *
   * Setting this to `true` also makes Etherpad honor two standard URL-path-
   * prefix headers from upstream proxies:
   *   - `X-Forwarded-Prefix` (HAProxy / Traefik convention)
   *   - `X-Ingress-Path` (Home Assistant supervisor ingress)
   *
   * Both are sanitised before use (see src/node/utils/sanitizeProxyPath.ts).
   * Etherpad's own `x-proxy-path` header is honored regardless of this
   * setting; the operator is presumed to have configured their proxy
   * intentionally when sending the custom header.
   */
  trustProxy: false,
  /*
 * Settings controlling the session cookie issued by Etherpad.
 */
  cookie: {
    keyRotationInterval: 1 * 24 * 60 * 60 * 1000,
    prefix: '',
    sameSite: 'lax',
    sessionLifetime: 10 * 24 * 60 * 60 * 1000,
    sessionCleanup: true,
    sessionRefreshInterval: 1 * 24 * 60 * 60 * 1000,
  },
  /*
 * This setting is used if you need authentication and/or
 * authorization. Note: /admin always requires authentication, and
 * either authorization by a module, or a user with is_admin set
 */
  requireAuthentication: false,
  requireAuthorization: false,
  users: {},
  /*
 * This setting is used for configuring sso
 */
  sso: {
    issuer: "http://localhost:9001"
  },
  /*
 * Show settings in admin page, by default it is true
 */
  showSettingsInAdminPage: true,
  /*
 * Settings for cleanup of pads
 */
  cleanup: {
    enabled: false,
    keepRevisions: 100,
  },
  /*
   * Delete pads nobody has edited for `deleteAfterDays`. Off by default, and
   * dry-run (log only) until `dryRun` is also set to false. See
   * src/node/utils/PadRetention.ts and doc/privacy.md.
   */
  padRetention: {
    enabled: false,
    dryRun: true,
    deleteAfterDays: 365,
    warnBeforeDays: 7,
    expiredNoticeDays: 7,
    sweepIntervalHours: 1,
    excludeGroupPads: true,
    excludePattern: null,
  },
  /*
   * GDPR Art. 17 author erasure REST endpoint (anonymizeAuthor).
   * Disabled by default; operators must opt in.
   */
  gdprAuthorErasure: {
    enabled: false,
  },
  /*
 * By default, when caret is moved out of viewport, it scrolls the minimum
 * height needed to make this line visible.
 */
  scrollWhenFocusLineIsOutOfViewport: {
    /*
    * Percentage of viewport height to be additionally scrolled.
    */
    percentage: {
      editionAboveViewport: 0,
      editionBelowViewport: 0,
    },
    /*
   * Time (in milliseconds) used to animate the scroll transition. Set to 0 to
   * disable animation
   */
    duration: 0,
    /*
     * Percentage of viewport height to be additionally scrolled when user presses arrow up
     * in the line of the top of the viewport.
     */
    percentageToScrollWhenUserPressesArrowUp: 0,
    /*
    * Flag to control if it should scroll when user places the caret in the last
    * line of the viewport
    */
    scrollWhenCaretIsInTheLastLineOfViewport: false,
  },
  /*
 * Expose Etherpad version in the web interface and in the Server http header.
 *
 * Do not enable on production machines.
 */
  exposeVersion: false,
  /*
   * Extra origins allowed to show the admin UI (/admin) in an iframe, as CSP
   * frame-ancestors sources, e.g. ["https://portal.example.com"]. By default
   * only Etherpad's own origin can frame the admin UI.
   * Pads are not affected and can always be embedded.
   */
  adminFrameAncestors: [],
  /*
 * Override any strings found in locale directories
 */
  customLocaleStrings: {},
  /*
 * From Etherpad 1.8.3 onwards, import and export of pads is always rate
 * limited.
 *
 * The default is to allow at most 10 requests per IP in a 90 seconds window.
 * After that the import/export request is rejected.
 *
 * See https://github.com/nfriedly/express-rate-limit for more options
 */
  importExportRateLimiting: {
    // duration of the rate limit window (milliseconds)
    windowMs: 90000,
    // maximum number of requests per IP to allow during the rate limit window
    max: 10,
  },
  /*
 * Creating a session transfer code (POST /tokenTransfer) is rate limited per
 * IP as well. The default is generous for normal use — a visitor transfers a
 * session once or twice — and only bounds how fast records can be created.
 *
 * See https://github.com/nfriedly/express-rate-limit for more options
 */
  tokenTransferRateLimiting: {
    // duration of the rate limit window (milliseconds)
    windowMs: 300000,
    // maximum number of requests per IP to allow during the rate limit window
    max: 60,
  },
  /*
 * Failed logins per window, per client IP and per username. See
 * settings.json.template and doc/configuration.md.
 */
  loginFailureRateLimiting: {
    // duration of the window (milliseconds)
    windowMs: 900000,
    // failed logins allowed per client IP per window (0 = no per-IP limit)
    maxPerIp: 100,
    // failed logins allowed per username per window, from any IP (0 = no per-account limit)
    maxPerAccount: 50
  },
  /*
 * From Etherpad 1.9.0 onwards, commits from individual users are rate limited
 *
 * Limits apply per connection (browser tab), not per IP, so clients sharing an
 * IP (NAT, a TCP proxy) do not share a budget. The default is a steady 10
 * messages per second per connection, plus a burst allowance of 50 extra
 * messages per 10 seconds for short spikes such as a WebRTC plugin negotiating
 * with peers on join. A connection that exceeds both is disconnected.
 *
 * See https://github.com/animir/node-rate-limiter-flexible/wiki/Overall-example#websocket-single-connection-prevent-flooding for more options
 */
  commitRateLimiting: {
    // duration of the rate limit window (seconds)
    duration: 1,
    // maximum number of messages per connection to allow during the rate limit window
    points: 10,
    // duration of the burst window (seconds)
    burstDuration: 10,
    // extra messages per connection allowed in the burst window once points is used up
    burstPoints: 50,
  },
  /*
 * From Etherpad 1.8.3 onwards, the maximum allowed size for a single imported
 * file is always bounded.
 *
 * File size is specified in bytes. Default is 50 MB.
 */
  importMaxFileSize: 50 * 1024 * 1024,
  /*
 * The maximum total size, in bytes, of the uncompressed contents of an
 * imported .docx (images included). It matches the default of
 * `importMaxFileSize`, so a .docx whose images alone reach the allowed upload
 * size still imports. The whole King James Bible as a .docx holds about
 * 8.3 MB of content, well under the default. Default is 50 MB.
 */
  importMaxUncompressedSize: DEFAULT_DOCX_LIMITS.importMaxUncompressedSize,
  /*
 * The maximum size, in bytes, of the uncompressed word/document.xml of an
 * imported .docx, i.e. the document text itself, separately from the rest of
 * the package (styles, images, ...). The whole King James Bible as a .docx
 * holds about 7.4 MB of document.xml, so it imports with the default.
 * Default is 9 MB.
 */
  importMaxDocumentXmlSize: DEFAULT_DOCX_LIMITS.importMaxDocumentXmlSize,
  /*
 * The maximum number of characters of text an imported .docx may produce,
 * counted after conversion and before the pad content is built. The whole
 * King James Bible as a .docx produces about 4.3 million characters, so it
 * imports with the default. Length is specified in characters. Default is
 * 5500000 characters.
 */
  importMaxDocxTextLength: DEFAULT_DOCX_LIMITS.importMaxDocxTextLength,
  /*
 * The maximum number of XML element start tags an imported .docx may hold
 * across all of its parts (closing tags are not counted). The memory used by
 * the conversion grows with the number of elements, not only with the size of
 * the file. The whole King James Bible as a .docx holds about 246 thousand
 * element start tags, so it imports with the default. Count is specified in
 * elements (start tags). Default is 300000 elements.
 *
 * A server started with a much smaller heap than Node's default (~2 GB) needs
 * lower values; on such a heap even a normal large document may not fit.
 */
  importMaxDocxXmlTags: DEFAULT_DOCX_LIMITS.importMaxDocxXmlTags,
  /*
 * The maximum number of bytes of images an imported .docx may read during one
 * conversion. Every reference to an image reads it again, and the images reach
 * the pad content as data URIs, which are parsed on the main thread together
 * with the rest of the HTML, so this is bounded separately from the size of
 * the package. A document holding some 30 MB of distinct images is refused
 * with the default; raise it if such a document has to be accepted. Size is
 * specified in bytes. Default is 10 MB.
 */
  importMaxDocxImageSize: DEFAULT_DOCX_LIMITS.importMaxDocxImageSize,
  /*
 * The wall-clock time limit of one native .docx conversion, in milliseconds.
 * The conversion runs in a worker thread; when it has not finished in this
 * much time the worker is stopped and the import is refused. The whole King
 * James Bible as a .docx converts in well under 10 seconds. Default is 15000
 * milliseconds.
 */
  importMaxDocxConversionTime: DEFAULT_DOCX_LIMITS.importMaxDocxConversionTime,
  /*
 * The heap limit, in megabytes, of the worker thread that converts an imported
 * .docx. A document whose expansion does not fit is refused instead of taking
 * memory from the rest of the server. The whole King James Bible as a .docx
 * converts within 256 MB. Default is 512 MB.
 */
  importMaxDocxConversionMemory: DEFAULT_DOCX_LIMITS.importMaxDocxConversionMemory,
  /*
 * The maximum allowed size for a single form-encoded or multipart HTTP API
 * request body. Endpoints of the HTTP API read form fields only and never
 * accept an upload, so their request bodies are bounded.
 *
 * Size is specified in bytes. Default is 10 MB.
 */
  apiMaxBodySize: 10 * 1024 * 1024,
  /*
 * Disable Admin UI tests
 */
  enableAdminUITests: false,
  /*
 * Enable auto conversion of pad Ids to lowercase.
 * e.g. /p/EtHeRpAd to /p/etherpad
 */
  lowerCasePadIds: false,
  randomVersionString: '2123',
  getPublicSettings: () => {
    return {
      gitVersion: settings.gitVersion,
      toolbar: settings.toolbar,
      exposeVersion: settings.exposeVersion,
      randomVersionString: settings.randomVersionString,
      title: settings.title,
      skinName: settings.skinName,
      skinVariants: settings.skinVariants,
      // Needed so pad.html / timeslider.html only emit the dark theme-color
      // variant when dark mode can actually be reached client-side (#7606).
      enableDarkMode: settings.enableDarkMode,
      enablePadWideSettings: settings.enablePadWideSettings,
      enablePluginPadOptions: settings.enablePluginPadOptions,
      privacyBanner: getPublicPrivacyBanner(),
    }
  },
  gitVersion: getGitCommit(),
}

// Build the wire-shape of `privacyBanner` for clientVars / getPublicSettings().
// The settings file is operator-controlled and `_.defaults()` (used by
// storeSettings) preserves unknown nested keys at runtime. Returning a literal
// instead of `settings.privacyBanner` itself stops a typo or copy-paste from
// shipping arbitrary extra keys to every browser.
export const getPublicPrivacyBanner = () => ({
  enabled: settings.privacyBanner.enabled,
  title: settings.privacyBanner.title,
  body: settings.privacyBanner.body,
  learnMoreUrl: settings.privacyBanner.learnMoreUrl,
  dismissal: settings.privacyBanner.dismissal,
});

export default settings;
// CJS compatibility: plugins use require('ep_etherpad-lite/node/utils/Settings')
// and expect settings properties directly on the module object, not under .default
//
// Must be re-run after every settings load: keys that only exist because the
// operator put them in settings.json — notably the top-level `ep_*` blocks that
// plugins read their own configuration from (ep_hash_auth, ep_ldapauth, …) —
// are not present on `settings` while this module is still evaluating, so a
// one-shot pass at module scope would leave them permanently invisible to
// require() consumers (ether/etherpad#8110).
export const syncCjsExports = () => {
  if (typeof module === 'undefined' || !module.exports) return;
  const currentExports = module.exports;
  for (const key of Object.keys(settings)) {
    if (key in currentExports) continue;
    Object.defineProperty(currentExports, key, {
      get: () => (settings as any)[key],
      set: (v: any) => { (settings as any)[key] = v; },
      enumerable: true,
      configurable: true,
    });
  }
};
syncCjsExports();

/**
 * This setting is passed with dbType to ueberDB to set up the database
 */
settings.dbSettings =  {filename: path.join(settings.root, 'var/rusty.db')};
// END OF SETTINGS

export const sofficeAvailable = () => {
    if (settings.soffice != null) {
        return os.type().indexOf('Windows') !== -1 ? 'withoutPDF' : 'yes';
    } else {
        return 'no';
    }
};

export const exportAvailable = () => sofficeAvailable();


// Return etherpad version from package.json
export const getEpVersion = () => require('../../package.json').version;



/**
 * Receives a settingsObj and, if the property name is a valid configuration
 * item, stores it in the module's exported properties via a side effect.
 *
 * This code refactors a previous version that copied & pasted the same code for
 * both "settings.json" and "credentials.json".
 */
const storeSettings = (settingsObj: any) => {
    for (const i of Object.keys(settingsObj || {})) {
        if (nonSettings.includes(i)) {
            logger.warn(`Ignoring setting: '${i}'`);
            continue;
        }

        // test if the setting starts with a lowercase character
        if (i.charAt(0).search('[a-z]') !== 0) {
            logger.warn(`Settings should start with a lowercase character: '${i}'`);
        }

        // we know this setting, so we overwrite it
        // or it's a settings hash, specific to a plugin
        // @ts-ignore
      if (settings[i] !== undefined || i.indexOf('ep_') === 0) {
            if (_.isObject(settingsObj[i]) && !Array.isArray(settingsObj[i])) {
              // @ts-ignore
              settings[i] = _.defaults(settingsObj[i], settings[i]);
            } else {
              // @ts-ignore
              settings[i] = settingsObj[i];
            }
        } else {
            // this setting is unknown, output a warning and throw it away
            logger.warn(`Unknown Setting: '${i}'. This setting doesn't exist or it was removed`);
        }
    }
};

/*
 * If stringValue is a numeric string, or its value is "true" or "false", coerce
 * them to appropriate JS types. Otherwise return stringValue as-is.
 *
 * Please note that this function is used for converting types for default
 * values in the settings file (for example: "${PORT:9001}"), and that there is
 * no coercition for "null" values.
 *
 * If the user wants a variable to be null by default, he'll have to use the
 * short syntax "${SOFFICE}", and not "${SOFFICE:null}": the latter would result
 * in the literal string "null", instead.
 */
const coerceValue = (stringValue: string) => {
    // cooked from https://stackoverflow.com/questions/175739/built-in-way-in-javascript-to-check-if-a-string-is-a-valid-number
    // @ts-ignore
    const isNumeric = !isNaN(stringValue) && !isNaN(parseFloat(stringValue) && isFinite(stringValue));

    if (isNumeric) {
        // detected numeric string. Coerce to a number

        return +stringValue;
    }

    switch (stringValue) {
        case 'true':
            return true;
        case 'false':
            return false;
        case 'undefined':
            return undefined;
        case 'null':
            return null;
        default:
            return stringValue;
    }
};

/**
 * Takes a javascript object containing Etherpad's configuration, and returns
 * another object, in which all the string properties whose value is of the form
 * "${ENV_VAR}" or "${ENV_VAR:default_value}" got their value replaced with the
 * contents of the given environment variable, or with a default value.
 *
 * By definition, an environment variable's value is always a string. However,
 * the code base makes use of the various json types. To maintain compatiblity,
 * some heuristics is applied:
 *
 * - if ENV_VAR does not exist in the environment, null is returned;
 * - if ENV_VAR's value is "true" or "false", it is converted to the js boolean
 *   values true or false;
 * - if ENV_VAR's value looks like a number, it is converted to a js number
 *   (details in the code).
 *
 * The following is a scheme of the behaviour of this function:
 *
 * +---------------------------+---------------+------------------+
 * | Configuration string in   | Value of      | Resulting confi- |
 * | settings.json             | ENV_VAR       | guration value   |
 * |---------------------------|---------------|------------------|
 * | "${ENV_VAR}"              | "some_string" | "some_string"    |
 * | "${ENV_VAR}"              | "9001"        | 9001             |
 * | "${ENV_VAR}"              | undefined     | null             |
 * | "${ENV_VAR:some_default}" | "some_string" | "some_string"    |
 * | "${ENV_VAR:some_default}" | undefined     | "some_default"   |
 * +---------------------------+---------------+------------------+
 *
 * IMPLEMENTATION NOTE: variable substitution is performed doing a round trip
 *     conversion to/from json, using a custom replacer parameter in
 *     JSON.stringify(), and parsing the JSON back again. This ensures that
 *     environment variable replacement is performed even on nested objects.
 *
 * see: https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Global_Objects/JSON/stringify#The_replacer_parameter
 */
const lookupEnvironmentVariables = (obj: MapArrayType<any>) => {
    const replaceEnvs = (obj: MapArrayType<any>) => {
        for (let [key, value] of Object.entries(obj)) {
            /*
            * the first invocation of replacer() is with an empty key. Just go on, or
            * we would zap the entire object.
            */
            if (key === '') {
                obj[key] = value;
                continue
            }

            /*
             * If we received from the configuration file a number, a boolean or
             * something that is not a string, we can be sure that it was a literal
             * value. No need to perform any variable substitution.
             *
             * The environment variable expansion syntax "${ENV_VAR}" is just a string
             * of specific form, after all.
             */

            if(key === 'undefined' || value === undefined) {
                delete obj[key]
                continue
            }

            if ((typeof value !== 'string' && typeof value !== 'object') || value === null) {
                obj[key] = value;
                continue
            }

            if (typeof obj[key] === "object") {
                replaceEnvs(obj[key]);
                continue
            }


            /*
             * Let's check if the string value looks like a variable expansion (e.g.:
             * "${ENV_VAR}" or "${ENV_VAR:default_value}")
             */
            // MUXATOR 2019-03-21: we could use named capture groups here once we migrate to nodejs v10
            const match = value.match(/^\$\{([^:]*)(:((.|\n)*))?\}$/);

            if (match == null) {
                // no match: use the value literally, without any substitution
                obj[key] = value;
                continue
            }

            /*
             * We found the name of an environment variable. Let's read its actual value
             * and its default value, if given
             */
            const envVarName = match[1];
            const envVarValue = process.env[envVarName];
            const defaultValue = match[3];

            if ((envVarValue === undefined) && (defaultValue === undefined)) {
                logger.warn(`Environment variable "${envVarName}" does not contain any value for ` +
                    `configuration key "${key}", and no default was given. Using null. ` +
                    'THIS BEHAVIOR MAY CHANGE IN A FUTURE VERSION OF ETHERPAD; you should ' +
                    'explicitly use "null" as the default if you want to continue to use null.');

                /*
                 * We have to return null, because if we just returned undefined, the
                 * configuration item "key" would be stripped from the returned object.
                 */
                obj[key] = null;
                continue
            }

            if ((envVarValue === undefined) && (defaultValue !== undefined)) {
                logger.debug(`Environment variable "${envVarName}" not found for ` +
                    `configuration key "${key}". Falling back to default value.`);

                obj[key] = coerceValue(defaultValue);
                continue
            }

            // envVarName contained some value.

            /*
             * For numeric and boolean strings let's convert it to proper types before
             * returning it, in order to maintain backward compatibility.
             */
            logger.debug(
                `Configuration key "${key}" will be read from environment variable "${envVarName}"`);

            obj[key] = coerceValue(envVarValue!);
        }
        return obj
    }

    replaceEnvs(obj);

    return applyEnvVariableOverrides(obj);
};

const isSettingsObject = (value: any) =>
    value != null && typeof value === 'object' && !Array.isArray(value);

// Keys that could reach Object.prototype are never valid settings keys.
const UNSAFE_KEYS = ['__proto__', 'constructor', 'prototype'];

/**
 * Copies `overrides` onto `target`. Nested objects are merged, so an override
 * only replaces its own value and not the settings next to it.
 */
const mergeOverrides = (
    target: MapArrayType<any>, overrides: MapArrayType<any>): MapArrayType<any> => {
    for (const [key, value] of Object.entries(overrides)) {
        if (UNSAFE_KEYS.includes(key)) continue;
        if (isSettingsObject(value) && Object.hasOwn(target, key) && isSettingsObject(target[key])) {
            mergeOverrides(target[key], value);
        } else {
            target[key] = value;
        }
    }
    return target;
};

/**
 * Applies the `EP__<path>` environment variable overrides onto `obj`.
 *
 * A variable whose name contains a double underscore becomes a nested
 * configuration object: `EP__ep_webrtc__enabled=true` sets
 * `settings.ep_webrtc.enabled`, and `EP__soffice=/usr/bin/soffice` sets
 * `settings.soffice`. This is how plugins receive their configuration from the
 * environment, but the mechanism is not limited to `ep_*` blocks.
 *
 * It used to live inline in lookupEnvironmentVariables(), which meant the
 * overrides were silently dropped whenever no settings file existed on disk:
 * parseSettings() returns null before performing any substitution at all. That
 * is the normal state of a bare checkout and of CI, so the loop now lives here
 * and reloadSettings() calls it independently of the files.
 */
const applyEnvVariableOverrides = (obj: MapArrayType<any>): MapArrayType<any> => {
    let treeEntries = new Map<string, string | undefined>
    const root = new SettingsNode("EP")

    for (let [env, envVal] of Object.entries(process.env)) {
        if (!env.startsWith("EP")) continue
        treeEntries.set(env, envVal)
    }
    treeEntries.forEach((value, key) => {
        root.addChild(key.split("__"), value!)
    })

    return mergeOverrides(obj, root.collectFromLeafsUpwards());
};



export const reloadSettings = () => {
    // storeSettings() only writes keys that are present in the files, so an
    // override that was removed from both of them would otherwise survive an
    // in-process restart while a fresh start would use the built-in default.
    // Reset authenticationMethod first so the two agree.
    settings.authenticationMethod = DEFAULT_AUTHENTICATION_METHOD;
    // Same for securityContact: a removed contact must stop being served at
    // /.well-known/security.txt right away, not only on the next full start.
    settings.securityContact = DEFAULT_SECURITY_CONTACT;
    // Same for users: storeSettings() merges objects into the current value, so an
    // account removed from the files would otherwise survive the in-process
    // restart (and keep logging in) until the next full start.
    settings.users = {};

    const settingsParsed = parseSettings(settings?.settingsFilename, true);
    const credentials = parseSettings(settings.credentialsFilename, false);
    if (settingsParsed == null) {
        // No settings.json on disk (bare checkout, CI): parseSettings() returned
        // null without performing any environment variable substitution, so apply
        // the EP__* overrides here too. Inert unless such variables are set, and
        // applied first so that a settings file always wins.
        storeSettings(applyEnvVariableOverrides({}));
    }
    storeSettings(settingsParsed);
    storeSettings(credentials);

    // Emit a clear migration warning when the deprecated abiword setting is detected.
    if (settingsParsed && (settingsParsed as any).abiword != null) {
        logger.warn(
            'The "abiword" setting is no longer supported and has been ignored. ' +
            'Abiword import/export support has been removed. ' +
            'Please install LibreOffice and set "soffice" to its executable path instead.'
        );
    }

    // Deprecation shim: if the operator set the legacy boolean `disableIPlogging`
    // without also setting the new tri-state `ipLogging`, map the boolean over
    // once and emit a WARN. An explicitly-set `ipLogging` always wins.
    if (settingsParsed != null && 'disableIPlogging' in (settingsParsed as any) &&
        !('ipLogging' in (settingsParsed as any))) {
      logger.warn(
          '`disableIPlogging` is deprecated; use `ipLogging: "anonymous"` ' +
          '(or "truncated" / "full") instead.');
      settings.ipLogging = (settingsParsed as any).disableIPlogging ? 'anonymous' : 'full';
    }

    // Validate `ipLogging`. anonymizeIp() would otherwise silently treat an
    // unknown value as "truncated" and ship partially-redacted IPs.
    const validIpLogging = ['full', 'truncated', 'anonymous'];
    if (!validIpLogging.includes(settings.ipLogging as any)) {
      logger.warn(
          `ipLogging="${settings.ipLogging}" is not one of ` +
          `${validIpLogging.join(', ')}; falling back to "anonymous".`);
      settings.ipLogging = 'anonymous';
    }

    // Validate `socketIo.crossOriginPadSockets`. A typo must not quietly pick
    // a weaker policy than intended, so an unknown value falls back to the
    // strictest one.
    const validCrossOriginPadSockets = ['anonymous', 'reject', 'allow'];
    if (settings.socketIo != null && settings.socketIo.crossOriginPadSockets != null &&
        !validCrossOriginPadSockets.includes(settings.socketIo.crossOriginPadSockets as any)) {
      logger.error(
          `socketIo.crossOriginPadSockets="${settings.socketIo.crossOriginPadSockets}" is ` +
          `not one of ${validCrossOriginPadSockets.join(', ')}; falling back to "reject".`);
      settings.socketIo.crossOriginPadSockets = 'reject';
    }

    // Validate `securityContact`. Invalid entries are skipped by the
    // security.txt route, so warn once here (at settings load) rather than on
    // every request — otherwise a typo would be invisible to the operator.
    // Each rejected value is named with the reason, so an operator who did set
    // a contact can tell why security.txt still answers 404 (#8767).
    const securityContact: unknown = settings.securityContact;
    const securityContactEntries = securityContact == null ? []
        : (Array.isArray(securityContact) ? securityContact : [securityContact]);
    for (const entry of securityContactEntries) {
      const reason = securityContactRejectionReason(entry);
      // Empty means "not set" (e.g. SECURITY_CONTACT= in Docker): no warning.
      if (reason == null || reason === 'empty') continue;
      logger.warn(
          `Ignoring invalid securityContact entry ${JSON.stringify(entry)}: ` +
          `${SECURITY_CONTACT_REJECTION_TEXT[reason]}. Each entry must be an email address ` +
          'or a mailto:, https:// or tel: URI; /.well-known/security.txt does not list it.');
    }

    // Validate `privacyBanner.dismissal`. The client treats every value other
    // than the exact strings 'dismissible' and 'sticky' as "no special
    // handling", which silently degrades a misconfigured 'sticky' to a
    // dismissible-shaped notice (and vice versa). Coerce to the safer default
    // and warn so the operator sees the typo.
    const validDismissal = ['dismissible', 'sticky'];
    if (settings.privacyBanner != null
        && !validDismissal.includes(settings.privacyBanner.dismissal as any)) {
      logger.warn(
          `privacyBanner.dismissal="${settings.privacyBanner.dismissal}" is ` +
          `not one of ${validDismissal.join(', ')}; falling back to ` +
          `"dismissible".`);
      settings.privacyBanner.dismissal = 'dismissible';
    }

    // Settings.json files generated before December 2021 used `false` as the
    // default for these string options. The client treats the boolean `false`
    // as a sentinel meaning "no enforced value", but the dispatch in
    // pad.ts:getParams() coerces the boolean to the string "false" before
    // applying it, which then propagates as the user's name and color and
    // triggers `malformed color: false` on the server (#7686). Normalize
    // legacy booleans to null at the boundary so downstream code sees the
    // expected sentinel. Guard against a malformed padOptions (null, array,
    // primitive) — storeSettings() will overwrite it raw if settings.json
    // declares it as anything other than a plain object.
    if (settings.padOptions != null
        && typeof settings.padOptions === 'object'
        && !Array.isArray(settings.padOptions)) {
      for (const key of ['userName', 'userColor'] as const) {
        if ((settings.padOptions as any)[key] === false) {
          logger.warn(
              `padOptions.${key}=false is a legacy default (pre-2021) and is ` +
              `now treated as null. Update settings.json to use null instead ` +
              `to silence this warning.`);
          (settings.padOptions as any)[key] = null;
        }
      }
    }

    // Init logging config
    settings.logconfig = defaultLogConfig(
      settings.loglevel ? settings.loglevel : defaultLogLevel,
      settings.logLayoutType ? settings.logLayoutType : defaultLogLayoutType
    );
    logger.warn("loglevel: " + settings.loglevel);
    logger.warn("logLayoutType: " + settings.logLayoutType);
    initLogging(settings.logconfig);

    if (settings.loadTest) {
      logger.warn(
        'settings.loadTest is true: SecurityManager.checkAccess() will bypass ' +
        'authentication and authorization for both HTTP and socket.io requests. ' +
        'Do NOT enable this in production.');
    }

    if (!settings.skinName) {
        logger.warn('No "skinName" parameter found. Please check out settings.json.template and ' +
            'update your settings.json. Falling back to the default "colibris".');
      settings.skinName = 'colibris';
    }

    if (!settings.socketTransportProtocols.includes("websocket") || !settings.socketTransportProtocols.includes("polling")) {
        logger.warn("Invalid socketTransportProtocols setting. Please check out settings.json.template and update your settings.json. Falling back to the default ['websocket', 'polling'].");
      settings.socketTransportProtocols = ['websocket', 'polling'];
    }

    // checks if skinName has an acceptable value, otherwise falls back to "colibris"
    if (settings.skinName) {
        const skinBasePath = path.join(settings.root, 'src', 'static', 'skins');
        const countPieces = settings.skinName.split(path.sep).length;

        if (countPieces !== 1) {
            logger.error(`skinName must be the name of a directory under "${skinBasePath}". This is ` +
                `not valid: "${settings.skinName}". Falling back to the default "colibris".`);

          settings.skinName = 'colibris';
        }

        // informative variable, just for the log messages
        let skinPath = path.join(skinBasePath, settings.skinName);

        // what if someone sets skinName == ".." or "."? We catch him!
        if (!absolutePaths.isSubdir(skinBasePath, skinPath)) {
            logger.error(`Skin path ${skinPath} must be a subdirectory of ${skinBasePath}. ` +
                'Falling back to the default "colibris".');

          settings.skinName = 'colibris';
            skinPath = path.join(skinBasePath, settings.skinName);
        }

        if (!fs.existsSync(skinPath)) {
            logger.error(`Skin path ${skinPath} does not exist. Falling back to the default "colibris".`);
          settings.skinName = 'colibris';
            skinPath = path.join(skinBasePath, settings.skinName);
        }

        logger.info(`Using skin "${settings.skinName}" in dir: ${skinPath}`);
    }

    if (settings.soffice) {
        fs.exists(settings.soffice, (exists: boolean) => {
            if (!exists) {
                const sofficeError =
                    'soffice (libreoffice) does not exist at this path, check your settings file.';

                if (!settings.suppressErrorsInPadText) {
                  settings.defaultPadText += `\nError: ${sofficeError}${suppressDisableMsg}`;
                }
                logger.error(`${sofficeError} File location: ${settings.soffice}`);
              settings.soffice = null;
            }
        });
    }

    const sessionkeyFilename = absolutePaths.makeAbsolute(argv.sessionkey || './SESSIONKEY.txt');
    if (!settings.sessionKey) {
        try {
          settings.sessionKey = fs.readFileSync(sessionkeyFilename, 'utf8');
            logger.info(`Session key loaded from: ${sessionkeyFilename}`);
        } catch (err) { /* ignored */
        }
        const keyRotationEnabled = settings.cookie.keyRotationInterval && settings.cookie.sessionLifetime;
        if (!settings.sessionKey && !keyRotationEnabled) {
            logger.info(
                `Session key file "${sessionkeyFilename}" not found. Creating with random contents.`);
          settings.sessionKey = randomString(32);
            fs.writeFileSync(sessionkeyFilename, settings.sessionKey, 'utf8');
        }
    } else {
        logger.warn('Declaring the sessionKey in the settings.json is deprecated. ' +
            'This value is auto-generated now. Please remove the setting from the file. -- ' +
            'If you are seeing this error after restarting using the Admin User ' +
            'Interface then you can ignore this message.');
    }
    if (settings.sessionKey) {
        logger.warn(`The sessionKey setting and ${sessionkeyFilename} file are deprecated; ` +
            'use automatic key rotation instead (see the cookie.keyRotationInterval setting).');
    }

    // Validate cookie prefix to prevent header injection via cookie names
    if (settings.cookie.prefix && !/^[a-zA-Z0-9_-]*$/.test(settings.cookie.prefix)) {
      logger.error(`cookie.prefix "${settings.cookie.prefix}" contains invalid characters. ` +
          'Only alphanumeric characters, hyphens, and underscores are allowed. Using empty prefix.');
      settings.cookie.prefix = '';
    }

    // Warn when an account still uses a placeholder/example password from the
    // shipped config; these should be changed before the instance is exposed.
    // Logged loudly (error level in production) rather than throwing, so test
    // fixtures and existing setups that use placeholder credentials still run.
    {
      const weakPasswords = new Set(['changeme1', 'changeme', 'admin', 'password', '']);
      const users = (settings.users || {}) as Record<string, {password?: string, is_admin?: boolean}>;
      const offenders = Object.keys(users).filter((name) =>
        users[name] && typeof users[name].password === 'string' &&
        weakPasswords.has(users[name].password as string));
      if (offenders.length) {
        const msg = `Account(s) using a default/placeholder password: ${offenders.join(', ')}. ` +
            'Set a strong password (or use the ep_hash_auth plugin) before exposing this instance.';
        if (process.env.NODE_ENV === 'production') logger.error(msg);
        else logger.warn(msg);
      }

      // Same check for OIDC client secrets when SSO is configured: the shipped
      // templates fall back to placeholder values if ADMIN_SECRET / USER_SECRET
      // are not provided.
      const sso = (settings as any).sso;
      const ssoClients: Array<{client_id?: string, client_secret?: string}> =
        (sso && Array.isArray(sso.clients)) ? sso.clients : [];
      const weakSecrets = new Set(['admin', 'user', 'secret', 'changeme', 'client_credentials',
        '<long random secret>', '']);
      const secretOffenders = ssoClients
        .filter((c) => c && typeof c.client_secret === 'string' && weakSecrets.has(c.client_secret))
        .map((c) => c.client_id || '(unnamed client)');
      if (secretOffenders.length) {
        const msg = `SSO client(s) using a default/placeholder client_secret: ${secretOffenders.join(', ')}. ` +
            'Set a strong secret (e.g. via the ADMIN_SECRET / USER_SECRET env vars) before enabling SSO in production.';
        if (process.env.NODE_ENV === 'production') logger.error(msg);
        else logger.warn(msg);
      }
    }

    if (settings.dbType === 'dirty') {
        const dirtyWarning = 'DirtyDB is used. This is not recommended for production.';
        if (!settings.suppressErrorsInPadText) {
          settings.defaultPadText += `\nWarning: ${dirtyWarning}${suppressDisableMsg}`;
        }

      settings.dbSettings.filename = absolutePaths.makeAbsolute(settings.dbSettings.filename);
        logger.warn(`${dirtyWarning} File location: ${settings.dbSettings.filename}`);
    }

    if (settings.dbType === 'rustydb' || settings.dbType === "sqlite") {
      settings.dbSettings.filename = absolutePaths.makeAbsolute(settings.dbSettings.filename);
      logger.warn(`File location: ${settings.dbSettings.filename}`);
    }


    if (settings.ip === '') {
        // using Unix socket for connectivity
        logger.warn('The settings file contains an empty string ("") for the "ip" parameter. The ' +
            '"port" parameter will be interpreted as the path to a Unix socket to bind at.');
    }

    /*
     * Etherpad appends this token as a ?v= query parameter on static assets
     * and as the content seed for the padbootstrap-<hash>.min.js bundles, so
     * clients invalidate their cache when a release goes out.
     *
     * Historically this was `randomString(4)`, regenerated on every boot. That
     * broke horizontally-scaled deployments (multi-pod behind an ingress):
     * every pod hashed the bootstrap bundle with its own seed, so an HTML
     * response from pod A referenced `padbootstrap-ABCD.min.js` while pod B
     * only served `padbootstrap-WXYZ.min.js`, producing 404s on any cross-pod
     * request (issue #7213).
     *
     * Derive the token deterministically from the Etherpad version and
     * whatever git SHA is available. Pods that ship the same artifact now
     * produce the same hash, and the token still rotates per release so
     * caches invalidate correctly.
     *
     * Precedence: ETHERPAD_VERSION_STRING env var (explicit integrator
     * override) > sha256(version + "|" + gitVersion) > package.json version.
     *
     * For the original cache-busting rationale, see PR #3958.
     */
    const explicit = process.env.ETHERPAD_VERSION_STRING;
    if (explicit) {
        settings.randomVersionString = explicit;
    } else {
        const pkgVersion = require('../../package.json').version as string;
        settings.randomVersionString = createHash('sha256')
            .update(`${pkgVersion}|${settings.gitVersion || ''}`)
            .digest('hex')
            .slice(0, 8);
    }
    logger.info(`String used for versioning assets: ${settings.randomVersionString}`);

    // Expose any newly-seen top-level keys (plugin `ep_*` blocks, …) on
    // module.exports so `require('ep_etherpad-lite/node/utils/Settings')`
    // sees them. See syncCjsExports() above.
    syncCjsExports();
};

export const exportedForTestingOnly = {
    parseSettings,
    mergeOverrides,
};

// initially load settings
reloadSettings();
