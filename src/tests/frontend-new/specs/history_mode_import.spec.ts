import {expect, Page, test} from '@playwright/test';
import {clearPadContent, goToNewPad, writeToPad} from '../helper/padHelper';

// In history mode the pad shows an old revision, but an import would still
// replace the live pad's content. The Import column of the Import/Export
// dialog must be hidden while viewing history and come back on return to
// live. Export stays: its links point at the viewed revision.

const openImportExport = async (page: Page) => {
  await page.locator('button[data-l10n-id="pad.toolbar.import_export.title"]').click();
  await expect(page.locator('#import_export')).toBeVisible();
};

test.describe('history mode import', () => {
  test.beforeEach(async ({page}) => {
    await goToNewPad(page);
    await clearPadContent(page);
    await writeToPad(page, 'hello');
    await page.waitForTimeout(400);
  });

  test('import is hidden in history mode and restored on return', async ({page}) => {
    await openImportExport(page);
    await expect(page.locator('#importform')).toBeVisible();
    await page.locator('button[data-l10n-id="pad.toolbar.import_export.title"]').click();
    await expect(page.locator('#import_export')).toBeHidden();

    await page.locator('.buttonicon-history').click();
    await expect(page.locator('body.history-mode')).toBeVisible();
    await openImportExport(page);
    await expect(page.locator('#importform')).toBeHidden();
    await expect(page.locator('#importfileinput')).toBeHidden();
    await expect(page.locator('#exportColumn')).toBeVisible();
    await expect(page.locator('#exporthtmla')).toBeVisible();
    await page.locator('button[data-l10n-id="pad.toolbar.import_export.title"]').click();
    await expect(page.locator('#import_export')).toBeHidden();

    await page.locator('#history-banner-return').click();
    await expect(page.locator('body.history-mode')).toHaveCount(0);
    await openImportExport(page);
    await expect(page.locator('#importform')).toBeVisible();
    await expect(page.locator('#importfileinput')).toBeVisible();
  });
});
