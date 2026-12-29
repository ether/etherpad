import {expect, Page, test} from '@playwright/test';
import {goToNewPad} from '../helper/padHelper';

// Below 1000px the pad switches to the mobile layout and the right-hand
// toolbar group moves to a bar at the bottom of the screen. That bar used to
// force a transparent background on its buttons at all times, so hovering
// "share" (or settings, history, …) gave no highlight while the left-hand
// buttons still showed one.

const shareButton = '.toolbar .menu_right li[data-key="embed"] > a';

const styles = async (page: Page) => page.locator(shareButton).evaluate((a) => {
  const s = getComputedStyle(a);
  return {background: s.backgroundColor, color: s.color};
});

for (const colorScheme of ['light', 'dark'] as const) {
  test.describe(`toolbar hover in the narrow layout (${colorScheme})`, () => {
    test.use({viewport: {width: 600, height: 700}, colorScheme});

    test.beforeEach(async ({page}) => {
      await page.context().clearCookies();
      await goToNewPad(page);
      await expect(page.locator('body')).toHaveClass(/mobile-layout/);
    });

    test('hovering share changes its background and colour', async ({page}) => {
      await page.mouse.move(0, 0);
      const rest = await styles(page);
      await page.locator(shareButton).hover();
      // The background fades in (transition: background-color .1s).
      await expect.poll(async () => (await styles(page)).background).not.toBe(rest.background);
      expect((await styles(page)).color).not.toBe(rest.color);
    });
  });
}
