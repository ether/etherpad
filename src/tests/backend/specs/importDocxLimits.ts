'use strict';

/**
 * Bounds on the native DOCX import path (soffice == null).
 *
 * A .docx is a zip whose XML compresses extremely well, so the compressed
 * upload size says little about what gets expanded in memory. These specs
 * cover the limits on the uncompressed contents (total and word/document.xml)
 * and on the paragraph count, the linear alignment scan, the conversion worker
 * (its heap and its time limit) and that the limits are read from settings at
 * import time.
 */

import path from 'path';
import os from 'os';
import {promises as fs} from 'fs';
import {spawn} from 'node:child_process';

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
  let MAX_DOCX_ZIP_ENTRIES: number;
  let MAX_DOCX_ATTRIBUTE_LENGTH: number;
  let MAX_DOCX_ATTRIBUTE_CHARS: number;
  let MAX_CONCURRENT_DOCX_IMPORTS: number;
  let MAX_DOCX_IMPORTS_PER_CLIENT: number;
  let DEFAULT_DOCX_LIMITS: Record<string, number>;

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
  const patchDeclaredSize = (buf: Buffer, fakeSize: number,
      name = 'word/document.xml'): Buffer => {
    const out = Buffer.from(buf);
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

  /**
   * Lets the specs below send imports that look as if they came from different
   * client addresses, and returns the function that takes it back.
   *
   * The per-client bound keys on req.ip, which follows X-Forwarded-For only
   * while express has 'trust proxy' enabled - and that is read when the server
   * starts, so it cannot be turned on from here (socket.io also replaces the
   * server's request listeners when it attaches). A listener put in front of
   * them therefore copies an `X-Test-Client-Address` header onto req.ip before
   * anything looks at it. Requests without that header keep the address they
   * really come from, which is the same for the whole test run.
   */
  const useDistinctClients = (): () => void => {
    const expressHooks = require('../../../node/hooks/express');
    const server = expressHooks.server;
    assert.ok(server != null, 'the HTTP server is not running');
    // Listeners of the server's 'request' event take the request and the
    // response only; the others are still called afterwards.
    const listener = (req: any) => {
      const address = req.headers?.['x-test-client-address'];
      if (typeof address === 'string' && address !== '') {
        Object.defineProperty(req, 'ip', {value: address, configurable: true});
      }
    };
    server.prependListener('request', listener);
    return () => { server.removeListener('request', listener); };
  };

  const clientHeader = (address: string): Record<string, string> =>
      ({'X-Test-Client-Address': address});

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
    settingsBackup.importMaxDocxImageSize = settings.importMaxDocxImageSize;
    settingsBackup.importMaxDocxConversionTime = settings.importMaxDocxConversionTime;
    settingsBackup.importMaxDocxConversionMemory = settings.importMaxDocxConversionMemory;
    settings.soffice = null;
    const mod = require('../../../node/utils/ImportDocxNative');
    const limits = require('../../../node/utils/ImportDocxLimits');
    docxBufferToHtml = mod.docxBufferToHtml;
    DocxLimitError = mod.DocxLimitError;
    MAX_DOCX_PARAGRAPHS = mod.MAX_DOCX_PARAGRAPHS;
    MAX_DOCX_ZIP_ENTRIES = mod.MAX_DOCX_ZIP_ENTRIES;
    MAX_DOCX_ATTRIBUTE_LENGTH = mod.MAX_DOCX_ATTRIBUTE_LENGTH;
    MAX_DOCX_ATTRIBUTE_CHARS = mod.MAX_DOCX_ATTRIBUTE_CHARS;
    MAX_CONCURRENT_DOCX_IMPORTS = limits.MAX_CONCURRENT_DOCX_IMPORTS;
    MAX_DOCX_IMPORTS_PER_CLIENT = limits.MAX_DOCX_IMPORTS_PER_CLIENT;
    DEFAULT_DOCX_LIMITS = limits.DEFAULT_DOCX_LIMITS;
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

    it('imports a normal docx', async function () {
      const buf = await buildDocx(
          paragraph('Centered line', 'center') +
          paragraph('Right line', 'right') +
          paragraph('Plain line'));
      const html = await docxBufferToHtml(buf);
      // A plugin, such as ep_align, may add a style to these two.
      assert.match(html, /<p[^>]*>Centered line<\/p>/, html);
      assert.match(html, /<p[^>]*>Right line<\/p>/, html);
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

    it('counts processing instructions towards the element limit', async function () {
      settings.importMaxDocxXmlTags = TAG_LIMIT;
      try {
        // word/document.xml stays tiny; word/styles.xml holds 2500 processing
        // instructions. The parser builds a node for each of them, so they cost
        // as much memory as an element does, and are counted as well.
        const styles = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n' +
            '<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">' +
            '<?a?>'.repeat(2500) + '</w:styles>';
        const buf = await buildPackage({
          'word/document.xml': documentXml(paragraph('Tiny')),
          'word/styles.xml': styles,
        });
        assert.ok(buf.length < 16 * 1024, `upload unexpectedly large: ${buf.length}`);
        let err: any = null;
        try {
          await docxBufferToHtml(buf);
        } catch (e: any) {
          err = e;
        }
        assert.ok(err instanceof DocxLimitError,
            `expected a limit error, got ${err && err.message}`);
        assert.match(err.message, /XML elements/);
      } finally {
        settings.importMaxDocxXmlTags = settingsBackup.importMaxDocxXmlTags;
      }
    });

    it('counts comments towards the element limit', async function () {
      settings.importMaxDocxXmlTags = TAG_LIMIT;
      try {
        // The same for comments: 2500 of them in another part of the package.
        const styles = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n' +
            '<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">' +
            '<!-- -->'.repeat(2500) + '</w:styles>';
        const buf = await buildPackage({
          'word/document.xml': documentXml(paragraph('Tiny')),
          'word/styles.xml': styles,
        });
        assert.ok(buf.length < 16 * 1024, `upload unexpectedly large: ${buf.length}`);
        let err: any = null;
        try {
          await docxBufferToHtml(buf);
        } catch (e: any) {
          err = e;
        }
        assert.ok(err instanceof DocxLimitError,
            `expected a limit error, got ${err && err.message}`);
        assert.match(err.message, /XML elements/);
      } finally {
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

  describe('main document part named by the package relationships', function () {
    // mammoth takes the main document part from the officeDocument
    // relationship in _rels/.rels, whatever that part is called, so the
    // limits on the document text have to follow the part it names.
    const MINIMAL_CONTENT_TYPES = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n' +
        '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
        '<Default Extension="rels" ContentType=' +
        '"application/vnd.openxmlformats-package.relationships+xml"/>' +
        '<Default Extension="xml" ContentType="application/xml"/>' +
        '</Types>';
    const rootRels = (target: string): string =>
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n' +
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
        '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument' +
        '/2006/relationships/officeDocument" Target="' + target + '"/></Relationships>';

    const buildPackageWithMainPart = async (mainPartName: string, body: string,
        extra: Record<string, any> = {}): Promise<Buffer> => {
      const zip = new JSZip();
      zip.file('[Content_Types].xml', MINIMAL_CONTENT_TYPES);
      zip.file('_rels/.rels', rootRels(mainPartName));
      zip.file(mainPartName, documentXml(body));
      for (const name of Object.keys(extra)) zip.file(name, extra[name]);
      return zip.generateAsync({
        type: 'nodebuffer', compression: 'DEFLATE', compressionOptions: {level: 9},
      });
    };

    it('imports a main part whose name comes from the relationships', async function () {
      const buf = await buildPackageWithMainPart('word/main.dat',
          paragraph('Centered line', 'center') + paragraph('Right line', 'right') +
          paragraph('Plain line'));
      const html = await docxBufferToHtml(buf);
      // A plugin, such as ep_align, may add a style to these two.
      assert.match(html, /<p[^>]*>Centered line<\/p>/, html);
      assert.match(html, /<p[^>]*>Right line<\/p>/, html);
      assert.match(html, /<p>Plain line<\/p>/, html);

      const padId = 'testDocxRenamedMainPart';
      await seedPad(padId, 'KEEPME\n');
      const file = await writeTmp(buf);
      try {
        const res = await agent.post(`/p/${padId}/import`).attach('file', file).expect(200);
        assert.strictEqual(res.body.code, 0, JSON.stringify(res.body));
        const pad = await padManager.getPad(padId);
        assert.match(pad.text(), /Centered line/);
      } finally {
        await fs.unlink(file).catch(() => undefined);
      }
    });

    it('refuses a renamed main part over the paragraph cap', async function () {
      const body = Array.from({length: MAX_DOCX_PARAGRAPHS + 1},
          () => '<w:p><w:r><w:t>x</w:t></w:r></w:p>').join('');
      const buf = await buildPackageWithMainPart('word/main.dat', body);
      let err: any = null;
      try {
        await docxBufferToHtml(buf);
      } catch (e: any) {
        err = e;
      }
      assert.ok(err instanceof DocxLimitError,
          `expected a limit error, got ${err && err.message}`);
      assert.match(err.message, /paragraphs/);
    });

    it('refuses a renamed main part holding more elements than the limit',
        async function () {
          // The part is not called .xml, and its name says nothing about what
          // it holds: the element count covers every entry of the package.
          settings.importMaxDocxXmlTags = 2000;
          try {
            const RUN = '<w:r><w:t xml:space="preserve">a</w:t></w:r>';
            const body = Array.from({length: 10}, () => `<w:p>${RUN.repeat(500)}</w:p>`).join('');
            const buf = await buildPackageWithMainPart('word/main.dat', body);
            let err: any = null;
            try {
              await docxBufferToHtml(buf);
            } catch (e: any) {
              err = e;
            }
            assert.ok(err instanceof DocxLimitError,
                `expected a limit error, got ${err && err.message}`);
            assert.match(err.message, /XML elements/);
          } finally {
            settings.importMaxDocxXmlTags = settingsBackup.importMaxDocxXmlTags;
          }
        });
  });

  describe('repeated references inside a document', function () {
    // One image, one footnote or one hyperlink target can be referenced many
    // times, and each reference converts it again, so the output grows without
    // the package growing.
    const RELNS = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
    // The markup below refers to relationships and to VML shapes, so the
    // document part declares those namespaces as well.
    const namespacedDocumentXml = (body: string): string =>
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n' +
        '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"' +
        ` xmlns:r="${RELNS}" xmlns:v="urn:schemas-microsoft-com:vml"` +
        ' xmlns:o="urn:schemas-microsoft-com:office:office">' +
        `<w:body>${body}</w:body></w:document>`;
    const IMAGE_RELS = (items: string): string =>
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n' +
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
        items + '</Relationships>';

    const buildImageDocx = async (references: number, imageBytes: number): Promise<Buffer> => {
      const zip = new JSZip();
      zip.file('[Content_Types].xml', CONTENT_TYPES);
      zip.file('_rels/.rels', RELS);
      zip.file('word/_rels/document.xml.rels', IMAGE_RELS(
          `<Relationship Id="rIdImg" Type="${RELNS}/image" Target="media/image1.png"/>`));
      // One repeated byte: the image compresses to almost nothing, so the
      // upload stays small while the image itself is large.
      zip.file('word/media/image1.png', Buffer.alloc(imageBytes, 0x41));
      const shape = '<w:p><w:r><w:pict><v:shape><v:imagedata r:id="rIdImg"/>' +
          '</v:shape></w:pict></w:r></w:p>';
      zip.file('word/document.xml', namespacedDocumentXml(shape.repeat(references)));
      return zip.generateAsync({
        type: 'nodebuffer', compression: 'DEFLATE', compressionOptions: {level: 9},
      });
    };

    it('refuses an image referenced more times than the byte budget allows',
        async function () {
          settings.importMaxUncompressedSize = 1024 * 1024;
          try {
            const buf = await buildImageDocx(160, 500 * 1024);
            assert.ok(buf.length < 10 * 1024, `upload unexpectedly large: ${buf.length}`);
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
            assert.match(err.message, /bytes of images/);
            assert.ok(elapsed < 5000, `refusal took ${elapsed}ms`);
          } finally {
            settings.importMaxUncompressedSize = settingsBackup.importMaxUncompressedSize;
          }
        });

    it('imports a document whose image is referenced a few times', async function () {
      settings.importMaxUncompressedSize = 1024 * 1024;
      try {
        const buf = await buildImageDocx(2, 100 * 1024);
        const html = await docxBufferToHtml(buf);
        assert.match(html, /data:image\/png;base64,/);
      } finally {
        settings.importMaxUncompressedSize = settingsBackup.importMaxUncompressedSize;
      }
    });

    const buildNoteDocx = async (ids: number[]): Promise<Buffer> => {
      const footnotes = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n' +
          '<w:footnotes xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">' +
          '<w:footnote w:id="1"><w:p><w:r><w:t>Note text</w:t></w:r></w:p></w:footnote>' +
          '</w:footnotes>';
      const zip = new JSZip();
      zip.file('[Content_Types].xml', CONTENT_TYPES);
      zip.file('_rels/.rels', RELS);
      zip.file('word/footnotes.xml', footnotes);
      zip.file('word/document.xml', documentXml(ids.map((id) =>
          '<w:p><w:r><w:t>t</w:t></w:r><w:r>' +
          `<w:footnoteReference w:id="${id}"/></w:r></w:p>`).join('')));
      return zip.generateAsync({
        type: 'nodebuffer', compression: 'DEFLATE', compressionOptions: {level: 9},
      });
    };

    it('refuses a footnote referenced more than once', async function () {
      const buf = await buildNoteDocx([1, 1]);
      let err: any = null;
      try {
        await docxBufferToHtml(buf);
      } catch (e: any) {
        err = e;
      }
      assert.ok(err instanceof DocxLimitError,
          `expected a limit error, got ${err && err.message}`);
      assert.match(err.message, /more than once/);
    });

    it('imports a document with distinct footnote references', async function () {
      const html = await docxBufferToHtml(await buildNoteDocx([1]));
      assert.match(html, /Note text/, html);
    });

    // One relationship per paragraph, each target short enough on its own but
    // together over the total bound: every target is written into the output
    // once, and the sum is what the main thread has to parse.
    const buildManyLinkDocx = async (count: number, targetLength: number): Promise<Buffer> => {
      const rels: string[] = [];
      const links: string[] = [];
      for (let i = 0; i < count; i++) {
        rels.push(`<Relationship Id="rIdL${i}" Type="${RELNS}/hyperlink"` +
            ` Target="https://example.com/${'a'.repeat(targetLength)}"` +
            ' TargetMode="External"/>');
        links.push(`<w:p><w:hyperlink r:id="rIdL${i}"><w:r><w:t>link</w:t></w:r>` +
            '</w:hyperlink></w:p>');
      }
      const zip = new JSZip();
      zip.file('[Content_Types].xml', CONTENT_TYPES);
      zip.file('_rels/.rels', RELS);
      zip.file('word/_rels/document.xml.rels', IMAGE_RELS(rels.join('')));
      zip.file('word/document.xml', namespacedDocumentXml(links.join('')));
      return zip.generateAsync({
        type: 'nodebuffer', compression: 'DEFLATE', compressionOptions: {level: 9},
      });
    };

    it('refuses many targets whose total passes the attribute bound', async function () {
      // 300 targets of 4000 characters are 1.2 million characters, over the
      // 1 MiB total, while every one of them is under its own length bound.
      const buf = await buildManyLinkDocx(300, 4000);
      assert.ok(buf.length < 64 * 1024, `upload unexpectedly large: ${buf.length}`);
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
      // Seen in the parsed document, before any HTML is built.
      assert.match(err.message, /attribute values/);
      assert.ok(elapsed < 5000, `refusal took ${elapsed}ms`);
    });
  });

  describe('bounded number of concurrent conversions', function () {
    // The conversion holds the whole expanded document in memory, so the
    // imports run one at a time and no more than
    // MAX_CONCURRENT_DOCX_IMPORTS of them may be running or waiting: each one
    // holds the queue while its conversion runs.
    // A document with enough paragraphs that one conversion takes a measurable
    // amount of time.
    const HEAVY_BODY = Array.from({length: 30000},
        () => `<w:p><w:r><w:t xml:space="preserve">${'hello world '.repeat(3)}` +
            '</w:t></w:r></w:p>').join('');

    // How long one conversion of HEAVY_BODY takes on its own, as the reference
    // for the checks below.
    let singleMs = 0;
    const singleConversionMs = async (b: Buffer): Promise<number> => {
      if (singleMs > 0) return singleMs;
      const padId = 'testDocxQueueTiming';
      await seedPad(padId, 'KEEPME\n');
      const file = await writeTmp(b);
      try {
        const started = Date.now();
        await agent.post(`/p/${padId}/import`).attach('file', file).expect(200);
        singleMs = Date.now() - started;
      } finally {
        await fs.unlink(file).catch(() => undefined);
      }
      return singleMs;
    };

    it('refuses an import beyond the bound and lets the others through',
        async function () {
          const buf = await buildDocx(HEAVY_BODY);
          assert.ok(buf.length < 64 * 1024, `upload unexpectedly large: ${buf.length}`);
          // How long one conversion takes on its own, as the reference for the
          // check below.
          const singleMs = await singleConversionMs(buf);
          assert.ok(singleMs > 200, `conversion unexpectedly fast: ${singleMs}ms`);

          const padIds = Array.from({length: MAX_CONCURRENT_DOCX_IMPORTS + 1},
              (_unused, i) => `testDocxQueueBurst${i}`);
          for (const padId of padIds) await seedPad(padId, 'KEEPME\n');
          const files: string[] = [];
          // One client address per import: the bound under test is the global
          // one, and the per-client bound would refuse all but the first
          // otherwise (see useDistinctClients).
          const clients = padIds.map((_unused, i) => `203.0.113.${i + 1}`);
          let restoreClients: (() => void) | null = null;
          try {
            restoreClients = useDistinctClients();
            for (let i = 0; i < padIds.length; i++) files.push(await writeTmp(buf));
            const started = Date.now();
            const results = await Promise.all(padIds.map((padId, i) =>
                agent.post(`/p/${padId}/import`)
                    .set(clientHeader(clients[i])).attach('file', files[i])));
            const elapsed = Date.now() - started;
            const refused = results.filter((res: any) => res.body.message === 'convertFailed');
            const accepted = results.filter((res: any) => res.body.code === 0);
            assert.ok(refused.length >= 1,
                `no import was refused: ${JSON.stringify(results.map((r: any) => r.body))}`);
            assert.strictEqual(accepted.length, MAX_CONCURRENT_DOCX_IMPORTS,
                `expected ${MAX_CONCURRENT_DOCX_IMPORTS} imports, got ${accepted.length}`);
            // The accepted ones ran one after another, not together.
            assert.ok(elapsed > 2 * singleMs,
                `imports ran together (${elapsed}ms for ${accepted.length} of ${singleMs}ms)`);
            // Every import that was not refused reached its pad.
            for (const [i, res] of results.entries()) {
              if (res.body.message === 'convertFailed') continue;
              const pad = await padManager.getPad(padIds[i]);
              assert.ok(pad.text().includes('hello world'),
                  `missing content in ${padIds[i]}: ${JSON.stringify(res.body)}`);
            }
          } finally {
            if (restoreClients != null) restoreClients();
            for (const file of files) await fs.unlink(file).catch(() => undefined);
          }
        });

    it('queues up to the per-client bound and refuses beyond it',
        async function () {
          // All imports come from one address: the first MAX_DOCX_IMPORTS_PER_CLIENT
          // of them hold the queue one after another, the next one is refused at
          // once instead of waiting behind them.
          const buf = await buildDocx(HEAVY_BODY);
          const padIds = Array.from({length: MAX_DOCX_IMPORTS_PER_CLIENT + 1},
              (_unused, i) => `testDocxOneClient${i}`);
          for (const padId of padIds) await seedPad(padId, 'KEEPME\n');
          const files: string[] = [];
          let restoreClients: (() => void) | null = null;
          try {
            restoreClients = useDistinctClients();
            for (let i = 0; i < padIds.length; i++) files.push(await writeTmp(buf));
            const singleMs = await singleConversionMs(buf);
            const started = Date.now();
            const results = await Promise.all(padIds.map((padId, i) =>
                agent.post(`/p/${padId}/import`)
                    .set(clientHeader('203.0.113.9')).attach('file', files[i])));
            const elapsed = Date.now() - started;
            const bodies = results.map((res: any) => res.body);
            const accepted = bodies.filter((body: any) => body.code === 0);
            const refused = bodies.filter((body: any) => body.message === 'convertFailed');
            assert.strictEqual(accepted.length, MAX_DOCX_IMPORTS_PER_CLIENT,
                `expected ${MAX_DOCX_IMPORTS_PER_CLIENT} imports, got ${JSON.stringify(bodies)}`);
            assert.strictEqual(refused.length, 1,
                `expected one refusal, got ${JSON.stringify(bodies)}`);
            // The accepted ones ran one after another, not together.
            assert.ok(elapsed > 2 * singleMs,
                `imports ran together (${elapsed}ms for ${accepted.length} of ${singleMs}ms)`);
            // Every import that was not refused reached its pad, the refused one
            // left its pad alone.
            for (const [i, body] of bodies.entries()) {
              const pad = await padManager.getPad(padIds[i]);
              if (body.code === 0) {
                assert.ok(pad.text().includes('hello world'),
                    `missing content in ${padIds[i]}: ${pad.text().slice(0, 80)}`);
              } else {
                assert.strictEqual(pad.text(), 'KEEPME\n', `pad was modified: ${padIds[i]}`);
              }
            }
          } finally {
            if (restoreClients != null) restoreClients();
            for (const file of files) await fs.unlink(file).catch(() => undefined);
          }
          // The address is free again: another import from it goes through.
          const okFile = await writeTmp(await buildDocx(paragraph('Next one')));
          try {
            const ok = await agent.post(`/p/${padIds[0]}/import`)
                .set(clientHeader('203.0.113.9')).attach('file', okFile).expect(200);
            assert.strictEqual(ok.body.code, 0, JSON.stringify(ok.body));
            const pad = await padManager.getPad(padIds[0]);
            assert.ok(pad.text().includes('Next one'), `pad text: ${pad.text()}`);
          } finally {
            await fs.unlink(okFile).catch(() => undefined);
          }
        });

    it('imports again once the burst is over', async function () {
      // The counter is back to zero: a normal import still goes through.
      const padId = 'testDocxQueueAfterBurst';
      await seedPad(padId, 'KEEPME\n');
      const file = await writeTmp(await buildDocx(paragraph('After the burst')));
      try {
        const res = await agent.post(`/p/${padId}/import`).attach('file', file).expect(200);
        assert.strictEqual(res.body.code, 0, JSON.stringify(res.body));
        const pad = await padManager.getPad(padId);
        assert.ok(pad.text().includes('After the burst'), `pad text: ${pad.text()}`);
      } finally {
        await fs.unlink(file).catch(() => undefined);
      }
    });

    it('keeps importing after a refused conversion', async function () {
      const padId = 'testDocxQueueRecovers';
      await seedPad(padId, 'KEEPME\n');
      settings.importMaxDocxTextLength = 16;
      let refused: any;
      try {
        const file = await writeTmp(await buildDocx(paragraph('too much text here')));
        try {
          refused = await agent.post(`/p/${padId}/import`).attach('file', file);
        } finally {
          await fs.unlink(file).catch(() => undefined);
        }
      } finally {
        settings.importMaxDocxTextLength = settingsBackup.importMaxDocxTextLength;
      }
      assert.strictEqual(refused.status, 400);
      assert.strictEqual(refused.body.message, 'maxFileSize');

      const okFile = await writeTmp(await buildDocx(paragraph('Still here')));
      try {
        const ok = await agent.post(`/p/${padId}/import`).attach('file', okFile).expect(200);
        assert.strictEqual(ok.body.code, 0, JSON.stringify(ok.body));
        const pad = await padManager.getPad(padId);
        assert.ok(pad.text().includes('Still here'), 'pad text missing after import');
      } finally {
        await fs.unlink(okFile).catch(() => undefined);
      }
    });
  });

  describe('number of entries in the package', function () {
    it('refuses a package with more entries than the limit', async function () {
      const zip = new JSZip();
      zip.file('[Content_Types].xml', CONTENT_TYPES);
      zip.file('_rels/.rels', RELS);
      zip.file('word/document.xml', documentXml(paragraph('x')));
      for (let i = 0; i <= MAX_DOCX_ZIP_ENTRIES; i++) zip.file(`word/media/e${i}.bin`, 'q');
      const buf = await zip.generateAsync({
        type: 'nodebuffer', compression: 'DEFLATE', compressionOptions: {level: 9},
      });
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
      assert.match(err.message, /entries/);
      assert.ok(elapsed < 2000, `refusal took ${elapsed}ms`);

      // ... and the same over HTTP, with the server answering right after.
      const padId = 'testDocxTooManyEntries';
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
    });
  });

  describe('limit settings that are not numbers', function () {
    // A limit read as NaN compares false against everything, which would turn
    // the limit into no limit at all, so anything that is not a positive
    // number falls back to the built-in default.
    const OVER_DEFAULT_XML = `<w:p><w:r><w:t xml:space="preserve">${'w'.repeat(9500000)}` +
        '</w:t></w:r></w:p>';
    let overDefaultBuf: Buffer|null = null;

    before(async function () {
      overDefaultBuf = await buildDocx(OVER_DEFAULT_XML);
    });

    const refusesOverDefault = async (value: any): Promise<void> => {
      (settings as any).importMaxDocumentXmlSize = value;
      try {
        let err: any = null;
        try {
          await docxBufferToHtml(overDefaultBuf as Buffer);
        } catch (e: any) {
          err = e;
        }
        assert.ok(err instanceof DocxLimitError,
            `setting ${JSON.stringify(value)} did not fall back to the default ` +
            `(got ${err && err.message})`);
        assert.match(err.message, /document|inflates|declares/);
      } finally {
        (settings as any).importMaxDocumentXmlSize = settingsBackup.importMaxDocumentXmlSize;
      }
    };

    it('falls back to the default for a non-numeric setting', async function () {
      await refusesOverDefault('9MB');
    });

    it('falls back to the default for zero', async function () {
      await refusesOverDefault(0);
    });

    it('falls back to the default for a negative setting', async function () {
      await refusesOverDefault(-1);
    });

    it('falls back to the default for a missing setting', async function () {
      await refusesOverDefault(undefined);
    });

    it('honours a numeric string setting', async function () {
      // Env vars deliver numbers as strings; those keep working.
      (settings as any).importMaxDocumentXmlSize = '1024';
      try {
        const buf = await buildDocx(paragraph('y'.repeat(4096)));
        let err: any = null;
        try {
          await docxBufferToHtml(buf);
        } catch (e: any) {
          err = e;
        }
        assert.ok(err instanceof DocxLimitError,
            `numeric string setting ignored (got ${err && err.message})`);
        assert.match(err.message, /1024/);
      } finally {
        (settings as any).importMaxDocumentXmlSize = settingsBackup.importMaxDocumentXmlSize;
      }
    });
  });

  describe('entry names in refusal messages', function () {
    it('reports an entry name on a single line', async function () {
      // An entry name is attacker-chosen and may hold newlines; a message
      // built from it must stay one line.
      settings.importMaxUncompressedSize = 64 * 1024;
      try {
        const name = 'word/we\nird\nname.bin';
        const zip = new JSZip();
        zip.file('[Content_Types].xml', CONTENT_TYPES);
        zip.file('_rels/.rels', RELS);
        zip.file(name, 'z'.repeat(200000));
        zip.file('word/document.xml', documentXml(paragraph('x')));
        const buf = patchDeclaredSize(await zip.generateAsync({
          type: 'nodebuffer', compression: 'DEFLATE', compressionOptions: {level: 9},
        }), 16, name);
        let err: any = null;
        try {
          await docxBufferToHtml(buf);
        } catch (e: any) {
          err = e;
        }
        assert.ok(err instanceof DocxLimitError,
            `expected a limit error, got ${err && err.message}`);
        assert.ok(!/\n|\r/.test(err.message), `message holds a line break: ${err.message}`);
        assert.match(err.message, /we\\nird\\nname\.bin/);
      } finally {
        settings.importMaxUncompressedSize = settingsBackup.importMaxUncompressedSize;
      }
    });
  });
  describe('conversion worker limits', function () {
    // The conversion runs in its own thread, so neither its heap nor its run
    // time may grow without bound: a document that does not fit is refused and
    // the server keeps answering.
    const HEAVY_BODY = Array.from({length: 30000},
        () => `<w:p><w:r><w:t xml:space="preserve">${'hello world '.repeat(3)}` +
            '</w:t></w:r></w:p>').join('');

    it('refuses a conversion that does not fit in the worker heap', async function () {
      settings.importMaxDocxConversionMemory = 16;
      const buf = await buildDocx(HEAVY_BODY);
      const padId = 'testDocxWorkerHeap';
      await seedPad(padId, 'KEEPME\n');
      const file = await writeTmp(buf);
      try {
        const started = Date.now();
        const res = await agent.post(`/p/${padId}/import`).attach('file', file);
        const elapsed = Date.now() - started;
        assert.strictEqual(res.status, 400, `expected 400, got ${res.status}`);
        assert.strictEqual(res.body.message, 'maxFileSize');
        assert.ok(elapsed < 10000, `refusal took ${elapsed}ms`);
        const pad = await padManager.getPad(padId);
        assert.strictEqual(pad.text(), 'KEEPME\n', `pad was modified: ${pad.text()}`);
        // The server answers the next request right away ...
        await agent.get(`/p/${padId}`).expect(200);
      } finally {
        await fs.unlink(file).catch(() => undefined);
      }
      // ... and a normal import works again once the setting is restored.
      settings.importMaxDocxConversionMemory = settingsBackup.importMaxDocxConversionMemory;
      const okFile = await writeTmp(await buildDocx(paragraph('Fits again')));
      try {
        const ok = await agent.post(`/p/${padId}/import`).attach('file', okFile).expect(200);
        assert.strictEqual(ok.body.code, 0, JSON.stringify(ok.body));
        const pad = await padManager.getPad(padId);
        assert.ok(pad.text().includes('Fits again'), `pad text: ${pad.text()}`);
      } finally {
        await fs.unlink(okFile).catch(() => undefined);
      }
    });

    it('honours the worker heap setting at runtime', async function () {
      const buf = await buildDocx(HEAVY_BODY);
      let err: any = null;
      settings.importMaxDocxConversionMemory = 16;
      try {
        await docxBufferToHtml(buf);
      } catch (e: any) {
        err = e;
      }
      assert.ok(err instanceof DocxLimitError,
          `expected a limit error, got ${err && err.message}`);
      assert.match(err.message, /memory/);
      settings.importMaxDocxConversionMemory = settingsBackup.importMaxDocxConversionMemory;
      const html = await docxBufferToHtml(buf);
      assert.ok(html.includes('hello world'), html.slice(0, 200));
    });

    it('refuses a conversion that passes the time limit', async function () {
      const buf = await buildDocx(HEAVY_BODY);
      settings.importMaxDocxConversionTime = 1;
      let err: any = null;
      try {
        await docxBufferToHtml(buf);
      } catch (e: any) {
        err = e;
      }
      assert.ok(err instanceof DocxLimitError,
          `expected a limit error, got ${err && err.message}`);
      assert.match(err.message, /time limit/);
      settings.importMaxDocxConversionTime = settingsBackup.importMaxDocxConversionTime;
      const html = await docxBufferToHtml(buf);
      assert.ok(html.includes('hello world'), html.slice(0, 200));
    });

    it('refuses over HTTP when the time limit is passed', async function () {
      const buf = await buildDocx(HEAVY_BODY);
      const padId = 'testDocxWorkerTime';
      await seedPad(padId, 'KEEPME\n');
      const file = await writeTmp(buf);
      settings.importMaxDocxConversionTime = 1;
      try {
        const res = await agent.post(`/p/${padId}/import`).attach('file', file);
        assert.strictEqual(res.status, 400, `expected 400, got ${res.status}`);
        assert.strictEqual(res.body.message, 'maxFileSize');
        const pad = await padManager.getPad(padId);
        assert.strictEqual(pad.text(), 'KEEPME\n', `pad was modified: ${pad.text()}`);
      } finally {
        settings.importMaxDocxConversionTime = settingsBackup.importMaxDocxConversionTime;
        await fs.unlink(file).catch(() => undefined);
      }
      const okFile = await writeTmp(await buildDocx(paragraph('Within the limit')));
      try {
        const ok = await agent.post(`/p/${padId}/import`).attach('file', okFile).expect(200);
        assert.strictEqual(ok.body.code, 0, JSON.stringify(ok.body));
      } finally {
        await fs.unlink(okFile).catch(() => undefined);
      }
    });
  });

  describe('style map carried in the package', function () {
    // mammoth reads a style map out of the `mammoth/style-map` entry of a
    // package by default and applies it to the document; the conversion leaves
    // it out, so what a package carries there changes nothing. The mapping is
    // a valid one (nesting is written with ' > '), so mammoth does apply it
    // when the entry is read.
    const STYLE_MAP = 'p => em:fresh > span:fresh';

    const buildWithStyleMap = async (withEntry: boolean): Promise<Buffer> => {
      const zip = new JSZip();
      zip.file('[Content_Types].xml', CONTENT_TYPES);
      zip.file('_rels/.rels', RELS);
      if (withEntry) zip.file('mammoth/style-map', STYLE_MAP);
      zip.file('word/document.xml', documentXml(
          paragraph('Styled line', 'center') + paragraph('Another line')));
      return zip.generateAsync({
        type: 'nodebuffer', compression: 'DEFLATE', compressionOptions: {level: 9},
      });
    };

    it('ignores the style map a package carries', async function () {
      const withEntry = await docxBufferToHtml(await buildWithStyleMap(true));
      const without = await docxBufferToHtml(await buildWithStyleMap(false));
      assert.strictEqual(withEntry, without);
      assert.ok(!/<em|<span/.test(withEntry), `style map applied: ${withEntry}`);
      assert.match(withEntry, /Styled line/, withEntry);
    });
  });

  describe('element names outside ASCII', function () {
    // An XML name may start with a character outside ASCII, so an element
    // start is counted for every '<' that does not open a closing tag, a
    // declaration or a processing instruction.
    const TAG_LIMIT = 2000;

    it('counts elements whose name starts outside ASCII', async function () {
      settings.importMaxDocxXmlTags = TAG_LIMIT;
      try {
        const body = `<w:p>${'<\u00e9/>'.repeat(5000)}</w:p>`;
        const buf = await buildDocx(body);
        assert.ok(buf.length < 10 * 1024, `upload unexpectedly large: ${buf.length}`);
        let err: any = null;
        try {
          await docxBufferToHtml(buf);
        } catch (e: any) {
          err = e;
        }
        assert.ok(err instanceof DocxLimitError,
            `expected a limit error, got ${err && err.message}`);
        assert.match(err.message, /XML elements/);
      } finally {
        settings.importMaxDocxXmlTags = settingsBackup.importMaxDocxXmlTags;
      }
    });

    it('does not count the bytes of a part that is not XML', async function () {
      settings.importMaxDocxXmlTags = 100;
      try {
        // Two hundred thousand bytes of one repeated byte: no '<' at all, so
        // nothing is counted towards the element limit.
        const zip = new JSZip();
        zip.file('[Content_Types].xml', CONTENT_TYPES);
        zip.file('_rels/.rels', RELS);
        zip.file('word/media/image1.bin', Buffer.alloc(200000, 0x41));
        zip.file('word/document.xml', documentXml(paragraph('Binary part alongside')));
        const buf = await zip.generateAsync({
          type: 'nodebuffer', compression: 'DEFLATE', compressionOptions: {level: 9},
        });
        const html = await docxBufferToHtml(buf);
        assert.match(html, /Binary part alongside/, html);
      } finally {
        settings.importMaxDocxXmlTags = settingsBackup.importMaxDocxXmlTags;
      }
    });
  });

  describe('element count of every part of the package', function () {
    // The element count is applied to every entry, whatever its name and
    // whatever its first byte: a part that does not start with '<' can still
    // hold markup, and an XML parser accepts text before the root element.
    const TAG_LIMIT = 2000;

    it('counts the elements of a part that does not start with XML', async function () {
      settings.importMaxDocxXmlTags = TAG_LIMIT;
      try {
        const zip = new JSZip();
        zip.file('[Content_Types].xml', CONTENT_TYPES);
        zip.file('_rels/.rels', RELS);
        // A newline in front of the root element, so the first byte of the
        // entry is not '<'; 20 thousand element start tags follow it.
        zip.file('word/styles.xml', '\n<w:styles xmlns:w="http://schemas.openxmlformats.org/' +
            'wordprocessingml/2006/main">' + '<a/>'.repeat(20000) + '</w:styles>');
        zip.file('word/document.xml', documentXml(paragraph('Alongside the styles')));
        const buf = await zip.generateAsync({
          type: 'nodebuffer', compression: 'DEFLATE', compressionOptions: {level: 9},
        });
        assert.ok(buf.length < 16 * 1024, `upload unexpectedly large: ${buf.length}`);
        let err: any = null;
        try {
          await docxBufferToHtml(buf);
        } catch (e: any) {
          err = e;
        }
        assert.ok(err instanceof DocxLimitError,
            `expected a limit error, got ${err && err.message}`);
        assert.match(err.message, /XML elements/);
      } finally {
        settings.importMaxDocxXmlTags = settingsBackup.importMaxDocxXmlTags;
      }
    });
  });

  describe('note references as mammoth reads them', function () {
    // A footnote or endnote referenced more than once is converted again for
    // every reference, so the output grows without the package growing. The
    // check runs on what mammoth parsed, not on the raw text of the part: the
    // same reference can be written in many ways.
    const WNS = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
    const OFFICE_REL = 'http://schemas.openxmlformats.org/officeDocument/2006/' +
        'relationships/officeDocument';

    const footnotesPart = (ids: string[]): string =>
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n' +
        `<w:footnotes xmlns:w="${WNS}">` +
        ids.map((id) => `<w:footnote w:id="${id}"><w:p><w:r><w:t>Note text</w:t></w:r>` +
            '</w:p></w:footnote>').join('') +
        '</w:footnotes>';

    const buildNotePackage = async (body: string, rootRels: string,
        extra: Record<string, string> = {}): Promise<Buffer> => {
      const zip = new JSZip();
      zip.file('[Content_Types].xml', CONTENT_TYPES);
      zip.file('_rels/.rels', rootRels);
      zip.file('word/footnotes.xml', footnotesPart(['1']));
      zip.file('word/document.xml', body);
      for (const name of Object.keys(extra)) zip.file(name, extra[name]);
      return zip.generateAsync({
        type: 'nodebuffer', compression: 'DEFLATE', compressionOptions: {level: 9},
      });
    };

    const singleTargetRels = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n' +
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
        `<Relationship Id="rId1" Type="${OFFICE_REL}" Target="word/document.xml"/>` +
        '</Relationships>';

    const refuses = async (buf: Buffer, pattern: RegExp): Promise<void> => {
      let err: any = null;
      try {
        await docxBufferToHtml(buf);
      } catch (e: any) {
        err = e;
      }
      assert.ok(err instanceof DocxLimitError,
          `expected a limit error, got ${err && err.message}`);
      assert.match(err.message, pattern);
    };

    it('refuses a duplicate reference behind a relationship to a missing part',
        async function () {
          // The first officeDocument relationship names a part that is not in
          // the package; the second one is the document mammoth reads.
          const rels = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n' +
              '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/' +
              'relationships">' +
              `<Relationship Id="rId1" Type="${OFFICE_REL}" Target="nope.xml"/>` +
              `<Relationship Id="rId2" Type="${OFFICE_REL}" Target="word/d.xml"/>` +
              '</Relationships>';
          const body = documentXml('<w:p><w:r><w:t>t</w:t></w:r>' +
              '<w:r><w:footnoteReference w:id="1"/></w:r></w:p>'.repeat(2));
          const zip = new JSZip();
          zip.file('[Content_Types].xml', CONTENT_TYPES);
          zip.file('_rels/.rels', rels);
          zip.file('word/footnotes.xml', footnotesPart(['1']));
          zip.file('word/d.xml', body);
          const buf = await zip.generateAsync({
            type: 'nodebuffer', compression: 'DEFLATE', compressionOptions: {level: 9},
          });
          await refuses(buf, /more than once/);
        });

    it('refuses a reference written under another prefix of the same namespace',
        async function () {
          const ref = '<w:p><w:r><x:footnoteReference x:id="1"/></w:r></w:p>';
          const body = documentXml(ref + ref)
              .replace('<w:document ', `<w:document xmlns:x="${WNS}" `);
          await refuses(await buildNotePackage(body, singleTargetRels), /more than once/);
        });

    it('refuses the same id written as a character reference', async function () {
      const body = documentXml('<w:p><w:r><w:t>t</w:t></w:r>' +
          '<w:r><w:footnoteReference w:id="1"/></w:r></w:p>' +
          '<w:p><w:r><w:t>t</w:t></w:r>' +
          '<w:r><w:footnoteReference w:id="&#49;"/></w:r></w:p>');
      await refuses(await buildNotePackage(body, singleTargetRels), /more than once/);
    });

    it('refuses a duplicate behind an attribute that only looks like the id',
        async function () {
          const body = documentXml('<w:p><w:r><w:t>t</w:t></w:r>' +
              '<w:r><w:footnoteReference a-w:id="7" w:id="1"/></w:r></w:p>' +
              '<w:p><w:r><w:t>t</w:t></w:r>' +
              '<w:r><w:footnoteReference a-w:id="8" w:id="1"/></w:r></w:p>');
          await refuses(await buildNotePackage(body, singleTargetRels), /more than once/);
        });

    it('imports a document whose duplicate sits in the branch mammoth does not read',
        async function () {
          // mc:AlternateContent: mammoth keeps the mc:Fallback branch, which
          // holds the reference once.
          const MCNS = 'http://schemas.openxmlformats.org/markup-compatibility/2006';
          const body = documentXml(`<w:p>${
              `<mc:AlternateContent xmlns:mc="${MCNS}">` +
              '<mc:Choice Requires="w16du">' +
              '<w:r><w:footnoteReference w:id="1"/></w:r>' +
              '<w:r><w:footnoteReference w:id="1"/></w:r>' +
              '</mc:Choice><mc:Fallback>' +
              '<w:r><w:footnoteReference w:id="1"/></w:r>' +
              '</mc:Fallback></mc:AlternateContent>'}</w:p>`);
          const html = await docxBufferToHtml(await buildNotePackage(body, singleTargetRels));
          assert.match(html, /Note text/, html);
        });
  });

  describe('bytes of images read during one conversion', function () {
    // Every reference to an image reads it again, so the bytes read are
    // bounded separately from the size of the package: one image that does not
    // fit has to be refused even when the package itself is small.
    const RELNS = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';

    const buildImageDocx = async (references: number, imageBytes: number): Promise<Buffer> => {
      const zip = new JSZip();
      zip.file('[Content_Types].xml', CONTENT_TYPES);
      zip.file('_rels/.rels', RELS);
      zip.file('word/_rels/document.xml.rels',
          '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n' +
          '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/' +
          'relationships">' +
          `<Relationship Id="rIdImg" Type="${RELNS}/image" Target="media/image1.png"/>` +
          '</Relationships>');
      // One repeated byte: the image compresses to almost nothing.
      zip.file('word/media/image1.png', Buffer.alloc(imageBytes, 0x41));
      const shape = '<w:p><w:r><w:pict><v:shape><v:imagedata r:id="rIdImg"/>' +
          '</v:shape></w:pict></w:r></w:p>';
      zip.file('word/document.xml',
          '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n' +
          '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"' +
          ` xmlns:r="${RELNS}" xmlns:v="urn:schemas-microsoft-com:vml">` +
          `<w:body>${shape.repeat(references)}</w:body></w:document>`);
      return zip.generateAsync({
        type: 'nodebuffer', compression: 'DEFLATE', compressionOptions: {level: 9},
      });
    };

    it('refuses once the bytes read across the references pass the image budget',
        async function () {
          // With the defaults the budget is the smaller of the image setting
          // and the size of the package; 40 reads of 1 MB pass both.
          assert.ok(DEFAULT_DOCX_LIMITS.importMaxDocxImageSize <=
              DEFAULT_DOCX_LIMITS.importMaxUncompressedSize);
          const buf = await buildImageDocx(40, 1024 * 1024);
          assert.ok(buf.length < 10 * 1024, `upload unexpectedly large: ${buf.length}`);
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
          assert.match(err.message, /bytes of images/);
          // Nothing more is read once the budget is gone, so the remaining
          // references cost nothing.
          assert.ok(elapsed < 15000, `refusal took ${elapsed}ms`);
        });

    it('reads no further image once the budget is gone', async function () {
      // The budget is the smaller of the image setting and the size of the
      // package, so lowering the package size lowers the budget as well. One
      // image of about 1 MiB referenced many times keeps the upload small while
      // every reference would read and base64-encode the image again; only the
      // reads up to the budget may happen. Each reference holds six element
      // start tags, well under the element limit, so nothing else refuses it.
      settings.importMaxUncompressedSize = 2 * 1024 * 1024;
      try {
        const buf = await buildImageDocx(6000, 1024 * 1024);
        assert.ok(buf.length < 10 * 1024, `upload unexpectedly large: ${buf.length}`);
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
        assert.match(err.message, /bytes of images/);
        // Reading and encoding one more image per remaining reference takes far
        // longer than this.
        assert.ok(elapsed < 5000, `refusal took ${elapsed}ms`);
      } finally {
        settings.importMaxUncompressedSize = settingsBackup.importMaxUncompressedSize;
      }
    });

    it('imports a document holding images within the image budget', async function () {
      const buf = await buildImageDocx(2, 1024 * 1024);
      const html = await docxBufferToHtml(buf);
      assert.match(html, /data:image\/png;base64,/);
    });

    it('honours the image setting at runtime', async function () {
      // Two reads of 1 MB are over a 512 KiB budget and under the default.
      const buf = await buildImageDocx(2, 1024 * 1024);
      settings.importMaxDocxImageSize = 512 * 1024;
      try {
        let err: any = null;
        try {
          await docxBufferToHtml(buf);
        } catch (e: any) {
          err = e;
        }
        assert.ok(err instanceof DocxLimitError,
            `expected a limit error, got ${err && err.message}`);
        assert.match(err.message, /bytes of images/);
      } finally {
        settings.importMaxDocxImageSize = settingsBackup.importMaxDocxImageSize;
      }
      const html = await docxBufferToHtml(buf);
      assert.match(html, /data:image\/png;base64,/, html.slice(0, 200));
    });
  });

  describe('attribute values repeated in the output', function () {
    // A hyperlink target or anchor is copied into the output once per
    // reference, and the resulting HTML is parsed on the main thread, so both
    // the length of one value and their total are bounded before the HTML is
    // built. The bodies of the notes are walked as well: mammoth keeps them
    // apart from the document tree and converts each note again for every
    // reference to it.
    const RELNS = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
    const WNS = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
    const relsFile = (items: string): string =>
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n' +
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/' +
        'relationships">' + items + '</Relationships>';
    const namespacedDocumentXml = (body: string): string =>
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n' +
        `<w:document xmlns:w="${WNS}" xmlns:r="${RELNS}">` +
        `<w:body>${body}</w:body></w:document>`;

    /**
     * A package whose paragraphs hold hyperlinks to `targets`, one
     * relationship per target. `footnoteTarget`, when given, is the target of
     * a hyperlink inside the first footnote, which the document references.
     */
    const buildLinkDocx = async (targets: string[], footnoteTarget?: string): Promise<Buffer> => {
      const zip = new JSZip();
      zip.file('[Content_Types].xml', CONTENT_TYPES);
      zip.file('_rels/.rels', RELS);
      const docRels: string[] = [];
      const links: string[] = [];
      targets.forEach((target, i) => {
        const id = `rIdL${i}`;
        docRels.push(`<Relationship Id="${id}" Type="${RELNS}/hyperlink"` +
            ` Target="${target}" TargetMode="External"/>`);
        links.push(`<w:p><w:hyperlink r:id="${id}"><w:r><w:t>link</w:t></w:r>` +
            '</w:hyperlink></w:p>');
      });
      if (footnoteTarget != null) {
        docRels.push('<Relationship Id="rIdFn" Type="http://schemas.openxmlformats.org/' +
            'officeDocument/2006/relationships/footnotes" Target="footnotes.xml"/>');
        zip.file('word/footnotes.xml',
            '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n' +
            `<w:footnotes xmlns:w="${WNS}" xmlns:r="${RELNS}">` +
            `<w:footnote w:id="1"><w:p><w:hyperlink r:id="rIdFnLink">` +
            '<w:r><w:t>note</w:t></w:r></w:hyperlink></w:p></w:footnote>' +
            '</w:footnotes>');
        zip.file('word/_rels/footnotes.xml.rels', relsFile(
            `<Relationship Id="rIdFnLink" Type="${RELNS}/hyperlink"` +
            ` Target="${footnoteTarget}" TargetMode="External"/>`));
        links.push('<w:p><w:r><w:t>t</w:t></w:r><w:r>' +
            '<w:footnoteReference w:id="1"/></w:r></w:p>');
      }
      zip.file('word/_rels/document.xml.rels', relsFile(docRels.join('')));
      zip.file('word/document.xml', namespacedDocumentXml(links.join('')));
      return zip.generateAsync({
        type: 'nodebuffer', compression: 'DEFLATE', compressionOptions: {level: 9},
      });
    };

    const refusedQuickly = async (buf: Buffer, pattern: RegExp): Promise<number> => {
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
      assert.match(err.message, pattern);
      return elapsed;
    };

    it('refuses a target over the allowed length', async function () {
      // One long target in a few paragraphs: the value never reaches the
      // output, whatever the size of the package.
      const buf = await buildLinkDocx(['a'.repeat(MAX_DOCX_ATTRIBUTE_LENGTH + 1000)]);
      assert.ok(buf.length < 16 * 1024, `upload unexpectedly large: ${buf.length}`);
      const elapsed = await refusedQuickly(buf, /hyperlink attribute/);
      // Building the HTML and parsing it would have taken far longer.
      assert.ok(elapsed < 5000, `refusal took ${elapsed}ms`);
    });

    it('refuses an over-long target inside a footnote', async function () {
      // The note body is not part of the document tree mammoth hands back, so
      // it has to be walked as well.
      const buf = await buildLinkDocx([], 'a'.repeat(MAX_DOCX_ATTRIBUTE_LENGTH + 1000));
      const elapsed = await refusedQuickly(buf, /hyperlink attribute/);
      assert.ok(elapsed < 5000, `refusal took ${elapsed}ms`);
    });

    it('imports a document with a few links', async function () {
      const html = await docxBufferToHtml(await buildLinkDocx([
        'https://example.com/one', 'https://example.com/two',
      ]));
      assert.match(html, /href="https:\/\/example\.com\/one"/, html);
      assert.match(html, /href="https:\/\/example\.com\/two"/, html);
    });
  });

  describe('alternative text of an image', function () {
    // mammoth copies the alternative text of a drawing into every <img> it
    // builds for its blips, so one long descr repeated over many blips costs
    // that length once per blip in the HTML. Both bounds of the attribute
    // values apply to it: the length of one value and their total.
    const RELNS = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
    const relsFile = (items: string): string =>
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n' +
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/' +
        'relationships">' + items + '</Relationships>';

    /**
     * A package holding one drawing whose `descr` is `altText`, with `blips`
     * blips pointing at one small image.
     */
    const buildDrawingDocx = async (altText: string, blips: number): Promise<Buffer> => {
      const zip = new JSZip();
      zip.file('[Content_Types].xml', CONTENT_TYPES);
      zip.file('_rels/.rels', RELS);
      zip.file('word/_rels/document.xml.rels', relsFile(
          `<Relationship Id="rIdImg" Type="${RELNS}/image" Target="media/image1.png"/>`));
      // One repeated byte: the image compresses to almost nothing.
      zip.file('word/media/image1.png', Buffer.alloc(8, 0x41));
      const blipList = '<a:blip r:embed="rIdImg"/>'.repeat(blips);
      const shape = '<w:p><w:r><w:drawing><wp:inline>' +
          `<wp:docPr id="1" descr="${altText}"/>` +
          '<a:graphic><a:graphicData><pic:pic><pic:blipFill>' +
          `${blipList}</pic:blipFill></pic:pic></a:graphicData></a:graphic>` +
          '</wp:inline></w:drawing></w:r></w:p>';
      zip.file('word/document.xml',
          '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n' +
          '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"' +
          ` xmlns:r="${RELNS}"` +
          ' xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/' +
          'wordprocessingDrawing" xmlns:a="http://schemas.openxmlformats.org/' +
          'drawingml/2006/main"' +
          ' xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture">' +
          `<w:body>${shape}</w:body></w:document>`);
      return zip.generateAsync({
        type: 'nodebuffer', compression: 'DEFLATE', compressionOptions: {level: 9},
      });
    };

    const refusedQuickly = async (buf: Buffer, pattern: RegExp): Promise<number> => {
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
      assert.match(err.message, pattern);
      return elapsed;
    };

    it('refuses an alt text over the allowed length', async function () {
      const buf = await buildDrawingDocx('a'.repeat(MAX_DOCX_ATTRIBUTE_LENGTH + 700), 1);
      assert.ok(buf.length < 16 * 1024, `upload unexpectedly large: ${buf.length}`);
      const elapsed = await refusedQuickly(buf, /image alt text/);
      // Building the HTML and parsing it would have taken far longer.
      assert.ok(elapsed < 5000, `refusal took ${elapsed}ms`);
    });

    it('refuses an alt text repeated over many blips', async function () {
      // Two hundred blips of 6000 characters each: every value stays under the
      // length of one value, their total does not.
      const buf = await buildDrawingDocx('b'.repeat(6000), 200);
      assert.ok(buf.length < 16 * 1024, `upload unexpectedly large: ${buf.length}`);
      const elapsed = await refusedQuickly(buf, /characters of attribute values/);
      assert.ok(elapsed < 5000, `refusal took ${elapsed}ms`);
    });

    it('imports an image with a short alt text', async function () {
      const html = await docxBufferToHtml(await buildDrawingDocx('A picture of a pad', 2));
      assert.match(html, /data:image\/png;base64,/);
      assert.match(html, /alt="A picture of a pad"/, html.slice(0, 400));
    });
  });

  describe('number of entries beyond what the record says', function () {
    // The count comes from the central directory records themselves: the field
    // in the end-of-central-directory record is written by whoever made the
    // file and is not used.
    const patchEocdCounts = (buf: Buffer, value: number): Buffer => {
      const out = Buffer.from(buf);
      const sig = Buffer.from([0x50, 0x4b, 0x05, 0x06]);
      const off = out.lastIndexOf(sig);
      assert.ok(off >= 0, 'no end of central directory record found');
      out.writeUInt16LE(value, off + 8);
      out.writeUInt16LE(value, off + 10);
      return out;
    };

    const manyEntriesZip = async (): Promise<Buffer> => {
      const zip = new JSZip();
      zip.file('[Content_Types].xml', CONTENT_TYPES);
      zip.file('_rels/.rels', RELS);
      zip.file('word/document.xml', documentXml(paragraph('x')));
      for (let i = 0; i <= MAX_DOCX_ZIP_ENTRIES; i++) zip.file(`word/media/e${i}.bin`, 'q');
      return zip.generateAsync({
        type: 'nodebuffer', compression: 'DEFLATE', compressionOptions: {level: 9},
      });
    };

    it('refuses a package whose record claims fewer entries than it holds',
        async function () {
      const buf = patchEocdCounts(await manyEntriesZip(), 1);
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
      assert.match(err.message, /entries/);
      assert.ok(elapsed < 2000, `refusal took ${elapsed}ms`);
    });

    it('refuses the same package with trailing data behind the record',
        async function () {
      // Trailing data moves the record away from the end of the file; the
      // records are counted over the whole buffer either way.
      const buf = Buffer.concat([await manyEntriesZip(), Buffer.alloc(70000, 0x5a)]);
      const patched = patchEocdCounts(buf, 1);
      const started = Date.now();
      let err: any = null;
      try {
        await docxBufferToHtml(patched);
      } catch (e: any) {
        err = e;
      }
      const elapsed = Date.now() - started;
      assert.ok(err instanceof DocxLimitError,
          `expected a limit error, got ${err && err.message}`);
      assert.match(err.message, /entries/);
      assert.ok(elapsed < 2000, `refusal took ${elapsed}ms`);
    });
  });

  describe('the conversion worker under the tsx loader', function () {
    // The worker is a .ts file and inherits the launch options of the server,
    // which run everything through tsx (`--import tsx` in bin/cleanRun.sh). A
    // child process started that way has to be able to load the module and
    // convert a document, worker thread included.
    it('converts a fixture document in a child process', async function () {
      const srcDir = path.join(__dirname, '..', '..', '..');
      const script = [
        'const fs = require("fs");',
        'const {docxBufferToHtml} = ' +
            `require(${JSON.stringify(path.join(srcDir, 'node', 'utils', 'ImportDocxNative.ts'))});`,
        `const buf = fs.readFileSync(${JSON.stringify(path.join(__dirname, 'fixtures', 'sample.docx'))});`,
        'docxBufferToHtml(buf).then((html) => {',
        '  console.log("HTML_LENGTH=" + String(html.length));',
        '}, (err) => {',
        '  console.error(String(err && err.message));',
        '  process.exit(1);',
        '});',
      ].join('\n');
      const child = spawn(process.execPath, ['--import', 'tsx', '-e', script],
          {cwd: srcDir, stdio: ['ignore', 'pipe', 'pipe']});
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (chunk: Buffer) => { stdout += chunk.toString(); });
      child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString(); });
      const code: any = await new Promise((resolve) => child.on('exit', resolve));
      assert.strictEqual(code, 0, `child process failed: ${stderr.slice(-500)}`);
      // The server's logger writes to the same stream, so the marker is looked
      // for inside the lines rather than at their start.
      const MARKER = 'HTML_LENGTH=';
      const line = stdout.split('\n').find((l) => l.includes(MARKER));
      const length = Number(line
          ? line.slice(line.indexOf(MARKER) + MARKER.length) : NaN);
      assert.ok(Number.isFinite(length) && length > 0,
          `no HTML length reported: ${JSON.stringify(stdout)}`);
    });
  });

  describe('the defaults of Settings.ts', function () {
    it('takes every docx limit from the shared defaults', async function () {
      // The two files must not drift apart: Settings.ts reads each of these
      // limits out of the same object the conversion falls back to. Reading the
      // source cannot be fooled by a setting changed at runtime.
      const source = await fs.readFile(
          path.join(__dirname, '..', '..', '..', 'node', 'utils', 'Settings.ts'), 'utf8');
      const keys = Object.keys(DEFAULT_DOCX_LIMITS);
      assert.ok(keys.length >= 6, `unexpected defaults: ${keys.join(', ')}`);
      for (const key of keys) {
        const value = DEFAULT_DOCX_LIMITS[key];
        assert.ok(Number.isFinite(value) && value > 0,
            `${key} default is not a positive number: ${value}`);
        assert.ok(new RegExp(`${key}:\\s*DEFAULT_DOCX_LIMITS\\.${key}\\b`).test(source),
            `Settings.ts does not take ${key} from the shared defaults`);
      }
    });
  });
});
