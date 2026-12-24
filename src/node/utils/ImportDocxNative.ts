'use strict';

const mammoth = require('mammoth');
const JSZip = require('jszip');
import zlib from 'node:zlib';
import settings from './Settings';

// mammoth strips paragraph alignment (<w:jc>) when it converts a docx to
// HTML; it has no equivalent style-mapping for justification. To keep
// alignment through the round-trip we walk the docx's document.xml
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
 * paragraphs (`<w:p>` elements) of a single document.xml, and the lines the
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

// Zip compression method markers as jszip stores them.
const DEFLATE_MAGIC = '\x08\x00';
const STORED_MAGIC = '\x00\x00';

const DOCUMENT_XML_PATH = 'word/document.xml';

const isDocumentXml = (name: string): boolean => name.toLowerCase() === DOCUMENT_XML_PATH;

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
// Bytes that follow '<' in something that is not an element start: '</' closes
// an element, '<?' opens a processing instruction and '<!' a declaration or a
// comment. Only element starts are counted.
const NOT_ELEMENT_START_BYTES = [0x2f /* / */, 0x3f /* ? */, 0x21 /* ! */];

const isNotElementStart = (c: number): boolean =>
    NOT_ELEMENT_START_BYTES.indexOf(c) !== -1;

/**
 * Whether a part is XML that mammoth parses into an element tree (.xml parts
 * such as document.xml, styles.xml, footnotes.xml, and the .rels files).
 */
const isXmlPart = (name: string): boolean => {
  const lower = name.toLowerCase();
  return lower.endsWith('.xml') || lower.endsWith('.rels');
};

/**
 * Number of element start tags a chunk of XML holds, i.e. the '<' bytes that
 * open an element (closing tags, processing instructions and comments do not
 * count). Counted per chunk while the data flows through, so nothing is kept.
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
    if (!isNotElementStart(bytes[0])) count++;
    pos = 1;
  }
  for (;;) {
    const i = bytes.indexOf(TAG_START_BYTE, pos);
    if (i < 0) return count;
    if (i + 1 === bytes.length) {
      counters.pendingOpen = true;
      return count;
    }
    if (!isNotElementStart(bytes[i + 1])) count++;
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
 * chunks. For an XML part the same pass also adds the element count to
 * `counters.elements`, stopping as soon as `tagBudget` has been passed.
 */
const measureInflatedSize = (compressed: Uint8Array, budget: number, name: string,
    countTags: boolean, tagBudget: number, counters: PackageCounters): Promise<number> =>
  new Promise((resolve, reject) => {
    const stream = zlib.createInflateRaw();
    let total = 0;
    stream.on('data', (chunk: Buffer) => {
      total += chunk.length;
      if (countTags) {
        counters.elements += countElementStarts(chunk, counters);
        if (counters.elements > tagBudget) {
          stream.destroy();
          reject(new DocxLimitError(
              `docx has more than ${tagBudget} XML elements across its parts`));
          return;
        }
      }
      if (total > budget) {
        stream.destroy();
        reject(new DocxLimitError(
            `docx entry "${name}" inflates past the allowed uncompressed size (${
                budget} bytes)`));
        return;
      }
      // chunk is dropped: only the counts are needed.
    });
    stream.on('error', reject);
    stream.on('end', () => resolve(total));
    stream.end(compressed);
  });

const inflatedSizeOfEntry = async (name: string, entry: any, budget: number,
    countTags: boolean, tagBudget: number, counters: PackageCounters): Promise<number> => {
  const data = entry && entry._data;
  if (!data) return 0;
  const declared = declaredSizeOf(entry);
  const content = data.compressedContent;
  const magic = data.compression && data.compression.magic;
  if (magic === STORED_MAGIC) {
    // A stored entry is its own uncompressed content.
    const size = content ? content.byteLength : declared;
    if (countTags && content) counters.elements += countElementStarts(toBytes(content), counters);
    return size;
  }
  if (magic !== DEFLATE_MAGIC || !content) {
    // An unsupported compression method cannot be measured here; the
    // declared-size gate above is all that is available for it.
    return declared;
  }
  return await measureInflatedSize(toBytes(content), budget, name, countTags, tagBudget,
      counters);
};

/**
 * Refuses a docx whose entries are too large before anything else touches
 * them.
 *
 * Two gates: first the sizes the zip headers declare (cheap, no inflation),
 * then the bytes actually produced while inflating every entry - mammoth
 * reads the package through jszip itself, so every entry has to be covered,
 * not just document.xml. Both the total across all entries
 * (`importMaxUncompressedSize`) and document.xml alone
 * (`importMaxDocumentXmlSize`) are bounded.
 *
 * The same pass also counts the XML element start tags of every XML part
 * (`importMaxDocxXmlTags`): the memory mammoth needs grows with the number of
 * elements it builds a tree for, not only with the size of the file, so a
 * small document.xml holding many runs has to be refused as well.
 */
const checkDocxLimits = async (buffer: Buffer): Promise<void> => {
  const totalLimit = settings.importMaxUncompressedSize;
  const documentXmlLimit = settings.importMaxDocumentXmlSize;
  const tagLimit = settings.importMaxDocxXmlTags;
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
    if (isDocumentXml(name) && declared > documentXmlLimit) {
      throw new DocxLimitError(
          `docx ${DOCUMENT_XML_PATH} declares ${declared} bytes, limit is ${documentXmlLimit}`);
    }
  }

  let actualTotal = 0;
  for (const name of names) {
    const entry = zip.files[name];
    if (entry.dir) continue;
    const remaining = totalLimit - actualTotal;
    const budget = Math.max(0, isDocumentXml(name)
        ? Math.min(documentXmlLimit, remaining) : remaining);
    const size = await inflatedSizeOfEntry(name, entry, budget, isXmlPart(name), tagLimit,
        counters);
    actualTotal += size;
    if (counters.elements > tagLimit) {
      throw new DocxLimitError(
          `docx has more than ${tagLimit} XML elements across its parts`);
    }
    if (actualTotal > totalLimit) {
      throw new DocxLimitError(
          `docx inflates to ${actualTotal} bytes, limit is ${totalLimit}`);
    }
    if (isDocumentXml(name) && size > documentXmlLimit) {
      throw new DocxLimitError(
          `docx ${DOCUMENT_XML_PATH} inflates to ${size} bytes, limit is ${documentXmlLimit}`);
    }
  }
};

// The character after "<w:p" decides whether it opens a paragraph: the old
// regex used \b here, so <w:pPr>, <w:proofErr> & friends were skipped.
const isNameChar = (c: string): boolean =>
    (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c === '_';

/**
 * Number of paragraphs (`<w:p>` elements) of a document.xml.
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
 * Alignment of every paragraph of a document.xml, in document order.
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

const extractAlignmentMap = async (buffer: Buffer): Promise<Array<string|null>> => {
  try {
    const zip = await JSZip.loadAsync(buffer);
    const file = zip.file(DOCUMENT_XML_PATH);
    if (!file) return [];
    const xml: string = await file.async('text');
    return collectAlignments(xml);
  } catch (err: any) {
    // A limit that was hit is a refusal, not a best-effort fallback.
    if (err instanceof DocxLimitError) throw err;
    // Best-effort — if the docx structure is anything other than a
    // standard document.xml, fall back to no alignment.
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
  // Bound what mammoth and the alignment walk are about to inflate. Runs
  // first, before any full inflate of the package.
  await checkDocxLimits(buffer);
  const aligns = await extractAlignmentMap(buffer);
  const result = await mammoth.convertToHtml(
    {buffer},
    {
      // Preserve empty paragraphs so blank pad lines survive a
      // round-trip. mammoth defaults to true and drops them, which
      // collapses blank lines in the middle of a pad's content.
      ignoreEmptyParagraphs: false,
      convertImage: mammoth.images.imgElement(async (image: any) => {
        const buf: Buffer = await image.read();
        const contentType = image.contentType || 'application/octet-stream';
        return {src: `data:${contentType};base64,${buf.toString('base64')}`};
      }),
    },
  );
  let html: string = result.value || '';
  // Bound what reaches setPadHTML: the memory used by the changeset build
  // grows with the length of the pad text and with the number of its lines,
  // not with the size of the upload.
  const textLimit = settings.importMaxDocxTextLength;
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
