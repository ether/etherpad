import {expect, test} from '@playwright/test';
import {goToNewPad} from '../helper/padHelper';

// History mode draws the pad text itself, so it has to keep the same space at
// the sides as the live editor. It was lost on phones, where text touched the
// edge of the screen.
for (const width of [390, 1200]) {
  test(`history text lines up with the live editor at ${width}px`, async ({page}) => {
    await page.setViewportSize({width, height: 800});
    await goToNewPad(page);

    const liveLine = page.frameLocator('iframe[name="ace_outer"]')
        .frameLocator('iframe[name="ace_inner"]').locator('#innerdocbody > div').first();
    await expect(liveLine).toBeVisible();
    const live = (await liveLine.boundingBox())!;
    expect(live.x).toBeGreaterThan(0);

    await page.click('.buttonicon-history');
    const historyLine = page.frameLocator('#history-frame').locator('#innerdocbody > div').first();
    await expect(historyLine).toBeVisible();

    await expect.poll(async () => {
      const box = (await historyLine.boundingBox())!;
      return [Math.round(box.x), Math.round(box.width)];
    }).toEqual([Math.round(live.x), Math.round(live.width)]);
  });
}
