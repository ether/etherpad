import {expect, test} from "@playwright/test";
import {goToNewPad} from "../helper/padHelper";
import {showSettings} from "../helper/settingsHelper";

test.beforeEach(async ({ page, browser })=>{
  const context = await browser.newContext()
  await context.clearCookies()
  await goToNewPad(page);
})

// niceSelect.js wraps each <select> with an immediately-following
// <div class="nice-select"> sibling. Targeting via `#languagemenu +
// .nice-select` is robust to plugins (ep_headings2, ep_font_size, etc.)
// that add their own .nice-select dropdowns earlier in the page —
// otherwise `.nice-select.nth(1)` drifts off the language menu.
const langDropdown = (page: any) => page.locator('#languagemenu + .nice-select')

test.describe('Language select and change', function () {

  // Destroy language cookies
  test('makes text german', async function ({page}) {
    // click on the settings button to make settings visible
    await showSettings(page)

    // click the language button
    const languageDropDown = langDropdown(page)

    await languageDropDown.click()
    await page.locator('.nice-select.open').locator('[data-value=de]').click()
    await expect(languageDropDown.locator('.current')).toHaveText('Deutsch')

    // select german
    await page.locator('.buttonicon-bold').evaluate((el) => el.parentElement!.title === 'Fett (Strg-B)');
  });

  test('keeps a distinct settings heading and accessible name across language changes', async ({page}) => {
    await showSettings(page)
    const heading = page.locator('#settings-title')
    const gear = page.locator('button[data-l10n-id="pad.toolbar.settings.title"]')
    for (const [code, title, tooltip] of [
      ['ps', 'اوڼنې', 'تنځیمات'],
      ['es', 'Configuración', 'Configuración'],
    ]) {
      await langDropdown(page).click()
      await langDropdown(page).locator(`[data-value="${code}"]`).click()
      await expect(heading).toHaveText(title)
      await expect(heading).not.toHaveAttribute('title')
      await expect(heading).toHaveAttribute('aria-label', title)
      await expect(page.getByRole('dialog', {name: title})).toBeVisible()
      await expect(gear).toHaveAttribute('title', tooltip)
    }
  })

  test('makes text English', async function ({page}) {

    await showSettings(page)

    // click the language button
    await langDropdown(page).locator('.current').click()
    await page.locator('.nice-select.open').locator('[data-value=de]').click()

    // select german
    await page.locator('.buttonicon-bold').evaluate((el) => el.parentElement!.title === 'Fett (Strg-B)');


    // change to english
    await langDropdown(page).locator('.current').click()
    await page.locator('.nice-select.open').locator('[data-value=en]').click()

    // check if the language is now English
    await page.locator('.buttonicon-bold').evaluate((el) => el.parentElement!.title !== 'Fett (Strg-B)');
  });

  test('loads Saraiki and applies its writing direction', async ({page}) => {
    await showSettings(page)
    const dropdown = langDropdown(page)
    await dropdown.click()
    await page.locator('.nice-select.open [data-value="skr-arab"]').click()
    await expect(dropdown.locator('.current')).toHaveText('سرائیکی')
    await expect(page.locator('html')).toHaveAttribute('dir', 'rtl')
    await expect(page.locator('.buttonicon-bold').locator('..'))
        .toHaveAttribute('title', 'بولڈ(Ctrl+B)')
  })

  test('changes direction when picking an rtl lang', async function ({page}) {

    await showSettings(page)

    // click the language button
    await langDropdown(page).locator('.current').click()
    await page.locator('.nice-select.open').locator('[data-value=de]').click()

    // select german
    await page.locator('.buttonicon-bold').evaluate((el) => el.parentElement!.title === 'Fett (Strg-B)');

    // click the language button
    await langDropdown(page).locator('.current').click()
    // select arabic
    // $languageoption.attr('selected','selected'); // Breaks the test..
    await page.locator('.nice-select.open').locator('[data-value=ar]').click()

    await page.waitForSelector('html[dir="rtl"]')
  });

  test('keeps the desktop settings panel on the same side as the gear', async ({page}) => {
    await page.setViewportSize({width: 1440, height: 900})
    await showSettings(page)
    const gear = page.locator('button[data-l10n-id="pad.toolbar.settings.title"]')
    const panel = page.locator('#settings')
    for (const [lang, name, dir] of [['ar', 'العربية', 'rtl'], ['en', 'English', 'ltr']]) {
      await langDropdown(page).click()
      await page.locator(`.nice-select.open [data-value="${lang}"]`).click()
      await expect(langDropdown(page).locator('.current')).toHaveText(name)
      await expect(page.locator('html')).toHaveAttribute('dir', dir)
      await expect.poll(async () => {
        const button = await gear.boundingBox()
        const popup = await panel.boundingBox()
        if (!button || !popup) return false
        const center = button.x + button.width / 2
        return popup.x <= center && center <= popup.x + popup.width
      }).toBe(true)
    }
  })

  test('changes direction when picking an ltr lang', async function ({page}) {
    await showSettings(page)

    // change to english
    const languageDropDown = langDropdown(page)
    await languageDropDown.locator('.current').click()
    await page.locator('.nice-select.open').locator('[data-value=en]').click()

    await expect(languageDropDown.locator('.current')).toHaveText('English')

    // check if the language is now English
    await page.locator('.buttonicon-bold').evaluate((el) => el.parentElement!.title !== 'Fett (Strg-B)');


    await page.waitForSelector('html[dir="ltr"]')

  });

  // Regression test for #7925: when the UI language is auto-detected from the
  // browser (no language cookie, no pad-wide lang set), the language dropdown
  // must reflect the detected language instead of defaulting to English.
  test('dropdown reflects the browser-detected language', async function ({browser}) {
    const context = await browser.newContext({locale: 'de-DE'})
    await context.clearCookies()
    const page = await context.newPage()
    try {
      await goToNewPad(page)

      // The toolbar should have rendered in German (detection works) — the
      // bold button's parent <li> carries the localized German tooltip.
      await expect(page.locator('.buttonicon-bold').locator('..'))
          .toHaveAttribute('title', 'Fett (Strg-B)')

      // ... and the language dropdown must show the detected language, not
      // English, even though it was never explicitly selected.
      await showSettings(page)
      await expect(langDropdown(page).locator('.current')).toHaveText('Deutsch')
    } finally {
      await context.close()
    }
  });

  for (const [lang, bold] of [['sr-ec', 'Подебљано (Ctrl+B)'], ['sr-el', 'Podebljano (Ctrl+B)']]) {
    test(`translates the toolbar to ${lang} and back to English`, async function ({page}) {
      const boldItem = page.locator('.buttonicon-bold').locator('..');
      const pick = async (code: string) => {
        await langDropdown(page).locator('.current').click();
        await page.locator('.nice-select.open').locator(`[data-value=${code}]`).click();
      };
      await showSettings(page);

      await pick(lang);
      await expect(boldItem).toHaveAttribute('title', bold);
      if (lang === 'sr-el') {
        await expect(page.locator('[data-l10n-id="pad.settings.about"]'))
            .not.toHaveText(/[\u0400-\u04FF]/);
      }

      // The choice comes from the language cookie after a reload.
      await page.reload();
      await expect(boldItem).toHaveAttribute('title', bold);

      await showSettings(page);
      await pick('en');
      await expect(boldItem).toHaveAttribute('title', 'Bold (Ctrl+B)');
    });
  }

  for (const [locale, bold, name] of [
    ['sr-Cyrl-RS', 'Подебљано (Ctrl+B)', 'српски (ћирилица)'],
    ['sr-Latn-RS', 'Podebljano (Ctrl+B)', 'srpski (latinica)'],
    ['zh-CN', '粗体（Ctrl-B）', '中文（简体）'],
    ['zh-TW', '粗體（Ctrl+B）', '中文（繁體）'],
  ]) {
    test(`detects the browser language ${locale}`, async function ({browser}) {
      const context = await browser.newContext({locale});
      const page = await context.newPage();
      try {
        await goToNewPad(page);
        await expect(page.locator('.buttonicon-bold').locator('..'))
            .toHaveAttribute('title', bold);
        await showSettings(page);
        await expect(langDropdown(page).locator('.current')).toContainText(name);
      } finally {
        await context.close();
      }
    });
  }
});
