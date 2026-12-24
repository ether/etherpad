'use strict';

/**
 * Bounds on the native DOCX import path (soffice == null).
 *
 * A .docx is a zip whose XML compresses extremely well, so the compressed
 * upload size says little about what gets expanded in memory. These specs
 * cover the limits on the uncompressed contents (total and word/document.xml)
 * and on the paragraph count, the linear alignment scan, and that the limits
 * are read from settings at import time.
 */

import path from 'path';
import os from 'os';
import {promises as fs} from 'fs';

const assert = require('assert').strict;
const common = require('../common');
const padManager = require('../../../node/db/PadManager');
import settings from '../../../node/utils/Settings';
const JSZip = require('jszip');

describe(__filename, function () {
  const settingsBackup: Record<string, any> = {};
  let agent: any;
  let docxBufferToHtml: (b: Buffer) => Promise<string>;
  let DocxLimitError: any;
  let MAX_DOCX_PARAGRAPHS: number;

  // Minimal but valid package: content types, the officeDocument
  // relationship and a document.xml built from the given body.
  const CONTENT_TYPES = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n' +
      '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
      '<Default Extension="rels" ContentType=' +
      '"application/vnd.openxmlformats-package.relationships+xml"/>' +
      '<Default Extension="xml" ContentType="application/xml"/>' +
      '<Override PartName="/word/document.xml" ContentType=' +
      '"application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>' +
      '</Types>';
  const RELS = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n' +
      '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
      '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument' +
      '/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>';

  const documentXml = (body: string): string =>
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n' +
      '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">' +
      `<w:body>${body}</w:body></w:document>`;

  const paragraph = (text: string, jc?: string): string =>
      `<w:p>${jc ? `<w:pPr><w:jc w:val="${jc}"/></w:pPr>` : ''}` +
      `<w:r><w:t xml:space="preserve">${text}</w:t></w:r></w:p>`;

  const buildDocx = async (body: string): Promise<Buffer> => {
    const zip = new JSZip();
    zip.file('[Content_Types].xml', CONTENT_TYPES);
    zip.file('_rels/.rels', RELS);
    zip.file('word/document.xml', documentXml(body));
    return zip.generateAsync({
      type: 'nodebuffer', compression: 'DEFLATE', compressionOptions: {level: 9},
    });
  };

  /**
   * Rewrites the declared uncompressed size of word/document.xml in the local
   * file header (signature 0x04034b50, size at offset 22) and in the central
   * directory header (signature 0x02014b50, size at offset 24). The data
   * itself is untouched, so the headers now understate what the entry
   * inflates to.
   */
  const patchDeclaredSize = (buf: Buffer, fakeSize: number): Buffer => {
    const out = Buffer.from(buf);
    const name = 'word/document.xml';
    let off = out.indexOf(Buffer.from([0x50, 0x4b, 0x03, 0x04]));
    while (off !== -1) {
      const nameLen = out.readUInt16LE(off + 26);
      if (out.slice(off + 30, off + 30 + nameLen).toString() === name) {
        out.writeUInt32LE(fakeSize, off + 22);
      }
      off = out.indexOf(Buffer.from([0x50, 0x4b, 0x03, 0x04]), off + 4);
    }
    off = out.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
    while (off !== -1) {
      const nameLen = out.readUInt16LE(off + 28);
      if (out.slice(off + 46, off + 46 + nameLen).toString() === name) {
        out.writeUInt32LE(fakeSize, off + 24);
      }
      off = out.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]), off + 4);
    }
    return out;
  };

  const writeTmp = async (buf: Buffer): Promise<string> => {
    const file = path.join(os.tmpdir(), `docxlimits-${process.pid}-${Date.now()}.docx`);
    await fs.writeFile(file, buf);
    return file;
  };

  const seedPad = async (padId: string, text: string) => {
    try { await padManager.removePad(padId); } catch { /* noop */ }
    const pad = await padManager.getPad(padId, '\n');
    await pad.setText(text);
  };

  before(async function () {
    agent = await common.init();
    settingsBackup.soffice = settings.soffice;
    settingsBackup.importMaxUncompressedSize = settings.importMaxUncompressedSize;
    settingsBackup.importMaxDocumentXmlSize = settings.importMaxDocumentXmlSize;
    settingsBackup.importMaxDocxTextLength = settings.importMaxDocxTextLength;
    settingsBackup.importMaxDocxXmlTags = settings.importMaxDocxXmlTags;
    settings.soffice = null;
    const mod = require('../../../node/utils/ImportDocxNative');
    docxBufferToHtml = mod.docxBufferToHtml;
    DocxLimitError = mod.DocxLimitError;
    MAX_DOCX_PARAGRAPHS = mod.MAX_DOCX_PARAGRAPHS;
  });

  after(function () {
    Object.assign(settings, settingsBackup);
  });

  describe('uncompressed size limits', function () {
    // Small upload, document.xml that inflates well past the limit below.
    const inflatedBody = '<w:r><w:t xml:space="preserve">' +
        'x'.repeat(300000) + '</w:t></w:r>';
    const LIMIT = 64 * 1024;

    it('refuses a document.xml that inflates past the limit', async function () {
      settings.importMaxDocumentXmlSize = LIMIT;
      const buf = await buildDocx(inflatedBody);
      // The point of the limit: the upload itself is tiny.
      assert.ok(buf.length < 10 * 1024, `upload unexpectedly large: ${buf.length}`);
      const padId = 'testDocxLimitRefused';
      await seedPad(padId, 'KEEPME\n');
      const file = await writeTmp(buf);
      try {
        const started = Date.now();
        const res = await agent.post(`/p/${padId}/import`).attach('file', file);
        const elapsed = Date.now() - started;
        assert.strictEqual(res.status, 400, `expected 400, got ${res.status}`);
        assert.strictEqual(res.body.message, 'maxFileSize');
        assert.ok(elapsed < 2000, `refusal took ${elapsed}ms`);
        // The pad was left alone ...
        const pad = await padManager.getPad(padId);
        assert.ok(!pad.text().includes('xxx'), `pad was modified: ${pad.text()}`);
        // ... and the server still answers the next request.
        await agent.get(`/p/${padId}`).expect(200);
      } finally {
        await fs.unlink(file).catch(() => undefined);
      }
    });

    it('refuses a zip whose headers understate the inflated size', async function () {
      settings.importMaxDocumentXmlSize = LIMIT;
      const buf = patchDeclaredSize(await buildDocx(inflatedBody), 16);
      const padId = 'testDocxLimitLyingHeaders';
      await seedPad(padId, 'KEEPME\n');
      const file = await writeTmp(buf);
      try {
        const started = Date.now();
        const res = await agent.post(`/p/${padId}/import`).attach('file', file);
        const elapsed = Date.now() - started;
        assert.strictEqual(res.status, 400, `expected 400, got ${res.status}`);
        // The bound is applied to the bytes actually produced, so the file is
        // refused as too large before anything reads the entry. (Reading it
        // through jszip would fail differently, with a size-mismatch error.)
        assert.strictEqual(res.body.message, 'maxFileSize');
        assert.ok(elapsed < 2000, `refusal took ${elapsed}ms`);
        const pad = await padManager.getPad(padId);
        assert.ok(!pad.text().includes('xxx'), `pad was modified: ${pad.text()}`);
      } finally {
        await fs.unlink(file).catch(() => undefined);
      }
    });

    it('honours the setting at runtime', async function () {
      const buf = await buildDocx(inflatedBody);
      const padId = 'testDocxLimitSetting';
      await seedPad(padId, 'KEEPME\n');
      const file = await writeTmp(buf);
      try {
        settings.importMaxDocumentXmlSize = LIMIT;
        const refused = await agent.post(`/p/${padId}/import`).attach('file', file);
        assert.strictEqual(refused.status, 400);
        assert.strictEqual(refused.body.message, 'maxFileSize');

        settings.importMaxDocumentXmlSize = 10 * 1024 * 1024;
        const accepted = await agent.post(`/p/${padId}/import`)
            .attach('file', file).expect(200);
        assert.strictEqual(accepted.body.code, 0,
            `import failed: ${JSON.stringify(accepted.body)}`);
        const pad = await padManager.getPad(padId);
        assert.ok(pad.text().includes('xxx'), 'pad text missing after import');
      } finally {
        await fs.unlink(file).catch(() => undefined);
      }
    });

    it('bounds the total uncompressed size of the package', async function () {
      settings.importMaxUncompressedSize = LIMIT;
      settings.importMaxDocumentXmlSize = 10 * 1024 * 1024;
      const buf = await buildDocx(inflatedBody);
      const padId = 'testDocxLimitTotal';
      await seedPad(padId, 'KEEPME\n');
      const file = await writeTmp(buf);
      try {
        const res = await agent.post(`/p/${padId}/import`).attach('file', file);
        assert.strictEqual(res.status, 400);
        assert.strictEqual(res.body.message, 'maxFileSize');
      } finally {
        await fs.unlink(file).catch(() => undefined);
      }
    });
  });

  describe('alignment scan and paragraph cap', function () {
    // The size limits are lowered by the specs above; these ones are about
    // the paragraph count only, so they run with the configured defaults.
    before(function () {
      settings.importMaxUncompressedSize = settingsBackup.importMaxUncompressedSize;
      settings.importMaxDocumentXmlSize = settingsBackup.importMaxDocumentXmlSize;
    });

    it('rejects many unclosed <w:p> openers quickly', async function () {
      // Every opener without a closing tag used to cost a rescan of the rest
      // of the input; the walk is linear now and stops at the cap.
      const body = '<w:p>'.repeat(MAX_DOCX_PARAGRAPHS + 50000);
      const buf = await buildDocx(body);
      const started = Date.now();
      let err: any = null;
      try {
        await docxBufferToHtml(buf);
      } catch (e: any) {
        err = e;
      }
      const elapsed = Date.now() - started;
      assert.ok(err instanceof DocxLimitError,
          `expected a limit error, got ${err && err.message}`);
      assert.match(err.message, /paragraphs/);
      assert.ok(elapsed < 1000, `scan took ${elapsed}ms`);
    });

    it('rejects many unclosed <w:p> openers over HTTP quickly', async function () {
      const body = '<w:p>'.repeat(MAX_DOCX_PARAGRAPHS + 50000);
      const buf = await buildDocx(body);
      const padId = 'testDocxOpeners';
      await seedPad(padId, 'KEEPME\n');
      const file = await writeTmp(buf);
      try {
        const started = Date.now();
        const res = await agent.post(`/p/${padId}/import`).attach('file', file);
        const elapsed = Date.now() - started;
        assert.strictEqual(res.status, 400);
        assert.strictEqual(res.body.message, 'maxFileSize');
        assert.ok(elapsed < 2000, `import took ${elapsed}ms`);
      } finally {
        await fs.unlink(file).catch(() => undefined);
      }
    });

    it('refuses a document with more paragraphs than the cap', async function () {
      const body = Array.from({length: MAX_DOCX_PARAGRAPHS + 1},
          () => '<w:p><w:r><w:t>x</w:t></w:r></w:p>').join('');
      const buf = await buildDocx(body);
      const started = Date.now();
      let err: any = null;
      try {
        await docxBufferToHtml(buf);
      } catch (e: any) {
        err = e;
      }
      const elapsed = Date.now() - started;
      assert.ok(err instanceof DocxLimitError,
          `expected a limit error, got ${err && err.message}`);
      assert.match(err.message, /paragraphs/);
      assert.ok(elapsed < 2000, `took ${elapsed}ms`);
    });
  });

  describe('line count limit', function () {
    // A `<w:br/>` carries no text but becomes a line of the pad, so the number
    // of lines the converted HTML holds is bounded as well.
    before(function () {
      settings.importMaxUncompressedSize = settingsBackup.importMaxUncompressedSize;
      settings.importMaxDocumentXmlSize = settingsBackup.importMaxDocumentXmlSize;
    });

    it('refuses a document with more line breaks than the cap', async function () {
      const body = `<w:p>${'<w:r><w:br/></w:r>'.repeat(MAX_DOCX_PARAGRAPHS + 1)}</w:p>`;
      const buf = await buildDocx(body);
      const padId = 'testDocxTooManyLines';
      await seedPad(padId, 'KEEPME\n');
      const file = await writeTmp(buf);
      try {
        const started = Date.now();
        const res = await agent.post(`/p/${padId}/import`).attach('file', file);
        const elapsed = Date.now() - started;
        assert.strictEqual(res.status, 400, `expected 400, got ${res.status}`);
        assert.strictEqual(res.body.message, 'maxFileSize');
        assert.ok(elapsed < 5000, `import took ${elapsed}ms`);
        const pad = await padManager.getPad(padId);
        assert.strictEqual(pad.text(), 'KEEPME\n', `pad was modified: ${pad.text()}`);
      } finally {
        await fs.unlink(file).catch(() => undefined);
      }
    });

    it('imports a document with a few line breaks as separate lines', async function () {
      const buf = await buildDocx(
          '<w:p><w:r><w:t xml:space="preserve">a</w:t><w:br/>' +
          '<w:t>b</w:t></w:r></w:p>');
      const html = await docxBufferToHtml(buf);
      assert.match(html, /<p>a<br \/>b<\/p>/, html);

      const padId = 'testDocxFewLineBreaks';
      await seedPad(padId, 'KEEPME\n');
      const file = await writeTmp(buf);
      try {
        const res = await agent.post(`/p/${padId}/import`).attach('file', file)
            .expect(200);
        assert.strictEqual(res.body.code, 0, JSON.stringify(res.body));
        const pad = await padManager.getPad(padId);
        assert.match(pad.text(), /^a\nb$/m, `pad text: ${JSON.stringify(pad.text())}`);
      } finally {
        await fs.unlink(file).catch(() => undefined);
      }
    });
  });

  describe('documents under the limits', function () {
    before(function () {
      settings.importMaxUncompressedSize = settingsBackup.importMaxUncompressedSize;
      settings.importMaxDocumentXmlSize = settingsBackup.importMaxDocumentXmlSize;
    });

    it('imports a normal docx and keeps paragraph alignment', async function () {
      const buf = await buildDocx(
          paragraph('Centered line', 'center') +
          paragraph('Right line', 'right') +
          paragraph('Plain line'));
      const html = await docxBufferToHtml(buf);
      assert.match(html, /<p[^>]*style="[^"]*text-align:center/, html);
      assert.match(html, /<p[^>]*style="[^"]*text-align:right/, html);
      assert.match(html, /<p>Plain line<\/p>/, html);

      const padId = 'testDocxUnderLimits';
      await seedPad(padId, 'KEEPME\n');
      const file = await writeTmp(buf);
      try {
        const res = await agent.post(`/p/${padId}/import`).attach('file', file)
            .expect(200);
        assert.strictEqual(res.body.code, 0, JSON.stringify(res.body));
        const pad = await padManager.getPad(padId);
        assert.match(pad.text(), /Centered line/);
        assert.match(pad.text(), /Right line/);
      } finally {
        await fs.unlink(file).catch(() => undefined);
      }
    });

    it('refuses a document whose text is over the limit', async function () {
      // The memory used by the pad content build grows with the length of the
      // text, so the converted output is bounded as well.
      const TEXT_LIMIT = 1024;
      settings.importMaxDocxTextLength = TEXT_LIMIT;
      const buf = await buildDocx(paragraph('y'.repeat(TEXT_LIMIT + 500)));
      const padId = 'testDocxTextTooLong';
      await seedPad(padId, 'KEEPME\n');
      const file = await writeTmp(buf);
      try {
        const res = await agent.post(`/p/${padId}/import`).attach('file', file);
        assert.strictEqual(res.status, 400, `expected 400, got ${res.status}`);
        assert.strictEqual(res.body.message, 'maxFileSize');
        const pad = await padManager.getPad(padId);
        assert.ok(!pad.text().includes('yyy'), `pad was modified: ${pad.text()}`);
      } finally {
        await fs.unlink(file).catch(() => undefined);
        settings.importMaxDocxTextLength = settingsBackup.importMaxDocxTextLength;
      }
    });

    it('imports a document whose text is just under the limit', async function () {
      const TEXT_LIMIT = 1024;
      settings.importMaxDocxTextLength = TEXT_LIMIT;
      const buf = await buildDocx(paragraph('z'.repeat(TEXT_LIMIT - 100)));
      const padId = 'testDocxTextUnderLimit';
      await seedPad(padId, 'KEEPME\n');
      const file = await writeTmp(buf);
      try {
        const res = await agent.post(`/p/${padId}/import`).attach('file', file)
            .expect(200);
        assert.strictEqual(res.body.code, 0, JSON.stringify(res.body));
        const pad = await padManager.getPad(padId);
        assert.ok(pad.text().includes('zzz'), 'pad text missing after import');
      } finally {
        await fs.unlink(file).catch(() => undefined);
        settings.importMaxDocxTextLength = settingsBackup.importMaxDocxTextLength;
      }
    });

    it('imports a moderately large docx under the default limits', async function () {
      const body = Array.from({length: 20000}, (_, i) =>
          paragraph(`Line ${i}`, i % 3 === 0 ? 'center' : undefined)).join('');
      const buf = await buildDocx(body);
      const padId = 'testDocxModeratelyLarge';
      await seedPad(padId, 'KEEPME\n');
      const file = await writeTmp(buf);
      try {
        const res = await agent.post(`/p/${padId}/import`).attach('file', file)
            .expect(200);
        assert.strictEqual(res.body.code, 0, JSON.stringify(res.body));
        const pad = await padManager.getPad(padId);
        assert.match(pad.text(), /Line 0/);
        assert.match(pad.text(), /Line 19999/);
      } finally {
        await fs.unlink(file).catch(() => undefined);
      }
    });
  });

  describe('XML element count limit', function () {
    // The memory used by the conversion grows with the number of XML elements
    // mammoth builds a tree for, not only with the size of the file: a small
    // document.xml made of many runs has to be refused as well.
    const TAG_LIMIT = 2000;
    const RUN = '<w:r><w:t xml:space="preserve">a</w:t></w:r>';

    const buildPackage = async (parts: Record<string, string>): Promise<Buffer> => {
      const zip = new JSZip();
      zip.file('[Content_Types].xml', CONTENT_TYPES);
      zip.file('_rels/.rels', RELS);
      for (const name of Object.keys(parts)) zip.file(name, parts[name]);
      return zip.generateAsync({
        type: 'nodebuffer', compression: 'DEFLATE', compressionOptions: {level: 9},
      });
    };

    it('refuses a document whose XML holds more elements than the limit', async function () {
      settings.importMaxDocxXmlTags = TAG_LIMIT;
      // Ten paragraphs holding thousands of runs: a small file, a large
      // element count.
      const body = Array.from({length: 10}, () => `<w:p>${RUN.repeat(500)}</w:p>`).join('');
      const buf = await buildPackage({'word/document.xml': documentXml(body)});
      const padId = 'testDocxTooManyElements';
      await seedPad(padId, 'KEEPME\n');
      const file = await writeTmp(buf);
      try {
        const started = Date.now();
        const res = await agent.post(`/p/${padId}/import`).attach('file', file);
        const elapsed = Date.now() - started;
        assert.strictEqual(res.status, 400, `expected 400, got ${res.status}`);
        assert.strictEqual(res.body.message, 'maxFileSize');
        assert.ok(elapsed < 2000, `import took ${elapsed}ms`);
        const pad = await padManager.getPad(padId);
        assert.strictEqual(pad.text(), 'KEEPME\n', `pad was modified: ${pad.text()}`);
        // The server is still answering right after the refusal.
        const okBuf = await buildDocx(paragraph('Still here'));
        const okFile = await writeTmp(okBuf);
        try {
          const okRes = await agent.post(`/p/${padId}/import`).attach('file', okFile)
              .expect(200);
          assert.strictEqual(okRes.body.code, 0, JSON.stringify(okRes.body));
        } finally {
          await fs.unlink(okFile).catch(() => undefined);
        }
      } finally {
        await fs.unlink(file).catch(() => undefined);
        settings.importMaxDocxXmlTags = settingsBackup.importMaxDocxXmlTags;
      }
    });

    it('refuses the same in another XML part of the package', async function () {
      settings.importMaxDocxXmlTags = TAG_LIMIT;
      // word/document.xml stays tiny; the runs live in word/footnotes.xml,
      // which is parsed as well. Twelve hundred runs are 2400 element start
      // tags, above the limit below.
      const footnotes = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n' +
          '<w:footnotes xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">' +
          `<w:footnote id="1">${RUN.repeat(1200)}</w:footnote></w:footnotes>`;
      const buf = await buildPackage({
        'word/document.xml': documentXml(paragraph('Tiny')),
        'word/footnotes.xml': footnotes,
      });
      const padId = 'testDocxTooManyElementsOtherPart';
      await seedPad(padId, 'KEEPME\n');
      const file = await writeTmp(buf);
      try {
        const res = await agent.post(`/p/${padId}/import`).attach('file', file);
        assert.strictEqual(res.status, 400, `expected 400, got ${res.status}`);
        assert.strictEqual(res.body.message, 'maxFileSize');
        const pad = await padManager.getPad(padId);
        assert.strictEqual(pad.text(), 'KEEPME\n', `pad was modified: ${pad.text()}`);
      } finally {
        await fs.unlink(file).catch(() => undefined);
        settings.importMaxDocxXmlTags = settingsBackup.importMaxDocxXmlTags;
      }
    });

    it('counts element start tags only, not closing tags', async function () {
      settings.importMaxDocxXmlTags = 100;
      // Forty runs hold 80 element start tags, 83 with the paragraph and the
      // document/body wrappers, while the same part holds 166 '<' bytes once
      // the closing tags are counted. Only the starts count towards the limit.
      const buf = await buildDocx(`<w:p>${RUN.repeat(40)}</w:p>`);
      const padId = 'testDocxElementStartsOnly';
      await seedPad(padId, 'KEEPME\n');
      const file = await writeTmp(buf);
      try {
        const res = await agent.post(`/p/${padId}/import`).attach('file', file)
            .expect(200);
        assert.strictEqual(res.body.code, 0, JSON.stringify(res.body));
        const pad = await padManager.getPad(padId);
        assert.ok(pad.text().includes('a'.repeat(40)), `pad text: ${pad.text()}`);
      } finally {
        await fs.unlink(file).catch(() => undefined);
        settings.importMaxDocxXmlTags = settingsBackup.importMaxDocxXmlTags;
      }
    });

    it('imports a document whose element count is just under the limit', async function () {
      settings.importMaxDocxXmlTags = TAG_LIMIT;
      const buf = await buildDocx(`<w:p>${RUN.repeat(20)}</w:p>`);
      const padId = 'testDocxElementsUnderLimit';
      await seedPad(padId, 'KEEPME\n');
      const file = await writeTmp(buf);
      try {
        const res = await agent.post(`/p/${padId}/import`).attach('file', file)
            .expect(200);
        assert.strictEqual(res.body.code, 0, JSON.stringify(res.body));
        const pad = await padManager.getPad(padId);
        assert.match(pad.text(), /aaaa/);
      } finally {
        await fs.unlink(file).catch(() => undefined);
        settings.importMaxDocxXmlTags = settingsBackup.importMaxDocxXmlTags;
      }
    });
  });

  describe('default limits', function () {
    // The defaults are sized so that a document the length of the whole King
    // James Bible imports (about 8.3 MB of content, 7.4 MB of document.xml,
    // 4.3 million characters of text, 246 thousand element start tags and
    // 32 thousand paragraphs). Each spec below passes exactly one of the
    // defaults and checks that the others are still under it.

    const RUN = '<w:r><w:t xml:space="preserve">a</w:t></w:r>';

    // Imports over HTTP with the configured defaults untouched.
    const importOk = async (buf: Buffer, padId: string): Promise<any> => {
      await seedPad(padId, 'KEEPME\n');
      const file = await writeTmp(buf);
      try {
        return await agent.post(`/p/${padId}/import`).attach('file', file).expect(200);
      } finally {
        await fs.unlink(file).catch(() => undefined);
      }
    };

    const importRefused = async (buf: Buffer, padId: string): Promise<void> => {
      await seedPad(padId, 'KEEPME\n');
      const file = await writeTmp(buf);
      try {
        const res = await agent.post(`/p/${padId}/import`).attach('file', file);
        assert.strictEqual(res.status, 400, `expected 400, got ${res.status}`);
        assert.strictEqual(res.body.message, 'maxFileSize');
        const pad = await padManager.getPad(padId);
        assert.strictEqual(pad.text(), 'KEEPME\n', `pad was modified: ${pad.text()}`);
      } finally {
        await fs.unlink(file).catch(() => undefined);
      }
    };

    it('refuses a document.xml over the default limit', async function () {
      // 9.5 MB of document.xml is over the 9 MB default; the rest of the
      // package stays well under the 50 MB total default.
      const body = `<w:p><w:r><w:t xml:space="preserve">${'w'.repeat(9500000)}` +
          '</w:t></w:r></w:p>';
      const xml = documentXml(body);
      assert.ok(Buffer.byteLength(xml) > settings.importMaxDocumentXmlSize,
          `document.xml unexpectedly small: ${Buffer.byteLength(xml)}`);
      const buf = await buildDocx(body);
      await importRefused(buf, 'testDocxDefaultDocumentXml');
    });

    it('refuses a package whose contents exceed the default total limit', async function () {
      // word/document.xml stays at 2 MB, under its own limit; the total goes
      // over the 50 MB default through a non-XML part of the package. That
      // part is one repeated byte, so the compressed upload stays far below
      // importMaxFileSize and the total-size check is what refuses it.
      const docXml = documentXml(
          `<w:p><w:r><w:t xml:space="preserve">${'d'.repeat(2000000)}</w:t></w:r></w:p>`);
      assert.ok(Buffer.byteLength(docXml) < settings.importMaxDocumentXmlSize,
          `document.xml unexpectedly large: ${Buffer.byteLength(docXml)}`);
      const zip = new JSZip();
      zip.file('[Content_Types].xml', CONTENT_TYPES);
      zip.file('_rels/.rels', RELS);
      zip.file('word/document.xml', docXml);
      zip.file('word/media/blob.bin', Buffer.alloc(50 * 1024 * 1024, 0x7a));
      const buf = await zip.generateAsync({
        type: 'nodebuffer', compression: 'DEFLATE', compressionOptions: {level: 9},
      });
      assert.ok(buf.length < settings.importMaxFileSize,
          `upload unexpectedly large: ${buf.length}`);
      await importRefused(buf, 'testDocxDefaultTotalSize');
    });

    it('refuses a document with more paragraphs than the default cap', async function () {
      const body = Array.from({length: MAX_DOCX_PARAGRAPHS + 1},
          () => '<w:p><w:r><w:t>x</w:t></w:r></w:p>').join('');
      const buf = await buildDocx(body);
      await importRefused(buf, 'testDocxDefaultParagraphs');
    });

    it('imports a document just under the default paragraph cap', async function () {
      const body = Array.from({length: MAX_DOCX_PARAGRAPHS - 1000}, (_, i) =>
          `<w:p><w:r><w:t xml:space="preserve">Line ${i}</w:t></w:r></w:p>`).join('');
      const buf = await buildDocx(body);
      const padId = 'testDocxDefaultParagraphsUnder';
      const res = await importOk(buf, padId);
      assert.strictEqual(res.body.code, 0, JSON.stringify(res.body));
      const pad = await padManager.getPad(padId);
      assert.match(pad.text(), /Line 0/);
      assert.match(pad.text(), new RegExp(`Line ${MAX_DOCX_PARAGRAPHS - 1001}`));
    });

    it('refuses a document with more XML element start tags than the default limit',
        async function () {
          // 1500 paragraphs of 101 runs hold about 304 thousand element start
          // tags, over the 300 thousand default, while document.xml stays at
          // about 6.7 MB, under both size defaults.
          const body = Array.from({length: 1500}, () => `<w:p>${RUN.repeat(101)}</w:p>`).join('');
          const xml = documentXml(body);
          assert.ok(Buffer.byteLength(xml) < settings.importMaxDocumentXmlSize,
              `document.xml unexpectedly large: ${Buffer.byteLength(xml)}`);
          const buf = await buildDocx(body);
          await importRefused(buf, 'testDocxDefaultElements');
        });

    it('refuses a document whose text is longer than the default limit', async function () {
      // Two thousand paragraphs of 2800 characters produce 5.6 million
      // characters of text, over the 5.5 million default, in a document.xml
      // of about 5.7 MB, under both size defaults.
      const body = Array.from({length: 2000}, () =>
          `<w:p><w:r><w:t xml:space="preserve">${'q'.repeat(2800)}</w:t></w:r></w:p>`).join('');
      const xml = documentXml(body);
      assert.ok(Buffer.byteLength(xml) < settings.importMaxDocumentXmlSize,
          `document.xml unexpectedly large: ${Buffer.byteLength(xml)}`);
      const buf = await buildDocx(body);
      await importRefused(buf, 'testDocxDefaultTextLength');
    });
  });
});
