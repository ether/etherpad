import {expect, test} from '@playwright/test';
import {randomUUID} from 'node:crypto';

// History mode used to take its view settings only from the prefs cookie, so
// a pad opened with ?showLineNumbers=false showed line numbers again (and the
// text moved sideways) on entering history mode.
test('history mode keeps line numbers hidden by the URL parameter', async ({page, context}) => {
  await page.setViewportSize({width: 1200, height: 800});
  await page.goto(`http://localhost:9001/p/FRONTEND_TESTS${randomUUID()}?showLineNumbers=false`);
  const liveLine = page.frameLocator('iframe[name="ace_outer"]')
      .frameLocator('iframe[name="ace_inner"]').locator('#innerdocbody > div').first();
  await expect(liveLine).toBeVisible();
  await expect(page.locator('#options-linenoscheck')).not.toBeChecked();
  const live = (await liveLine.boundingBox())!;

  await page.click('.buttonicon-history');
  const history = page.frameLocator('#history-frame');
  await expect(history.locator('body')).toHaveClass(/line-numbers-hidden/);
  const historyLine = history.locator('#innerdocbody > div').first();
  await expect.poll(async () => {
    const box = (await historyLine.boundingBox())!;
    return Math.round(box.x);
  }).toEqual(Math.round(live.x));

  // The URL parameter is for this visit only, so it must not be saved.
  const prefs = (await context.cookies()).find((c) => /prefs/.test(c.name));
  expect(prefs ? JSON.parse(decodeURIComponent(prefs.value)).showLineNumbers : undefined)
      .not.toBe(false);
});
