import {expect, test} from '@playwright/test';
import type {APIRequestContext, Page} from '@playwright/test';
import {getPadBody, goToNewPad, goToPad, writeToPad} from '../helper/padHelper';

const seedPad = async (page: Page, lines: string[]) => {
  const readRevision = () => page.evaluate(
      () => (window as any).pad.collabClient.getCurrentRevisionNumber());
  const revision = await readRevision();
  const body = await getPadBody(page);
  await body.click();
  await page.keyboard.press('ControlOrMeta+a');
  // Replace the welcome text in one edit. Firefox's insertText flattens newlines.
  if (lines.length === 1) {
    await page.keyboard.insertText(lines[0]);
  } else {
    await body.evaluate((el, lines) => {
      const doc = el.ownerDocument;
      const html = lines.map((text) => {
        const line = doc.createElement('div');
        line.textContent = text;
        return line.outerHTML;
      }).join('');
      if (!doc.execCommand('insertHTML', false, html)) throw new Error('Could not seed the pad');
    }, lines);
  }
  await expect(body.locator(':scope > div')).toHaveText(lines);
  // Wait for the server acknowledgement without consuming the shared export quota.
  await expect.poll(readRevision).toBeGreaterThan(revision);
};

const exportPad = async (request: APIRequestContext, padId: string) => {
  const response = await request.get(`http://localhost:9001/p/${padId}/export/txt`);
  await expect(response).toBeOK();
  return await response.text();
};

test('pending edit reaches the server while history is open', async ({page}) => {
  const padId = await goToNewPad(page);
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
  expect(await exportPad(page.request, padId)).toContain('edit before history');
});

test('closing history immediately preserves the last edit', async ({page, request}) => {
  const padId = await goToNewPad(page);
  await seedPad(page, ['first']);
  // Make the existing throttle window long enough for the switch and tab close.
  await page.evaluate(() => { (window as any).pad.collabClient.commitDelay = 3000; });
  await (await getPadBody(page)).getByText('first', {exact: true}).click();
  await page.keyboard.press('End');
  await page.keyboard.insertText(' second');
  await page.locator('.buttonicon-history').click();
  await expect(page.locator('#history-banner-return')).toBeVisible();
  await page.close();
  expect(await exportPad(request, padId)).toBe('first second\n');
});

test('waits for both an in-flight commit and edits made behind it', async ({page, request}) => {
  const acknowledgements: Array<() => void> = [];
  await page.routeWebSocket(/\/socket\.io\//, (ws) => {
    const server = ws.connectToServer();
    server.onMessage((message) => {
      if (typeof message === 'string' && message.includes('"ACCEPT_COMMIT"')) {
        acknowledgements.push(() => ws.send(message));
      } else {
        ws.send(message);
      }
    });
  });
  const padId = await goToNewPad(page);
  await writeToPad(page, 'in flight');
  await expect.poll(() => acknowledgements.length).toBe(1);
  await page.keyboard.press('End');
  await page.keyboard.insertText(' plus queued');
  await page.evaluate(() => {
    history.replaceState(null, '', `${location.pathname}?lang=en#rev/0`);
    window.dispatchEvent(new HashChangeEvent('hashchange'));
  });
  await page.locator('.buttonicon-history').click();
  await expect(page.locator('#history-banner')).toBeHidden();

  acknowledgements.shift()!();
  await expect.poll(() => acknowledgements.length).toBe(1);
  await expect(page.locator('#history-banner')).toBeHidden();
  acknowledgements.shift()!();
  await expect(page.locator('#history-banner-return')).toBeVisible();
  await expect(page.locator('#history-frame')).toHaveCount(1);
  await expect(page.locator('#history-slider-input')).toHaveValue('0');
  await expect(page).toHaveURL(/\?lang=en#rev\/0$/);
  expect(await exportPad(request, padId)).toContain('in flight plus queued');
  await page.locator('#history-banner-return').click();
  await expect(page).toHaveURL(/\?lang=en$/);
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
  expect(await exportPad(request, padId)).toContain('composed text');
});

test('saves a queued middle-line edit when a collaborator edits the same line', async ({
  page, browser, request,
}) => {
  let holdCommit = false;
  let sendHeldCommit: (() => void) | undefined;
  await page.routeWebSocket(/\/socket\.io\//, (ws) => {
    const server = ws.connectToServer();
    ws.onMessage((message) => {
      if (holdCommit && typeof message === 'string' && message.includes('"USER_CHANGES"')) {
        holdCommit = false;
        sendHeldCommit = () => server.send(message);
      } else {
        server.send(message);
      }
    });
  });
  const padId = await goToNewPad(page);
  await seedPad(page, ['above', 'middle', 'below']);

  const collaborator = await browser.newPage();
  try {
    await goToPad(collaborator, padId);
    holdCommit = true;
    const body = await getPadBody(page);
    await body.getByText('above', {exact: true}).click();
    await page.keyboard.press('End');
    await page.keyboard.insertText(' first');
    await expect.poll(() => sendHeldCommit != null).toBe(true);

    await body.getByText('middle', {exact: true}).click();
    await page.keyboard.press('End');
    await body.evaluate((el) => {
      el.addEventListener('input', () => {
        el.ownerDocument.getSelection()!.removeAllRanges();
        window.top!.document.querySelector<HTMLElement>('.buttonicon-history')!.click();
      }, {once: true});
    });
    await page.keyboard.insertText(' local');
    await expect(page.locator('#history-banner')).toBeHidden();

    const otherBody = await getPadBody(collaborator);
    await otherBody.getByText('middle', {exact: true}).click();
    await collaborator.keyboard.press('Home');
    await collaborator.keyboard.insertText('remote ');
    await expect(body).toContainText('remote middle');
    await expect(page.locator('#history-banner')).toBeHidden();
    sendHeldCommit!();
    await expect(page.locator('#history-banner-return')).toBeVisible();
    await page.close();
    expect(await exportPad(request, padId)).toBe('above first\nremote middle local\nbelow\n');
  } finally {
    await collaborator.close();
  }
});

test('preserves a pending middle-line edit when the native selection is lost', async ({
  page, request,
}) => {
  const padId = await goToNewPad(page);
  await seedPad(page, ['above', 'middle', 'below']);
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
  expect(await exportPad(request, padId)).toBe('above\nmiddle edited\nbelow\n');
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
  await page.evaluate(() => {
    history.replaceState(null, '', `${location.pathname}?lang=en#rev/0`);
    window.dispatchEvent(new HashChangeEvent('hashchange'));
  });
  await expect(page).toHaveURL(/\?lang=en#rev\/0$/);
  dropConnection!();
  await expect(page).toHaveURL(/\?lang=en$/);
  await expect(page.locator('#history-banner')).toBeHidden();
  await expect(body).toContainText('edit before disconnect');
});

test('a clean editor can enter history after losing its connection', async ({page}) => {
  await goToNewPad(page);
  await page.evaluate(() => {
    const pad = (window as any).pad;
    pad.collabClient.setChannelState('RECONNECTING');
    location.hash = '#rev/0';
  });
  await expect(page.locator('#history-banner')).toBeVisible();
  await expect(page).toHaveURL(/#rev\/0$/);
});
