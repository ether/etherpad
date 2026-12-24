'use strict';

const mammoth = require('mammoth');
const JSZip = require('jszip');
import zlib from 'node:zlib';
import settings from './Settings';

// mammoth strips paragraph alignment (<w:jc>) when it converts a docx to
// HTML; it has no equivalent style-mapping for justification. To keep
// alignment through the round-trip we walk the docx's main document part
// directly, pull the `w:val` from each `<w:p>`'s `<w:jc>`, and inject a
// matching `style="text-align:..."` onto the corresponding block element
// in mammoth's output. Match is by document order: the Nth `<p>` /
// `<h1>...<h6>` in mammoth's output corresponds to the Nth `<w:p>` in
// the docx.
const JC_RE = /<w:jc\s+w:val=["']([^"']+)["']/;
// Word's `w:jc` accepts more values than CSS text-align; map the ones
// we want to surface and skip the rest.
const JC_TO_CSS: Record<string, string> = {
  left: 'left',
  start: 'left',
  center: 'center',
  right: 'right',
  end: 'right',
  both: 'justify',
  justify: 'justify',
  distribute: 'justify',
};

/**
 * Raised when a docx exceeds one of the import limits (uncompressed size,
 * amount of text or paragraph count). The import path turns this into the
 * existing `maxFileSize` import error, so no new user-facing string is
 * needed.
 */
export class DocxLimitError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DocxLimitError';
    if (Error.captureStackTrace) Error.captureStackTrace(this, DocxLimitError);
  }
}

/**
 * Upper bound on the number of lines an imported .docx may produce: the
 * paragraphs (`<w:p>` elements) of the document part, and the lines the
 * converted HTML holds (block elements and `<br>`), which is what the pad
 * content is built from. The whole King James Bible as a .docx holds about
 * 32 thousand paragraphs, so it imports with the default.
 *
 * A constant rather than a setting because there is no meaningful
 * per-instance value: the limit exists only to stop a pathological file from
 * occupying the event loop. Raise `importMaxDocumentXmlSize`/
 * `importMaxUncompressedSize` instead if larger documents must be accepted.
 */
export const MAX_DOCX_PARAGRAPHS = 40000;

/**
 * Upper bound on the number of entries a .docx package may hold. Every entry
 * costs memory while the package is read, whatever its size, and a real .docx
 * holds a few dozen. A count of 0xFFFF in the end-of-central-directory record
 * means a zip64 archive, which is above this bound anyway.
 */
export const MAX_DOCX_ZIP_ENTRIES = 10000;

// Zip compression method markers as jszip stores them.
const DEFLATE_MAGIC = '\x08\x00';
const STORED_MAGIC = '\x00\x00';

const DOCUMENT_XML_PATH = 'word/document.xml';
const PACKAGE_RELS_PATH = '_rels/.rels';
// Upper bound on the size of _rels/.rels that is worth reading to resolve the
// name of the main document part. A real one is a couple of hundred bytes.
const MAX_PACKAGE_RELS_SIZE = 1024 * 1024;

// The relationship whose Target is the main document part. Word writes the
// type as ".../officeDocument"; the name of the part itself is up to whoever
// wrote the package.
const OFFICE_DOCUMENT_REL_TYPE = '/officeDocument';

/**
 * Limits used when the matching setting is missing or is not a positive
 * number (a non-numeric env var such as "9MB", zero or a negative value). They
 * mirror the defaults in Settings.ts, so a broken setting cannot turn a limit
 * into no limit.
 */
const DEFAULT_LIMITS = {
  importMaxUncompressedSize: 50 * 1024 * 1024,
  importMaxDocumentXmlSize: 9 * 1024 * 1024,
  importMaxDocxTextLength: 5500000,
  importMaxDocxXmlTags: 300000,
};

/**
 * Reads one of the docx import limits out of the settings at import time.
 * Numeric strings (an env var such as "52428800") are honoured; anything that
 * is not a positive finite number falls back to the built-in default.
 */
const limitSetting = (value: any, fallback: number): number => {
  const n = Number(value);
  return (Number.isFinite(n) && n > 0) ? n : fallback;
};

const declaredSizeOf = (entry: any): number => {
  const data = entry && entry._data;
  return (data && typeof data.uncompressedSize === 'number') ? data.uncompressedSize : 0;
};

const toBytes = (content: any): Uint8Array => {
  if (Buffer.isBuffer(content)) return content;
  return new Uint8Array(content.buffer, content.byteOffset, content.byteLength);
};

// '<' - the first byte of every XML tag.
const TAG_START_BYTE = 0x3c;
// Bytes that may follow '<' in an element start tag. An XML name never starts
// with a digit, '/' (a closing tag), '?' (a processing instruction) or '!' (a
// declaration or a comment), so asking for a name start here also keeps random
// binary data - images stored uncompressed in the package - out of the count.
const isNameStartByte = (c: number): boolean =>
    (c >= 0x41 && c <= 0x5a) || (c >= 0x61 && c <= 0x7a) ||
    c === 0x5f /* _ */ || c === 0x3a /* : */;

/**
 * Number of element start tags a chunk holds, i.e. the '<' bytes that open an
 * element (closing tags, processing instructions and comments do not count).
 * Counted per chunk while the data flows through, so nothing is kept.
 *
 * A '<' as the last byte of a chunk cannot be classified on its own: the byte
 * deciding it is the first byte of the next chunk, so `counters.pendingOpen`
 * carries it over.
 */
const countElementStarts = (bytes: Uint8Array, counters: PackageCounters): number => {
  let count = 0;
  let pos = 0;
  if (counters.pendingOpen) {
    counters.pendingOpen = false;
    if (bytes.length === 0) return count;
    if (isNameStartByte(bytes[0])) count++;
    pos = 1;
  }
  for (;;) {
    const i = bytes.indexOf(TAG_START_BYTE, pos);
    if (i < 0) return count;
    if (i + 1 === bytes.length) {
      counters.pendingOpen = true;
      return count;
    }
    if (isNameStartByte(bytes[i + 1])) count++;
    pos = i + 1;
  }
};

/**
 * Running totals shared by every entry of one package. The element total is
 * package-wide because mammoth parses more parts than word/document.xml.
 */
interface PackageCounters {
  elements: number;
  pendingOpen: boolean;
}

/**
 * Number of bytes an entry produces once it is inflated, counted on the way
 * through without keeping them.
 *
 * The zip headers carry the size the writer claimed, which may be wrong, so
 * the data is produced here for real and only the running counts are kept:
 * every chunk is dropped as it arrives and the stream is destroyed as soon as
 * `budget` bytes have been seen. At most one chunk beyond the budget is ever
 * held, whatever the headers say, and the event loop keeps running between
 * chunks. The same pass also adds the element count of the entry to
 * `counters.elements`, stopping as soon as `tagBudget` has been passed.
 */
const measureInflatedSize = (compressed: Uint8Array, budget: number, name: string,
    tagBudget: number, counters: PackageCounters): Promise<number> =>
  new Promise((resolve, reject) => {
    const stream = zlib.createInflateRaw();
    let total = 0;
    stream.on('data', (chunk: Buffer) => {
      total += chunk.length;
      counters.elements += countElementStarts(chunk, counters);
      if (counters.elements > tagBudget) {
        stream.destroy();
        reject(new DocxLimitError(
            `docx has more than ${tagBudget} XML elements across its parts`));
        return;
      }
      if (total > budget) {
        stream.destroy();
        reject(new DocxLimitError(
            `docx entry ${JSON.stringify(name.slice(0, 100))} inflates past the allowed ` +
            `uncompressed size (${budget} bytes)`));
        return;
      }
      // chunk is dropped: only the counts are needed.
    });
    stream.on('error', reject);
    stream.on('end', () => resolve(total));
    stream.end(compressed);
  });

const inflatedSizeOfEntry = async (name: string, entry: any, budget: number,
    tagBudget: number, counters: PackageCounters): Promise<number> => {
  const data = entry && entry._data;
  if (!data) return 0;
  const declared = declaredSizeOf(entry);
  const content = data.compressedContent;
  const magic = data.compression && data.compression.magic;
  if (magic === STORED_MAGIC) {
    // A stored entry is its own uncompressed content.
    const size = content ? content.byteLength : declared;
    if (content) counters.elements += countElementStarts(toBytes(content), counters);
    return size;
  }
  if (magic !== DEFLATE_MAGIC || !content) {
    // An unsupported compression method cannot be measured here; the
    // declared-size gate above is all that is available for it.
    return declared;
  }
  return await measureInflatedSize(toBytes(content), budget, name, tagBudget, counters);
};

/**
 * Number of entries the end-of-central-directory record declares, or null when
 * no such record is found (the file is then not a zip jszip can read either).
 */
const countZipEntries = (buf: Buffer): number | null => {
  const EOCD_SIGNATURE = 0x06054b50;
  // The record sits at the end of the file, followed by at most a 65535 byte
  // comment, so only the last 65557 bytes have to be searched.
  const lowest = Math.max(0, buf.length - 22 - 65535);
  for (let i = buf.length - 22; i >= lowest; i--) {
    if (buf.readUInt32LE(i) === EOCD_SIGNATURE) return buf.readUInt16LE(i + 10);
  }
  return null;
};

// Attribute patterns, compiled once per attribute name: they are applied to
// every relationship and note reference of a package.
const ATTR_PATTERNS = new Map<string, RegExp>();

// Value of an XML attribute of one tag, which is always short.
const attrValue = (tag: string, name: string): string | null => {
  let pattern = ATTR_PATTERNS.get(name);
  if (!pattern) {
    pattern = new RegExp(`\\b${name}\\s*=\\s*["']([^"']*)["']`);
    ATTR_PATTERNS.set(name, pattern);
  }
  const m = pattern.exec(tag);
  return m ? m[1] : null;
};

/**
 * Resolves a relationship target against the package root: absolute targets
 * and `.` / `..` segments are normalised, so what comes back is a path that
 * can be looked up in the zip as it is.
 */
const resolvePartName = (target: string): string | null => {
  const parts: string[] = [];
  for (const segment of target.split('/')) {
    if (segment === '' || segment === '.') continue;
    if (segment === '..') {
      parts.pop();
      continue;
    }
    parts.push(segment);
  }
  return parts.length > 0 ? parts.join('/') : null;
};

/**
 * Name of the main document part of the package. mammoth takes it from the
 * officeDocument relationship in _rels/.rels, whatever the part is called, so
 * the limits on the document text have to be applied to that part and not to
 * word/document.xml alone. Falls back to word/document.xml when the
 * relationship is missing, unreadable or names nothing usable.
 *
 * `sizes` holds the bytes each entry produced during the check below, so the
 * relationship file is only read when it is known to be small.
 */
const findMainPartName = async (zip: any, sizes: Map<string, number>): Promise<string> => {
  const rels = zip.file(PACKAGE_RELS_PATH);
  if (!rels) return DOCUMENT_XML_PATH;
  const size = sizes.get(PACKAGE_RELS_PATH);
  if (size == null || size > MAX_PACKAGE_RELS_SIZE) return DOCUMENT_XML_PATH;
  let xml: string;
  try {
    xml = await rels.async('string');
  } catch (err) {
    return DOCUMENT_XML_PATH;
  }
  const REL_TAG = '<Relationship';
  let pos = 0;
  for (;;) {
    const start = xml.indexOf(REL_TAG, pos);
    if (start < 0) break;
    const end = xml.indexOf('>', start);
    if (end < 0) break;
    pos = end + 1;
    const tag = xml.slice(start, end);
    const type = attrValue(tag, 'Type');
    if (!type || !type.endsWith(OFFICE_DOCUMENT_REL_TYPE)) continue;
    const target = attrValue(tag, 'Target');
    if (!target) continue;
    const name = resolvePartName(target.trim());
    if (name) return name;
  }
  return DOCUMENT_XML_PATH;
};

/**
 * Reads the package and refuses it before anything else touches its contents.
 *
 * Three gates first: the number of entries (`MAX_DOCX_ZIP_ENTRIES`), then the
 * sizes the zip headers declare (cheap, no inflation), then the bytes actually
 * produced while inflating every entry - mammoth reads the package through
 * jszip itself, so every entry has to be covered, not just the document part.
 * Both the total across all entries (`importMaxUncompressedSize`) and the main
 * document part alone (`importMaxDocumentXmlSize`) are bounded.
 *
 * The same pass also counts the XML element start tags of every entry
 * (`importMaxDocxXmlTags`): the memory mammoth needs grows with the number of
 * elements it builds a tree for, not only with the size of the file, so a
 * small document part holding many runs has to be refused as well. Every
 * non-directory entry is counted, whatever its name, because mammoth parses
 * more than the .xml parts.
 *
 * Returns the loaded package and the name of its main document part, so the
 * caller does not have to read the zip again.
 */
const loadCheckedPackage = async (buffer: Buffer): Promise<{zip: any, mainPart: string}> => {
  const declaredEntries = countZipEntries(buffer);
  if (declaredEntries != null && declaredEntries > MAX_DOCX_ZIP_ENTRIES) {
    throw new DocxLimitError(
        `docx has ${declaredEntries} entries, limit is ${MAX_DOCX_ZIP_ENTRIES}`);
  }
  const totalLimit = limitSetting(settings.importMaxUncompressedSize,
      DEFAULT_LIMITS.importMaxUncompressedSize);
  const documentXmlLimit = limitSetting(settings.importMaxDocumentXmlSize,
      DEFAULT_LIMITS.importMaxDocumentXmlSize);
  const tagLimit = limitSetting(settings.importMaxDocxXmlTags, DEFAULT_LIMITS.importMaxDocxXmlTags);
  const counters: PackageCounters = {elements: 0, pendingOpen: false};
  const zip = await JSZip.loadAsync(buffer);
  const names: string[] = Object.keys(zip.files);

  let declaredTotal = 0;
  for (const name of names) {
    const entry = zip.files[name];
    if (entry.dir) continue;
    const declared = declaredSizeOf(entry);
    declaredTotal += declared;
    if (declaredTotal > totalLimit) {
      throw new DocxLimitError(
          `docx declares ${declaredTotal} uncompressed bytes, limit is ${totalLimit}`);
    }
    // Cheap first gate on the document part; the bytes produced below are what
    // is finally trusted, because the headers may understate them.
    if (name.toLowerCase() === DOCUMENT_XML_PATH && declared > documentXmlLimit) {
      throw new DocxLimitError(
          `docx ${DOCUMENT_XML_PATH} declares ${declared} bytes, ` +
          `limit is ${documentXmlLimit}`);
    }
  }

  const sizes = new Map<string, number>();
  let actualTotal = 0;
  for (const name of names) {
    const entry = zip.files[name];
    if (entry.dir) continue;
    const isDocumentPart = name.toLowerCase() === DOCUMENT_XML_PATH;
    const remaining = totalLimit - actualTotal;
    const budget = Math.max(0, isDocumentPart
        ? Math.min(documentXmlLimit, remaining) : remaining);
    const size = await inflatedSizeOfEntry(name, entry, budget, tagLimit, counters);
    sizes.set(name, size);
    actualTotal += size;
    if (counters.elements > tagLimit) {
      throw new DocxLimitError(
          `docx has more than ${tagLimit} XML elements across its parts`);
    }
    if (actualTotal > totalLimit) {
      throw new DocxLimitError(
          `docx inflates to ${actualTotal} bytes, limit is ${totalLimit}`);
    }
    if (isDocumentPart && size > documentXmlLimit) {
      throw new DocxLimitError(
          `docx ${JSON.stringify(name.slice(0, 100))} inflates to ${size} bytes, ` +
          `limit is ${documentXmlLimit}`);
    }
  }
  // The document part is resolved once every entry has been measured, so the
  // relationship file is known to be small before it is read.
  const documentPart = await findMainPartName(zip, sizes);
  const documentSize = sizes.get(documentPart);
  if (documentSize != null && documentSize > documentXmlLimit) {
    throw new DocxLimitError(
        `docx ${JSON.stringify(documentPart.slice(0, 100))} inflates to ${documentSize} bytes, ` +
        `limit is ${documentXmlLimit}`);
  }
  return {zip, mainPart: documentPart};
};

// The character after "<w:p" decides whether it opens a paragraph: the old
// regex used \b here, so <w:pPr>, <w:proofErr> & friends were skipped.
const isNameChar = (c: string): boolean =>
    (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c === '_';

/**
 * Number of paragraphs (`<w:p>` elements) of the document part.
 *
 * Refuses above MAX_DOCX_PARAGRAPHS. One pass over the input: every search
 * starts where the previous one ended, so the cost is linear in the size of
 * the document however many openers it holds.
 */
const countParagraphs = (xml: string): number => {
  let count = 0;
  let pos = 0;
  for (;;) {
    const open = xml.indexOf('<w:p', pos);
    if (open < 0) return count;
    const after = open + 4;
    if (after < xml.length && isNameChar(xml[after])) {
      pos = after;
      continue;
    }
    count++;
    if (count > MAX_DOCX_PARAGRAPHS) {
      throw new DocxLimitError(`docx has more than ${MAX_DOCX_PARAGRAPHS} paragraphs`);
    }
    pos = after;
  }
};

/**
 * Alignment of every paragraph of the document part, in document order.
 *
 * Also linear: each search starts where the previous one ended, so a
 * document with many `<w:p` openers costs one pass over the input instead of
 * a rescan per opener. The walk stops at an opener that is never closed -
 * the paragraph count above has already bounded such a document.
 *
 * The count runs first and unconditionally, so the paragraph cap is applied
 * to every document, including one without any `w:jc` alignment.
 */
const collectAlignments = (xml: string): Array<string|null> => {
  countParagraphs(xml);
  const aligns: Array<string|null> = [];
  let pos = 0;
  for (;;) {
    const open = xml.indexOf('<w:p', pos);
    if (open < 0) break;
    const afterOpen = open + 4;
    if (afterOpen < xml.length && isNameChar(xml[afterOpen])) {
      pos = afterOpen;
      continue;
    }
    const tagEnd = xml.indexOf('>', afterOpen);
    if (tagEnd < 0) break;
    const close = xml.indexOf('</w:p>', tagEnd + 1);
    if (close < 0) break;
    const jcMatch = JC_RE.exec(xml.slice(tagEnd + 1, close));
    const css = jcMatch ? JC_TO_CSS[jcMatch[1].toLowerCase()] : null;
    aligns.push(css || null);
    pos = close + '</w:p>'.length;
  }
  return aligns;
};

// References to a footnote or an endnote. Word writes each one exactly once,
// while mammoth converts the note again for every reference to it, so a
// repeated reference multiplies the output without adding to the package.
const NOTE_REFERENCE_TAGS = ['<w:footnoteReference', '<w:endnoteReference'];

/**
 * Refuses a document part that references the same footnote or endnote more
 * than once. One pass over the input, keeping only the ids seen so far.
 */
const checkNoteReferences = (xml: string): void => {
  const seen = new Set<string>();
  for (const tag of NOTE_REFERENCE_TAGS) {
    let pos = 0;
    for (;;) {
      const start = xml.indexOf(tag, pos);
      if (start < 0) break;
      const end = xml.indexOf('>', start);
      if (end < 0) break;
      pos = end + 1;
      const attrs = xml.slice(start, end);
      const id = attrValue(attrs, 'w:id');
      const key = `${tag}\u0000${id == null ? '' : id}`;
      if (seen.has(key)) {
        throw new DocxLimitError(
            `docx references ${tag.slice(3)} ${JSON.stringify(id == null ? '' : id.slice(0, 40))}` +
            ` more than once`);
      }
      seen.add(key);
    }
  }
};

/**
 * Alignment map of the main document part of an already checked package.
 */
const extractAlignmentMap = async (zip: any, mainPart: string): Promise<Array<string|null>> => {
  try {
    const file = zip.file(mainPart);
    if (!file) return [];
    const xml: string = await file.async('text');
    checkNoteReferences(xml);
    return collectAlignments(xml);
  } catch (err: any) {
    // A limit that was hit is a refusal, not a best-effort fallback.
    if (err instanceof DocxLimitError) throw err;
    // Best-effort — if the docx structure is anything other than a
    // standard document part, fall back to no alignment.
    return [];
  }
};

const applyAlignmentToHtml = (html: string, aligns: Array<string|null>): string => {
  if (aligns.length === 0 || !aligns.some((a) => a && a !== 'left')) return html;
  let i = 0;
  return html.replace(/<(p|h[1-6])(\b[^>]*)>/gi, (whole: string, tag: string, attrs: string) => {
    const align = aligns[i++];
    if (!align || align === 'left') return whole;
    if (/\bstyle\s*=/.test(attrs)) {
      return `<${tag}${attrs.replace(
          /\bstyle\s*=\s*(['"])([^'"]*)\1/i,
          (_full: string, q: string, val: string) => `style=${q}${val}; text-align:${align}${q}`)}>`;
    }
    return `<${tag}${attrs} style="text-align:${align}">`;
  });
};

// Tags whose start ends a line of the pad: `<br>` breaks the current line and
// the rest are block elements the content collector starts a new line for.
const LINE_TAGS = new Set([
  'br', 'div', 'li', 'p', 'pre', 'tr', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6',
]);

interface HtmlCounts {
  chars: number;
  lines: number;
}

/**
 * Characters of text and lines an HTML string holds. The characters are
 * everything that is not inside a tag; attribute values are skipped along
 * with the tags, so the base64 data URIs of embedded images do not count
 * towards the limit. Each `<br>` counts as one character, since it becomes a
 * newline in the pad.
 *
 * One pass over the input, stopping as soon as either limit has been passed.
 */
const countHtmlLinesAndChars = (html: string, charLimit: number,
    lineLimit: number): HtmlCounts => {
  let chars = 0;
  let lines = 0;
  let pos = 0;
  while (pos < html.length) {
    const open = html.indexOf('<', pos);
    if (open < 0) {
      chars += html.length - pos;
      break;
    }
    chars += open - pos;
    if (chars > charLimit || lines > lineLimit) return {chars, lines};
    // Skip the tag, remembering its name. A '>' inside a quoted attribute
    // value does not end it, and nothing between '<' and '>' is counted.
    let i = open + 1;
    let quote = '';
    let nameEnd = -1;
    while (i < html.length) {
      const c = html[i];
      if (quote !== '') {
        if (c === quote) quote = '';
      } else if (c === '"' || c === "'") {
        quote = c;
      } else if (nameEnd < 0 && (c === '>' || c === '/' || c === ' ' ||
          c === '\t' || c === '\n' || c === '\r')) {
        nameEnd = i;
        if (c === '>') {
          i++;
          break;
        }
      } else if (c === '>') {
        i++;
        break;
      }
      i++;
    }
    const name = html.slice(open + 1, nameEnd < 0 ? i : nameEnd).toLowerCase();
    if (LINE_TAGS.has(name)) {
      lines++;
      if (name === 'br') chars++;
    }
    pos = i;
    if (chars > charLimit || lines > lineLimit) return {chars, lines};
  }
  return {chars, lines};
};

export const docxBufferToHtml = async (buffer: Buffer): Promise<string> => {
  const totalLimit = limitSetting(settings.importMaxUncompressedSize,
      DEFAULT_LIMITS.importMaxUncompressedSize);
  // Bound what mammoth and the alignment walk are about to inflate. Runs
  // first, before any full inflate of the package. The loaded package is kept
  // for the alignment walk, so it is read once.
  const {zip, mainPart} = await loadCheckedPackage(buffer);
  const aligns = await extractAlignmentMap(zip, mainPart);
  // Every reference to an image converts it again, so the bytes read are
  // summed over the whole conversion and bounded here. mammoth swallows
  // exceptions thrown from this callback, so an overrun is reported after the
  // conversion instead of from inside it.
  let imageBytes = 0;
  let imageBudgetExceeded = false;
  const result = await mammoth.convertToHtml(
    {buffer},
    {
      // Preserve empty paragraphs so blank pad lines survive a
      // round-trip. mammoth defaults to true and drops them, which
      // collapses blank lines in the middle of a pad's content.
      ignoreEmptyParagraphs: false,
      convertImage: mammoth.images.imgElement(async (image: any) => {
        const buf: Buffer = await image.read();
        imageBytes += buf.length;
        if (imageBytes > totalLimit) {
          imageBudgetExceeded = true;
          return {src: ''};
        }
        const contentType = image.contentType || 'application/octet-stream';
        return {src: `data:${contentType};base64,${buf.toString('base64')}`};
      }),
    },
  );
  if (imageBudgetExceeded) {
    throw new DocxLimitError(
        `docx reads more than ${totalLimit} bytes of images across its references`);
  }
  let html: string = result.value || '';
  // Repeated references to one long attribute - a hyperlink target, say -
  // multiply the output without adding to the package, so the converted HTML
  // is bounded before it is scanned character by character. Base64 images are
  // four thirds of their bytes, so twice the size of the package leaves room
  // for a package that is mostly images.
  const htmlLengthLimit = 2 * totalLimit;
  if (html.length > htmlLengthLimit) {
    throw new DocxLimitError(
        `docx produces ${html.length} characters of HTML, limit is ${htmlLengthLimit}`);
  }
  // Bound what reaches setPadHTML: the memory used by the changeset build
  // grows with the length of the pad text and with the number of its lines,
  // not with the size of the upload.
  const textLimit = limitSetting(settings.importMaxDocxTextLength,
      DEFAULT_LIMITS.importMaxDocxTextLength);
  const counts = countHtmlLinesAndChars(html, textLimit, MAX_DOCX_PARAGRAPHS);
  if (counts.chars > textLimit) {
    throw new DocxLimitError(
        `docx produces ${counts.chars} characters of text, limit is ${textLimit}`);
  }
  if (counts.lines > MAX_DOCX_PARAGRAPHS) {
    throw new DocxLimitError(
        `docx produces ${counts.lines} lines, limit is ${MAX_DOCX_PARAGRAPHS}`);
  }
  html = applyAlignmentToHtml(html, aligns);
  return html;
};
