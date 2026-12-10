import {expect, test} from '@playwright/test';
import {getPadBody, goToNewPad, writeToPad} from '../helper/padHelper';

test('pending edit reaches the server while history is open', async ({page}) => {
  const padId = await goToNewPad(page);
  const exportUrl = `http://localhost:9001/p/${padId}/export/txt`;
  const body = await getPadBody(page);
  await body.click();
  await body.evaluate((el) => {
    el.addEventListener('input', () => {
      window.top!.document.querySelector<HTMLElement>('.buttonicon-history')!.click();
    }, {once: true});
  });
  await page.keyboard.insertText('edit before history');
  await expect(page.locator('#history-banner-return')).toBeVisible();
  await expect(page.locator('#history-banner-return')).toHaveText('Return to live');
  await expect.poll(async () => (await page.request.get(exportUrl)).text())
      .toContain('edit before history');
});

test('closing history immediately preserves the last edit', async ({page, request}) => {
  const padId = await goToNewPad(page);
  const exportUrl = `http://localhost:9001/p/${padId}/export/txt`;
  await writeToPad(page, 'first');
  await expect.poll(async () => (await request.get(exportUrl)).text()).toContain('first');
  // Make the existing throttle window long enough for the switch and tab close.
  await page.evaluate(() => { (window as any).pad.collabClient.commitDelay = 3000; });
  await page.keyboard.press('End');
  await page.keyboard.insertText(' second');
  await page.locator('.buttonicon-history').click();
  await expect(page.locator('#history-banner-return')).toBeVisible();
  await page.close();
  await expect.poll(async () => (await request.get(exportUrl)).text()).toContain('first second');
});

test('waits for both an in-flight commit and edits made behind it', async ({page, request}) => {
  let acknowledge: (() => void) | undefined;
  await page.routeWebSocket(/\/socket\.io\//, (ws) => {
    const server = ws.connectToServer();
    server.onMessage((message) => {
      if (!acknowledge && typeof message === 'string' && message.includes('"ACCEPT_COMMIT"')) {
        acknowledge = () => ws.send(message);
      } else {
        ws.send(message);
      }
    });
  });
  const padId = await goToNewPad(page);
  await writeToPad(page, 'in flight');
  await expect.poll(() => acknowledge != null).toBe(true);
  await page.keyboard.press('End');
  await page.keyboard.insertText(' plus queued');
  await page.locator('.buttonicon-history').click();
  await page.locator('.buttonicon-history').click();
  await expect(page.locator('#history-banner')).toBeHidden();

  acknowledge!();
  await expect(page.locator('#history-banner-return')).toBeVisible();
  await expect(page.locator('#history-frame')).toHaveCount(1);
  const response = await request.get(`http://localhost:9001/p/${padId}/export/txt`);
  expect(await response.text()).toContain('in flight plus queued');
});

test('keeps the editor visible until text composition ends', async ({page, request}) => {
  const padId = await goToNewPad(page);
  const body = await getPadBody(page);
  await body.click();
  await page.keyboard.insertText('composed text');
  // Firefox's insertText can send its own compositionend. Start the controlled composition after it.
  await body.dispatchEvent('compositionstart', {bubbles: true});
  await page.locator('.buttonicon-history').click();
  await expect(page.locator('#history-banner')).toBeHidden();

  await body.dispatchEvent('compositionend', {bubbles: true});
  await expect(page.locator('#history-banner-return')).toBeVisible();
  const response = await request.get(`http://localhost:9001/p/${padId}/export/txt`);
  expect(await response.text()).toContain('composed text');
});

test('preserves a pending middle-line edit when the native selection is lost', async ({
  page, request,
}) => {
  const padId = await goToNewPad(page);
  const exportUrl = `http://localhost:9001/p/${padId}/export/txt`;
  await writeToPad(page, 'above\nmiddle\nbelow');
  await expect.poll(async () => (await request.get(exportUrl)).text()).toContain('above\nmiddle\nbelow');
  const body = await getPadBody(page);
  await body.getByText('middle', {exact: true}).click();
  await page.keyboard.press('End');
  await body.evaluate((el) => {
    el.addEventListener('input', () => {
      el.ownerDocument.getSelection()!.removeAllRanges();
      window.top!.document.querySelector<HTMLElement>('.buttonicon-history')!.click();
    }, {once: true});
  });
  await page.keyboard.insertText(' edited');
  await expect(page.locator('#history-banner-return')).toBeVisible();
  const response = await request.get(exportUrl);
  expect(await response.text()).toContain('above\nmiddle edited\nbelow');
});

test('does not hide the editor if the connection drops before acknowledgement', async ({page}) => {
  let dropConnection: (() => void) | undefined;
  await page.routeWebSocket(/\/socket\.io\//, (ws) => {
    const server = ws.connectToServer();
    server.onMessage((message) => {
      if (typeof message === 'string' && message.includes('"ACCEPT_COMMIT"')) {
        dropConnection = () => ws.close({code: 1011, reason: 'test connection drop'});
      } else {
        ws.send(message);
      }
    });
  });
  await goToNewPad(page);
  const body = await getPadBody(page);
  await writeToPad(page, 'edit before disconnect');
  await expect.poll(() => dropConnection != null).toBe(true);
  await page.locator('.buttonicon-history').click();
  dropConnection!();
  await expect(page.locator('#history-banner')).toBeHidden();
  await expect(body).toContainText('edit before disconnect');
  expect(new URL(page.url()).hash).toBe('');
});
