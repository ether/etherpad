import {expect, Page, test} from '@playwright/test';
import {clearPadContent, goToNewPad, toggleUserList, writeToPad} from '../helper/padHelper';

// History mode mirrors the timeslider's chat header and authors list into the
// pad page. These cover three regressions seen in a click-through:
//   - the chat header showed the raw "{{time}}" placeholder after html10n
//     re-translated the page (no data-l10n-args on the element);
//   - the unnamed-author swatches in the users panel were empty because only
//     the text of the timeslider's #authorsList was copied;
//   - with only one user connected the users table stayed display:none, so
//     the authors row never showed.

const enterHistory = async (page: Page) => {
  await clearPadContent(page);
  await writeToPad(page, 'hello');
  await page.waitForTimeout(400);
  await page.locator('.buttonicon-history').click();
  await expect(page.locator('body.history-mode')).toBeVisible();
};

const expectChatHeaderTime = async (page: Page) => {
  const header = page.locator('#history-chat-header');
  await expect(header).toHaveText(/\d{2}:\d{2}/, {timeout: 10_000});
  // Make html10n re-translate the page, as a language load does.
  await page.evaluate(() => {
    const w = window as any;
    w.html10n.localize([w.html10n.getLanguage(), 'en']);
  });
  await page.waitForTimeout(500);
  await expect(header).toHaveText(/\d{2}:\d{2}/);
  await expect(header).not.toContainText('{{');
};

test.describe('history mode labels', () => {
  test('chat header keeps the time after re-translation (en)', async ({page}) => {
    await goToNewPad(page);
    await enterHistory(page);
    await expectChatHeaderTime(page);
  });

  test('chat header keeps the time with the language cookie set to el', async ({page, context}) => {
    await context.addCookies([{name: 'language', value: 'el', url: 'http://localhost:9001'}]);
    await goToNewPad(page);
    expect(await page.evaluate(() => (window as any).html10n.getLanguage())).toBe('el');
    await enterHistory(page);
    await expectChatHeaderTime(page);
  });

  test('authors row is visible with coloured swatches for one connected user', async ({page}) => {
    await goToNewPad(page);
    await enterHistory(page);
    await toggleUserList(page);

    const row = page.locator('#otheruserstable .history-authors-row');
    await expect(row).toBeVisible({timeout: 10_000});
    const swatches = row.locator('.author-anonymous');
    await expect(swatches).toHaveCount(1);
    await expect(swatches.first()).toBeVisible();
    const bg = await swatches.first().evaluate((el) => getComputedStyle(el).backgroundColor);
    expect(bg).not.toBe('rgba(0, 0, 0, 0)');
    expect(bg).not.toBe('transparent');
  });
});
