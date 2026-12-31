import {expect, test, Page} from '@playwright/test';
import {goToNewPad, goToPad} from '../helper/padHelper';
import {showSettings} from '../helper/settingsHelper';

// Dark mode as a pad-wide setting. The pad value is the default for viewers
// who have not picked a theme themselves; their own toggle wins unless the
// creator enforces the pad settings.
test.use({colorScheme: 'light'});

const isDark = (page: Page) => page.locator('html');
const innerHtml = (page: Page) => page.frameLocator('iframe[name="ace_outer"]')
    .frameLocator('iframe[name="ace_inner"]').locator('html');

test.describe('pad-wide dark mode', () => {
  test('pad-wide dark is the default for a new viewer, whose own toggle wins',
      async ({page, browser}) => {
        const padId = await goToNewPad(page);
        await showSettings(page);
        await expect(page.locator('#padsettings-options-darkmode')).not.toBeChecked();
        await page.locator('label[for="padsettings-options-darkmode"]').click();
        await expect(page.locator('#padsettings-options-darkmode')).toBeChecked();
        // The creator's own view follows the value they set.
        await expect(isDark(page)).toHaveClass(/super-dark-editor/);
        await expect(page.locator('#options-darkmode')).toBeChecked();

        // A second user with a fresh browser (no localStorage, light OS).
        const context2 = await browser.newContext({colorScheme: 'light'});
        const page2 = await context2.newPage();
        await goToPad(page2, padId);
        await expect(isDark(page2)).toHaveClass(/super-dark-editor/);
        await expect(innerHtml(page2)).toHaveClass(/super-dark-editor/);
        await showSettings(page2);
        await expect(page2.locator('#pad-settings-section')).toBeHidden();
        await expect(page2.locator('#options-darkmode')).toBeChecked();
        await expect(page2.locator('#options-darkmode')).toBeEnabled();

        // Not enforced: the viewer's own toggle wins, also after a reload.
        await page2.locator('label[for="options-darkmode"]').click();
        await expect(isDark(page2)).not.toHaveClass(/super-dark-editor/);
        await goToPad(page2, padId);
        await expect(isDark(page2)).not.toHaveClass(/super-dark-editor/);
        await expect(innerHtml(page2)).not.toHaveClass(/super-dark-editor/);
        await context2.close();
      });

  test('with enforce on, the viewer toggle is disabled and pad dark applies',
      async ({page, browser}) => {
        const padId = await goToNewPad(page);

        // The viewer has chosen light for themselves before the pad goes dark.
        const context2 = await browser.newContext({colorScheme: 'light'});
        const page2 = await context2.newPage();
        await goToPad(page2, padId);
        await showSettings(page2);
        await page2.locator('label[for="options-darkmode"]').click();
        await page2.locator('label[for="options-darkmode"]').click();
        await expect(page2.locator('#options-darkmode')).not.toBeChecked();
        expect(await page2.evaluate(() => localStorage.getItem('ep_darkMode'))).toBe('false');

        await showSettings(page);
        await page.locator('label[for="padsettings-options-darkmode"]').click();
        await expect(page.locator('#padsettings-options-darkmode')).toBeChecked();
        // Not enforced yet: the viewer's own light choice still wins.
        await expect(isDark(page2)).not.toHaveClass(/super-dark-editor/);

        await page.locator('label[for="padsettings-enforcecheck"]').click();
        await expect(page.locator('#padsettings-enforcecheck')).toBeChecked();

        // Live: the enforced pad value overrides the viewer's own choice.
        await expect(isDark(page2)).toHaveClass(/super-dark-editor/);
        await expect(page2.locator('#options-darkmode')).toBeDisabled();
        await expect(page2.locator('#options-darkmode')).toBeChecked();
        await expect(page2.locator('#enforce-settings-notice')).toBeVisible();

        // And after a reload.
        await goToPad(page2, padId);
        await expect(isDark(page2)).toHaveClass(/super-dark-editor/);
        await expect(innerHtml(page2)).toHaveClass(/super-dark-editor/);
        await showSettings(page2);
        await expect(page2.locator('#options-darkmode')).toBeDisabled();
        await expect(page2.locator('#options-darkmode')).toBeChecked();
        await context2.close();
      });

  test('a pad without the setting keeps the viewer theme as before', async ({page, browser}) => {
    const padId = await goToNewPad(page);
    const context2 = await browser.newContext({colorScheme: 'dark'});
    const page2 = await context2.newPage();
    await goToPad(page2, padId);
    // Dark OS, no pad-wide value: the OS preference still decides.
    await expect(isDark(page2)).toHaveClass(/super-dark-editor/);
    await showSettings(page);
    await expect(page.locator('#padsettings-options-darkmode')).not.toBeChecked();
    await expect(isDark(page)).not.toHaveClass(/super-dark-editor/);
    await context2.close();
  });

  test('unticking pad-wide dark mode gives the theme back to each viewer',
      async ({page, browser}) => {
        const padId = await goToNewPad(page);
        await showSettings(page);
        await page.locator('label[for="padsettings-options-darkmode"]').click();
        await page.locator('label[for="padsettings-enforcecheck"]').click();
        await expect(page.locator('#padsettings-enforcecheck')).toBeChecked();
        await expect(isDark(page)).toHaveClass(/super-dark-editor/);

        await page.locator('label[for="padsettings-options-darkmode"]').click();
        await expect(page.locator('#padsettings-options-darkmode')).not.toBeChecked();
        // The creator (light OS) is back to light, and no theme was pinned
        // for them on other pads.
        await expect(isDark(page)).not.toHaveClass(/super-dark-editor/);
        expect(await page.evaluate(() => localStorage.getItem('ep_darkMode'))).toBeNull();

        // Unticked is not "force light": even with enforce still on, a
        // dark-OS viewer gets dark and a light-OS viewer gets light.
        const darkCtx = await browser.newContext({colorScheme: 'dark'});
        const darkPage = await darkCtx.newPage();
        await goToPad(darkPage, padId);
        await expect(isDark(darkPage)).toHaveClass(/super-dark-editor/);
        await darkCtx.close();

        const lightCtx = await browser.newContext({colorScheme: 'light'});
        const lightPage = await lightCtx.newPage();
        await goToPad(lightPage, padId);
        await expect(isDark(lightPage)).not.toHaveClass(/super-dark-editor/);
        await lightCtx.close();
      });
});
