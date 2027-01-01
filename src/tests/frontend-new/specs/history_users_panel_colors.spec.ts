import {expect, Page, test} from "@playwright/test";
import {
  clearPadContent,
  goToNewPad,
  setUserName,
  toggleUserList,
  writeToPad,
} from "../helper/padHelper";

// In history mode the users panel (#otheruserstable) mirrors the embedded
// timeslider's #authorsList, including the inline colour of each author
// span. A revision can change an author's colour without changing any name,
// so the mirror must not skip the rebuild just because the text is the same.
test.describe('history users panel colours', function () {
  test.use({locale: 'en-US'});

  test.beforeEach(async ({context}) => {
    await context.clearCookies();
  });

  const outerAuthorColor = async (page: Page) => await page.locator(
      '#otheruserstable .history-authors-row span.author').first().evaluate(
      (el) => (el as HTMLElement).style.backgroundColor);

  test('users panel follows a colour change when the names stay the same',
      async function ({page}) {
        await goToNewPad(page);
        await clearPadContent(page);

        await toggleUserList(page);
        await setUserName(page, 'Alice');
        await toggleUserList(page);
        await writeToPad(page, 'Hello from Alice');

        await page.click('.buttonicon-history');
        await page.waitForSelector('#history-controls:not([hidden])', {state: 'visible'});
        await page.waitForSelector('#history-frame');
        await expect(page.locator('#otheruserstable .history-authors-row'))
            .toContainText('Alice', {timeout: 15000});

        // Rebuild the inner list the way broadcast_slider's setAuthors does
        // (empty + append), with the same name but a different colour.
        const frame = page.frames().find((f) => f.url().includes('/timeslider'))!;
        await frame.evaluate(() => {
          const list = document.getElementById('authorsList')!;
          const name = list.querySelector('span.author')!.textContent!;
          list.replaceChildren();
          const span = document.createElement('span');
          span.className = 'author';
          span.textContent = name;
          span.style.backgroundColor = 'rgb(1, 2, 3)';
          list.appendChild(span);
        });

        await expect.poll(async () => await outerAuthorColor(page), {timeout: 10000})
            .toBe('rgb(1, 2, 3)');
        await expect(page.locator('#otheruserstable .history-authors-row'))
            .toHaveText('Alice');
      });
});
