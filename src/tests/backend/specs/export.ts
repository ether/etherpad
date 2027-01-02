'use strict';

import {MapArrayType} from "../../../node/types/MapType";

const assert = require('assert').strict;
const common = require('../common');
const padManager = require('../../../node/db/PadManager');
import settings from '../../../node/utils/Settings';

describe(__filename, function () {
  let agent:any;
  const settingsBackup:MapArrayType<any> = {};

  before(async function () {
    agent = await common.init();
    settingsBackup.soffice = settings.soffice;
    await padManager.getPad('testExportPad', 'test content');
  });

  after(async function () {
    Object.assign(settings, settingsBackup);
  });

  it('returns 500 on export error', async function () {
    // With soffice configured but pointing at a binary that fails, the
    // legacy convert path errors and the route returns 500. .doc has no
    // native fallback (it stays soffice-only), so this exercises the
    // soffice error path even after #7538.
    settings.soffice = '/bin/false';
    await agent.get('/p/testExportPad/export/doc')
        .expect(500);
  });

  // Every 100th revision stores a full copy of the text, so revision 100 needs a different stored
  // copy than the head does.
  for (const type of ['txt', 'html']) {
    for (const rev of [1, 100]) {
      it(`exports the head as ${type} when revision ${rev} does not exist yet`, async function () {
        const head = await agent.get(`/p/testExportPad/export/${type}`).expect(200);
        const res = await agent.get(`/p/testExportPad/${rev}/export/${type}`).expect(200);
        assert.equal(res.text, head.text);
      });
    }
  }

  // Issue #7538: in-process DOCX export via html-to-docx bypasses the
  // soffice requirement entirely. A deployment with `soffice: null`
  // should still produce a working .docx via the native path.
  describe('native DOCX export (#7538)', function () {
    before(function () {
      // The upgrade-from-latest-release CI job installs deps from the
      // PREVIOUS release's package.json (before this PR adds html-to-docx)
      // and then git-checkouts this branch's code without re-running
      // `pnpm install`. Under that workflow the module isn't resolvable.
      // Skip the block in that one case; regular backend tests (which
      // install against this branch's lockfile) still exercise it.
      try {
        require.resolve('html-to-docx');
      } catch {
        this.skip();
        return;
      }
      settings.soffice = null;
    });

    it('returns a valid DOCX archive (PK zip signature)', async function () {
      const res = await agent.get('/p/testExportPad/export/docx')
          .buffer(true)
          .parse((resp: any, callback: any) => {
            const chunks: Buffer[] = [];
            resp.on('data', (chunk: Buffer) => chunks.push(chunk));
            resp.on('end', () => callback(null, Buffer.concat(chunks)));
          })
          .expect(200);
      const body: Buffer = res.body as Buffer;
      assert.ok(body.length > 0, 'DOCX body must not be empty');
      // Word .docx files are ZIP archives — must start with the ZIP local
      // file header signature 0x504b0304 ("PK\x03\x04").
      assert.strictEqual(body[0], 0x50, 'byte 0 (P)');
      assert.strictEqual(body[1], 0x4b, 'byte 1 (K)');
      assert.strictEqual(body[2], 0x03, 'byte 2');
      assert.strictEqual(body[3], 0x04, 'byte 3');
    });

    it('sends the Word-processing-ml content-type', async function () {
      const res = await agent.get('/p/testExportPad/export/docx').expect(200);
      assert.match(res.headers['content-type'],
          /application\/vnd\.openxmlformats-officedocument\.wordprocessingml\.document/,
          `unexpected content-type: ${res.headers['content-type']}`);
    });

    // The pad, the text export and the HTML export all show "two" as 2.
    it('continues a numbered list after an indented bullet', async function () {
      const pad = await padManager.getPad(`docxListNumbers_${common.randomString()}`, '');
      try {
        await require('../../../node/utils/ImportHtml').setPadHTML(pad,
            '<html><body><ol class="number"><li>one<ul class="bullet"><li>note</li></ul></li>' +
            '<li>two<ol class="number"><li>nested</li></ol></li></ol></body></html>');
        const res = await agent.get(`/p/${pad.id}/export/docx`)
            .buffer(true)
            .parse((resp: any, callback: any) => {
              const chunks: Buffer[] = [];
              resp.on('data', (chunk: Buffer) => chunks.push(chunk));
              resp.on('end', () => callback(null, Buffer.concat(chunks)));
            })
            .expect(200);
        const zip = await require('jszip').loadAsync(res.body);
        const xml: string = await zip.file('word/numbering.xml').async('text');
        // The first number of each numbered list, in the order of the document.
        const starts = xml.split('<w:abstractNum ').slice(1)
            .filter((list) => !list.includes('w:val="bullet"'))
            .map((list) => /<w:start w:val="(\d+)"/.exec(list)![1]);
        assert.deepEqual(starts, ['1', '2', '1']);
      } finally {
        await pad.remove();
      }
    });
  });

  describe('native PDF export (#7538)', function () {
    before(function () {
      try {
        require.resolve('pdfkit');
        require.resolve('htmlparser2');
      } catch {
        this.skip();
        return;
      }
      settings.soffice = null;
    });

    it('returns a valid %PDF- document', async function () {
      const res = await agent.get('/p/testExportPad/export/pdf')
          .buffer(true)
          .parse((resp: any, callback: any) => {
            const chunks: Buffer[] = [];
            resp.on('data', (chunk: Buffer) => chunks.push(chunk));
            resp.on('end', () => callback(null, Buffer.concat(chunks)));
          })
          .expect(200);
      const body: Buffer = res.body as Buffer;
      assert.ok(body.length > 200, 'PDF body must be non-trivial');
      assert.strictEqual(body.slice(0, 5).toString('ascii'), '%PDF-');
    });

    it('sends application/pdf content-type', async function () {
      const res = await agent.get('/p/testExportPad/export/pdf').expect(200);
      assert.match(res.headers['content-type'], /application\/pdf/);
    });
  });

  describe('odt without soffice (#7538)', function () {
    before(function () { settings.soffice = null; });
    it('returns the "not enabled" message for odt', async function () {
      const res = await agent.get('/p/testExportPad/export/odt').expect(200);
      assert.match(res.text, /This export is not enabled/);
    });
  });

  describe('sanitizeExportHtml', function () {
    const {sanitizeExportHtml, applyMonospaceToCode} =
        require('../../../node/utils/ExportSanitizeHtml');

    // The export document is handed to a converter that runs server-side and
    // dereferences subresource URLs, so every one of these would be a request
    // issued from the server. The list is deliberately broad: the point of the
    // value-based check is that it does not depend on knowing the attribute
    // name, so a carrier nobody enumerated here is still denied.
    const mustNotSurvive: [string, string][] = [
      ['plain remote src', '<img src="http://evil.example/a.png">'],
      ['leading space defeats an anchored scheme test',
        '<img src=" http://evil.example/a.png">'],
      ['leading tab', '<img src="\thttp://evil.example/a.png">'],
      ['leading newline', '<img src="\nhttp://evil.example/a.png">'],
      ['entity-encoded leading space',
        '<img src="&#32;http://evil.example/a.png">'],
      ['hex-entity-encoded leading space',
        '<img src="&#x20;http://evil.example/a.png">'],
      ['entity-encoded scheme colon',
        '<img src="http&colon;//evil.example/a.png">'],
      ['uppercase scheme', '<img src="HTTP://evil.example/a.png">'],
      ['protocol-relative', '<img src="//evil.example/a.png">'],
      ['non-http scheme', '<img src="ftp://evil.example/a.png">'],
      ['srcset', '<img srcset="http://evil.example/a.png 1x">'],
      ['remote candidate hidden behind a local one in srcset',
        '<img srcset="/ok.png 1x, http://evil.example/a.png 2x">'],
      ['video src', '<video src="http://evil.example/a.mp4"></video>'],
      ['video poster', '<video poster="http://evil.example/a.png"></video>'],
      ['source srcset',
        '<picture><source srcset="http://evil.example/a.png"></picture>'],
      ['audio src', '<audio src="http://evil.example/a.mp3"></audio>'],
      ['object data', '<object data="http://evil.example/a.svg"></object>'],
      ['embed src', '<embed src="http://evil.example/a.swf">'],
      ['iframe src', '<iframe src="http://evil.example/a"></iframe>'],
      ['link stylesheet',
        '<link rel="stylesheet" href="http://evil.example/a.css">'],
      ['url() in a style attribute',
        '<p style="background-image:url(http://evil.example/a.png)">x</p>'],
      ['CSS-escaped url() in a style attribute',
        '<p style="background:\\75 rl(http://evil.example/a.png)">x</p>'],
      ['url() in a style block',
        '<style>body{background:url(http://evil.example/a.png)}</style>'],
      ['@import in a style block',
        '<style>@import "http://evil.example/a.css";</style>'],
      ['inline SVG image href',
        '<svg><image href="http://evil.example/a.png"></image></svg>'],
      ['input type=image', '<input type="image" src="http://evil.example/a.png">'],
      ['table background attribute',
        '<table background="http://evil.example/a.png"></table>'],
      ['script body', '<script>fetch("http://evil.example/")</script>'],
      // Percent-escapes decode INTO the ignored range, so stripping only
      // before percent-decoding leaves the scheme test looking at a string
      // that still starts with whitespace. (Qodo review on #8154.)
      ['percent-encoded leading space',
        '<img src="%20http://evil.example/a.png">'],
      ['percent-encoded leading tab',
        '<img src="%09http://evil.example/a.png">'],
      ['percent-encoded leading newline',
        '<img src="%0ahttp://evil.example/a.png">'],
      // A CSS parser resolves escapes and comments before it sees a token, so
      // neither spelling of `url(` may survive in a <style> block.
      ['CSS-escaped url() in a style block',
        '<style>body{background:\\75 rl(http://evil.example/a.png)}</style>'],
      ['comment-split url() in a style block',
        '<style>body{background:u/**/rl(http://evil.example/a.png)}</style>'],
      ['comment-split url() in a style attribute',
        '<p style="background:u/**/rl(http://evil.example/a.png)">x</p>'],
      ['CSS-escaped @import in a style block',
        '<style>\\40 import "http://evil.example/a.css";</style>'],
    ];

    for (const [name, html] of mustNotSurvive) {
      it(`drops a remote URL in: ${name}`, function () {
        assert.doesNotMatch(sanitizeExportHtml(html), /evil\.example/);
      });
    }

    it('drops <base>, which would make every relative URL remote', function () {
      const out = sanitizeExportHtml('<base href="http://evil.example/"><img src="a.png">');
      assert.doesNotMatch(out, /evil\.example/);
      assert.doesNotMatch(out, /<base/);
      // The relative image goes too: a bare name resolves against the
      // converter's own directory, so it is a local file reference like any
      // other (see "drops local filesystem paths" below).
      assert.doesNotMatch(out, /<img/);
    });

    it('drops paths that climb out of the converter working directory', function () {
      // soffice resolves relative URLs against the temp export dir and
      // html-to-docx readFileSync(path.resolve(src))s them against the cwd.
      assert.doesNotMatch(
          sanitizeExportHtml('<img src="../../../../etc/shadow.png">'), /shadow/);
      assert.doesNotMatch(
          sanitizeExportHtml('<img src="%2e%2e/%2e%2e/etc/shadow.png">'), /shadow/);
    });

    it('drops a non-navigational scheme from <a href>', function () {
      const out = sanitizeExportHtml('<a href="javascript:alert(1)">x</a>');
      assert.doesNotMatch(out, /javascript:/i);
      assert.match(out, /x/);
    });

    it('drops a non-navigational scheme hidden behind percent-encoded space',
        function () {
          const out = sanitizeExportHtml('<a href="%20javascript:alert(1)">x</a>');
          assert.doesNotMatch(out, /javascript/i);
          assert.match(out, /x/);
        });

    it('keeps a style block whose escapes are legitimate CSS strings',
        function () {
          // `\201C` is a smart quote in `content:` — decoding it into the
          // emitted CSS would break the declaration, so detection runs on a
          // copy and the original text is what ships.
          const css = '<style>q:before{content:"\\201C"}</style>';
          assert.match(sanitizeExportHtml(css), /\\201C/);
        });

    it('keeps ordinary hyperlinks — converters do not dereference them',
        function () {
          const out = sanitizeExportHtml('<a href="https://example.com/x">link</a>');
          assert.match(out, /href="https:\/\/example\.com\/x"/);
          assert.match(out, /link/);
        });

    it('keeps mailto: links', function () {
      assert.match(sanitizeExportHtml('<a href="mailto:a@b.co">m</a>'), /mailto:a@b\.co/);
    });

    it('drops the manifest <link> href the export template emits', function () {
      // `href` on anything but <a>/<area> is a subresource reference, so the
      // default-deny rule takes it. No converter dereferences a web app
      // manifest while converting to .odt/.docx/.pdf, and the raw HTML export
      // (the only place the link is useful) never passes through here.
      const out = sanitizeExportHtml('<link rel="manifest" href="/manifest.json"/>');
      assert.doesNotMatch(out, /manifest\.json/);
      assert.match(out, /<link rel="manifest">/);
    });

    it('keeps the style attributes ep_align and core lists emit', function () {
      assert.match(
          sanitizeExportHtml('<p style="text-align:center">x</p>'), /text-align:center/);
      assert.match(
          sanitizeExportHtml('<ul style="list-style-type: none;"></ul>'),
          /list-style-type/);
    });

    it('keeps the author-colour and list-counter CSS in the export head',
        function () {
          const css = '<style>.authorA {background-color: #fff}\n' +
              'ol > li:before{content:counters(item, ".") ". ";}</style>';
          const out = sanitizeExportHtml(css);
          assert.match(out, /background-color: #fff/);
          assert.match(out, /counters\(item/);
          // CSS must not come back HTML-escaped or the block stops parsing.
          assert.doesNotMatch(out, /&gt;/);
        });

    it('keeps the charset declaration', function () {
      assert.match(sanitizeExportHtml('<meta charset="utf-8"/>'), /charset="utf-8"/);
    });

    it('keeps data: URIs', function () {
      const out = sanitizeExportHtml(
          '<p>x</p><img src="data:image/png;base64,iVBORw0KGgo=">');
      assert.match(out, /<img[^>]+src="data:image\/png/);
    });

    // Blocking schemes and `..` traversal still leaves plain local filesystem
    // references untouched, yet a converter resolves them from the server's own
    // position. A bare name, an absolute path, a UNC share or a drive path must
    // all be dropped wherever a subresource can appear.
    const mustNotSurviveLocalPaths: [string, string][] = [
      ['absolute POSIX path', '<img src="/lab-secret/marker.png" alt="m">'],
      // A percent-encoded `#` is not a fragment: it is an encoded character in
      // a relative reference, so decoding before the allow check would read it
      // as an in-document reference and let the traversing path through.
      ['percent-encoded fragment prefix', '<img src="%23/lab-secret/marker.png" alt="m">'],
      ['bare relative path', '<img src="relmarker2.png" alt="m">'],
      ['dot-relative path', '<img src="./relmarker2.png" alt="m">'],
      ['UNC share', '<img src="\\\\fileserver\\share\\marker.png" alt="m">'],
      ['Windows drive path', '<img src="C:\\lab-secret\\marker.png" alt="m">'],
      ['encoded fragment prefix hiding a traversing path',
        '<img src="%23/../../../lab-secret/marker.png" alt="m">'],
      ['encoded data: prefix hiding a traversing path',
        '<img src="data%3a/../../../lab-secret/marker.png" alt="m">'],
      ['svg image href', '<svg><image href="/lab-secret/marker.svg"></image></svg>'],
      ['table background', '<table background="/lab-secret/marker.png"></table>'],
      ['video poster', '<video poster="/lab-secret/marker.png"></video>'],
      ['srcset candidate', '<img srcset="/lab-secret/marker.png 1x">'],
      ['url() in a style block',
        '<style>body{background:url(/lab-secret/marker.svg)}</style>'],
      ['relative url() in a style block',
        '<style>body{background:url(relmarker2.png)}</style>'],
      ['quoted url() in a style block',
        `<style>body{background:url("/lab-secret/marker.svg")}</style>`],
      ['@import of a local file', '<style>@import "/lab-secret/marker.css";</style>'],
      // Same rule inside CSS text: an entity-encoded `data:` prefix is not a
      // `data:` scheme, so the reference stays a traversing relative path.
      ['entity-encoded data: prefix in a style block',
        '<style>body{background:url(data&colon;/../../../lab-secret/marker.svg)}</style>'],
      ['percent-encoded fragment prefix in a style block',
        '<style>body{background:url(%23/../../../lab-secret/marker.svg)}</style>'],
      // Not an enumerated subresource attribute: the generic path-like check
      // still has to catch it.
      ['path in an unenumerated attribute',
        '<div data-preview="/lab-secret/marker.png">x</div>'],
    ];

    for (const [name, html] of mustNotSurviveLocalPaths) {
      it(`drops a local filesystem path in: ${name}`, function () {
        assert.doesNotMatch(sanitizeExportHtml(html), /lab-secret|relmarker2|fileserver/i);
      });
    }

    it('falls back to alt text for an <img> whose src is a local path', function () {
      const out = sanitizeExportHtml(
          '<p>before<img src="/lab-secret/marker.png" alt="cat">after</p>');
      assert.doesNotMatch(out, /lab-secret/);
      assert.match(out, /before/);
      assert.match(out, /cat/);
      assert.match(out, /after/);
    });

    it('keeps internal CSS/SVG fragment references', function () {
      // `url(#gradient)` names something inside the document; it fetches
      // nothing, so it must not be rewritten to `none`.
      assert.match(sanitizeExportHtml('<style>a{fill:url(#g)}</style>'), /url\(#g\)/);
    });

    it('keeps ordinary non-URL attributes', function () {
      // Default-denying subresources must not cost us the markup that carries
      // no reference at all.
      const html = '<table border="1"><tr><td width="100" colspan="2">x</td></tr></table>';
      assert.strictEqual(sanitizeExportHtml(html), html);
      assert.match(sanitizeExportHtml('<meta charset="utf-8"/>'), /charset="utf-8"/);
      assert.match(
          sanitizeExportHtml('<meta name="viewport" content="width=device-width">'),
          /width=device-width/);
    });

    it('keeps relative hyperlinks — converters do not dereference them', function () {
      const out = sanitizeExportHtml('<p><a href="/pad/p/abc">l</a></p>');
      assert.match(out, /href="\/pad\/p\/abc"/);
    });

    it('drops absolute http(s) URLs and falls back to alt', function () {
      const out = sanitizeExportHtml(
          '<p>before<img src="https://evil.example/x.png" alt="cat">after</p>');
      assert.doesNotMatch(out, /evil\.example/);
      assert.match(out, /before/);
      assert.match(out, /cat/);
      assert.match(out, /after/);
    });

    it('drops protocol-relative URLs', function () {
      const out = sanitizeExportHtml('<img src="//evil.example/x.png">');
      assert.doesNotMatch(out, /evil\.example/);
    });

    it('passes non-image markup through unchanged', function () {
      const html = '<h1>hi</h1><p>body <a href="/x">link</a></p>';
      assert.strictEqual(sanitizeExportHtml(html), html);
    });

    it('preserves the doctype directive (soffice reads a full document)', function () {
      const html = '<!doctype html><html><body><p>hi</p></body></html>';
      const out = sanitizeExportHtml(html);
      assert.match(out, /<!doctype html>/i);
    });

    it('preserves HTML comments', function () {
      const html = '<body><!-- keep me --><p>hi</p></body>';
      const out = sanitizeExportHtml(html);
      assert.match(out, /<!-- keep me -->/);
    });

    it('preserves the doctype while still dropping a remote image', function () {
      const html =
          '<!doctype html><html><body><img src="https://evil.example/x.png" alt="a"></body></html>';
      const out = sanitizeExportHtml(html);
      assert.match(out, /<!doctype html>/i);
      assert.doesNotMatch(out, /evil\.example/);
    });

    // Shapes an earlier revision of the checks let through. Every one of them
    // ends in a reference the converter would resolve from its own position, so
    // the marker must be absent from the sanitized output.
    describe('encoded prefixes, candidate lists, raw text and unbalanced CSS',
        function () {
          const mustNotSurviveEncoded: [string, string][] = [
            // An encoded `#` / `data:` prefix is not a fragment or a scheme:
            // the value stays a relative path, and here a traversing one.
            ['percent-encoded fragment prefix',
              '<img src="%23/../../../lab-secret/marker.png">'],
            ['percent-encoded data: prefix',
              '<img src="data%3a/../../../lab-secret/marker.png">'],
            ['percent-encoded fragment prefix in CSS',
              '<style>body{background:url(%23/../../../lab-secret/marker.svg)}</style>'],
            ['entity-encoded data: prefix in CSS',
              '<style>body{background:url(data&colon;/../../../lab-secret/marker.svg)}' +
                  '</style>'],
            // A candidate list is allowed only if every candidate is.
            ['srcset candidate behind a data: one',
              '<img srcset="data:image/png;base64,AAAA 1x, /lab-secret/marker.png 2x">'],
            ['srcset candidate behind a fragment one',
              '<img srcset="#a 1x, http://evil.example/x.png 2x">'],
            // Raw-text elements: their content is text, not markup, and must
            // not come back out as elements.
            ['CDATA section inside SVG',
              '<div><svg><![CDATA[<img src="http://evil.example/x.png">]]></svg></div>'],
            ['unterminated CDATA section',
              '<![CDATA[--><img src="/lab-secret/marker.png">'],
            ['xmp content', '<div><xmp><img src="http://evil.example/x.png"></xmp></div>'],
            ['textarea content',
              '<div><textarea><img src="http://evil.example/x.png"></textarea></div>'],
            ['noembed content',
              '<div><noembed><img src="http://evil.example/x.png"></noembed></div>'],
            ['noframes content',
              '<div><noframes><img src="http://evil.example/x.png"></noframes></div>'],
            ['plaintext content',
              '<div><plaintext><img src="http://evil.example/x.png"></plaintext></div>'],
            ['iframe content',
              '<div><iframe><img src="http://evil.example/x.png"></iframe></div>'],
            ['noscript content',
              '<div><noscript><img src="http://evil.example/x.png"></noscript></div>'],
            // url() spellings the surgical rewrite does not match: fail closed.
            ['url() with an unbalanced quote',
              '<style>body{background:url("http://evil.example/x.png?)")}</style>'],
            ['unterminated url()',
              '<style>body{background:url(/lab-secret/marker.svg</style>'],
          ];

          for (const [name, html] of mustNotSurviveEncoded) {
            it(`drops the reference in: ${name}`, function () {
              assert.doesNotMatch(
                  sanitizeExportHtml(html),
                  /lab-secret|relmarker2|fileserver|evil\.example/);
            });
          }

          // `<title>` is kept (LibreOffice takes the document title from it),
          // so its raw-text content is emitted ESCAPED instead of dropped.
          it('keeps the <title> element and its text', function () {
            const out = sanitizeExportHtml(
                '<html><head><title>mypad</title>' +
                '<meta charset="utf-8"></head><body>x</body></html>');
            assert.match(out, /<title>mypad<\/title>/);
            assert.match(out, /<meta charset="utf-8">/i);
          });

          it('escapes markup inside <title> instead of emitting it', function () {
            const out = sanitizeExportHtml(
                '<title><img src="http://evil.example/x.png"></title>');
            assert.doesNotMatch(out, /<\s*img/i);
            assert.match(out, /&lt;img/);
          });

          it('escapes entities inside <title> without double-escaping them', function () {
            const out = sanitizeExportHtml('<title>a &amp; b &lt; c</title>');
            assert.strictEqual(out, '<title>a &amp; b &lt; c</title>');
          });

          it('does not re-emit CDATA content as markup', function () {
            const out = sanitizeExportHtml(
                '<div><svg><![CDATA[<img src="http://evil.example/x.png">]]></svg></div>');
            assert.doesNotMatch(out, /<\s*img/i);
            assert.doesNotMatch(out, /src\s*=/i);
          });

          it('does not echo a comment whose bytes would become live markup',
              function () {
                // An unterminated comment swallows everything up to the end of
                // the document. Echoing its bytes back verbatim would hand the
                // converter a live <style> block instead of text.
                const out = sanitizeExportHtml(
                    '<p><!--x<style>body{background:url(/lab-secret/m.svg)}');
                assert.doesNotMatch(out, /lab-secret/);
                assert.doesNotMatch(out, /url\(/i);
                assert.doesNotMatch(out, /<\s*style/i);
              });

          it('keeps a user-typed "<" visible as text', function () {
            const out = sanitizeExportHtml('<p>if a < b then</p>');
            assert.match(out, /&lt;/);
            assert.doesNotMatch(out, /<b\b/);
          });

          it('keeps display-text attributes that merely look like paths', function () {
            const out = sanitizeExportHtml(
                '<img src="data:image/png;base64,AA" alt="/cmd" title="/shrug">');
            assert.match(out, /alt="\/cmd"/);
            assert.match(out, /title="\/shrug"/);
          });

          it('escapes ">" in a decoded attribute value so later regexes ' +
              'cannot split inside it', function () {
            const {applyMonospaceToCode} =
                require('../../../node/utils/ExportSanitizeHtml');
            const out = sanitizeExportHtml('<code title="a &gt; b">x</code>');
            assert.match(out, /title="a &gt; b"/);
            const mono = applyMonospaceToCode(out);
            assert.match(mono, /x/);
            assert.doesNotMatch(mono, /b">/);
          });

          it('keeps a data:image/jpg payload', function () {
            const out = sanitizeExportHtml(
                '<img src="data:image/jpg;base64,iVBORw0KGgo=">');
            assert.match(out, /src="data:image\/jpg;base64,/);
          });
        });

    // Shapes a later review found. Every one of them either ends in a reference
    // the converter resolves from its own position, or comes back out as live
    // markup that carries one.
    describe('buffered style blocks, data payloads, refresh directives and ' +
        'entity-decoded attribute values', function () {
      const mustNotSurviveLater: [string, string][] = [
        // Inside foreign content htmlparser2 does not treat <style> as raw
        // text, so the block arrives in pieces; a tag dropped from the middle
        // must not splice the remaining pieces back together.
        ['style inside svg split by a dropped tag',
          '<svg><style>body{background:u<script></script>' +
              'rl(/lab-secret/marker.svg)}</style></svg>'],
        ['style inside math split by a dropped tag',
          '<math><style>body{background:u<img src="x">' +
              'rl(/lab-secret/marker.svg)}</style></math>'],
        // A `/*` inside a CSS string makes a comment stripper delete real
        // declarations before the fetch check runs.
        ['comment-looking string hiding an escaped url()',
          '<style>a{content:"/*"} body{background:u\\72l(http://evil.example/x)}' +
              ' c{content:"*/"}</style>'],
        // A `data:` payload is inert only as an inline raster image: anything
        // else carries markup or CSS that names further references.
        ['data: stylesheet on <link>',
          '<link rel="stylesheet" href="data:text/css,' +
              'body{background:url(http://evil.example/x)}">'],
        ['data: svg carrying an image reference',
          `<img src="data:image/svg+xml,<svg xmlns='http://www.w3.org/2000/svg'>` +
              `<image href='file:///lab-secret/m.png'/></svg>">`],
        ['refresh directive',
          '<meta http-equiv="refresh" content="0;url=file:///lab-secret/m">'],
        // Encoded prefixes WITHOUT a climbing segment: the prefix logic itself
        // has to deny these. A literal `%23` / `data%3a` is an ordinary
        // relative path, resolved against the converter's own directory.
        ['percent-encoded fragment prefix, no traversal',
          '<img src="%23x/lab-secret/marker.png">'],
        ['percent-encoded data: prefix, no traversal',
          '<img src="data%3ax/lab-secret/marker.png">'],
        ['percent-encoded fragment prefix in CSS, no traversal',
          '<style>body{background:url(%23x/lab-secret/m.svg)}</style>'],
        ['entity-encoded data: prefix in CSS, no traversal',
          '<style>body{background:url(data&colon;x/lab-secret/m.svg)}</style>'],
      ];

      for (const [name, html] of mustNotSurviveLater) {
        it(`drops the reference in: ${name}`, function () {
          assert.doesNotMatch(
              sanitizeExportHtml(html),
              /lab-secret|relmarker2|fileserver|evil\.example/);
        });
      }

      it('does not reassemble a split url() into a live reference', function () {
        const out = sanitizeExportHtml(
            '<svg><style>body{background:u<script></script>' +
            'rl(/lab-secret/marker.svg)}</style></svg>');
        assert.doesNotMatch(out, /url\(/i);
        assert.doesNotMatch(out, /lab-secret/);
      });

      it('keeps a legitimate <style> block inside foreign content', function () {
        const out = sanitizeExportHtml(
            '<svg><style>a{fill:red} b{fill:blue}</style></svg>');
        assert.match(out, /a\{fill:red\} b\{fill:blue\}/);
      });

      it('drops a <meta http-equiv="refresh"> element entirely', function () {
        const out = sanitizeExportHtml(
            '<head><meta charset="utf-8">' +
            '<meta http-equiv="Refresh" content="0;url=file:///etc/passwd"></head>');
        assert.doesNotMatch(out, /refresh/i);
        assert.doesNotMatch(out, /etc\/passwd/);
        assert.match(out, /<meta charset="utf-8">/);
      });

      // Core writes links with every special character as a character
      // reference (Security.escapeHTMLAttribute), so the value the converter
      // sees is the DECODED one — and that decoded value is what has to be
      // emitted, once, or the link target is garbage.
      it('decodes character references in an attribute value exactly once',
          function () {
            const out = sanitizeExportHtml(
                '<a href="https&#x3a;&#x2F;&#x2F;example.com/x?a=1&amp;b=2">l</a>');
            assert.match(out, /href="https:\/\/example\.com\/x\?a=1&amp;b=2"/);
          });

      it('still denies a decoded value that climbs out of the working directory',
          function () {
            assert.doesNotMatch(
                sanitizeExportHtml('<img src="data&#x3a;/../../../lab-secret/m.png">'),
                /lab-secret/);
            assert.doesNotMatch(
                sanitizeExportHtml('<img src="&#35;/../../../lab-secret/m.png">'),
                /lab-secret/);
          });

      it('accepts an entity-encoded inline image payload', function () {
        const out = sanitizeExportHtml(
            '<img src="data&#x3a;image&#x2F;png;base64,AA" alt="/cmd">');
        assert.match(out, /src="data:image\/png;base64,AA"/);
        assert.match(out, /alt="\/cmd"/);
      });

      it('denies a non-navigational scheme hidden behind character references',
          function () {
            const out = sanitizeExportHtml('<a href="&#106;avascript:alert(1)">x</a>');
            assert.doesNotMatch(out, /javascript/i);
            assert.match(out, /x/);
          });
        });

    // Shapes found by a later review: a tag name carrying control characters
    // (which are stripped from the whole input before parsing, so the tag name
    // never reaches the parser intact), an attribute value mangled by text-mode
    // entity decoding, and a CSS hex escape terminated by CRLF.
    describe('tag names carrying control characters, attribute entity ' +
        'decoding and CSS escapes ended by CRLF', function () {
      const mustNotSurviveTagNames: [string, string][] = [
        ['vertical tab inside a tag name', '<p>x</p><img\x0bsrc=marker.png>'],
        ['vertical tab with a drive path', '<img\x0bsrc=C:\\lab-secret\\m.png>'],
        ['vertical tab on a forbidden element',
          '<iframe\x0bsrc=\\\\fileserver\\share\\x>'],
        ['form feed inside a tag name', '<img\x0csrc=/lab-secret/marker.png>'],
        ['control character inside an attribute name',
          '<div data\x0bpreview="/lab-secret/marker.png">x</div>'],
        ['control character in emitted text', '<p>a\x00\x0bb\x0cc</p>'],
        ['control character in a comment', '<!-- co\x0bmment -->'],
      ];

      for (const [name, html] of mustNotSurviveTagNames) {
        it(`emits no reference from: ${name}`, function () {
          const out = sanitizeExportHtml(html);
          assert.doesNotMatch(out, /lab-secret|relmarker2|fileserver|marker\.png/i);
          // Nothing outside tab/LF/CR is written out: a reader may treat any
          // other character as whitespace, which is what splits these tags.
          assert.doesNotMatch(out, /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/);
        });
      }

      it('drops the close tag that belongs to a dropped tag name', function () {
        const out = sanitizeExportHtml('<div\x0bclass=x>keep me</div\x0bclass=x>');
        assert.strictEqual(out, 'keep me');
      });

      it('keeps ordinary markup around a dropped tag name', function () {
        const out = sanitizeExportHtml(
            '<p>a</p><img\x0bsrc=marker.png><p>b</p>');
        assert.strictEqual(out, '<p>a</p><p>b</p>');
      });

      it('does not decode semicolon-less entities in an attribute value',
          function () {
            // In an attribute a legacy entity followed by `=` or by an
            // alphanumeric is not a character reference, so a plugin's own
            // query string has to survive untouched.
            const out = sanitizeExportHtml(
                '<a href="http://x.example/?a=1&region=eu&copy=2&notify=1">l</a>');
            assert.strictEqual(out,
                '<a href="http://x.example/?a=1&amp;region=eu&amp;copy=2' +
                '&amp;notify=1">l</a>');
          });

      it('still decodes numeric references in an attribute value', function () {
        const out = sanitizeExportHtml(
            '<a href="https&#x3a;&#x2F;&#x2F;x.example/p?a=1&amp;b=2">l</a>');
        assert.match(out, /href="https:\/\/x\.example\/p\?a=1&amp;b=2"/);
      });

      it('drops a url() whose hex escape is terminated by CRLF', function () {
        const out = sanitizeExportHtml(
            '<style>body{background:\\75\r\nrl(/etc/x.png)}</style>');
        assert.doesNotMatch(out, /etc\/x\.png/);
        assert.doesNotMatch(out, /url\s*\(/i);
      });

      it('keeps a style block whose only escapes are legitimate', function () {
        const out = sanitizeExportHtml(
            '<style>a{fill:url(#g)} b{content:"\\201C"}</style>');
        assert.match(out, /url\(#g\)/);
        assert.match(out, /\\201C/);
      });
    });

    // A later review: markup reassembled inside a `<style>` block, decisions
    // taken before control characters were removed, and an attribute value that
    // a second pass over the output can read as a new attribute.
    describe('reassembled style content, control characters and quoting',
        function () {
          const mustNotSurviveStyleBlocks: [string, string][] = [
            ['a closing tag assembled from style text',
              '<style><@import;/style><img src="/lab-secret/m.png"></style>'],
            ['a NUL-separated closing tag',
              '<style><\u0000/style><img src="/lab-secret/m.png"></style>'],
            ['CDATA remnants around a closing tag',
              '<svg><style><![CDA<![CDATA[]]>TA[</style>' +
              '<img src="/lab-secret/m.png">]]></style></svg>'],
          ];

          for (const [name, html] of mustNotSurviveStyleBlocks) {
            it(`emits no live markup from: ${name}`, function () {
              const out = sanitizeExportHtml(html);
              assert.doesNotMatch(out, /lab-secret|relmarker2|fileserver/i);
              assert.doesNotMatch(out, /<img/i);
              // No CDATA remnant is echoed back either.
              assert.doesNotMatch(out, /\[CDATA\[/i);
            });
          }

          const mustNotSurviveControlChars: [string, string][] = [
            ['an entity-encoded control character in a style attribute',
              '<p style="background:u&#1;rl(/lab-secret/m.png)">x</p>'],
            ['a raw control character in a style attribute',
              '<p style="background:u\u0001rl(/lab-secret/m.png)">x</p>'],
            ['an entity-encoded control character in http-equiv',
              '<meta http-equiv="re&#1;fresh" ' +
              'content="0;url=file:///lab-secret/m">'],
          ];

          for (const [name, html] of mustNotSurviveControlChars) {
            it(`decides on the emitted bytes: ${name}`, function () {
              const out = sanitizeExportHtml(html);
              assert.doesNotMatch(out, /lab-secret|relmarker2|fileserver/i);
              assert.doesNotMatch(out, /url\s*\(/i);
              assert.doesNotMatch(out, /refresh/i);
              // Nothing outside tab/LF/CR is written out.
              assert.doesNotMatch(out,
                  /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/);
            });
          }

          it('escapes a single quote in an attribute value', function () {
            const out = sanitizeExportHtml(
                `<code title="a style='background:url(http://x/)' b">t</code>`);
            assert.doesNotMatch(out, /'/);
            assert.match(out, /&#39;/);
          });

          it('cannot rebuild a style attribute through applyMonospaceToCode',
              function () {
                const out = applyMonospaceToCode(sanitizeExportHtml(
                    `<code title="a style='background:url(http://x/)' b">t</code>`));
                assert.doesNotMatch(out, /url\s*\(/i);
                assert.doesNotMatch(out, /http:\/\/x/);
              });

          it('keeps ordinary attributes that contain a quote', function () {
            const out = sanitizeExportHtml(
                `<p alt="it's fine" title='a "q"'>`);
            assert.match(out, /alt="it&#39;s fine"/);
            assert.match(out, /title="a &quot;q&quot;"/);
          });
        });

    // A later review: a `url()` call whose argument is only part of the
    // declaration, a candidate-list attribute that was never enumerated as a
    // subresource carrier, and presentation classes the font plugins emit.
    describe('url() argument boundaries, candidate lists and presentation ' +
        'classes', function () {
      const mustNotSurviveUrlArgs: [string, string][] = [
        // Only optional whitespace may sit between the closing quote and the
        // ')'. Text after it belongs to the declaration, so the empty argument
        // does not make the call safe.
        ['empty quoted argument followed by a path',
          '<style>body{background:url(""/../../lab-secret/marker.svg)}</style>'],
        ['same with single quotes',
          "<style>body{background:url(''/../../lab-secret/marker.svg)}</style>"],
        ['CSS-escaped quotes around an empty argument',
          '<style>a{background:\\75rl("\\22/../../lab-secret/x.png")}</style>'],
        ['CSS-escaped closing paren ending the argument early',
          '<style>a{background:\\75rl(\\29/../../lab-secret/x.png)}</style>'],
        ['empty unquoted argument followed by a path',
          '<style>a{background:url()/../../lab-secret/x.png)}</style>'],
      ];

      for (const [name, html] of mustNotSurviveUrlArgs) {
        it(`drops the reference in: ${name}`, function () {
          const out = sanitizeExportHtml(html);
          assert.doesNotMatch(out, /lab-secret|relmarker2|fileserver/i);
          assert.doesNotMatch(out, /url\s*\(/i);
        });
      }

      it('keeps a well-formed url() call that ends at its closing paren',
          function () {
            const out = sanitizeExportHtml(
                '<style>a{fill:url(#g)} b{background:url(/lab-secret/m.svg)}</style>');
            assert.match(out, /url\(#g\)/);
            assert.doesNotMatch(out, /lab-secret/);
          });

      // `imagesrcset` carries the same candidate list as `srcset`, so every
      // candidate has to pass — a leading allowed one must not license the rest.
      const mustNotSurviveCandidateLists: [string, string][] = [
        ['imagesrcset with a local candidate behind an allowed one',
          '<link rel="preload" as="image" imagesrcset="data:image/png;base64,AAAA 1x, ' +
              '/lab-secret/x.png 2x">'],
        ['imagesrcset with a remote candidate behind a fragment one',
          '<link rel="preload" as="image" imagesrcset="#a 1x, http://evil.example/x.png 2x">'],
        // Neither candidate looks like a path on its own, so only the
        // per-candidate rule for this attribute can catch the second one.
        ['imagesrcset with a bare relative candidate behind a fragment one',
          '<link rel="preload" as="image" imagesrcset="#a 1x, relmarker2.png 2x">'],
      ];

      for (const [name, html] of mustNotSurviveCandidateLists) {
        it(`drops the reference in: ${name}`, function () {
          assert.doesNotMatch(
              sanitizeExportHtml(html), /lab-secret|relmarker2|fileserver|evil\.example/);
        });
      }

      it('keeps an imagesrcset whose candidates are all inline or internal',
          function () {
            const out = sanitizeExportHtml(
                '<link rel="preload" as="image" ' +
                'imagesrcset="data:image/png;base64,AAAA 1x, #a 2x">');
            assert.match(out, /imagesrcset=/);
          });

      // A `data:` candidate written without a descriptor: the comma that ends
      // it is only recognised when whitespace follows, so the text behind it
      // lands in descriptor position. Whatever is there has to be a width or a
      // height descriptor; anything else means the list was not read as a list
      // and the whole attribute goes.
      const mustNotSurviveDescriptorSlots: [string, string][] = [
        ['srcset with a remote candidate in descriptor position',
          '<img srcset="data:image/png;base64,AA, http://evil.example/x.png">'],
        ['srcset with a local candidate in descriptor position',
          '<img srcset="data:image/png;base64,AA, /lab-secret/x.png">'],
        ['imagesrcset with a remote candidate in descriptor position',
          '<link rel="preload" as="image" ' +
              'imagesrcset="data:image/png;base64,AA, http://evil.example/x.png">'],
        ['imagesrcset with a local candidate in descriptor position',
          '<link rel="preload" as="image" ' +
              'imagesrcset="data:image/png;base64,AA, /lab-secret/x.png">'],
      ];

      for (const [name, html] of mustNotSurviveDescriptorSlots) {
        it(`drops the reference in: ${name}`, function () {
          assert.doesNotMatch(
              sanitizeExportHtml(html), /lab-secret|relmarker2|fileserver|evil\.example/);
        });
      }

      it('keeps a data: payload whose own commas are not followed by whitespace',
          function () {
            const html = '<img srcset="data:image/png;base64,AAAA,BBBB 1x">';
            assert.strictEqual(sanitizeExportHtml(html), html);
          });

      // The font plugins rewrite `data-font-size="14"` into
      // `class="font-size:14"`. No converter dereferences a class or an id, so
      // these have to survive even though the value reads as a scheme.
      const keptPresentationClasses: [string, string][] = [
        ['font-size:14', '<span class="font-size:14">t</span>'],
        ['color:red', '<span class="color:red">t</span>'],
        ['font-family:arial', '<span class="font-family:arial">t</span>'],
      ];

      for (const [name, html] of keptPresentationClasses) {
        it(`keeps the presentation class ${name}`, function () {
          assert.strictEqual(sanitizeExportHtml(html), html);
        });
      }

      it('keeps an id and still escapes a presentation class', function () {
        assert.strictEqual(
            sanitizeExportHtml('<div id="a:b">t</div>'), '<div id="a:b">t</div>');
        const out = sanitizeExportHtml(`<span class="a'b">t</span>`);
        assert.match(out, /class="a&#39;b"/);
      });
    });
  });

  // Hardening pass over the export sanitizer: attribute matching, foreign
  // content, stylesheet granularity, inline image payloads, navigational
  // schemes and plain-text attributes.
  describe('sanitizeExportHtml hardening', function () {
    const {sanitizeExportHtml, applyMonospaceToCode} =
        require('../../../node/utils/ExportSanitizeHtml');

    it('does not read a style attribute out of a longer attribute name',
        function () {
          // `data-style=` ends in a word boundary too, so an unanchored match
          // lifted its value onto the wrapping <p>.
          const out = applyMonospaceToCode(
              '<code data-style="text-align:right">x</code>');
          assert.doesNotMatch(out, /<p/);
          assert.match(out, /font-family:'Courier New'/);
          const pre = applyMonospaceToCode(
              '<pre data-style="color:red">x</pre>');
          assert.strictEqual(
              pre, `<p><span style="font-family:'Courier New', monospace">` +
              'x</span></p>');
        });

    it('still forwards a real style attribute to the <p>', function () {
      const out = applyMonospaceToCode(
          "<code style='text-align:right'>x</code>");
      assert.match(out, /<p style="text-align:right">/);
    });

    // Inside foreign content the block's text is read as markup, so a
    // character reference or an escape means the bytes here are not the bytes a
    // reader resolves; such a block is dropped whole.
    it('drops a <style> inside foreign content carrying a character reference',
        function () {
          for (const wrapper of ['svg', 'math']) {
            const out = sanitizeExportHtml(
                `<${wrapper}><style>a{fill:url(&#47;lab-secret/m.svg)}` +
                `</style></${wrapper}>`);
            assert.doesNotMatch(out, /<style/i);
            assert.doesNotMatch(out, /lab-secret/);
          }
        });

    it('drops a <style> inside foreign content carrying an escape', function () {
      const out = sanitizeExportHtml(
          '<svg><style>a{fill:\\75 rl(/lab-secret/m.svg)}</style></svg>');
      assert.doesNotMatch(out, /<style/i);
      assert.doesNotMatch(out, /lab-secret/);
    });

    it('keeps a <style> element outside foreign content', function () {
      assert.strictEqual(sanitizeExportHtml('<style>a{fill:red}</style>'),
          '<style>a{fill:red}</style>');
    });

    it('drops only the rule that fetches from a style block', function () {
      const out = sanitizeExportHtml(
          '<style>ol{counter-reset:listitem} ' +
          'body{background:\\75 rl(http://evil.example/x.png)} ' +
          'p{color:red}</style>');
      assert.doesNotMatch(out, /evil\.example/);
      assert.doesNotMatch(out, /url\s*\(/i);
      assert.match(out, /counter-reset:listitem/);
      assert.match(out, /p\{color:red\}/);
    });

    it('keeps a whole style block when no rule fetches', function () {
      const css = 'ol{counter-reset:listitem} p{color:red}';
      assert.strictEqual(sanitizeExportHtml(`<style>${css}</style>`),
          `<style>${css}</style>`);
    });

    it('drops an inline image payload that is not base64', function () {
      for (const payload of ['%', '%zz', 'AA<b', 'AA%2Fb', 'AA-B']) {
        const out = sanitizeExportHtml(
            `<img src="data:image/png;base64,${payload}" alt="a">`);
        // The <img> is replaced by its alt text and nothing else survives.
        assert.strictEqual(out, 'a');
      }
    });

    it('keeps a percent-encoded padding in an inline image payload',
        function () {
          const html = '<img src="data:image/png;base64,iVBORw0KGgo%3D" ' +
              'alt="a">';
          assert.strictEqual(sanitizeExportHtml(html), html);
          // Any other escape sequence is still not a payload.
          assert.strictEqual(
              sanitizeExportHtml('<img src="data:image/png;base64,AAAB%zz" ' +
                  'alt="a">'), 'a');
        });

    it('keeps the rules around a brace written inside a comment or string',
        function () {
          const commented = sanitizeExportHtml(
              '<style>/* { */ p{color:red} ' +
              'b{background:\\75 rl(http://e/x)}</style>');
          assert.doesNotMatch(commented, /evil|http:\/\/e/);
          assert.match(commented, /p\{color:red\}/);
          const quoted = sanitizeExportHtml(
              '<style>p{content:"{"} q{background:\\75 rl(http://e/x)} ' +
              'r{color:red}</style>');
          assert.doesNotMatch(quoted, /evil|http:\/\/e/);
          assert.match(quoted, /p\{content:"\{"\}/);
          assert.match(quoted, /r\{color:red\}/);
        });

    it('judges an obfuscated at-statement on its own', function () {
      const out = sanitizeExportHtml(
          '<style>@\\69mport "x"; ol{counter-reset:listitem} ' +
          'b{background:\\75 rl(http://e/x)}</style>');
      assert.doesNotMatch(out, /@import/i);
      assert.doesNotMatch(out, /evil|http:\/\/e/);
      assert.match(out, /counter-reset:listitem/);
    });

    it('drops a plain-text attribute whose value is a Windows path',
        function () {
          for (const value of ['\\\\host\\share\\x', '/\\evil.example/x',
            '\\\\host\\share']) {
            assert.doesNotMatch(
                sanitizeExportHtml(`<input value="${value}">`),
                new RegExp('host|evil', 'i'), `kept: ${value}`);
          }
          // Ordinary prose in the same attributes is untouched.
          assert.strictEqual(sanitizeExportHtml('<input value="/">'),
              '<input value="/">');
          assert.strictEqual(
              sanitizeExportHtml('<option value="/pad/p/abc">t</option>'),
              '<option value="/pad/p/abc">t</option>');
        });

    it('keeps an inline image payload that is base64', function () {
      const html = '<img src="data:image/png;base64,AAABbb==" alt="a">';
      assert.strictEqual(sanitizeExportHtml(html), html);
    });

    it('keeps the navigational schemes the linkifier produces', function () {
      const hrefs = ['sftp://h/p', 'smb://h/p', 'nfs://h/p', 'geo:12,34'];
      for (const href of hrefs) {
        const html = `<a href="${href}">l</a>`;
        assert.strictEqual(sanitizeExportHtml(html), html, href);
      }
    });

    it('still refuses file: and javascript: in <a href>', function () {
      assert.doesNotMatch(
          sanitizeExportHtml('<a href="file:///etc/passwd">l</a>'), /file:/i);
      assert.doesNotMatch(sanitizeExportHtml(
          '<a href="javascript:alert(1)">l</a>'), /javascript/i);
    });

    it('never accepts a navigational scheme for a subresource', function () {
      for (const url of ['sftp://h/a.png', 'smb://h/a.png', 'nfs://h/a.png',
        'geo:12,34']) {
        assert.doesNotMatch(
            sanitizeExportHtml(`<img src="${url}" alt="a">`), new RegExp(url));
      }
    });

    it('keeps a plain-text attribute whose value starts with "/"', function () {
      assert.strictEqual(sanitizeExportHtml('<input value="/">'),
          '<input value="/">');
      assert.strictEqual(
          sanitizeExportHtml('<option value="/pad/p/abc">t</option>'),
          '<option value="/pad/p/abc">t</option>');
    });

    it('still drops a path in an attribute carrying a reference', function () {
      assert.doesNotMatch(sanitizeExportHtml(
          '<div data-preview="/lab-secret/marker.png">x</div>'), /lab-secret/);
      assert.doesNotMatch(
          sanitizeExportHtml('<input value="http://evil.example/x">'),
          /evil\.example/);
    });
  });

  describe('extractBody', function () {
    const {extractBody} = require('../../../node/utils/ExportSanitizeHtml');

    it('returns trimmed body content from a full document', function () {
      const html = `<!doctype html><html><head><style>.x{color:red}</style></head><body>
hello<br>world
</body></html>`;
      assert.strictEqual(extractBody(html), 'hello<br>world');
    });

    it('passes a body-less fragment through unchanged', function () {
      const html = '<p>just a fragment</p>';
      assert.strictEqual(extractBody(html), html);
    });

    it('drops <head><style> contents', function () {
      const html = '<html><head><style>.x{}</style></head><body><p>kept</p></body></html>';
      const out = extractBody(html);
      assert.doesNotMatch(out, /style/);
      assert.doesNotMatch(out, /\.x/);
      assert.match(out, /kept/);
    });
  });

  describe('wrapLooseLines', function () {
    const {wrapLooseLines} = require('../../../node/utils/ExportSanitizeHtml');

    it('wraps loose text in <p>', function () {
      assert.strictEqual(wrapLooseLines('Hello'), '<p>Hello</p>');
    });

    it('keeps single <br> as soft break inside one paragraph', function () {
      assert.strictEqual(wrapLooseLines('A<br>B'), '<p>A<br>B</p>');
    });

    it('splits paragraphs on consecutive <br>', function () {
      // Two <br>s between content: one paragraph break + one empty
      // <p></p> marker so the blank pad line survives a DOCX round-trip
      // through html-to-docx and mammoth.
      assert.strictEqual(wrapLooseLines('A<br><br>B'),
          '<p>A</p><p></p><p>B</p>');
    });

    it('emits more empty <p> markers for longer <br> runs', function () {
      // Three <br>s = 2 blank pad lines between content.
      assert.strictEqual(wrapLooseLines('A<br><br><br>B'),
          '<p>A</p><p></p><p></p><p>B</p>');
    });

    it('drops trailing <br>', function () {
      assert.strictEqual(wrapLooseLines('Foo<br>'), '<p>Foo</p>');
    });

    it('leaves block elements alone', function () {
      const html = '<ul><li>x</li></ul>';
      assert.strictEqual(wrapLooseLines(html), html);
    });

    it('handles realistic etherpad pad HTML', function () {
      const out = wrapLooseLines(
          'Welcome!<br><br>Body text.<br>More text.<br>');
      // <br><br> -> blank-line marker between Welcome and Body text;
      // single <br> in the second chunk stays as a soft break;
      // trailing <br> is dropped.
      assert.strictEqual(out,
          '<p>Welcome!</p><p></p><p>Body text.<br>More text.</p>');
    });

    it('does not put lists inside a <p>', function () {
      const list = '<ul><li>x<ul title="a > b"><li>y</li></ul></li></ul>';
      assert.strictEqual(wrapLooseLines(`A<br>${list}B<br>`), `<p>A</p>${list}<p>B</p>`);
      assert.strictEqual(wrapLooseLines(`${list}${list}`), `${list}${list}`);
    });

    it('keeps the blank lines around a list', function () {
      // The end of a list is the end of its line, so one <br> after it is a blank line.
      const list = '<ol><li>x</li></ol>';
      assert.strictEqual(wrapLooseLines(`A<br><br>${list}<br>B<br>`),
          `<p>A</p><p></p>${list}<p></p><p>B</p>`);
      assert.strictEqual(wrapLooseLines(`${list}<br>`), `${list}<p></p>`);
      assert.strictEqual(wrapLooseLines('<br><ul><li>x</li></ul>'),
          '<p></p><ul><li>x</li></ul>');
      assert.strictEqual(wrapLooseLines('<br><br><ul><li>x</li></ul>A<br>'),
          '<p></p><p></p><ul><li>x</li></ul><p>A</p>');
    });

    it('ignores one <br> after the block of a plugin', function () {
      assert.strictEqual(wrapLooseLines('A<br><h1>T</h1><br>B<br><h1>T</h1><br><br>C<br>'),
          '<p>A</p><h1>T</h1><p>B</p><h1>T</h1><p></p><p>C</p>');
    });

    it('gives each line of a list its own paragraph in Word', async function () {
      let mammoth: any;
      try { mammoth = require('mammoth'); } catch { return this.skip(); }
      const buffer = await require('html-to-docx')(
          wrapLooseLines('A<br><ul><li>B</li><li>C</li></ul>D<br>'));
      const {value} = await mammoth.convertToHtml({buffer});
      assert.strictEqual(value, '<p>A</p><ul><li>B</li><li>C</li></ul><p>D</p>');
    });
  });

  describe('keepListStart', function () {
    const {keepListStart} = require('../../../node/utils/ExportSanitizeHtml');

    it('renames only the start of a numbered list', function () {
      const html = '<ol start="2" class="number"><li>start="3"</li></ol><ol class="x" start="4">';
      assert.strictEqual(keepListStart(html),
          '<ol data-start="2" class="number"><li>start="3"</li></ol><ol class="x" data-start="4">');
      for (const same of ['<ol class="number">', '<ul start="2">', '<ol data-start="2">',
        '<ol start="x">', '<ol start="-1">']) {
        assert.strictEqual(keepListStart(same), same);
      }
    });

    it('leaves out a start that is too large for Word', function () {
      assert.strictEqual(keepListStart('<ol start="32767">'), '<ol data-start="32767">');
      for (const same of ['<ol start="32768">', '<ol start="100000000000000000000">']) {
        assert.strictEqual(keepListStart(same), same);
      }
    });
  });

  describe('dropEmptyBlocks', function () {
    const {dropEmptyBlocks} = require('../../../node/utils/ExportSanitizeHtml');

    it('drops empty heading blocks', function () {
      const out = dropEmptyBlocks(
          "<h1 style='text-align:right'>Hi</h1><br><h1 style='text-align:right'></h1><br>x");
      assert.strictEqual(out, "<h1 style='text-align:right'>Hi</h1><br><br>x");
    });

    it('drops empty code blocks', function () {
      assert.strictEqual(dropEmptyBlocks('<code></code>x'), 'x');
      assert.strictEqual(
          dropEmptyBlocks('<code style="x">  \n\t  </code>x'), 'x');
    });

    it('iterates so nested empties are dropped too', function () {
      // <code></code> inside a <div> -> div becomes empty -> div drops too.
      // (<p></p> is preserved on purpose; wrapLooseLines uses it as a
      // blank-line marker for DOCX round-trip fidelity.)
      const out = dropEmptyBlocks('<div><code></code></div>after');
      assert.strictEqual(out, 'after');
    });

    it('does not drop empty <p></p> (blank-line marker)', function () {
      const out = dropEmptyBlocks('<p>x</p><p></p><p>y</p>');
      assert.strictEqual(out, '<p>x</p><p></p><p>y</p>');
    });

    it('keeps non-empty blocks unchanged', function () {
      const html = '<h1>Hi</h1><p>body</p><code>x = 1</code>';
      assert.strictEqual(dropEmptyBlocks(html), html);
    });
  });

  describe('collapseRedundantBrAfterBlocks', function () {
    const {collapseRedundantBrAfterBlocks} =
        require('../../../node/utils/ExportSanitizeHtml');

    it('drops <br> immediately after a closing <p>', function () {
      assert.strictEqual(
          collapseRedundantBrAfterBlocks('<p>x</p><br><p>y</p>'),
          '<p>x</p><p>y</p>');
    });

    it('drops <br> after closing heading and code tags', function () {
      for (const tag of ['h1', 'h2', 'h3', 'code', 'pre', 'div', 'blockquote']) {
        assert.strictEqual(
            collapseRedundantBrAfterBlocks(`<${tag}>x</${tag}><br>`),
            `<${tag}>x</${tag}>`,
            `expected </${tag}><br> collapsed`);
      }
    });

    it('keeps <br> after a list, where it is a blank line', function () {
      for (const html of ['<ul><li>x</li></ul><br>y<br>', '<ol><li>x</li></ol><br><br>y<br>']) {
        assert.strictEqual(collapseRedundantBrAfterBlocks(html), html);
      }
    });

    it('keeps a standalone <br> between text', function () {
      const html = 'Hello<br>World';
      assert.strictEqual(collapseRedundantBrAfterBlocks(html), html);
    });

    it('handles whitespace between </tag> and <br>', function () {
      assert.strictEqual(
          collapseRedundantBrAfterBlocks('<p>x</p>  \n<br>after'),
          '<p>x</p>after');
    });

    it('drops only one <br>, leaving any subsequent ones', function () {
      // <br><br> after a closing block represents (one redundant + one
      // intentional blank-line break). After collapsing the first, the
      // second remains.
      assert.strictEqual(
          collapseRedundantBrAfterBlocks('<p>x</p><br><br><p>y</p>'),
          '<p>x</p><br><p>y</p>');
    });
  });

  describe('separateAdjacentHeadingBlocks', function () {
    const {separateAdjacentHeadingBlocks} =
        require('../../../node/utils/ExportSanitizeHtml');

    it('inserts <br> between adjacent <h1> and <h2>', function () {
      assert.strictEqual(
          separateAdjacentHeadingBlocks('<h1>A</h1><h2>B</h2>'),
          '<h1>A</h1><br><h2>B</h2>');
    });

    it('inserts <br> between adjacent <code> blocks', function () {
      assert.strictEqual(
          separateAdjacentHeadingBlocks('<code>A</code><code>B</code>'),
          '<code>A</code><br><code>B</code>');
    });

    it('inserts <br> after a heading before a <p>', function () {
      assert.strictEqual(
          separateAdjacentHeadingBlocks('<h1>A</h1><p>B</p>'),
          '<h1>A</h1><br><p>B</p>');
    });

    it('does not change adjacent <p> elements', function () {
      const html = '<p>A</p><p>B</p>';
      assert.strictEqual(separateAdjacentHeadingBlocks(html), html);
    });

    it('handles three-block round-trip case', function () {
      // Mirrors what mammoth produces for a pad with H1 + H2 + Code.
      assert.strictEqual(
          separateAdjacentHeadingBlocks(
              '<h1>Welcome</h1><h2>This pad</h2><p>Code line</p>'),
          '<h1>Welcome</h1><br><h2>This pad</h2><br><p>Code line</p>');
    });
  });

  describe('applyMonospaceToCode', function () {
    const {applyMonospaceToCode} =
        require('../../../node/utils/ExportSanitizeHtml');

    it('emits a Courier span for inline <code>', function () {
      // The <code> tag itself is dropped (html-to-docx ignores it and
      // also breaks <a> children when they're nested inside it). The
      // text becomes a Courier-styled inline span.
      const out = applyMonospaceToCode('<code>x = 1</code>');
      assert.strictEqual(out,
          `<span style="font-family:'Courier New', monospace">x = 1</span>`);
    });

    it('forwards block-level style to a wrapping <p>', function () {
      // ep_headings2 + ep_align emit `<code style='text-align:right'>`
      // for each "Code"-styled pad line. The alignment must reach
      // html-to-docx as a paragraph property, so we move the style
      // onto a wrapping <p>.
      const out = applyMonospaceToCode("<code style='text-align:right'>x</code>");
      assert.match(out, /<p style="text-align:right">/);
      assert.match(out, /font-family:'Courier New'/);
    });

    it('emits <p> wrap for <pre> regardless of style', function () {
      // <pre> is always block-level.
      const out = applyMonospaceToCode('<pre>preformatted</pre>');
      assert.match(out, /^<p>/);
      assert.match(out, /<\/p>$/);
      assert.match(out, /font-family:'Courier New'/);
    });

    it('handles inline <tt>, <kbd>, <samp> as bare spans', function () {
      for (const tag of ['tt', 'kbd', 'samp']) {
        const out = applyMonospaceToCode(`<${tag}>x</${tag}>`);
        assert.strictEqual(out,
            `<span style="font-family:'Courier New', monospace">x</span>`,
            `expected styled span (no ${tag} wrapper) but got: ${out}`);
      }
    });

    it('does not touch unrelated tags', function () {
      const html = '<p>plain</p><strong>bold</strong>';
      assert.strictEqual(applyMonospaceToCode(html), html);
    });

    it('does not wrap <a> elements in the Courier span', function () {
      // Regression: html-to-docx drops <a href> content when nested
      // inside a styled span OR inside <code>. We split on anchors
      // and leave them unstyled.
      const out = applyMonospaceToCode(
          '<code>Github: <a href="https://github.com/ether/etherpad">link</a> end</code>');
      // Anchor is preserved as-is (no Courier span around it)
      assert.match(out, /<a href="https:\/\/github\.com\/ether\/etherpad">link<\/a>/);
      // Text before the anchor is wrapped
      assert.match(out, /font-family:'Courier New', monospace">Github: <\/span>/);
      // Text after the anchor is wrapped
      assert.match(out, /font-family:'Courier New', monospace"> end<\/span>/);
      // <code> wrapper is dropped
      assert.doesNotMatch(out, /<code/);
      assert.doesNotMatch(out, /<\/code>/);
    });

    it('preserves <a> through html-to-docx round-trip', async function () {
      try { require.resolve('html-to-docx'); }
      catch { this.skip(); return; }
      const htmlToDocx = require('html-to-docx');
      const JSZip = require('jszip');
      const buf: Buffer = await htmlToDocx(applyMonospaceToCode(
          '<p><code>Github: <a href="https://github.com/ether/etherpad">site</a></code></p>'));
      const z = await JSZip.loadAsync(buf);
      const xml: string = await z.file('word/document.xml').async('text');
      // Anchor must survive: docx hyperlinks live in <w:hyperlink>
      assert.match(xml, /<w:hyperlink/, 'expected <w:hyperlink> in docx');
      assert.match(xml, /<w:t[^>]*>site<\/w:t>/, 'expected link text "site"');
      const rels: string = await z.file('word/_rels/document.xml.rels')
          .async('text');
      assert.match(rels, /github\.com\/ether\/etherpad/,
          'expected URL in document.xml.rels');
    });
  });

  describe('htmlToPdfBuffer', function () {
    let htmlToPdfBuffer: (html: string) => Promise<Buffer>;

    before(function () {
      try {
        require.resolve('pdfkit');
        require.resolve('htmlparser2');
      } catch {
        this.skip();
        return;
      }
      htmlToPdfBuffer = require('../../../node/utils/ExportPdfNative').htmlToPdfBuffer;
    });

    it('produces a buffer starting with %PDF-', async function () {
      const buf = await htmlToPdfBuffer('<p>hello world</p>');
      assert.ok(Buffer.isBuffer(buf), 'must return Buffer');
      assert.ok(buf.length > 100, `buffer suspiciously small: ${buf.length} bytes`);
      assert.strictEqual(buf.slice(0, 5).toString('ascii'), '%PDF-');
    });

    // pdfkit emits visible text as hex strings inside TJ operators
    // (e.g. `Title` -> `<5469746c65>`), and pdfkit splits a single text
    // run into multiple chunks at kerning boundaries. Decode every hex
    // string we find and concatenate the result so substring matching
    // works on the visible text content.
    const decodeVisibleText = (raw: string): string => {
      const out: string[] = [];
      const re = /<([0-9a-fA-F]{2,})>/g;
      let m: RegExpExecArray | null;
      while ((m = re.exec(raw)) !== null) {
        try {
          out.push(Buffer.from(m[1], 'hex').toString('latin1'));
        } catch { /* not hex; ignore */ }
      }
      return out.join('');
    };

    const renderText = async (html: string): Promise<string> => {
      const buf = await htmlToPdfBuffer(html);
      return buf.toString('latin1');
    };

    it('renders headings, paragraphs, and lists', async function () {
      const raw = await renderText(`
        <h1>Title</h1>
        <p>Body paragraph here.</p>
        <ul><li>one</li><li>two</li></ul>
        <ol><li>alpha</li><li>beta</li></ol>
      `);
      const visible = decodeVisibleText(raw);
      assert.ok(visible.includes('Title'), `expected Title in: ${visible}`);
      assert.ok(visible.includes('Body paragraph here.'),
          `expected paragraph in: ${visible}`);
      assert.ok(visible.includes('one'), `expected "one" in: ${visible}`);
      assert.ok(visible.includes('two'), `expected "two" in: ${visible}`);
      assert.ok(visible.includes('alpha'), `expected "alpha" in: ${visible}`);
      assert.ok(visible.includes('beta'), `expected "beta" in: ${visible}`);
    });

    // The visible text with the y coordinate of its line, top line first.
    // pdfkit writes one `1 0 0 1 x y Tm` per run, with y counted from the
    // bottom of the page.
    const renderLines = async (html: string): Promise<{y: number, text: string}[]> => {
      const lines = new Map<number, string>();
      for (const [, y, ops] of (await renderText(html))
          .matchAll(/1 0 0 1 [\d.]+ ([\d.]+) Tm([\s\S]*?)ET/g)) {
        lines.set(Number(y), (lines.get(Number(y)) || '') + decodeVisibleText(ops));
      }
      return [...lines].map(([y, text]) => ({y, text: text.trim()})).sort((a, b) => b.y - a.y);
    };

    it('starts a new line for text after a list', async function () {
      // The last one has an empty line in between.
      for (const [after, distance] of
        [['after<br>', 1], ['<strong>after</strong>', 1], ['<br>after<br>', 2]] as const) {
        const lines = await renderLines(`<ul><li>one</li><li>two</li></ul>${after}`);
        assert.deepEqual(lines.map((l) => l.text), ['\x95 one', '\x95 two', 'after']);
        const [one, two, last] = lines.map((l) => l.y);
        assert.ok(two - last >= distance * (one - two), `"${after}" starts ${two - last}pt ` +
            `below the last item, the items are ${one - two}pt apart`);
      }
    });

    it('continues the numbers of an <ol start>', async function () {
      const lines = await renderLines(
          '<ol><li>one</li></ol><ul><li>note</li></ul><ol start="2"><li>two</li><li>three</li></ol>');
      assert.deepEqual(lines.map((l) => l.text), ['1. one', '\x95 note', '2. two', '3. three']);
    });

    it('draws no marker for an item that only holds a nested list', async function () {
      // How ExportHtml writes a second-level item without a first-level one.
      const lines = await renderLines('<ol><li><ol><li>deep</li></ol></li><li>top</li></ol>');
      assert.deepEqual(lines.map((l) => l.text), ['1. deep', '1. top']);
    });

    it('draws no bullet for indented text', async function () {
      // How ExportHtml writes a line that was only indented.
      const lines = await renderLines(
          '<ul class="indent" style="list-style-type: none;"><li>indented</li></ul>');
      assert.deepEqual(lines.map((l) => l.text), ['indented']);
    });

    it('keeps the spaces between formatted words', async function () {
      const lines = await renderLines(
          '<p>\n  <strong>bold</strong> <em>italic</em> l&#224; &#233;t&#233;\n</p>\n<p>next</p>');
      assert.deepEqual(lines.map((l) => l.text), ['bold italic l\xe0 \xe9t\xe9', 'next']);
    });

    it('ends underline, strikethrough and links with their element', async function () {
      // pdfkit strokes one line per underlined or struck run and adds one
      // annotation per linked run.
      const count = async (html: string, re: RegExp) =>
        ((await renderText(html)).match(re) || []).length;
      assert.equal(await count('<p><u>one</u> two <b>three</b></p>', /^S$/gm), 1);
      assert.equal(await count('<p><s>one</s> two <b>three</b></p>', /^S$/gm), 1);
      assert.equal(await count(
          '<p><a href="https://etherpad.org">site</a> two <b>three</b></p>', /\/URI \(/g), 1);
    });

    it('emits link annotations for <a href>', async function () {
      const raw = await renderText('<p><a href="https://etherpad.org">site</a></p>');
      const visible = decodeVisibleText(raw);
      assert.ok(visible.includes('site'), `expected "site" in: ${visible}`);
      // URL is stored in a /URI dict as a plain (parenthesized) string.
      // Match the full /URI (...) form so we're verifying the PDF link
      // annotation structure, not just any occurrence of the host string.
      assert.match(raw, /\/URI\s*\(https:\/\/etherpad\.org\)/,
          'expected link target URL in PDF /URI dict');
    });

    it('embeds data: URI images without throwing', async function () {
      const tinyPng =
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=';
      const buf = await htmlToPdfBuffer(`<img src="data:image/png;base64,${tinyPng}">`);
      assert.ok(buf.length > 200);
    });

    it('ignores unknown tags rather than crashing', async function () {
      const buf = await htmlToPdfBuffer(
          '<custom-tag><p>still works</p></custom-tag>');
      assert.strictEqual(buf.slice(0, 5).toString('ascii'), '%PDF-');
    });

    it('does not render head/style/script content', async function () {
      const raw = await renderText(`
        <html><head>
          <title>SECRET_TITLE</title>
          <style>.x { display: SECRET_CSS; }</style>
          <script>var SECRET_JS = 1;</script>
        </head><body>
          <p>visible body</p>
        </body></html>
      `);
      const visible = decodeVisibleText(raw);
      assert.doesNotMatch(visible, /SECRET_TITLE/);
      assert.doesNotMatch(visible, /SECRET_CSS/);
      assert.doesNotMatch(visible, /SECRET_JS/);
      assert.match(visible, /visible body/);
    });

    it('honors text-align style on block elements', async function () {
      // pdfkit emits text-positioning matrices for aligned text. We assert
      // the alignment option produced different output than left-aligned
      // by checking the x coordinate of the BT block.
      const leftRaw = await renderText('<p>aligned text</p>');
      const rightRaw = await renderText('<p style="text-align:right">aligned text</p>');
      const leftX = (leftRaw.match(/1 0 0 1 (\d+(?:\.\d+)?)/) || [])[1];
      const rightX = (rightRaw.match(/1 0 0 1 (\d+(?:\.\d+)?)/) || [])[1];
      assert.ok(leftX, 'expected left x');
      assert.ok(rightX, 'expected right x');
      assert.notStrictEqual(leftX, rightX,
          `right-aligned text should sit at a different x than left-aligned (left=${leftX} right=${rightX})`);
    });

    it('uses Courier font inside <code>', async function () {
      const raw = await renderText('<p>before <code>x = 1</code> after</p>');
      // pdfkit references the font in the resource dictionary; Courier
      // isn't in the default resources so its first use creates a new
      // /Font subtype entry. Look for "Courier" anywhere in the PDF.
      assert.match(raw, /Courier/);
    });

    it('uses Courier font inside <pre>', async function () {
      const raw = await renderText('<pre>preformatted text</pre>');
      assert.match(raw, /Courier/);
    });

    it('honors text-align on <code> (ep_headings2 code lines)', async function () {
      const leftRaw = await renderText('<code>x = 1</code>');
      const rightRaw = await renderText("<code style='text-align:right'>x = 1</code>");
      const leftX = (leftRaw.match(/1 0 0 1 (\d+(?:\.\d+)?)/) || [])[1];
      const rightX = (rightRaw.match(/1 0 0 1 (\d+(?:\.\d+)?)/) || [])[1];
      assert.ok(leftX, 'expected left x');
      assert.ok(rightX, 'expected right x');
      assert.notStrictEqual(leftX, rightX,
          `right-aligned <code> should sit at a different x than left-aligned (left=${leftX} right=${rightX})`);
    });

    it('honors text-align on <pre>', async function () {
      const leftRaw = await renderText('<pre>x = 1</pre>');
      const rightRaw = await renderText("<pre style='text-align:right'>x = 1</pre>");
      const leftX = (leftRaw.match(/1 0 0 1 (\d+(?:\.\d+)?)/) || [])[1];
      const rightX = (rightRaw.match(/1 0 0 1 (\d+(?:\.\d+)?)/) || [])[1];
      assert.notStrictEqual(leftX, rightX,
          `right-aligned <pre> should sit at a different x than left-aligned (left=${leftX} right=${rightX})`);
    });

    // ---------------------------------------------------------------------
    // Issue #8245: the native PDF path ignored font-family entirely, so any
    // font a plugin applied (ep_font_family emits
    // `<span style="font-family:...">` from getLineHTMLForExport) was lost.
    // ---------------------------------------------------------------------
    describe('font-family (#8245)', function () {
      // Every font a PDF draws with is listed as a /BaseFont in a font
      // dictionary. Reading those names tells us which face pdfkit actually
      // selected without having to compare rendered pixels. Subset-embedded
      // fonts carry a six-letter tag prefix (`ABCDEF+Name`), which is
      // stripped so assertions can name the font.
      const baseFonts = async (html: string): Promise<string[]> => {
        const raw = await renderText(html);
        const names = new Set<string>();
        const re = /\/BaseFont\s*\/([A-Za-z0-9+#,._-]+)/g;
        let m: RegExpExecArray | null;
        while ((m = re.exec(raw)) !== null) {
          names.add(m[1].replace(/^[A-Z]{6}\+/, ''));
        }
        return [...names];
      };

      it('maps serif, sans-serif and monospace onto distinct built-ins',
          async function () {
            const sans = await baseFonts(
                "<p><span style='font-family:arial'>text</span></p>");
            const serif = await baseFonts(
                "<p><span style='font-family:times-new-roman'>text</span></p>");
            const mono = await baseFonts(
                "<p><span style='font-family:monospace'>text</span></p>");
            assert.deepStrictEqual(sans, ['Helvetica']);
            assert.deepStrictEqual(serif, ['Times-Roman']);
            assert.deepStrictEqual(mono, ['Courier']);
          });

      it('maps families with no built-in equivalent by category',
          async function () {
            // ep_font_family ships Garamond/Palatino/Bookman (serif) and
            // Calibri/Avant Garde (sans). None of them is a PDF standard
            // font, so they render as the nearest built-in category.
            for (const family of ['garamond', 'palatino', 'bookman']) {
              assert.deepStrictEqual(
                  await baseFonts(`<p><span style='font-family:${family}'>t</span></p>`),
                  ['Times-Roman'], `${family} should render as a serif face`);
            }
            for (const family of ['calibri', 'avant-garde']) {
              assert.deepStrictEqual(
                  await baseFonts(`<p><span style='font-family:${family}'>t</span></p>`),
                  ['Helvetica'], `${family} should render as a sans face`);
            }
          });

      it('honors bold/italic variants of a mapped family', async function () {
            assert.deepStrictEqual(
                await baseFonts("<p><b><span style='font-family:georgia'>t</span></b></p>"),
                ['Times-Bold']);
            assert.deepStrictEqual(
                await baseFonts("<p><i><span style='font-family:georgia'>t</span></i></p>"),
                ['Times-Italic']);
            assert.deepStrictEqual(
                await baseFonts(
                    "<p><b><i><span style='font-family:georgia'>t</span></i></b></p>"),
                ['Times-BoldItalic']);
            assert.deepStrictEqual(
                await baseFonts(
                    "<p><b><span style='font-family:courier-new'>t</span></b></p>"),
                ['Courier-Bold']);
          });

      it('walks the font-family list and takes the first known family',
          async function () {
            assert.deepStrictEqual(
                await baseFonts(
                    '<p><span style="font-family:\'Nonexistent Face\', Georgia, serif">' +
                    't</span></p>'),
                ['Times-Roman']);
          });

      it('applies CSS declaration order and !important', async function () {
            // A style attribute can repeat the declaration; the last one wins
            // unless an earlier one is flagged !important.
            assert.deepStrictEqual(
                await baseFonts(
                    "<p><span style='font-family:monospace;font-family:georgia'>" +
                    't</span></p>'),
                ['Times-Roman'], 'the last declaration should win');
            assert.deepStrictEqual(
                await baseFonts(
                    "<p><span style='font-family:monospace !important;" +
                    "font-family:georgia'>t</span></p>"),
                ['Courier'], '!important should beat a later declaration');
            // The flag itself must not end up in the lookup key.
            assert.deepStrictEqual(
                await baseFonts(
                    "<p><span style='font-family: georgia !important'>t</span></p>"),
                ['Times-Roman']);
            assert.deepStrictEqual(
                await baseFonts(
                    "<p><span style='text-align:right;font-family:monospace'>" +
                    't</span></p>'),
                ['Courier'], 'a preceding declaration must not hide it');
          });

      it('keeps code/pre monospace when an explicit family is unknown',
          async function () {
            // An unresolvable family leaves the element on whatever font it
            // would otherwise use — Courier for code-like tags, the enclosing
            // font elsewhere.
            assert.deepStrictEqual(
                await baseFonts(
                    "<p><code style='font-family:Totally Made Up'>x</code></p>"),
                ['Courier']);
            assert.deepStrictEqual(
                await baseFonts(
                    "<p><span style='font-family:georgia'>" +
                    "<span style='font-family:Totally Made Up'>t</span></span></p>"),
                ['Times-Roman']);
          });

      it('reads font-family from a data attribute too', async function () {
            // Plugins using exportHtmlAdditionalTagsWithData produce
            // `<span data-...="value">` rather than an inline style.
            assert.deepStrictEqual(
                await baseFonts('<p><span data-font-family="monospace">t</span></p>'),
                ['Courier']);
          });

      it('falls back without throwing for an unknown family', async function () {
            const buf = await htmlToPdfBuffer(
                "<p><span style='font-family:Totally Made Up Face'>t</span></p>");
            assert.strictEqual(buf.slice(0, 5).toString('ascii'), '%PDF-');
            assert.deepStrictEqual(
                await baseFonts(
                    "<p><span style='font-family:Totally Made Up Face'>t</span></p>"),
                ['Helvetica'], 'unknown families should inherit the enclosing font');
          });

      it('is not fooled by Object.prototype property names', async function () {
            // Family names come from pad content, so a lookup that used a
            // plain `in`/property read would report a hit for names like
            // "constructor" or "toString".
            for (const family of ['constructor', 'toString', '__proto__',
              'hasOwnProperty']) {
              assert.deepStrictEqual(
                  await baseFonts(`<p><span style='font-family:${family}'>t</span></p>`),
                  ['Helvetica'], `"${family}" must not resolve to a font`);
            }
          });

      it('leaves an unstyled document on the default font', async function () {
            assert.deepStrictEqual(
                await baseFonts('<h1>Title</h1><p>Body <b>bold</b> <i>it</i></p>'),
                ['Helvetica', 'Helvetica-Bold', 'Helvetica-Oblique']);
            // Tag-driven monospace still works exactly as before.
            assert.deepStrictEqual(
                await baseFonts('<p>a <code>x = 1</code></p>'),
                ['Helvetica', 'Courier']);
          });

      it('does not let a font-family style leak into the rendered text',
          async function () {
            const raw = await renderText(
                "<p><span style='font-family:garamond'>visible</span></p>");
            const visible = decodeVisibleText(raw);
            assert.match(visible, /visible/);
            assert.doesNotMatch(visible, /garamond/i);
            assert.doesNotMatch(visible, /font-family/i);
          });

      describe('exportPdfFonts setting', function () {
        const {exportedForTesting} =
            require('../../../node/utils/ExportPdfNative');
        let fontsBackup: any;

        beforeEach(function () {
          fontsBackup = settings.exportPdfFonts;
          exportedForTesting.clearFontCache();
        });

        afterEach(function () {
          settings.exportPdfFonts = fontsBackup;
          exportedForTesting.clearFontCache();
        });

        it('embeds an operator-registered font file', async function () {
          // Reuses a font already shipped for the skins rather than adding
          // one; any readable TTF would do.
          settings.exportPdfFonts = {
            Quicksand: {
              regular: 'src/static/font/Quicksand-Regular.ttf',
              bold: 'src/static/font/Quicksand-Bold.ttf',
            },
          };
          assert.deepStrictEqual(
              await baseFonts("<p><span style='font-family:Quicksand'>t</span></p>"),
              ['Quicksand-Regular']);
          assert.deepStrictEqual(
              await baseFonts(
                  "<p><b><span style='font-family:quicksand'>t</span></b></p>"),
              ['Quicksand-Bold']);
          // No italic file configured: degrade to the regular face rather
          // than dropping the font.
          assert.deepStrictEqual(
              await baseFonts(
                  "<p><i><span style='font-family:QUICKSAND'>t</span></i></p>"),
              ['Quicksand-Regular']);
        });

        it('accepts a bare path as the regular face', async function () {
          settings.exportPdfFonts = {
            'My Face': 'src/static/font/Quicksand-Regular.ttf',
          };
          assert.deepStrictEqual(
              await baseFonts("<p><span style='font-family:my-face'>t</span></p>"),
              ['Quicksand-Regular']);
        });

        it('falls back to the configured built-in when the file is missing',
            async function () {
              settings.exportPdfFonts = {
                Ghost: {regular: '/nonexistent/ghost.ttf', fallback: 'courier'},
              };
              const buf = await htmlToPdfBuffer(
                  "<p><span style='font-family:Ghost'>t</span></p>");
              assert.strictEqual(buf.slice(0, 5).toString('ascii'), '%PDF-');
              assert.deepStrictEqual(
                  await baseFonts("<p><span style='font-family:Ghost'>t</span></p>"),
                  ['Courier']);
            });

        it('falls back when the file is not a font', async function () {
          settings.exportPdfFonts = {Bogus: {regular: 'package.json'}};
          assert.deepStrictEqual(
              await baseFonts("<p><span style='font-family:Bogus'>t</span></p>"),
              ['Helvetica']);
        });

        it('picks up a font file that appears or changes on disk',
            async function () {
              // The font cache keys on mtime+size, so an operator can correct
              // a wrong path or swap a face in place and the next export uses
              // it — no restart, and no cached failure to clear.
              const os = require('os');
              const fs = require('fs');
              const path = require('path');
              const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ep8245-'));
              const target = path.join(dir, 'face.ttf');
              const fontDir = path.join(__dirname, '../../../static/font');
              try {
                settings.exportPdfFonts = {'Swappable': target};
                // Nothing there yet: falls back rather than failing.
                assert.deepStrictEqual(
                    await baseFonts("<p><span style='font-family:Swappable'>t</span></p>"),
                    ['Helvetica'], 'a missing file should fall back');

                fs.copyFileSync(path.join(fontDir, 'Quicksand-Regular.ttf'), target);
                assert.deepStrictEqual(
                    await baseFonts("<p><span style='font-family:Swappable'>t</span></p>"),
                    ['Quicksand-Regular'],
                    'a file appearing at the configured path should be picked up');

                fs.copyFileSync(path.join(fontDir, 'RobotoMono-Regular.ttf'), target);
                // Guarantee a different mtime even on a coarse-grained clock.
                const later = new Date(Date.now() + 2000);
                fs.utimesSync(target, later, later);
                assert.deepStrictEqual(
                    await baseFonts("<p><span style='font-family:Swappable'>t</span></p>"),
                    ['RobotoMono-Regular'],
                    'a replaced file should not serve the previous bytes');
              } finally {
                fs.rmSync(dir, {recursive: true, force: true, maxRetries: 10, retryDelay: 100});
              }
            });

        it('overrides the built-in mapping for a known family',
            async function () {
              settings.exportPdfFonts = {
                Arial: 'src/static/font/Quicksand-Regular.ttf',
              };
              assert.deepStrictEqual(
                  await baseFonts("<p><span style='font-family:arial'>t</span></p>"),
                  ['Quicksand-Regular']);
            });
      });
    });
  });
});
