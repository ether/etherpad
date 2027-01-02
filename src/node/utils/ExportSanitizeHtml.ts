'use strict';

import {Parser} from 'htmlparser2';
import {decodeHTMLAttribute} from 'entities';

// Pull `<body>...</body>` out of a full HTML document. Etherpad's
// `getPadHTMLDocument()` returns a complete page — `<head>` with a `<style>`
// block, doctype, etc. The legacy LibreOffice path renders that fine, but
// the in-process converters (html-to-docx, our pdfkit walker) treat
// non-body content as renderable, leaking CSS into the output and giving
// blank-line issues from the leading whitespace inside `<body>`. This helper
// extracts the body content and trims surrounding whitespace; if the input
// has no `<body>`, it's returned unchanged so plugin-shaped fragments still
// flow through.
const BODY_RE = /<body[^>]*>([\s\S]*?)<\/body>/i;
export const extractBody = (html: string): string => {
  const m = BODY_RE.exec(html);
  if (!m) return html;
  return m[1].replace(/^[\s ]+/, '').replace(/[\s ]+$/, '');
};

// Drop `<br>` immediately following a closing block tag. Etherpad's
// HTML export writes one `<p>...</p>` per pad line (or `<h1>...</h1>`,
// `<code>...</code>` for the styled ones from ep_align/ep_headings2),
// then appends a `<br>` between lines. The `<br>` is redundant — the
// closing block tag already ends the line — and on import the server
// content collector counts BOTH as line breaks, so every blank line
// between two paragraphs gets duplicated. A list gets no `<br>` of its own,
// so one after `</ul>` or `</ol>` is a blank line and has to stay.
const REDUNDANT_BR_RE =
  /(<\/(?:p|h[1-6]|div|pre|blockquote|code|li|table|tr|td|th)>)\s*<br\s*\/?>/gi;
export const collapseRedundantBrAfterBlocks = (html: string): string =>
    html.replace(REDUNDANT_BR_RE, '$1');

// Insert a `<br>` between adjacent heading-style blocks so etherpad's
// server-side content collector breaks them into separate pad lines.
//
// Background: contentcollector's default `_blockElems` set is just
// `{div, p, pre, li}`. ep_headings2 registers the CLIENT-side
// `aceRegisterBlockElements` for `h1..h4` and `code`, but not the
// SERVER-side `ccRegisterBlockElements`, so on import contentcollector
// treats those tags as inline and merges adjacent ones into a single
// line. This helper fires on the IMPORT path (after mammoth produces
// HTML) to forcibly separate them.
const ADJACENT_HEADING_BLOCKS_RE =
  /(<\/(?:h[1-6]|code)>)(\s*<(?:h[1-6]|code|p|pre|div|blockquote|ul|ol)\b)/gi;
export const separateAdjacentHeadingBlocks = (html: string): string =>
    html.replace(ADJACENT_HEADING_BLOCKS_RE, '$1<br>$2');

// Convert code/pre/tt/kbd/samp wrappers to plain styled spans (and a
// wrapping <p> when block-styled) so html-to-docx renders them with
// `<w:rFonts w:ascii="Courier New" .../>`. The bare `<code>` tag
// isn't translated to a font change by html-to-docx, AND it has a
// nasty bug where any `<a href>` nested inside `<code>` (or inside a
// styled `<span>`) is silently dropped from the output. Workaround:
// drop the code/pre tag entirely, wrap non-anchor text in monospace
// spans, leave anchors as-is. For block-level usage (e.g.
// ep_headings2's `<code style='text-align:right'>` per-line wrapper)
// we emit a wrapping `<p>` and forward any text-align style.
//
// Run BEFORE `wrapLooseLines` so the resulting `<p>` lands at the
// loose-line boundary instead of getting double-wrapped.
const MONO_TAGS_RE = /<(code|tt|kbd|samp|pre)\b([^>]*)>([\s\S]*?)<\/\1>/gi;
const ANCHOR_RE = /<a\b[^>]*>[\s\S]*?<\/a>/gi;
// Anchored on a word boundary that is the start of the attribute list or
// whitespace, so `data-style=` and other longer names do not match.
const STYLE_ATTR_RE = /(?:^|\s)style\s*=\s*(['"])([^'"]*)\1/i;
const COURIER_OPEN = '<span style="font-family:\'Courier New\', monospace">';
const COURIER_CLOSE = '</span>';

const wrapNonAnchorSegments = (content: string): string => {
  let out = '';
  let lastIndex = 0;
  let m: RegExpExecArray | null;
  ANCHOR_RE.lastIndex = 0;
  while ((m = ANCHOR_RE.exec(content)) !== null) {
    const before = content.slice(lastIndex, m.index);
    if (before) out += `${COURIER_OPEN}${before}${COURIER_CLOSE}`;
    out += m[0];
    lastIndex = m.index + m[0].length;
  }
  if (lastIndex < content.length) {
    const after = content.slice(lastIndex);
    if (after) out += `${COURIER_OPEN}${after}${COURIER_CLOSE}`;
  }
  return out || `${COURIER_OPEN}${content}${COURIER_CLOSE}`;
};

export const applyMonospaceToCode = (html: string): string =>
    html.replace(MONO_TAGS_RE, (_, tag, attrs, content) => {
      const styled = wrapNonAnchorSegments(content);
      // Block-level treatment for <pre> (always) and <code>/<tt>/etc.
      // when the wrapper carries an inline style (ep_headings2 +
      // ep_align emit `<code style='text-align:right'>` for each pad
      // line). Forward the style to a wrapping `<p>`.
      const styleMatch = STYLE_ATTR_RE.exec(attrs);
      if (tag.toLowerCase() === 'pre' || styleMatch) {
        const styleAttr = styleMatch ? ` style="${styleMatch[2]}"` : '';
        return `<p${styleAttr}>${styled}</p>`;
      }
      return styled;
    });

// html-to-docx reads the first number of a list from `data-start` and ignores
// `start`, so a list that continues after a bullet would begin at 1 again.
// Run after sanitizeExportHtml, which writes every attribute as name="value".
const OL_START_RE = /(<ol\b[^>]*\s)start="(\d+)"/gi;
// A pad can hold any number here, but Word may refuse a file with a larger one.
const MAX_LIST_START = 32767;
export const keepListStart = (html: string): string =>
    html.replace(OL_START_RE, (ol, before, start) =>
      Number(start) > MAX_LIST_START ? ol : `${before}data-start="${start}"`);

// Drop block elements whose only content is whitespace. Etherpad plugins
// like ep_headings2 emit a heading-styled blank-line block (e.g.
// `<h1 style='text-align:right'></h1>`) after every styled line, which
// turns into an extra empty `<w:p>` in DOCX and an extra blank line in
// PDF. Iterates because removing one empty wrapper can expose another.
//
// Note: `<p></p>` is intentionally NOT in this list — `wrapLooseLines`
// uses empty `<p>` markers to encode blank-line gaps for round-trip
// fidelity through html-to-docx.
const EMPTY_BLOCK_RE = /<(h[1-6]|code|pre|div|blockquote)\b[^>]*>\s*<\/\1>/gi;
export const dropEmptyBlocks = (html: string): string => {
  let prev: string;
  let cur = html;
  do {
    prev = cur;
    cur = cur.replace(EMPTY_BLOCK_RE, '');
  } while (cur !== prev);
  return cur;
};

// Wrap loose text + inline content in `<p>` blocks so html-to-docx renders
// `<br>` as a soft line break (`<w:br/>`) instead of a paragraph break
// (`<w:p>`). Etherpad's HTML export uses bare `<br>` for every line and
// `<br><br>` for blank lines, so without this DOCX exports get one Word
// paragraph per line and two empty paragraphs for every blank line.
//
// Strategy: capture `<br>` separators of length >= 2 (paragraph separators)
// AND remember how many `<br>`s each separator contains, so blank-line
// gaps survive the round-trip. For N consecutive `<br>`s, emit one
// closing-then-opening paragraph break PLUS (N - 2) empty `<p></p>`
// markers (each empty paragraph = one blank pad line).
//
// Blocks (lists, headings...) go outside of the `<p>`: html-to-docx puts all the
// text of a `<p>` in one Word paragraph, also the items of a list.
const BLOCK_TAG_RE =
  /<(\/?)(p|h[1-6]|ul|ol|table|blockquote|pre|div)(?:\s(?:"[^"]*"|'[^']*'|[^'">])*)?>/gi;
const LEADING_BR_RE = /^\s*(?:<br\s*\/?>\s*)+/i;
const TRAILING_BR_RE = /(?:<br\s*\/?>\s*)+$/i;
const BR_COUNT_RE = /<br/gi;
const blankLines = (n: number): string => '<p></p>'.repeat(Math.max(0, n));
const countBrs = (html: string): number => (html.match(BR_COUNT_RE) || []).length;

const wrapLooseText = (html: string): string => {
  // split() with a capturing group keeps the separators in the result, so
  // parts[i] alternates between content (even i) and br-run separator
  // (odd i).
  const parts = html.split(/(<br\s*\/?>(?:\s*<br\s*\/?>)+)/gi);
  const out: string[] = [];
  for (let i = 0; i < parts.length; i++) {
    if (i % 2 === 0) {
      const c = parts[i].replace(TRAILING_BR_RE, '').trim();
      if (c) out.push(`<p>${c}</p>`);
    } else {
      // Separator of N >= 2 <br>s. The first <br> is the paragraph
      // boundary; the remaining (N - 1) each represent one blank pad
      // line, emitted as an empty <p></p>.
      out.push(blankLines(countBrs(parts[i]) - 1));
    }
  }
  return out.join('');
};

export const wrapLooseLines = (html: string): string => {
  let out = '';
  let lastBlock = '';
  let pos = 0;  // everything before this is already in `out`
  const addLooseText = (end?: number) => {
    let loose = html.slice(pos, end);
    if (lastBlock || end !== undefined) {
      // At the start of the document or after a block, there is no preceding
      // inline line, so each leading <br> is a blank line. After a block that
      // is not a list, the first <br> is redundant (see REDUNDANT_BR_RE).
      const [brs] = LEADING_BR_RE.exec(loose) || [''];
      out += blankLines(countBrs(brs) - (!lastBlock || /^[uo]l$/i.test(lastBlock) ? 0 : 1));
      loose = loose.slice(brs.length);
    }
    out += wrapLooseText(loose);
  };
  let depth = 0;
  for (const {0: tag, 1: slash, 2: name, index} of html.matchAll(BLOCK_TAG_RE)) {
    if (!slash) {
      if (depth === 0) {
        addLooseText(index);
        pos = index;
      }
      depth++;
    } else if (depth > 0) {
      depth--;
      if (depth > 0) continue;
      const end = index + tag.length;
      out += html.slice(pos, end);
      pos = end;
      lastBlock = name;
    }
  }
  if (depth > 0) return out + html.slice(pos);
  addLooseText();
  return out;
};

// ---------------------------------------------------------------------------
// Export document sanitizer.
//
// Etherpad hands the exported HTML to a converter that runs on the SERVER:
// html-to-docx and our pdfkit walker in-process, or a LibreOffice subprocess.
// Both dereference subresource URLs — soffice fetches them during conversion,
// and html-to-docx fetches http(s) images and decodes inline base64 payloads —
// so a URL that survives into this document becomes a request issued from the
// server's network position rather than the reader's.
//
// Core itself never emits a subresource URL that isn't relative. Plugins do:
// `getLineHTMLForExport`, `exportHTMLAdditionalContent` and `stylesForExport`
// each splice arbitrary markup or CSS into this document, and what they splice
// in is usually pad content — i.e. attacker-influenced on any install running
// such a plugin. Core chooses the converter, so core owns the egress boundary
// no matter who authored the markup.
//
// The rule below is therefore default-deny on the attribute VALUE rather than
// on the attribute NAME. A subresource reference survives only as a `data:`
// payload, whether it is remote, protocol-relative, an absolute local path or a
// bare relative name — all of them resolve from the server's position. Anything
// that canonicalizes to an absolute URL is dropped wherever it appears, so a
// subresource attribute nobody has thought of yet is denied on arrival instead
// of after the next report. The only attributes allowed to carry an absolute
// URL are the navigational ones, which no converter dereferences.

// Characters a URL consumer ignores but a naive prefix test does not. WHATWG
// URL trims leading/trailing C0-and-space and strips tab/newline from anywhere
// in the input, so `" http://x"`, `"ht\ttp://x"` and `"http:/\n/x"` all reach
// the network as the same request. Stripping the whole range everywhere is
// deliberately more aggressive than any real parser: this is a detector, and
// it may over-classify but must never under-classify.
const URL_IGNORED_RE = /[\u0000-\u0020\u007f]/g;

// Undo the encodings a downstream HTML or CSS parser will undo before it sees
// a URL. Attribute values reach here already character-reference-decoded (see
// `decodeAttribs`); this adds the percent-decoding and whitespace stripping
// used by the GENERIC checks below. It is a detector only — nothing decoded is
// ever emitted.
const canonicalizeUrl = (raw: string): string => {
  const decoded = stripControlChars(decodeHTMLAttribute(raw))
      .replace(URL_IGNORED_RE, '');
  let pctDecoded: string;
  try {
    pctDecoded = decodeURIComponent(decoded);
  } catch {
    // Malformed percent-escapes: fall back to the undecoded form rather than
    // yielding an empty string, which would read as "safe".
    pctDecoded = decoded;
  }
  // Strip AGAIN after percent-decoding: `%20`, `%09` and `%0a` decode INTO the
  // ignored range, so stripping only beforehand would hand the scheme test a
  // string that still begins with whitespace and reads as "no scheme".
  return pctDecoded.replace(URL_IGNORED_RE, '');
};

const SCHEME_RE = /^[a-z][a-z0-9+.-]*:/i;

const hasScheme = (v: string): boolean => SCHEME_RE.test(v) || v.startsWith('//');

// True when resolving this value would take the converter off-box. `data:`
// carries its payload inline and dereferences nothing.
const isRemoteUrl = (raw: string): boolean => {
  const v = canonicalizeUrl(raw);
  if (!v) return false;
  if (/^data:/i.test(v)) return false;
  return hasScheme(v);
};

// A relative path that climbs out of the directory the converter resolves
// against. soffice resolves relative URLs against the temp export directory
// and html-to-docx resolves them against the process cwd, so `../../..`
// reaches unrelated files on the server and embeds them into the output.
const escapesBase = (raw: string): boolean =>
    canonicalizeUrl(raw).split(/[/\\]/).includes('..');

const isFetchable = (raw: string): boolean => isRemoteUrl(raw) || escapesBase(raw);

// `isFetchable` above only catches values that leave the box over the network
// or climb out of the converter's working directory. It does NOT catch plain
// local filesystem references: an absolute POSIX path (`/foo/x.png`), a UNC
// share (`\\server\share\x.png`) or a bare relative name (`x.png`) all
// canonicalize to "no scheme, no `..`" and would otherwise pass — yet a
// converter still resolves them from the server's own position. So subresources
// are decided by a separate, stricter rule.

// Undo only what a URL parser undoes BEFORE it looks at the scheme or the
// fragment: tab/CR/LF are removed from anywhere in the input and C0-control +
// space are trimmed off both ends. Percent-escapes and character references
// are deliberately NOT undone here — see below.
const trimUrlWhitespace = (raw: string): string =>
    raw.replace(/[\t\n\r]/g, '')
        .replace(/^[\u0000-\u0020]+/, '')
        .replace(/[\u0000-\u0020]+$/, '');

const hasDotDotSegment = (v: string): boolean => v.split(/[/\\]/).includes('..');

const DATA_IMAGE_RE = /^data:image\/(?:png|jpeg|jpg|gif|webp|bmp);base64,/i;

// The payload of an inline image has to be base64 and nothing else. A comma
// separates two payloads inside one candidate list, so it belongs to the
// alphabet here. Anything else — a stray `%`, a `<`, a quote — is not an image
// payload, and the converters decode such values before they embed them, which
// throws on a malformed escape sequence. The one exception is a percent-encoded
// `=` padding, which decodes to a character already in the alphabet.
const BASE64_PAYLOAD_RE = /^[A-Za-z0-9+/=,]*$/;
const PERCENT_ENCODED_PADDING_RE = /%3[dD]/g;

const isAllowedDataImage = (v: string): boolean => {
  const m = DATA_IMAGE_RE.exec(v);
  if (!m) return false;
  const payload = v.slice(m[0].length).replace(/\s/g, '')
      .replace(PERCENT_ENCODED_PADDING_RE, '=');
  return BASE64_PAYLOAD_RE.test(payload);
};

// Only an inline RASTER-IMAGE payload survives as a subresource: it carries its
// bytes inline and dereferences nothing. The MIME type matters — `data:text/css`
// is a whole stylesheet and `data:image/svg+xml` is markup that can name further
// references of its own (`<image href>`, `url()`), none of which this pass ever
// sees. Everything else — remote, protocol-relative, absolute local path, UNC
// share, drive-relative path, bare relative path — is resolved by the converter
// from the SERVER's position, so it is denied.
//
// The decision is taken on the bytes the consumer resolves. Character
// references have already been decoded by the caller — that IS what an HTML
// parser hands the converter. PERCENT-escapes are deliberately left alone:
// `%23` is not a fragment delimiter and `data%3a` is not a `data:` scheme, they
// are ordinary characters inside a RELATIVE reference, which the converter
// resolves against its own directory (and, with a `..` segment, outside it).
// Percent-decoding here would let exactly that shape through.
const isAllowedSubresource = (raw: string): boolean => {
  const v = trimUrlWhitespace(raw);
  // Empty, and CSS/SVG internal references (`url(#gradient)`), fetch nothing.
  if (!v) return true;
  // A climbing segment is never allowed, whatever the prefix looks like. The
  // decoded view is checked too, so an encoded separator cannot hide one.
  if (hasDotDotSegment(v) || hasDotDotSegment(canonicalizeUrl(raw))) return false;
  if (v.startsWith('#')) return true;
  return isAllowedDataImage(v);
};

// A candidate list descriptor: a width (`1x`, `2.5w`) or a height (`100h`).
const DESCRIPTOR_RE = /^\d+(?:\.\d+)?[wxh]$/i;

// Candidate lists (`srcset`) hold several URLs, so EVERY candidate has to pass:
// a leading `data:` or `#` candidate must not license the ones behind it.
// Splits such a list into its URL candidates (descriptors like `1x` or `640w`
// are checked and then dropped), or returns null when the list is malformed:
// a slot in descriptor position holding something that is not a width/height
// descriptor means the following text was never read as a candidate at all,
// so nothing can be judged about it and the whole attribute has to go.
//
// A comma inside a `data:` payload only continues the URL while it is not
// followed by whitespace (base64 payloads do contain commas); once whitespace
// follows, the candidate ends and the next one starts.
const splitCandidateUrls = (value: string): string[] | null => {
  const urls: string[] = [];
  let urlBuf = '';
  let descBuf = '';
  let inDescriptor = false;
  const flushUrl = (): void => {
    if (urlBuf !== '') {
      urls.push(urlBuf);
      urlBuf = '';
    }
  };
  for (let i = 0; i < value.length; i++) {
    const c = value[i];
    if (c === ',') {
      if (inDescriptor) {
        if (descBuf !== '' && !DESCRIPTOR_RE.test(descBuf)) return null;
        descBuf = '';
        inDescriptor = false;
      } else if (/^data:/i.test(urlBuf) && !/\s/.test(value[i + 1] ?? '')) {
        urlBuf += c;
      } else {
        flushUrl();
      }
      continue;
    }
    if (/\s/.test(c)) {
      if (!inDescriptor && urlBuf !== '') {
        flushUrl();
        inDescriptor = true;
      }
      continue;
    }
    if (inDescriptor) descBuf += c;
    else urlBuf += c;
  }
  flushUrl();
  // Trailing whitespace after the last descriptor leaves an empty slot, which
  // says nothing; anything else there is not a descriptor.
  if (descBuf !== '' && !DESCRIPTOR_RE.test(descBuf)) return null;
  return urls;
};

const CANDIDATE_LIST_ATTRS = new Set(['srcset', 'imagesrcset']);

const hasAllowedSubresourceValue = (key: string, value: string): boolean => {
  if (!CANDIDATE_LIST_ATTRS.has(key)) return isAllowedSubresource(value);
  // No whole-value shortcut here: a list whose first candidate is a `data:`
  // payload also *starts* with `data:`, which is exactly the shape that used to
  // license the candidates behind it.
  if (!trimUrlWhitespace(value)) return true;
  const urls = splitCandidateUrls(value);
  return urls !== null && urls.length > 0 &&
      urls.every((u) => isAllowedSubresource(u));
};

// Generic fallback for attributes that are not known subresource carriers: a
// stray remote or escaping URL in one only costs that attribute.
const hasFetchableToken = (value: string): boolean =>
    value.split(/[\s,]+/).some((t) => t !== '' && isFetchable(t));

// Attributes whose value a converter dereferences as a SUBRESOURCE (as opposed
// to the navigational ones below, which just become a hyperlink in the output).
// These are default-denied on value; anything not listed here still goes
// through the generic checks below.
const SUBRESOURCE_URL_ATTRS = new Set([
  'src', 'srcset', 'imagesrcset', 'lowsrc', 'poster', 'data', 'background',
  'longdesc', 'cite', 'action', 'formaction', 'ping', 'manifest', 'codebase',
  'profile', 'href', 'xlink:href',
]);

// A value that reads as a path or URL reference rather than as ordinary
// attribute text: a scheme (including a Windows drive letter), a
// protocol-relative URL, an absolute POSIX path or a UNC share. Used for
// attributes that are not known subresource carriers, so that e.g.
// `<td width="100">` or `content="width=device-width"` keep working while a
// path smuggled into an attribute nobody enumerated does not.
const PATH_LIKE_RE = /^(?:[a-z][a-z0-9+.-]*:|\/\/|[\\/])/i;

// Attributes the converters treat as navigation rather than as a subresource:
// they become a hyperlink in the .docx/.odt and are never dereferenced during
// conversion. Pad content is full of these, so they have to survive — but only
// carrying a scheme that is actually navigational.
const NAVIGATIONAL_URL_ATTRS: {[tag: string]: Set<string>} = {
  a: new Set(['href']),
  area: new Set(['href']),
};

// Attributes that carry display text instead of a reference. Nothing resolves
// them, so a value that merely looks like a path (`alt="/cmd"`,
// `title="/shrug"`) is ordinary prose and is kept.
const TEXT_ONLY_ATTRS = new Set(['alt', 'title', 'aria-label', 'placeholder']);

// Attributes that carry presentation or identity text no converter resolves.
// The font plugins rewrite `data-font-size="14"` into `class="font-size:14"`,
// which the generic scheme check below reads as a scheme and would drop — the
// font sizes and colours would then be lost from the .odt/.pdf/.docx output.
// Kept verbatim (still stripped and escaped), like display text.
const NON_REFERENCE_ATTRS = new Set(['class', 'id']);

// Attributes that carry ordinary text rather than a reference: a value that
// merely starts with `/` (`value="/"` on a form control, for instance) is
// prose, so the path check below does not apply to them. A value that still
// resolves off-box or climbs out of the working directory is denied.
const PLAIN_TEXT_ATTRS = new Set(['value', 'label', 'summary']);

// A leading backslash, a `/` followed by a backslash or a UNC share reads as a
// Windows path reference rather than as ordinary text, so it is denied even for
// the attributes above.
const WINDOWS_PATH_RE = /^(?:\\|\/\\)/;

// The linkifier also produces these schemes; they are navigational only
// and are never accepted for a subresource.
const NAV_SCHEME_RE =
  /^(?:https?|mailto|ftp|ftps|sftp|smb|nfs|geo|tel|news|nntp|xmpp|irc):/i;

const isSafeNavUrl = (raw: string): boolean => {
  const v = canonicalizeUrl(raw);
  if (!v) return true;
  if (v.startsWith('//')) return true;
  if (!SCHEME_RE.test(v)) return true;
  return NAV_SCHEME_RE.test(v);
};

// CSS fetches too, via `url()` and `@import`. A `style` ATTRIBUTE that wants
// either is dropped whole: nothing core or any known plugin emits needs them,
// and partially rewriting a declaration list invites exactly the
// parser-differential bugs this file exists to avoid. The backslash catches
// CSS escapes (`\75 rl(`) used to spell `url` past a literal match.
// The backslash catches CSS escapes (`\75 rl(`) and `/*` catches comment
// splitting (`u/**/rl(`) — both spell `url` past a literal match.
const CSS_FETCH_RE = /url\s*\(|@import|expression\s*\(|\\|\/\*/i;

// Inside a `<style>` ELEMENT the same constructs are removed surgically
// instead, because that block also carries the author-colour rules and list
// counters that make soffice exports render correctly.
const CSS_IMPORT_RE = /@import[^;]*;?/gi;
const CSS_URL_RE = /url\s*\(\s*(['"]?)([^)'"]*)\1\s*\)/gi;
const CSS_COMMENT_RE = /\/\*[\s\S]*?\*\//g;
// CSS whitespace — which also terminates a hex escape — is space, tab, LF, CR
// and FF. Missing CR/FF lets `\75\f` spell `url` past the literal match. A
// CRLF pair counts as ONE such terminator, so `\75\r\n` still ends the escape
// instead of leaving the following text glued to the decoded character.
const CSS_HEX_ESCAPE_RE = /\\([0-9a-f]{1,6})(?:\r\n|[\t\n\r\f ])?/gi;

const cssHexEscapeToChar = (hex: string): string => {
  const cp = parseInt(hex, 16);
  // More than six hex digits can name a value above the last code point; a
  // throw here would take the whole export down with it.
  try {
    return String.fromCodePoint(cp);
  } catch {
    return '';
  }
};

// A CSS parser resolves `\75`, `/**/` and line continuations before it sees a
// token, so detection has to run on the resolved form. This is used for
// DETECTION ONLY — the text that gets emitted is never the decoded copy,
// because decoding would corrupt legitimate escapes inside CSS strings
// (`content: "\201C"`).
const resolveCssEscapes = (css: string): string =>
    css.replace(CSS_HEX_ESCAPE_RE, (_, hex) => cssHexEscapeToChar(hex))
        // A backslash escapes the next character; a backslash before a newline
        // is a line continuation and disappears entirely.
        .replace(/\\[\r\n]/g, '')
        .replace(/\\([\s\S])/g, '$1');

// Two views of the same block, because neither one alone is enough. Stripping
// comments first lets a `/*` inside a CSS STRING swallow real declarations
// before the check runs; keeping them hides an escape spelled inside a comment.
// A fetch found in EITHER view is a fetch.
const cssDetectionViews = (css: string): string[] => [
  resolveCssEscapes(css.replace(CSS_COMMENT_RE, '')),
  resolveCssEscapes(css),
];

// The argument of a `url(` whose opening paren ends at `from`. Returns null
// when the argument cannot be positively identified — no closing paren, or a
// quote that never closes — which callers must read as "this fetches".
const cssUrlArg = (css: string, from: number): string | null => {
  let i = from;
  while (i < css.length && /\s/.test(css[i])) i++;
  const q = css[i];
  if (q === '"' || q === "'") {
    const end = css.indexOf(q, i + 1);
    if (end === -1) return null;
    // Only optional whitespace may sit between the closing quote and the ')'.
    // Anything else means this is not a plain `url(<string>)` call: the text
    // after it belongs to the declaration and can name a reference of its own,
    // so the argument cannot be positively identified.
    let j = end + 1;
    while (j < css.length && /\s/.test(css[j])) j++;
    if (css[j] !== ')') return null;
    return css.slice(i + 1, end);
  }
  const end = css.indexOf(')', i);
  if (end === -1) return null;
  const arg = css.slice(i, end).trim();
  // An empty argument names nothing this pass can judge — and an escape can
  // produce one out of a longer reference (`\29` IS a `)`) — so read it as
  // "this fetches" like every other unidentified form.
  if (!arg) return null;
  return arg;
};

const CSS_URL_OPEN_RE = /url\s*\(/gi;

// Fail closed on the `url(` forms the surgical regex above does not match: an
// unbalanced quote (`url("x?)")`) or an unterminated call (`url(/a.svg`) leaves
// the reference in place, and a converter still resolves it. Any `url(` left in
// the block after the surgical pass therefore has to have been positively
// matched as allowed, or the whole block goes.
const cssResidualFetch = (css: string): boolean => {
  CSS_URL_OPEN_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = CSS_URL_OPEN_RE.exec(css)) !== null) {
    const arg = cssUrlArg(css, m.index + m[0].length);
    if (arg === null || !isAllowedSubresource(arg)) return true;
  }
  return false;
};

const cssViewFetches = (css: string): boolean => {
  if (/@import/i.test(css)) return true;
  for (const m of css.matchAll(new RegExp(CSS_URL_RE.source, 'gi'))) {
    if (!isAllowedSubresource(m[2])) return true;
  }
  return cssResidualFetch(css);
};

const cssTextFetches = (css: string): boolean =>
    cssDetectionViews(css).some((view) => cssViewFetches(view));

// Index of the next character listed in `targets` at or after `from`, or -1
// when there is none. Comments, quoted strings and escapes are skipped, so a
// brace or semicolon written inside one is not read as structure.
const findStructural = (css: string, from: number, targets: string): number => {
  let i = from;
  while (i < css.length) {
    const c = css[i];
    if (c === '\\') {
      i += 2;
      continue;
    }
    if (c === '"' || c === "'") {
      const end = css.indexOf(c, i + 1);
      if (end === -1) return -1;
      i = end + 1;
      continue;
    }
    if (c === '/' && css[i + 1] === '*') {
      const end = css.indexOf('*/', i + 2);
      if (end === -1) return -1;
      i = end + 2;
      continue;
    }
    if (targets.includes(c)) return i;
    i++;
  }
  return -1;
};

// Index of the `}` closing the `{` at `open`, or -1 when there is none.
// Nested blocks (an at-rule with a body) are counted.
const findBlockEnd = (css: string, open: number): number => {
  let depth = 0;
  let i = open;
  while (i < css.length) {
    const next = findStructural(css, i, '{}');
    if (next === -1) return -1;
    if (css[next] === '{') depth++;
    else {
      depth--;
      if (depth === 0) return next;
    }
    i = next + 1;
  }
  return -1;
};

// Drop only the rules that still resolve a reference, keeping every other rule
// of the stylesheet. A chunk whose rebuilt text still fetches — an obfuscated
// form, or a block whose extent cannot be identified — goes whole.
// Nesting deeper than this is not a stylesheet any converter reads; the block
// is dropped rather than walked.
const MAX_CSS_NESTING = 32;

const removeFetchingRules = (css: string, depth = 0,
    isStylesheet = false): string => {
  if (depth > MAX_CSS_NESTING) return '';
  let out = '';
  let i = 0;
  while (i < css.length) {
    // At the top level an at-statement ends at its own `;`, so one written in
    // an obfuscated form is judged alone instead of taking the first rule with
    // it. Inside a block the `;` separates declarations, which are not units.
    const semi = isStylesheet ? findStructural(css, i, ';') : -1;
    const open = findStructural(css, i, '{');
    if (semi !== -1 && (open === -1 || semi < open)) {
      const stmt = css.slice(i, semi);
      if (!cssTextFetches(stmt)) out += stmt;
      i = semi + 1;
      continue;
    }
    if (open === -1) {
      // Text after the last block. Kept only when it cannot fetch.
      const tail = css.slice(i);
      if (!cssTextFetches(tail)) out += tail;
      break;
    }
    const end = findBlockEnd(css, open);
    if (end === -1) break;
    const prelude = css.slice(i, open);
    const inner = css.slice(open + 1, end);
    const body = removeFetchingRules(inner, depth + 1);
    // A block whose whole content went is dropped with its selector rather
    // than left behind as an empty rule.
    if (inner.trim() !== '' && body.trim() === '') {
      i = end + 1;
      continue;
    }
    const rebuilt = `${prelude}{${body}}`;
    if (!cssTextFetches(rebuilt)) out += rebuilt;
    i = end + 1;
  }
  return out;
};

const sanitizeCssText = (css: string): string => {
  // Surgical pass: remove the plainly-written forms, keeping the rest of the
  // block (author colours, list counters) intact.
  const surgical = css.replace(CSS_IMPORT_RE, '')
      .replace(CSS_URL_RE, (match, _quote, target) =>
        (!isAllowedSubresource(target) ? 'none' : match));
  // An obfuscated form the surgical pass could not see costs its own rule,
  // not the whole stylesheet.
  if (!cssTextFetches(surgical)) return surgical;
  const pruned = removeFetchingRules(surgical, 0, true);
  // Whatever still fetches after the pruning cannot be attributed to a single
  // rule, so the block goes whole.
  if (cssTextFetches(pruned)) return '';
  return pruned;
};

// Elements that load or execute content, or that change how every other URL in
// the document resolves. `<base href="http://evil/">` is the important one: it
// would turn every relative URL the checks above deliberately allow into a
// remote fetch. None of these appear in an Etherpad export.
const FORBIDDEN_TAGS = new Set([
  'script', 'iframe', 'frame', 'frameset', 'object', 'embed', 'applet', 'base',
]);

// Elements whose content is parsed as markup even where a reader treats a
// `<style>` child as raw text. Nothing inside them is read back as CSS.
const FOREIGN_CONTENT_TAGS = new Set(['svg', 'math']);

// Elements whose content is not markup but raw text, so a converter reads their
// bytes as text while this parser (and older htmlparser2 releases used by the
// in-process DOCX path) may read them as tags — or the other way round. Their
// subtree is dropped rather than re-serialised: nothing an Etherpad export needs
// lives inside one of these, and echoing their content is what turns a
// reference into live markup downstream.
//
// `<title>` is deliberately NOT here: LibreOffice takes the document title from
// it, so dropping it loses the .odt/.pdf title. Its content still arrives as raw
// text and goes through `escapeText` like any other text node, so markup inside
// it can never come back out as an element.
const DROPPED_RAW_TEXT_TAGS = new Set([
  'textarea', 'xmp', 'noembed', 'noframes', 'plaintext', 'noscript',
]);

// A `<![CDATA[...]]>` section is text to an XML reader and markup to an HTML
// one. Removing it before parsing keeps its bytes from being re-emitted as
// elements; an unterminated section falls through to the comment handling below.
//
// Removal repeats until nothing is left: dropping one section can splice two
// halves of a longer marker together (`<![CDA` + `<![CDATA[]]>TA[` leaves
// `<![CDATA[`), and that remnant is then read as markup by something else.
const CDATA_RE = /<!\[CDATA\[[\s\S]*?\]\]>/g;
const removeCdataSections = (html: string): string => {
  let prev: string;
  let cur = html.replace(CDATA_RE, '');
  do {
    prev = cur;
    cur = cur.replace(CDATA_RE, '');
  } while (cur !== prev);
  return cur;
};

// Characters a reader may treat as whitespace, or ignore outright, while this
// parser does not: a tag name ends only at space/tab/LF/FF/CR/'/'/'>', so a
// vertical tab makes `<img\x0bsrc=x>` ONE tag name here and an `<img>` WITH a
// src downstream. Nothing outside tab/LF/CR is ever written out.
const CONTROL_CHARS_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g;
const stripControlChars = (s: string): string => s.replace(CONTROL_CHARS_RE, '');

// A tag name is emitted verbatim, so it has to be a plain HTML name. Anything
// else carries bytes a reader splits on that this parser does not.
const VALID_TAG_NAME_RE = /^[a-z][a-z0-9:-]*$/i;

// Attribute names are emitted verbatim too, for the same reason.
const VALID_ATTR_NAME_RE = /^[a-z_:][a-z0-9_.:-]*$/i;

// Both quote characters are escaped: a value is written inside double quotes,
// but a later pass over this output re-reads attributes with a regex that also
// accepts single quotes, so an unescaped `'` lets a value smuggle a whole new
// attribute into it.
const escapeAttr = (s: string): string =>
    stripControlChars(s).replace(/&/g, '&amp;').replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;')
        .replace(/</g, '&lt;').replace(/>/g, '&gt;');

// Text is emitted escaped, so anything that arrives as a raw `<` (a raw-text
// element's content, a CDATA section) can never be re-read as a tag. Character
// references already present in the source are passed through untouched: pad
// text stores a typed `<` as `&lt;`, and escaping that ampersand again would
// show the entity instead of the character.
const CHAR_REF_RE =
  /&(?:#[0-9]{1,7}|#[xX][0-9a-fA-F]{1,6}|[a-zA-Z][a-zA-Z0-9]{1,31});/g;

const encodeTextChars = (s: string): string =>
    stripControlChars(s).replace(/&/g, '&amp;').replace(/</g, '&lt;')
        .replace(/>/g, '&gt;');

const escapeText = (s: string): string => {
  let out = '';
  let last = 0;
  CHAR_REF_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = CHAR_REF_RE.exec(s)) !== null) {
    out += encodeTextChars(s.slice(last, m.index)) + m[0];
    last = m.index + m[0].length;
  }
  return out + encodeTextChars(s.slice(last));
};

// A comment ends at the first `-->`, so echoing its bytes back verbatim can
// close it early and turn whatever follows into live markup. Comments carrying
// markup-ish bytes are dropped; the rest are echoed with runs of `-` collapsed,
// which makes an embedded terminator impossible.
const sanitizeCommentData = (data: string): string | null => {
  const text = stripControlChars(data);
  if (/[<>]/.test(text)) return null;
  return text.replace(/-+/g, '-');
};

const VOID_TAGS = new Set([
  'area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input',
  'link', 'meta', 'source', 'track', 'wbr',
]);

// htmlparser2 runs with `decodeEntities` off, so an attribute value arrives
// exactly as written. The converter decodes character references before it
// resolves anything — core itself writes links as `https&#x3a;&#x2F;&#x2F;...` —
// so the decoded value is what has to be judged AND what has to be emitted,
// once, re-escaped. Decoding twice would corrupt a query string containing
// `&amp;`; not decoding at all would ship `&amp;#x3a;` as the link target.
//
// The ATTRIBUTE decoding rule is used, not the text one: in an attribute a
// legacy entity that is followed by `=` or by an alphanumeric is NOT a
// character reference (`?a=1&region=eu`, `&copy=2`). Decoding those anyway
// rewrites a plugin's own query string into unrelated characters.
// Control characters are removed right after decoding and BEFORE any check, so
// every decision is taken on exactly the bytes that get written out: a value
// spelled `u&#1;rl(` decodes to `u\x01rl(`, which a reader ignores and reads as
// `url(`. Checking first and stripping only at output would judge a different
// string than the one emitted.
const decodeAttribs = (attribs: {[k: string]: string}): {[k: string]: string} => {
  const out: {[k: string]: string} = {};
  for (const [k, v] of Object.entries(attribs)) {
    out[k] = stripControlChars(decodeHTMLAttribute(v));
  }
  return out;
};

// Keep only the attributes that cannot make the converter dereference
// anything. Returns the serialized attribute list, already escaped. Values are
// expected pre-decoded (see `decodeAttribs`).
const sanitizeAttribs = (tag: string, attribs: {[k: string]: string}): string => {
  const navAttrs = NAVIGATIONAL_URL_ATTRS[tag];
  let out = '';
  for (const [k, v] of Object.entries(attribs)) {
    const key = k.toLowerCase();
    if (!VALID_ATTR_NAME_RE.test(k)) continue;
    if (key === 'style') {
      if (CSS_FETCH_RE.test(v)) continue;
    } else if (navAttrs && navAttrs.has(key)) {
      if (!isSafeNavUrl(v)) continue;
    } else if (tag === 'link' && key === 'href') {
      // A `<link>` href names a resource to load, and a `data:` payload there
      // is a whole stylesheet whose own `url()`s this pass never sees. Only an
      // in-document fragment is inert.
      if (!trimUrlWhitespace(v).startsWith('#')) continue;
    } else if (SUBRESOURCE_URL_ATTRS.has(key)) {
      // Default-deny: only inline raster-image payloads and #fragments.
      if (!hasAllowedSubresourceValue(key, v)) continue;
    } else if (TEXT_ONLY_ATTRS.has(key) || NON_REFERENCE_ATTRS.has(key)) {
      // Display text and presentation/identity classes — never dereferenced.
    } else if (PLAIN_TEXT_ATTRS.has(key)) {
      // Ordinary text: only a value that resolves somewhere is denied.
      if (WINDOWS_PATH_RE.test(canonicalizeUrl(v)) || hasFetchableToken(v)) {
        continue;
      }
    } else if (PATH_LIKE_RE.test(canonicalizeUrl(v)) || hasFetchableToken(v)) {
      continue;
    }
    out += ` ${k}="${escapeAttr(v)}"`;
  }
  return out;
};

export const sanitizeExportHtml = (input: string): string => {
  // Control characters are removed from the WHOLE input before parsing, not
  // just from what gets written out: a character this parser keeps inside a tag
  // name or an attribute value is whitespace to a reader, so it can split a
  // token here and join one there. Stripping up front means the parser, the
  // checks and the output all see the same bytes. The per-value and per-text
  // stripping below stays as a second line for anything decoding introduces.
  const html = removeCdataSections(stripControlChars(input));
  let out = '';
  // Depth of the forbidden subtree we are currently inside. Everything —
  // markup, text and comments — is suppressed while this is non-zero, so
  // `<script>` bodies don't leak out as document text.
  let skipDepth = 0;
  // A `<style>` block is buffered instead of being sanitized per text chunk:
  // the parser does not always hand the whole block over as one raw text node
  // (a self-closing `<style/>` is parsed as markup), so the content can arrive
  // in pieces. Dropping one tag from the middle would splice the remaining
  // pieces back together into different markup, so everything is collected
  // verbatim and sanitized once, at the close. Inside `<svg>`/`<math>` the
  // block's text is read as markup rather than as CSS, which the close takes
  // into account as well.
  let styleBuf: string | null = null;
  // Whether the buffered block opened inside `<svg>`/`<math>`.
  let styleInForeignContent = false;
  // Depth of the `<svg>`/`<math>` subtree we are currently inside.
  let foreignDepth = 0;
  // Names of the elements whose open tag was dropped because it is not a plain
  // HTML name. Their content is still processed normally; only the matching
  // close tag has to be dropped with them, so every open pushes its name.
  const droppedTagNames: string[] = [];
  const parser = new Parser({
    onopentag(name, rawAttribs) {
      if (skipDepth > 0) {
        skipDepth++;
        return;
      }
      // Inside a `<style>` block nothing here is markup.
      if (styleBuf !== null) return;
      // A name this parser accepts as one tag but no reader reads as one (it
      // carries a control character, a quote, ...) is not markup: emit nothing
      // for it and remember it so its close tag goes too.
      if (!VALID_TAG_NAME_RE.test(name)) {
        droppedTagNames.push(name);
        return;
      }
      if (FORBIDDEN_TAGS.has(name) || DROPPED_RAW_TEXT_TAGS.has(name)) {
        skipDepth++;
        return;
      }
      if (FOREIGN_CONTENT_TAGS.has(name)) foreignDepth++;
      if (name === 'style') {
        // Buffer every block; the close decides what to do with it.
        styleBuf = '';
        styleInForeignContent = foreignDepth > 0;
        return;
      }
      const attribs = decodeAttribs(rawAttribs);
      // A refresh directive resolves its URL from the server's position and
      // sends the reader elsewhere; no export needs one.
      if (name === 'meta' &&
          trimUrlWhitespace(attribs['http-equiv'] || '').toLowerCase() === 'refresh') {
        return;
      }
      if (name === 'img' && !isAllowedSubresource(attribs.src || '')) {
        // An `<img>` stripped of its src renders as a broken-image box, so
        // substitute the alt text the way this function always has.
        out += escapeText(attribs.alt || '');
        return;
      }
      out += `<${name}${sanitizeAttribs(name, attribs)}>`;
    },
    ontext(text) {
      if (skipDepth > 0) return;
      if (styleBuf !== null) {
        styleBuf += text;
        return;
      }
      out += escapeText(text);
    },
    onclosetag(name) {
      if (skipDepth > 0) {
        skipDepth--;
        return;
      }
      if (styleBuf !== null) {
        // Anything else closing inside the block is not markup either.
        if (name !== 'style') return;
        const buffered = stripControlChars(styleBuf);
        const inForeignContent = styleInForeignContent;
        styleBuf = null;
        styleInForeignContent = false;
        // Inside foreign content the block's text is read as markup, so a
        // character reference or a CSS escape means the bytes here are not the
        // bytes a reader resolves. Such a block is dropped whole.
        if (inForeignContent && /[&\\]/.test(buffered)) return;
        // Control characters are removed BEFORE the checks so the decision is
        // taken on the bytes that get written out.
        const css = sanitizeCssText(buffered);
        // Legitimate CSS never contains `<`. If one survived the pass above,
        // the block was assembled out of pieces the parser handed over
        // separately and echoing it would put live markup — or an early
        // `</style>` — back into the document. Drop the contents.
        if (css.includes('<')) return;
        out += `<style>${css}</style>`;
        return;
      }
      if (FOREIGN_CONTENT_TAGS.has(name) && foreignDepth > 0) foreignDepth--;
      // Close of an element whose open tag was dropped above.
      if (droppedTagNames.length > 0 &&
          droppedTagNames[droppedTagNames.length - 1] === name) {
        droppedTagNames.pop();
        return;
      }
      if (VOID_TAGS.has(name)) return;
      out += `</${name}>`;
    },
    // Preserve document-level directives (notably `<!doctype html>`) and
    // comments. This runs on the FULL export document for the soffice path,
    // so dropping the doctype would flip LibreOffice into quirks mode.
    // htmlparser2 surfaces the doctype as a processing instruction whose
    // `data` is e.g. `!doctype html`.
    onprocessinginstruction(name, data) {
      if (skipDepth > 0 || styleBuf !== null) return;
      // Only the document directive. Any other processing instruction is
      // echoed back as-is by most readers, and one of them can name a
      // stylesheet to fetch.
      if (!/^!doctype\b/i.test(data.trim())) return;
      out += `<${stripControlChars(data)}>`;
    },
    oncomment(data) {
      if (skipDepth > 0 || styleBuf !== null) return;
      const safe = sanitizeCommentData(data);
      if (safe === null) return;
      out += `<!--${safe}-->`;
    },
  }, {decodeEntities: false, lowerCaseTags: true});
  parser.write(html);
  parser.end();
  return out;
};

/**
 * @deprecated Kept so out-of-tree callers keep working. The sanitizer covers
 * every URL-bearing attribute now, not just `<img src>`; use
 * `sanitizeExportHtml`.
 */
export const stripRemoteImages = sanitizeExportHtml;
