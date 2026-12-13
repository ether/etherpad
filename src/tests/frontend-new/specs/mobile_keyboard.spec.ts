import {expect, Page, test} from '@playwright/test';
import {clearPadContent, getPadBody, goToNewPad, writeToPad} from '../helper/padHelper';

// Test browsers have no on-screen keyboard, so swap in a visual viewport that
// the test can shrink and move the way iOS Safari does.
const SCREEN = {width: 390, height: 800};

test.beforeEach(async ({page}) => {
  await page.setViewportSize(SCREEN);
  await page.addInitScript(({height}) => {
    if (window.top !== window) return;
    const fake: any = new EventTarget();
    Object.assign(fake, {height, pageTop: 0, scale: 1});
    Object.defineProperty(window, 'visualViewport', {value: fake, configurable: true});
  }, SCREEN);
  await goToNewPad(page);
});

const setVisible = async (page: Page, values: {height: number, pageTop: number, scale?: number}) => {
  await page.evaluate((values) => {
    Object.assign(window.visualViewport as any, {scale: 1, ...values});
    window.visualViewport!.dispatchEvent(new Event('resize'));
    window.visualViewport!.dispatchEvent(new Event('scroll'));
  }, values);
};

test('the toolbar stays on screen and the text ends above the keyboard', async ({page}) => {
  // Safari shows 400px, 250px down the page, because it panned to the caret.
  await setVisible(page, {height: 400, pageTop: 250});
  const toolbar = (await page.locator('#editbar').boundingBox())!;
  expect(Math.round(toolbar.y)).toBe(250);
  const editor = (await page.locator('#editorcontainerbox').boundingBox())!;
  expect(Math.round(editor.y + editor.height)).toBe(650);
  await expect(page.locator('.toolbar .menu_right')).toBeHidden();

  // Safari pans again while typing.
  await setVisible(page, {height: 400, pageTop: 100});
  expect(Math.round((await page.locator('#editbar').boundingBox())!.y)).toBe(100);

  await setVisible(page, {height: 800, pageTop: 0});
  expect(Math.round((await page.locator('#editbar').boundingBox())!.y)).toBe(0);
  const bottomBar = (await page.locator('.toolbar .menu_right').boundingBox())!;
  expect(Math.round(bottomBar.y + bottomBar.height)).toBe(800);
});

test('the line being edited scrolls into view when the keyboard opens', async ({page}) => {
  await clearPadContent(page);
  await writeToPad(page, Array.from({length: 22}, (_, i) => `line ${i}`).join('\n'));
  const lastLine = (await getPadBody(page)).getByText('line 21', {exact: true});
  // The editor scrolls to the caret by itself shortly after typing. Let that
  // finish, so that only the keyboard can cause the scroll checked below.
  await page.waitForTimeout(1500);
  // The keyboard is about to cover this line.
  await expect.poll(async () => (await lastLine.boundingBox())!.y).toBeGreaterThan(400);
  await setVisible(page, {height: 400, pageTop: 0});
  await expect.poll(async () => {
    const box = (await lastLine.boundingBox())!;
    return box.y > 0 && box.y + box.height <= 400;
  }).toBe(true);
});

test('a pinch zoom or a hidden browser bar changes nothing', async ({page}) => {
  await setVisible(page, {height: 400, pageTop: 0, scale: 2});
  await expect(page.locator('body')).not.toHaveClass(/keyboard-open/);
  await setVisible(page, {height: 720, pageTop: 0});
  await expect(page.locator('body')).not.toHaveClass(/keyboard-open/);
});
