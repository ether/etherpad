import {expect, Page, test} from "@playwright/test";
import {goToNewPad, goToPad} from "../helper/padHelper";
import {showSettings} from "../helper/settingsHelper";

// The creator's Settings popup has two language menus: the user's own
// (#languagemenu) and the pad-wide default (#padsettings-languagemenu). The
// pad-wide menu must show the pad's default language, not the language the
// creator happens to be viewing the pad in.

const pickLanguage = async (page: Page, selectId: string, lang: string) => {
  await page.locator(`#${selectId} + .nice-select`).click();
  await page.locator('.nice-select.open').locator(`[data-value=${lang}]`).click();
};

const expectMenu = async (page: Page, selectId: string, lang: string, label: RegExp) => {
  await expect(page.locator(`#${selectId}`)).toHaveValue(lang);
  await expect(page.locator(`#${selectId} + .nice-select .current`)).toHaveText(label);
};

test.describe('pad-wide language menu', () => {
  test('keeps the pad-wide language when the creator has their own language', async ({page, browser}) => {
    const padId = await goToNewPad(page);
    await showSettings(page);

    // The creator picks their own language first.
    await pickLanguage(page, 'languagemenu', 'fr');
    await expect.poll(() => page.evaluate(() => (window as any).html10n.getLanguage())).toBe('fr');

    // Then sets a different pad-wide default for everyone else.
    await pickLanguage(page, 'padsettings-languagemenu', 'de');
    await expectMenu(page, 'padsettings-languagemenu', 'de', /^deutsch$/i);
    // The creator's own choice still wins for their own view.
    await expectMenu(page, 'languagemenu', 'fr', /^français$/i);
    await expect.poll(() => page.evaluate(() => (window as any).html10n.getLanguage())).toBe('fr');

    // Changing the user menu again does not move the pad-wide menu.
    await pickLanguage(page, 'languagemenu', 'es');
    await expect.poll(() => page.evaluate(() => (window as any).html10n.getLanguage())).toBe('es');
    await expectMenu(page, 'padsettings-languagemenu', 'de', /^deutsch$/i);

    // After a reload the pad-wide menu still shows the stored default.
    await goToPad(page, padId);
    await showSettings(page);
    await expectMenu(page, 'languagemenu', 'es', /^español$/i);
    await expectMenu(page, 'padsettings-languagemenu', 'de', /^deutsch$/i);

    // A second user without their own language gets the pad-wide default.
    const context2 = await browser.newContext();
    const page2 = await context2.newPage();
    await goToPad(page2, padId);
    await expect.poll(() => page2.evaluate(() => (window as any).html10n.getLanguage())).toBe('de');
    await showSettings(page2);
    await expectMenu(page2, 'languagemenu', 'de', /^deutsch$/i);
    await context2.close();
  });
});
