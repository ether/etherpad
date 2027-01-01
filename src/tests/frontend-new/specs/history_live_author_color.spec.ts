import {Browser, expect, Page, test} from "@playwright/test";
import {
  goToNewPad,
  goToPad,
  setUserName,
  toggleUserList,
  writeToPad,
} from "../helper/padHelper";

// Author colours are global: an author has one current colour. When another
// author changes theirs while history mode is open, the history view must
// pick it up for the text highlight and the authors list, as a freshly
// opened history view would.
test.describe('history mode follows author colour changes', function () {
  test.use({locale: 'en-US'});

  const newColor = 'rgb(0, 170, 0)';

  const openSecondUser = async (browser: Browser, padId: string): Promise<Page> => {
    const context = await browser.newContext({locale: 'en-US'});
    const page = await context.newPage();
    await goToPad(page, padId);
    return page;
  };

  const changeColor = async (page: Page, rgb: string) => {
    await page.locator('.buttonicon-showusers').click();
    await page.locator('#myswatch').click();
    await page.evaluate((c) => {
      document.getElementById('mycolorpickerpreview')!.style.backgroundColor = c;
    }, rgb);
    await page.locator('#mycolorpickersave').click();
  };

  test('text highlight and users panel switch to the new colour',
      async function ({page, browser}) {
        const padId = await goToNewPad(page);

        const bob = await openSecondUser(browser, padId);
        try {
          await toggleUserList(bob);
          await setUserName(bob, 'Bob');
          await toggleUserList(bob);
          await writeToPad(bob, 'Line from Bob');

          // Window A opens history, following the newest revision.
          await page.click('.buttonicon-history');
          await page.waitForSelector('#history-controls:not([hidden])', {state: 'visible'});
          const frame = page.frameLocator('#history-frame');
          const bobText = frame.locator('#innerdocbody span', {hasText: 'Line from Bob'});
          await expect(bobText).toBeVisible({timeout: 15000});
          await expect(page.locator('#otheruserstable .history-authors-row'))
              .toContainText('Bob', {timeout: 15000});

          await changeColor(bob, newColor);

          await expect.poll(async () => await bobText.evaluate(
              (el) => getComputedStyle(el).backgroundColor), {timeout: 10000})
              .toBe(newColor);
          await expect.poll(async () => await page.locator(
              '#otheruserstable .history-authors-row span.author', {hasText: 'Bob'})
              .evaluate((el) => (el as HTMLElement).style.backgroundColor),
          {timeout: 10000}).toBe(newColor);
        } finally {
          await bob.context().close();
        }
      });
});
