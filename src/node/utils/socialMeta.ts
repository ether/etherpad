'use strict';

import type {Request} from 'express';
import {sanitizeHost, sanitizePublicURL} from './sanitizeOrigin';

/**
 * Builds the Open Graph + Twitter Card <meta> tag block for the pad page,
 * timeslider and homepage. Output values are HTML-escaped — pad names are
 * user-controlled, so this is the security boundary that prevents reflected
 * XSS via crafted pad IDs.
 *
 * The description text is sourced from Etherpad's i18n catalog under the key
 * `pad.social.description`. Operators have two ways to override it:
 *   - `settings.socialMeta.description` — flat string used regardless of
 *     negotiated language. Useful because most link-preview crawlers don't
 *     send Accept-Language and would otherwise always hit the English fallback.
 *   - `customLocaleStrings` — per-language override that participates in
 *     normal Accept-Language negotiation.
 * The flat setting wins over the i18n catalog when set.
 */

const SOCIAL_DESCRIPTION_KEY = 'pad.social.description';

const ESCAPE_MAP: {[ch: string]: string} = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
};

const escapeHtml = (s: string): string => s.replace(/[&<>"']/g, (c) => ESCAPE_MAP[c]);

const resolveDescription = (
  locales: {[lang: string]: {[key: string]: string}} | undefined,
  renderLang: string,
): string => {
  if (!locales) return '';
  // Exact match.
  if (locales[renderLang] && locales[renderLang][SOCIAL_DESCRIPTION_KEY]) {
    return locales[renderLang][SOCIAL_DESCRIPTION_KEY];
  }
  // Primary subtag fallback (e.g. de-AT → de).
  const primary = renderLang.split('-')[0];
  if (locales[primary] && locales[primary][SOCIAL_DESCRIPTION_KEY]) {
    return locales[primary][SOCIAL_DESCRIPTION_KEY];
  }
  // English fallback.
  if (locales.en && locales.en[SOCIAL_DESCRIPTION_KEY]) {
    return locales.en[SOCIAL_DESCRIPTION_KEY];
  }
  return '';
};

const toOgLocale = (renderLang: string): string => {
  // Open Graph wants `xx_XX`. We already negotiate render language from
  // request headers; if it has a region we keep it (lowercased primary,
  // uppercased region), otherwise we just emit the primary subtag. The
  // region is not always the second subtag: in BCP 47 a script subtag
  // (4 letters, e.g. Hans in zh-hans) or a variant subtag (5-8 characters,
  // or a digit plus 3, e.g. tarask in be-tarask) can sit where a naive
  // split would look for the territory, and neither is a valid Open Graph
  // locale. A region subtag is 2 letters or 3 digits; scanning stops at
  // the first extension/private-use singleton (1 character).
  const parts = renderLang.split('-');
  const primary = parts[0].toLowerCase();
  for (const part of parts.slice(1)) {
    // Etherpad's shipped sr-ec / sr-el locales use ec/el for the Ekavian
    // Cyrillic / Latin variants, not territories (EC is Ecuador and EL is
    // unassigned), so they must not become the region either.
    if (primary === 'sr' && /^(ec|el)$/i.test(part)) continue;
    if (/^[a-z]{2}$/i.test(part) || /^[0-9]{3}$/.test(part)) {
      return `${primary}_${part.toUpperCase()}`;
    }
    if (part.length === 1) break;
  }
  return primary;
};

export type SocialMetaOpts = {
  url: string,
  siteName: string,
  title: string,
  description: string,
  imageUrl: string,
  imageAlt: string,
  renderLang: string,
};

export const buildSocialMetaHtml = (opts: SocialMetaOpts): string => {
  const tag = (prop: string, value: string, attr: 'property' | 'name' = 'property') =>
    `  <meta ${attr}="${prop}" content="${escapeHtml(value)}">`;

  return [
    tag('og:type', 'website'),
    tag('og:site_name', opts.siteName),
    tag('og:title', opts.title),
    tag('og:description', opts.description),
    tag('og:url', opts.url),
    tag('og:image', opts.imageUrl),
    tag('og:image:alt', opts.imageAlt),
    tag('og:locale', toOgLocale(opts.renderLang)),
    tag('twitter:card', 'summary', 'name'),
    tag('twitter:title', opts.title, 'name'),
    tag('twitter:description', opts.description, 'name'),
    tag('twitter:image', opts.imageUrl, 'name'),
    tag('twitter:image:alt', opts.imageAlt, 'name'),
  ].join('\n');
};

// Only the keys are read; values are intentionally unconstrained because the
// i18n module hands us a record whose value shape varies by language.
type AvailableLangs = {[lang: string]: unknown};

// Narrow shape of the global Settings module that this file actually touches.
// Defined locally to avoid coupling socialMeta to the full Settings surface.
type SocialMetaSettings = {
  title?: string,
  favicon?: string | null,
  publicURL?: string | null,
  socialMeta?: {
    // Wider than the operator-facing type: env-var-driven settings get
    // pre-coerced by Settings.coerceValue(), so we may receive number/boolean
    // even though "the value an operator types" is a string. Stringified at
    // resolve time.
    description?: string | number | boolean | null,
  },
};

const negotiateRenderLang = (req: Request, availableLangs: AvailableLangs): string => {
  if (req && typeof req.acceptsLanguages === 'function') {
    const negotiated = req.acceptsLanguages(Object.keys(availableLangs));
    if (negotiated) return negotiated;
  }
  return 'en';
};

// Builds an absolute URL. Prefers settings.publicURL when configured (operator-
// trusted); otherwise falls back to the request's protocol+Host with strict
// host validation so a crafted Host header can't appear in og:url / og:image.
// proxyPath is prepended to pathname in the fallback path — it recovers the
// public URL prefix that the reverse proxy stripped before forwarding the
// request. Ignored when publicURL is set (publicURL encodes the canonical
// origin and any path component the operator wants).
const buildAbsoluteUrl = (
  req: Request, pathname: string, publicURL: string | null | undefined,
  proxyPath: string,
): string => {
  const trusted = sanitizePublicURL(publicURL);
  if (trusted) return `${trusted}${pathname}`;
  const proto = req.protocol === 'https' ? 'https' : 'http';
  const host = sanitizeHost(req.get && req.get('host')) || 'localhost';
  return `${proto}://${host}${proxyPath}${pathname}`;
};

const resolveImageUrl = (
  req: Request, faviconSetting: string | null | undefined, publicURL: string | null | undefined,
  proxyPath: string,
): string => {
  if (faviconSetting && /^https?:\/\//i.test(faviconSetting)) return faviconSetting;
  return buildAbsoluteUrl(req, '/favicon.ico', publicURL, proxyPath);
};

export type RenderOpts = {
  req: Request,
  settings: SocialMetaSettings,
  availableLangs: AvailableLangs,
  locales: {[lang: string]: {[key: string]: string}},
  kind: 'pad' | 'timeslider' | 'home',
  padName?: string,
  // URL-path prefix Etherpad is being served under (`''` when running at root).
  // When set, used as a path prefix for from-request fallback URLs. Ignored
  // when settings.publicURL is configured (publicURL encodes the canonical
  // origin and any path component the operator wants).
  proxyPath?: string,
};

// Operator override wins when set. Settings.ts coerces env-var strings to
// their typed form (e.g. SOCIAL_META_DESCRIPTION="123" arrives as the number
// 123 and ="true" as the boolean true), so we accept string | number | boolean
// and stringify before comparing. Empty / whitespace-only values are treated
// as unset — an accidental "" in settings would otherwise silently blank out
// og:description and break previews entirely.
const resolveDescriptionWithOverride = (
  override: string | number | boolean | null | undefined,
  locales: {[lang: string]: {[key: string]: string}} | undefined,
  renderLang: string,
): string => {
  if (override !== null && override !== undefined) {
    const s = String(override);
    if (s.trim() !== '') return s;
  }
  return resolveDescription(locales, renderLang);
};

export const renderSocialMeta = (o: RenderOpts): string => {
  const renderLang = negotiateRenderLang(o.req, o.availableLangs);
  const siteName = o.settings.title || 'Etherpad';
  const description = resolveDescriptionWithOverride(
      o.settings.socialMeta && o.settings.socialMeta.description,
      o.locales, renderLang);
  const proxyPath = o.proxyPath || '';
  const imageUrl = resolveImageUrl(o.req, o.settings.favicon, o.settings.publicURL, proxyPath);
  const imageAlt = `${siteName} logo`;

  let title = siteName;
  let pathname = (o.req && o.req.originalUrl) || '/';
  if (o.padName) {
    // Express has already URL-decoded :pad route params; do not decode again.
    if (o.kind === 'pad') title = `${o.padName} | ${siteName}`;
    else if (o.kind === 'timeslider') title = `${o.padName} (history) | ${siteName}`;
  }
  const qIdx = pathname.indexOf('?');
  if (qIdx >= 0) pathname = pathname.slice(0, qIdx);

  return buildSocialMetaHtml({
    url: buildAbsoluteUrl(o.req, pathname, o.settings.publicURL, proxyPath),
    siteName,
    title,
    description,
    imageUrl,
    imageAlt,
    renderLang,
  });
};
