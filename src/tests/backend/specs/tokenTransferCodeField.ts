'use strict';

/**
 * Coverage for the read-only transfer code field in the welcome page dialog:
 * its markup, its localization ids and the presence of the strings it uses.
 */

const common = require('../common');
import {strict as assert} from 'assert';
import en from '../../../locales/en.json';

let agent: any;

describe(__filename, function () {
  before(async function () { agent = await common.init(); });

  const getWelcomePage = async (): Promise<string> => {
    const res = await agent.get('/').expect(200);
    return res.text;
  };

  describe('the copy section markup', function () {
    it('renders a read-only field labelled with index.code', async function () {
      const html = await getWelcomePage();
      assert.match(html, /<label for="transferCodeOutput" data-l10n-id="index\.code"><\/label>/);
      assert.match(
          html,
          /<input type="text" id="transferCodeOutput" readonly autocomplete="off" spellcheck="false"\/>/,
      );
    });

    it('keeps the field inside #copy-link-section, which starts hidden', async function () {
      const html = await getWelcomePage();
      const section = html.slice(
          html.indexOf('id="copy-link-section"'), html.indexOf('id="transfer-to-system-section"'));
      assert.ok(section.includes('transferCodeOutput'), 'field is not inside the copy section');
      assert.match(section, /display:\s*none/);
    });

    it('announces the manual-copy hint to screen readers', async function () {
      const html = await getWelcomePage();
      assert.match(
          html,
          /<div id="transfer-code-hint" data-l10n-id="index\.copyLinkManualHint" role="status" aria-live="polite"/,
      );
    });
  });

  describe('skin independent layout', function () {
    it('styles the field in the page template itself', async function () {
      const html = await getWelcomePage();
      const rule = html.match(/#transferCodeOutput\s*\{([^}]*)\}/);
      assert.ok(rule, 'the page template has no rule for #transferCodeOutput');
      const declarations = rule![1];
      // These keep the code readable without depending on the configured skin.
      for (const declaration of ['width: 100%', 'max-width: 100%', 'box-sizing: border-box',
        'position: static', 'height: auto', 'font-family: monospace', 'font-weight: 400',
        'font-size: clamp(', 'padding:']) {
        assert.ok(declarations.includes(declaration), `missing ${declaration}`);
      }
    });
  });

  describe('localization', function () {
    it('has an English string for every key the dialog uses', async function () {
      const keys = ['index.code', 'index.copyLink', 'index.copyLinkDescription',
        'index.copyLinkButton', 'index.copyLinkManualHint'];
      for (const key of keys) {
        assert.equal(typeof (en as Record<string, unknown>)[key], 'string', `missing ${key}`);
      }
    });
  });
});
