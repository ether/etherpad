'use strict';

const mammoth = require('mammoth');
const JSZip = require('jszip');
import {randomBytes} from 'node:crypto';
import zlib from 'node:zlib';
import path from 'node:path';
import {Worker} from 'node:worker_threads';
import {DEFAULT_DOCX_LIMITS} from './ImportDocxLimits';

// mammoth leaves some formatting out of its HTML, such as the alignment of a
// paragraph. To put it back, every paragraph of the parsed document gets a
// numbered bookmark in front of its content. mammoth writes that bookmark as an
// empty `<a id="...">` right after the opening tag of the paragraph, where it is
// replaced with the styles that a plugin (importDocxParagraphStyles hook) returns
// for that number.
export interface DocxParagraph {
  index: number;
  styleName: string|null;
  alignment: string|null;
}
// The values of the style properties by paragraph index.
export type DocxStyles = Map<number, {[property: string]: string}>;
// The style properties that plugins can set, with their values. Everything else
// that a plugin returns is ignored.
const PARAGRAPH_STYLES = new Map<string, string[]>([
  ['text-align', ['left', 'center', 'right', 'justify']],
]);
// Upper bound on the length of the values handed to the plugins. They are copied
// once per paragraph, and Word itself allows 253 characters for a style name.
const MAX_PARAGRAPH_VALUE_LENGTH = 255;

// Alignment in core, until ep_align sets it through the hook.
// Word's `w:jc` accepts more values than CSS text-align; map the ones
// we want to surface and skip the rest. Left is the CSS default.
const JC_TO_CSS = new Map([
  ['center', 'center'],
  ['right', 'right'],
  ['end', 'right'],
  ['both', 'justify'],
  ['justify', 'justify'],
  ['distribute', 'justify'],
]);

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
 * holds a few dozen.
 */
export const MAX_DOCX_ZIP_ENTRIES = 10000;

/**
 * Upper bound on the length of one hyperlink target or anchor, in characters.
 * A real target is a URL and an anchor a bookmark name; anything longer is
 * copied into the output once per reference, which costs far more on the main
 * thread than the string itself.
 */
export const MAX_DOCX_ATTRIBUTE_LENGTH = 8192;

/**
 * Upper bound on the total characters of attribute values of one conversion:
 * the hyperlink targets, anchors and target frames, the alternative text of
 * every image, the bookmark names and the note ids. They are copied into the
 * output once per occurrence, so their sum is bounded apart from the size of
 * the package. A document holding thousands of links stays far below it.
 */
export const MAX_DOCX_ATTRIBUTE_CHARS = 1024 * 1024;

// Zip compression method markers as jszip stores them.
const DEFLATE_MAGIC = '\x08\x00';
const STORED_MAGIC = '\x00\x00';

const DOCUMENT_XML_PATH = 'word/document.xml';
const PACKAGE_RELS_PATH = '_rels/.rels';
// Upper bound on the size of _rels/.rels that is worth reading to resolve the
// name of the main document part. A real one is a couple of hundred bytes.
const MAX_PACKAGE_RELS_SIZE = 1024 * 1024;

// The relationship whose Target is the main document part. Written exactly
// like this by Word and read the same way by mammoth.
const OFFICE_DOCUMENT_REL_TYPE =
    'http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument';

/**
 * The limits of one conversion, as plain numbers. They are read out of the
 * settings on the main thread and handed to the worker, which never loads
 * Settings.ts (it runs reloadSettings() when it is imported).
 */
export interface DocxConversionLimits {
  // Total uncompressed size of the package, bytes.
  totalSize: number;
  // Uncompressed size of the main document part, bytes.
  documentXmlSize: number;
  // Characters of text the conversion may produce.
  textLength: number;
  // Tags across all parts of the package (closing tags do not count).
  xmlTags: number;
  // Bytes of images read during one conversion.
  imageBytes: number;
}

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
// Bytes that may follow '<' without opening a tag: '/' closes one. A comment
// or a processing instruction does build a node in the parser, so those count
// as well and only closing tags are left out.
const isElementStartByte = (c: number): boolean => c !== 0x2f /* / */;

/**
 * Running state of one entry while it flows through: whether the previous
 * chunk ended on a '<' whose next byte is not here yet.
 */
interface EntryScanState {
  pendingOpen: boolean;
}

/**
 * Number of tags a chunk holds, i.e. the '<' bytes that are not followed by
 * '/'. Closing tags do not count; comments and processing instructions do,
 * because the parser builds a node for each of them. Counted per chunk while
 * the data flows through, so nothing is kept. Every entry is counted, whatever
 * its name and whatever it starts with: a part that holds no markup holds few
 * '<' bytes, so binary data adds little to the count and cannot be used to
 * skip it.
 */
const countElementStarts = (bytes: Uint8Array, state: EntryScanState): number => {
  let count = 0;
  let pos = 0;
  if (state.pendingOpen) {
    state.pendingOpen = false;
    if (bytes.length === 0) return count;
    if (isElementStartByte(bytes[0])) count++;
    pos = 1;
  }
  for (;;) {
    const i = bytes.indexOf(TAG_START_BYTE, pos);
    if (i < 0) return count;
    if (i + 1 === bytes.length) {
      state.pendingOpen = true;
      return count;
    }
    if (isElementStartByte(bytes[i + 1])) count++;
    pos = i + 1;
  }
};

/**
 * Running totals shared by every entry of one package. The element total is
 * package-wide because mammoth parses more parts than word/document.xml.
 */
interface PackageCounters {
  elements: number;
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
    const state: EntryScanState = {pendingOpen: false};
    let total = 0;
    stream.on('data', (chunk: Buffer) => {
      total += chunk.length;
      counters.elements += countElementStarts(chunk, state);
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
    if (content) {
      counters.elements += countElementStarts(toBytes(content), {pendingOpen: false});
    }
    return size;
  }
  if (magic !== DEFLATE_MAGIC || !content) {
    // An unsupported compression method cannot be measured here; the
    // declared-size gate above is all that is available for it.
    return declared;
  }
  return await measureInflatedSize(toBytes(content), budget, name, tagBudget, counters);
};

// Central directory header signature ("PK\x01\x02"): one record per entry.
const CENTRAL_DIRECTORY_SIGNATURE = Buffer.from([0x50, 0x4b, 0x01, 0x02]);

/**
 * Number of central directory records in the buffer, i.e. the number of
 * entries jszip can read. Counted over the whole buffer instead of taken from
 * the end-of-central-directory field, which a writer may leave wrong and
 * which jszip does not use. Stops as soon as `limit` has been passed.
 */
const countCentralDirectoryRecords = (buf: Buffer, limit: number): number => {
  let count = 0;
  let pos = buf.indexOf(CENTRAL_DIRECTORY_SIGNATURE);
  while (pos !== -1) {
    count++;
    if (count > limit) return count;
    pos = buf.indexOf(CENTRAL_DIRECTORY_SIGNATURE, pos + 4);
  }
  return count;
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
 * Name of the main document part of the package, resolved the way mammoth
 * resolves it: the first officeDocument relationship in _rels/.rels whose
 * target exists in the package, falling back to word/document.xml. The limits
 * on the document text have to be applied to that part and not to
 * word/document.xml alone.
 *
 * `sizes` holds the bytes each entry produced during the check below, so the
 * relationship file is only read when it is known to be small.
 */
const findMainPartName = async (zip: any, sizes: Map<string, number>): Promise<string> => {
  const rels = zip.file(PACKAGE_RELS_PATH);
  const size = rels ? sizes.get(PACKAGE_RELS_PATH) : undefined;
  if (rels != null && size != null && size <= MAX_PACKAGE_RELS_SIZE) {
    let xml: string|null = null;
    try {
      xml = await rels.async('string');
    } catch (err) {
      xml = null;
    }
    if (xml != null) {
      const REL_TAG = '<Relationship';
      let pos = 0;
      for (;;) {
        const start = xml.indexOf(REL_TAG, pos);
        if (start < 0) break;
        const end = xml.indexOf('>', start);
        if (end < 0) break;
        pos = end + 1;
        const tag = xml.slice(start, end);
        if (attrValue(tag, 'Type') !== OFFICE_DOCUMENT_REL_TYPE) continue;
        const target = attrValue(tag, 'Target');
        if (!target) continue;
        const name = resolvePartName(target.trim());
        // Like mammoth: a target that is not in the package is skipped.
        if (name && zip.file(name)) return name;
      }
    }
  }
  if (zip.file(DOCUMENT_XML_PATH)) return DOCUMENT_XML_PATH;
  // Nothing mammoth could read either; the conversion would fail anyway.
  throw new Error('docx has no main document part');
};

/**
 * Reads the package and refuses it before anything else touches its contents.
 *
 * Three gates first: the number of entries (`MAX_DOCX_ZIP_ENTRIES`), then the
 * sizes the zip headers declare (cheap, no inflation), then the bytes actually
 * produced while inflating every entry - mammoth reads the package through
 * jszip itself, so every entry has to be covered, not just the document part.
 * Both the total across all entries (`limits.totalSize`) and the main document
 * part alone (`limits.documentXmlSize`) are bounded.
 *
 * The same pass also counts the tags of every entry (`limits.xmlTags`): the
 * memory mammoth needs grows with the number of nodes it builds a tree for,
 * not only with the size of the file, so a small document part holding many
 * runs, comments or processing instructions has to be refused as well. Every
 * non-directory entry is counted, whatever its name, because mammoth parses
 * more than the .xml parts.
 *
 * Returns the loaded package and the name of its main document part, so the
 * caller does not have to read the zip again.
 */
const loadCheckedPackage = async (buffer: Buffer,
    limits: DocxConversionLimits): Promise<{zip: any, mainPart: string}> => {
  const entries = countCentralDirectoryRecords(buffer, MAX_DOCX_ZIP_ENTRIES);
  if (entries > MAX_DOCX_ZIP_ENTRIES) {
    throw new DocxLimitError(`docx has more than ${MAX_DOCX_ZIP_ENTRIES} entries`);
  }
  const totalLimit = limits.totalSize;
  const documentXmlLimit = limits.documentXmlSize;
  const tagLimit = limits.xmlTags;
  const counters: PackageCounters = {elements: 0};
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
 * Applies the paragraph cap to the main document part of an already checked
 * package.
 */
const checkParagraphCount = async (zip: any, mainPart: string): Promise<void> => {
  try {
    const file = zip.file(mainPart);
    if (file) countParagraphs(await file.async('text'));
  } catch (err: any) {
    // A limit that was hit is a refusal. Anything else is left for mammoth,
    // which reads the same part.
    if (err instanceof DocxLimitError) throw err;
  }
};

const paragraphValue = (value: any): string|null =>
  typeof value === 'string' ? value.slice(0, MAX_PARAGRAPH_VALUE_LENGTH) : null;

/**
 * Puts a bookmark with a number in front of the content of every paragraph of
 * the document body, tables included, and returns the paragraphs in the order of
 * the document. The bodies of the notes are not children of the document and are
 * left out.
 */
const markParagraphs = (document: any, mark: string): DocxParagraph[] => {
  const paragraphs: DocxParagraph[] = [];
  const stack: any[] = [document];
  while (stack.length > 0) {
    const node = stack.pop();
    if (node == null || !Array.isArray(node.children)) continue;
    // Pushed before the bookmark is added, so it is not walked itself.
    for (let i = node.children.length - 1; i >= 0; i--) stack.push(node.children[i]);
    if (node.type !== 'paragraph') continue;
    const index = paragraphs.length;
    // Usually checkParagraphCount() has refused such a file before it was parsed.
    if (index >= MAX_DOCX_PARAGRAPHS) {
      throw new DocxLimitError(`docx has more than ${MAX_DOCX_PARAGRAPHS} paragraphs`);
    }
    paragraphs.push({
      index,
      styleName: paragraphValue(node.styleName),
      alignment: paragraphValue(node.alignment),
    });
    node.children.unshift({type: 'bookmarkStart', name: `${mark}${index}`});
  }
  return paragraphs;
};

/**
 * Refusals that need what mammoth parsed rather than the raw text of the
 * part: a footnote or endnote referenced more than once (mammoth converts the
 * note again for every reference, so the output multiplies without the package
 * growing) and attribute values that are copied into every occurrence - a
 * hyperlink target or anchor, an image content type: one value of its own
 * length bound (`MAX_DOCX_ATTRIBUTE_LENGTH`) and their total
 * (`MAX_DOCX_ATTRIBUTE_CHARS`).
 *
 * mammoth calls this with the parsed document before any HTML is generated, so
 * the refusal happens before the output exists. The walk is iterative because
 * the tree can be deep, and it covers the bodies of the notes as well.
 */
/**
 * Bounds one attribute value that ends up in the output: its own length and
 * its share of `total.chars`. mammoth copies these values into the HTML once
 * per occurrence, so a value repeated over many nodes costs its length each
 * time.
 */
const checkAttributeValue = (value: any, label: string, total: {chars: number}): void => {
  if (typeof value !== 'string') return;
  if (value.length > MAX_DOCX_ATTRIBUTE_LENGTH) {
    throw new DocxLimitError(
        `docx has a ${label} of ${value.length} characters, ` +
        `limit is ${MAX_DOCX_ATTRIBUTE_LENGTH}`);
  }
  total.chars += value.length;
};

const inspectParsedDocument = (document: any): void => {
  const seenNotes = new Set<string>();
  const attributeTotal = {chars: 0};
  const stack: any[] = [document];
  // The bodies of the notes are not children of the document node: mammoth
  // keeps them in `document.notes`, keyed by note type and id, and converts
  // every note again for each reference to it. They are walked as well.
  const notes = document == null ? null : document.notes;
  const bodies = notes == null ? null : notes._notes;
  if (bodies != null && typeof bodies === 'object') {
    for (const key of Object.keys(bodies)) stack.push(bodies[key]);
  }
  while (stack.length > 0) {
    const node = stack.pop();
    if (node == null || typeof node !== 'object') continue;
    if (node.type === 'noteReference') {
      const id = node.noteId == null ? '' : String(node.noteId);
      const key = `${node.noteType}\u0000${id}`;
      if (seenNotes.has(key)) {
        throw new DocxLimitError(
            `docx references ${node.noteType} note ` +
            `${JSON.stringify(id.slice(0, 40))} more than once`);
      }
      seenNotes.add(key);
      checkAttributeValue(node.noteId, 'note reference id', attributeTotal);
    } else if (node.type === 'hyperlink') {
      for (const value of [node.href, node.anchor, node.targetFrame]) {
        checkAttributeValue(value, 'hyperlink attribute', attributeTotal);
      }
    } else if (node.type === 'bookmarkStart') {
      checkAttributeValue(node.name, 'bookmark name', attributeTotal);
    } else if (node.type === 'image') {
      // One image node per <a:blip>, so an alt text shared by many blips is
      // counted once per blip, like the output holds it.
      checkAttributeValue(node.altText, 'image alt text', attributeTotal);
      if (typeof node.contentType === 'string') attributeTotal.chars += node.contentType.length;
    }
    if (attributeTotal.chars > MAX_DOCX_ATTRIBUTE_CHARS) {
      throw new DocxLimitError(
          `docx repeats ${attributeTotal.chars} characters of attribute values, ` +
          `limit is ${MAX_DOCX_ATTRIBUTE_CHARS}`);
    }
    // A note holds its content in `body`; every other node in `children`.
    for (const field of ['children', 'body']) {
      const list = node[field];
      if (Array.isArray(list)) {
        for (let i = list.length - 1; i >= 0; i--) stack.push(list[i]);
      }
    }
  }
};

// Turns the bookmarks of markParagraphs() into styles. Only `<p>` and headings
// get one; from any other element, such as `<li>`, the bookmark is just removed.
const applyStyles = (html: string, mark: string, styles: DocxStyles): string =>
  html.replace(new RegExp(`(?:<(p|h[1-6])>)?<a id="${mark}(\\d+)"></a>`, 'g'),
      (_whole: string, tag: string|undefined, index: string) => {
        if (!tag) return '';
        const style = Object.entries(styles.get(Number(index)) || {})
            .map(([property, value]) => `${property}:${value}`).join(';');
        return style ? `<${tag} style="${style}">` : `<${tag}>`;
      });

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

/**
 * Converts one .docx buffer to HTML, applying every limit. Runs inside the
 * conversion worker; it takes the limits as plain numbers and loads nothing
 * from Settings.ts. `getStyles` asks the main thread for the styles of the
 * paragraphs, because the plugins are loaded there.
 */
export const convertDocxBuffer = async (buffer: Buffer, limits: DocxConversionLimits,
    getStyles: (paragraphs: DocxParagraph[]) => Promise<DocxStyles>): Promise<string> => {
  // Bound what mammoth and the paragraph count are about to inflate. Runs
  // first, before any full inflate of the package. The loaded package is kept
  // for the paragraph count, so it is read once.
  const {zip, mainPart} = await loadCheckedPackage(buffer, limits);
  await checkParagraphCount(zip, mainPart);
  const totalLimit = limits.totalSize;
  const textLimit = limits.textLength;
  // Every reference to an image converts it again, so the bytes read are
  // summed over the whole conversion and bounded here, both by the size of
  // the package and by what one conversion may hold. The images end up in the
  // pad content as data URIs, which the main thread parses, so the budget is
  // small enough to keep that parse affordable. mammoth swallows exceptions
  // thrown from this callback, so an overrun is reported after the conversion
  // instead of from inside it.
  const imageBudget = Math.min(limits.imageBytes, totalLimit);
  let imageBytes = 0;
  let imageBudgetExceeded = false;
  // Random, so that no bookmark of the document itself is taken for one of ours.
  const mark = `ep-${randomBytes(8).toString('hex')}-`;
  let paragraphs: DocxParagraph[] = [];
  const result = await mammoth.convertToHtml(
    {buffer},
    {
      // Preserve empty paragraphs so blank pad lines survive a
      // round-trip. mammoth defaults to true and drops them, which
      // collapses blank lines in the middle of a pad's content.
      ignoreEmptyParagraphs: false,
      // The style map a package carries in `mammoth/style-map` is applied to
      // the document by mammoth itself; leaving it out keeps the conversion to
      // the styles Etherpad knows.
      includeEmbeddedStyleMap: false,
      // mammoth drops underlining unless it is mapped to an element.
      styleMap: ['u => u'],
      transformDocument: (parsed: any) => {
        inspectParsedDocument(parsed);
        paragraphs = markParagraphs(parsed, mark);
        return parsed;
      },
      convertImage: mammoth.images.imgElement(async (image: any) => {
        // Nothing more is read once the budget is gone.
        if (imageBudgetExceeded) return {src: ''};
        const buf: Buffer = await image.read();
        imageBytes += buf.length;
        if (imageBytes > imageBudget) {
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
        `docx reads more than ${imageBudget} bytes of images across its references`);
  }
  const html = applyStyles(result.value || '', mark, await getStyles(paragraphs));
  // The converted HTML is parsed on the main thread, where its cost grows with
  // its length, so it is bounded before it is scanned character by character:
  // twice the text limit covers the markup around the text, base64 images are
  // four thirds of the bytes this conversion actually read, and the rest
  // leaves room for attribute values and for the markup they bring. Derived
  // from the bytes read rather than from the budget, so a document holding
  // small images is not allowed as much HTML as one holding large ones.
  const htmlLengthLimit = 2 * textLimit + Math.ceil(imageBytes * 4 / 3) +
      MAX_DOCX_ATTRIBUTE_CHARS + 1024 * 1024;
  if (html.length > htmlLengthLimit) {
    throw new DocxLimitError(
        `docx produces ${html.length} characters of HTML, limit is ${htmlLengthLimit}`);
  }
  // Bound what reaches setPadHTML: the memory used by the changeset build
  // grows with the length of the pad text and with the number of its lines,
  // not with the size of the upload.
  const counts = countHtmlLinesAndChars(html, textLimit, MAX_DOCX_PARAGRAPHS);
  if (counts.chars > textLimit) {
    throw new DocxLimitError(
        `docx produces ${counts.chars} characters of text, limit is ${textLimit}`);
  }
  if (counts.lines > MAX_DOCX_PARAGRAPHS) {
    throw new DocxLimitError(
        `docx produces ${counts.lines} lines, limit is ${MAX_DOCX_PARAGRAPHS}`);
  }
  return html;
};

// Path of the worker entry point, next to this module. It is a .ts file: the
// worker inherits the execArgv of the parent process, and Etherpad always runs
// through tsx (`--require tsx/cjs` or `--import tsx`).
const WORKER_FILE = path.join(__dirname, 'ImportDocxWorker.ts');

// Heap of the young generation and the stack of the worker. Small on purpose:
// the conversion holds its data in the old generation, which is the one the
// `importMaxDocxConversionMemory` setting bounds.
const YOUNG_GENERATION_MB = 32;
const STACK_MB = 4;

/**
 * Asks the plugins for the styles of the paragraphs and keeps those that
 * PARAGRAPH_STYLES allows. A plugin that fails does not stop the import, the
 * document only loses the formatting of the plugins.
 */
const getParagraphStyles = async (paragraphs: DocxParagraph[]): Promise<DocxStyles> => {
  // Required here and not at the top of the file: the worker does not need them.
  const log4js = require('log4js');
  const hooks = require('../../static/js/pluginfw/hooks');
  const logger = log4js.getLogger('ImportDocxNative');
  const result: DocxStyles = new Map(paragraphs.map(({index}) => [index, {}]));
  try {
    // Every plugin gets the same list, so none of them can change it.
    paragraphs.forEach(Object.freeze);
    Object.freeze(paragraphs);
    let ignored = 0;
    for (const {index, styles} of
      await hooks.aCallAll('importDocxParagraphStyles', {paragraphs})) {
      for (const [property, value] of Object.entries(styles || {})) {
        const target = result.get(index);
        if (target && PARAGRAPH_STYLES.get(property)?.includes(value as string)) {
          target[property] = value as string;
        } else if (ignored++ === 0) {
          logger.warn('importDocxParagraphStyles hook returned a style that is not supported: ' +
              JSON.stringify({index, property, value}).slice(0, 200));
        }
      }
    }
  } catch (err: any) {
    logger.error(`importDocxParagraphStyles hook failed: ${err.stack || err}`);
  }
  // Core's own alignment, for the paragraphs that no plugin takes care of.
  for (const {index, alignment} of paragraphs) {
    const align = JC_TO_CSS.get(String(alignment).toLowerCase());
    const target = result.get(index)!;
    if (align && !target['text-align']) target['text-align'] = align;
  }
  return result;
};

/**
 * Runs one conversion in a worker thread and waits for its result.
 *
 * The worker holds the whole expanded document while it converts, so neither
 * its heap nor its run time may grow without bound: a worker that passes
 * `memoryMb` or `timeLimitMs` is terminated and the conversion is refused with
 * `DocxLimitError`. Anything else that goes wrong in the worker is a plain
 * Error, which the import path reports as a failed conversion. The main thread
 * keeps answering requests throughout.
 */
const runConversionInWorker = (buffer: Buffer, limits: DocxConversionLimits,
    timeLimitMs: number, memoryMb: number): Promise<string> =>
  new Promise((resolve, reject) => {
    // The upload buffer may be a slice of a pooled allocation, so it is copied
    // into one of its own and that ArrayBuffer is transferred to the worker.
    const copy = new Uint8Array(buffer.byteLength);
    copy.set(buffer);
    let settled = false;
    let timer: ReturnType<typeof setTimeout>;
    let worker: Worker;
    // Settles exactly once: the message, the error and the exit events can all
    // arrive for one conversion.
    const finish = (err: Error|null, html?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        worker.terminate().catch(() => {});
      } catch (e) {
        // the worker is going away anyway
      }
      if (err != null) reject(err); else resolve(html as string);
    };
    try {
      worker = new Worker(WORKER_FILE, {
        workerData: {buffer: copy.buffer, limits},
        transferList: [copy.buffer],
        resourceLimits: {
          maxOldGenerationSizeMb: memoryMb,
          maxYoungGenerationSizeMb: YOUNG_GENERATION_MB,
          stackSizeMb: STACK_MB,
        },
      });
    } catch (err: any) {
      reject(err instanceof Error ? err : new Error(String(err)));
      return;
    }
    timer = setTimeout(() => {
      finish(new DocxLimitError(
          `docx conversion did not finish within the ${timeLimitMs} ms time limit`));
    }, timeLimitMs);
    worker.on('message', (msg: any) => {
      if (msg != null && Array.isArray(msg.paragraphs)) {
        // The time limit keeps running, so it covers the plugins as well.
        getParagraphStyles(msg.paragraphs).then((styles) => {
          if (!settled) worker.postMessage(styles);
        }, finish);
      } else if (msg != null && typeof msg.html === 'string') {
        finish(null, msg.html);
      } else if (msg != null && msg.error != null) {
        const message = String(msg.error.message ?? '');
        finish(msg.error.name === 'DocxLimitError'
            ? new DocxLimitError(message) : new Error(message));
      } else {
        finish(new Error('docx conversion worker sent no result'));
      }
    });
    worker.on('error', (err: any) => {
      // A worker that ran out of its heap is a refusal of this import, not a
      // failure of the server.
      if (err != null && err.code === 'ERR_WORKER_OUT_OF_MEMORY') {
        finish(new DocxLimitError(
            `docx conversion used more than ${memoryMb} MB of memory`));
      } else {
        finish(err instanceof Error ? err : new Error(String(err)));
      }
    });
    worker.on('exit', (code: number) => {
      if (code !== 0) {
        finish(new Error(`docx conversion worker exited with code ${code}`));
      } else {
        finish(new Error('docx conversion worker exited without a result'));
      }
    });
  });

/**
 * Converts a .docx buffer to HTML, in a worker thread, under the limits read
 * out of the settings at call time.
 */
export const docxBufferToHtml = async (buffer: Buffer): Promise<string> => {
  // Settings is required here and not at the top of the file: the worker must
  // not load it, and the numbers are read per conversion so a changed setting
  // takes effect right away.
  const settings = require('./Settings').default;
  const limits: DocxConversionLimits = {
    totalSize: limitSetting(settings.importMaxUncompressedSize,
        DEFAULT_DOCX_LIMITS.importMaxUncompressedSize),
    documentXmlSize: limitSetting(settings.importMaxDocumentXmlSize,
        DEFAULT_DOCX_LIMITS.importMaxDocumentXmlSize),
    textLength: limitSetting(settings.importMaxDocxTextLength,
        DEFAULT_DOCX_LIMITS.importMaxDocxTextLength),
    xmlTags: limitSetting(settings.importMaxDocxXmlTags,
        DEFAULT_DOCX_LIMITS.importMaxDocxXmlTags),
    imageBytes: limitSetting(settings.importMaxDocxImageSize,
        DEFAULT_DOCX_LIMITS.importMaxDocxImageSize),
  };
  const timeLimitMs = limitSetting(settings.importMaxDocxConversionTime,
      DEFAULT_DOCX_LIMITS.importMaxDocxConversionTime);
  const memoryMb = limitSetting(settings.importMaxDocxConversionMemory,
      DEFAULT_DOCX_LIMITS.importMaxDocxConversionMemory);
  return await runConversionInWorker(buffer, limits, timeLimitMs, memoryMb);
};
