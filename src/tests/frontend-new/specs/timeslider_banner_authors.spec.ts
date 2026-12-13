import {expect, Page, test} from "@playwright/test";
import {
  clearPadContent,
  goToNewPad,
  setUserName,
  toggleUserList,
  writeToPad,
} from "../helper/padHelper";

// The classic timeslider page showed an "Authors: ..." line right under the
// slider. Since in-pad history mode (#7659/#7710) the inner slider bar is
// collapsed and the only mirror lives in the closed users popup, so the
// authors of the viewed revision became invisible (ether/etherpad#8593).
// The history banner must surface them again — including when the inner
// timeslider updates without a slider callback (a collaborator editing
// while the history slider is parked).
test.describe('history banner authors', function () {
  test.describe.configure({mode: 'serial'});
  test.use({locale: 'en-US'});

  test.beforeEach(async ({context}) => {
    await context.clearCookies();
  });

  const enterHistoryMode = async (page: Page) => {
    await page.click('.buttonicon-history');
    await page.waitForSelector('#history-controls:not([hidden])', {state: 'visible'});
    await page.waitForSelector('#history-frame');
  };

  const goToRevision = async (page: Page, rev: number) => {
    await page.locator('#history-slider-input').evaluate((el, value) => {
      (el as HTMLInputElement).value = String(value);
      el.dispatchEvent(new Event('input', {bubbles: true}));
    }, rev);
    await expect(page.locator('#history-banner-rev')).toHaveText(`Version ${rev}`, {timeout: 15000});
  };

  const sliderMax = async (page: Page) => await page.locator('#history-slider-input').evaluate(
      (el) => Number((el as HTMLInputElement).max));

  test('banner shows the authors of the viewed revision', async function ({page}) {
    await goToNewPad(page);
    await clearPadContent(page);

    await toggleUserList(page);
    await setUserName(page, 'Alice');
    await toggleUserList(page);
    await writeToPad(page, 'Hello from Alice');

    await enterHistoryMode(page);
    // max >= 2 proves the write landed (rev 1 = cleared default, rev 2 = Alice's text).
    await expect.poll(async () => await sliderMax(page), {timeout: 15000}).toBeGreaterThanOrEqual(2);
    const maxRev = await sliderMax(page);

    await goToRevision(page, maxRev);
    await expect(page.locator('#history-banner-authors')).toContainText('Alice');

    // Leaving history mode must clear the banner authors.
    await page.click('#history-banner-return');
    await expect(page.locator('#history-banner-authors')).toHaveText('');
  });

  test('banner follows async updates to the embedded slider authors list', async function ({page}) {
    await goToNewPad(page);
    await clearPadContent(page);

    await toggleUserList(page);
    await setUserName(page, 'Alice');
    await toggleUserList(page);
    await writeToPad(page, 'Hello from Alice');

    await enterHistoryMode(page);
    await expect.poll(async () => await sliderMax(page), {timeout: 15000}).toBeGreaterThanOrEqual(2);
    await expect(page.locator('#history-banner-authors')).toContainText('Alice');

    // The embedded timeslider's authors DOM also changes outside slider
    // callbacks (html10n translating the label, broadcast.ts setAuthors on
    // live NEW_AUTHORDATA-style refreshes). The outer banner must follow —
    // it may not wait for the next scrub.
    const frame = page.frames().find((f) => f.url().includes('/timeslider'))!;
    await frame.evaluate(() => {
      const list = document.getElementById('authorsList')!;
      const span = document.createElement('span');
      span.className = 'author';
      span.textContent = 'Bob';
      list.appendChild(span);
    });
    await expect(page.locator('#history-banner-authors')).toContainText('Bob', {timeout: 10000});
  });

  test('banner stays readable at mobile width', async function ({page}) {
    await page.setViewportSize({width: 390, height: 667});
    await goToNewPad(page);

    await page.click('.buttonicon-history');
    await page.waitForSelector('#history-controls:not([hidden])', {state: 'visible'});
    await page.waitForSelector('#history-frame');

    // The banner must not push the page into horizontal scroll.
    const overflow = await page.evaluate(
        () => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    expect(overflow).toBeLessThanOrEqual(0);
    // The authors segment must keep a readable width instead of being
    // squeezed to a sliver between the date and the return button.
    const authorsWidth = await page.locator('#history-banner-authors').evaluate(
        (el) => el.getBoundingClientRect().width);
    expect(authorsWidth).toBeGreaterThanOrEqual(150);
  });
});
