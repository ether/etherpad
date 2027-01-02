import {expect, Frame, Page, test} from "@playwright/test";
import {clearPadContent, goToNewPad, writeToPad} from "../helper/padHelper";

// Translations are plain text. A locale string that happens to contain markup
// must be shown as literal text, never turned into elements, in the history
// view labels and in the import dialog's "no converter" notice.
const MARKUP = '<b class="l10n-markup">x</b>';

// English strings are served inline in the /locales.json index.
const overrideEnglish = async (page: Page, overrides: Record<string, string>) => {
  await page.route(/\/locales\.json(\?.*)?$/, async (route) => {
    const response = await route.fetch();
    const body = await response.json();
    Object.assign(body.en, overrides);
    await route.fulfill({response, json: body});
  });
};

const historyFrame = async (page: Page): Promise<Frame> => {
  await page.click('.buttonicon-history');
  await page.waitForSelector('#history-controls:not([hidden])', {state: 'visible'});
  await page.waitForSelector('#history-frame');
  let frame: Frame | undefined;
  await expect.poll(() => {
    frame = page.frames().find((f) => /\/timeslider/.test(f.url()));
    return frame != null;
  }, {timeout: 15000}).toBe(true);
  await frame!.waitForSelector('#revision_label', {state: 'attached'});
  return frame!;
};

test.describe('translations are rendered as text', function () {
  // These tests rewrite /locales.json with page.route, which does not see
  // requests a service worker answers (a plugin such as ep_offline_edit
  // registers one), so keep service workers out of the way.
  test.use({locale: 'en-US', serviceWorkers: 'block'});

  test.beforeEach(async ({context}) => {
    await context.clearCookies();
  });

  test('history view labels show markup in a translation literally', async function ({page}) {
    await overrideEnglish(page, {
      'timeslider.version': `Version {{version}} ${MARKUP}`,
      'timeslider.saved': `Saved ${MARKUP} {{month}} {{day}}, {{year}}`,
      'timeslider.dateformat':
          `{{month}}/{{day}}/{{year}} ${MARKUP} {{hours}}:{{minutes}}:{{seconds}}`,
      'timeslider.unnamedauthors':
          `{{num}} ${MARKUP} {[plural(num) one: author, other: authors ]}`,
    });
    await goToNewPad(page);
    await clearPadContent(page);
    await writeToPad(page, 'Alpha ');
    await page.waitForTimeout(400);
    await writeToPad(page, 'Beta ');
    await page.waitForTimeout(800);

    const frame = await historyFrame(page);
    await expect(frame.locator('#revision_label')).toContainText(MARKUP, {timeout: 15000});
    await expect(frame.locator('#revision_date')).toContainText(MARKUP);
    await expect(frame.locator('#timer')).toContainText(MARKUP);
    await expect(frame.locator('#authorsList')).toContainText(MARKUP);
    await expect(page.locator('#history-banner-rev')).toContainText(MARKUP);

    // Scrubbing re-renders the version label; it must stay text too.
    await page.locator('#history-slider-input').evaluate((el) => {
      (el as HTMLInputElement).value = '1';
      el.dispatchEvent(new Event('input', {bubbles: true}));
    });
    await expect(frame.locator('#revision_label')).toHaveText(`Version 1 ${MARKUP}`);

    expect(await frame.locator('.l10n-markup').count()).toBe(0);
    expect(await page.locator('.l10n-markup').count()).toBe(0);
  });

  test('history view labels render normal translations unchanged', async function ({page}) {
    await goToNewPad(page);
    await clearPadContent(page);
    await writeToPad(page, 'Alpha ');
    await page.waitForTimeout(800);

    const frame = await historyFrame(page);
    await expect(frame.locator('#revision_label')).toHaveText(/^Version \d+$/, {timeout: 15000});
    await expect(frame.locator('#revision_date')).toHaveText(/^Saved [A-Z][a-z]+ \d+, \d{4}$/);
    await expect(frame.locator('#timer'))
        .toHaveText(/^\d{2}\/\d{2}\/\d{4} \d{2}:\d{2}:\d{2}$/);
    await expect(frame.locator('#authorsList')).toContainText(/1 unnamed author/);
  });

  test('no-converter notice keeps its documentation link', async function ({page}) {
    await goToNewPad(page);
    const notice = page.locator('#importmessagenoconverter');
    await expect(notice).toHaveText(
        'You can import plain text, HTML, Microsoft Word (.docx) and Etherpad files directly. ' +
        'To import other formats such as PDF, ODT, DOC or RTF, the server administrator needs ' +
        'to install LibreOffice — see the Etherpad documentation.');
    const links = notice.locator('a');
    await expect(links).toHaveCount(1);
    await expect(links).toHaveText('Etherpad documentation');
    await expect(links).toHaveAttribute('href', 'https://docs.etherpad.org/');
  });

  test('no-converter notice shows translated words only', async function ({page}) {
    await overrideEnglish(page, {
      'pad.importExport.noConverter.innerHTML':
          `Before ${MARKUP} <a href="https://example.invalid/" class="l10n-markup">docs</a> after`,
    });
    await goToNewPad(page);
    const notice = page.locator('#importmessagenoconverter');
    await expect(notice).toHaveText('Before x docs after');
    expect(await page.locator('.l10n-markup').count()).toBe(0);
    const links = notice.locator('a');
    await expect(links).toHaveCount(1);
    await expect(links).toHaveText('docs');
    await expect(links).toHaveAttribute('href', 'https://docs.etherpad.org/');
  });
});
