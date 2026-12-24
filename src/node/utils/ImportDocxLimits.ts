'use strict';
/**
 * Default values of the .docx import limits, kept in one place so that
 * Settings.ts and the conversion core cannot drift apart: both read them from
 * here, and the specs compare the two.
 *
 * The values are deliberately generous - a normal large document has to keep
 * importing - they only bound what a single upload may cost. See the comment
 * of each setting in Settings.ts for what it bounds.
 */
export const DEFAULT_DOCX_LIMITS = {
  // Total uncompressed size of the package, bytes.
  importMaxUncompressedSize: 50 * 1024 * 1024,
  // Uncompressed size of the main document part, bytes.
  importMaxDocumentXmlSize: 9 * 1024 * 1024,
  // Characters of text the conversion may produce.
  importMaxDocxTextLength: 5500000,
  // XML element start tags across all parts of the package.
  importMaxDocxXmlTags: 300000,
  // Bytes of images read during one conversion.
  importMaxDocxImageSize: 10 * 1024 * 1024,
  // Wall-clock time limit of one conversion, milliseconds.
  importMaxDocxConversionTime: 15000,
  // Heap limit of the conversion worker, megabytes.
  importMaxDocxConversionMemory: 512,
};

export type DocxLimitName = keyof typeof DEFAULT_DOCX_LIMITS;

/**
 * Upper bound on the number of native .docx imports that may be running or
 * waiting for their turn at once. Each one holds the queue while its
 * conversion runs, and that run is bounded by `importMaxDocxConversionTime`,
 * so this keeps a burst of uploads from waiting an unbounded amount of time.
 * A real user imports one file at a time.
 */
export const MAX_CONCURRENT_DOCX_IMPORTS = 4;
