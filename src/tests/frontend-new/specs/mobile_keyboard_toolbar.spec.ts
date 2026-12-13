import {expect, Page, test} from '@playwright/test';
import {clearPadContent, goToNewPad, writeToPad} from '../helper/padHelper';

// On a phone the pad chrome has to stay reachable while the on-screen keyboard
// is open ("Keep the toolbar fixed on mobile"): the bar with the pad actions
// must sit right above the keyboard instead of behind it, and the formatting
// toolbar must not be pushed off the top of the screen when the browser scrolls
// the page to bring the caret into view.
//
// Neither half of the bug can be produced for real from Playwright: no browser
// raises an on-screen keyboard here, and none pans the page underneath a
// keyboard the way iOS Safari does. So a stand-in for the Visual Viewport API
// is installed before the pad loads — in every browser, not just the ones
// without the real API, so that the tests see the same numbers everywhere. It
// reproduces what matters: the visual viewport shrinks and moves while the
// layout viewport — window.innerHeight, and therefore every `position: fixed`
// element — keeps its size.

type FakeViewport = {height?: number; offsetTop?: number};

const setFakeViewport = async (page: Page, changes: FakeViewport) => page.evaluate((c) => {
  (window as unknown as {__setFakeViewport: (changes: FakeViewport) => void})
      .__setFakeViewport(c);
}, changes);

const installVisualViewportStandIn = async (page: Page) => {
  await page.addInitScript(() => {
    const state = {height: window.innerHeight, offsetTop: 0};
    const target = new EventTarget();
    const standIn = {
      get height() { return state.height; },
      get offsetTop() { return state.offsetTop; },
      get pageTop() { return state.offsetTop; },
      width: window.innerWidth,
      offsetLeft: 0,
      pageLeft: 0,
      scale: 1,
      addEventListener: (type: string, listener: EventListenerOrEventListenerObject,
          options?: boolean | AddEventListenerOptions) => {
        target.addEventListener(type, listener, options);
      },
      removeEventListener: (type: string, listener: EventListenerOrEventListenerObject,
          options?: boolean | EventListenerOptions) => {
        target.removeEventListener(type, listener, options);
      },
      dispatchEvent: (event: Event) => target.dispatchEvent(event),
    };
    Object.defineProperty(window, 'visualViewport', {configurable: true, value: standIn});
    Object.defineProperty(window, '__setFakeViewport', {
      configurable: true,
      value: (changes: FakeViewport) => {
        if (changes.height !== undefined) state.height = changes.height;
        if (changes.offsetTop !== undefined) state.offsetTop = changes.offsetTop;
        target.dispatchEvent(new Event('resize'));
      },
    });
  });
};

// Report how much of the window the on-screen keyboard covers, the way a
// browser does when it opens (0 closes it again).
const setKeyboardHeight = async (page: Page, keyboardHeight: number) => {
  await page.evaluate((height) => {
    (window as unknown as {__setFakeViewport: (changes: FakeViewport) => void})
        .__setFakeViewport({height: window.innerHeight - height});
  }, keyboardHeight);
};

// Move the visible area down over the page, the way Safari does when it pans
// to show the caret: the layout viewport keeps its size, only the part of it
// that is on screen changes.
const panPage = async (page: Page, distance: number) =>
    setFakeViewport(page, {offsetTop: distance});

const visibleAreaTop = (page: Page) => page.evaluate(
    () => Math.round(window.visualViewport!.offsetTop));

// Bottom edge of the part of the page the user can actually see — i.e. the top
// edge of the keyboard while one is open.
const visibleAreaBottom = (page: Page) => page.evaluate(() => {
  const vv = window.visualViewport!;
  return Math.round(vv.height + vv.offsetTop);
});

const actionBarBottom = (page: Page) => page.locator('#editbar .menu_right').evaluate(
    (el) => Math.round(el.getBoundingClientRect().bottom));

// Where one of the two bars sits on the screen.
const barBox = async (page: Page, selector: string) => page.locator(selector).evaluate((el) => {
  const rect = el.getBoundingClientRect();
  return {top: Math.round(rect.top), bottom: Math.round(rect.bottom)};
});

// The pad's lines live in the ace_inner iframe nested inside ace_outer, so a
// line's position has to be walked up through both frames to end up in the
// same coordinates the two bars are measured in.
const lineBox = async (page: Page, label: string) => page.evaluate((text) => {
  const outerFrame = document.getElementsByName('ace_outer')[0] as HTMLIFrameElement;
  const outerWin = outerFrame.contentWindow!;
  const innerFrame = outerWin.document.getElementsByName('ace_inner')[0] as HTMLIFrameElement;
  const innerWin = innerFrame.contentWindow!;
  const lines = [...innerWin.document.querySelectorAll('#innerdocbody > div')] as HTMLElement[];
  const line = lines.find((l) => l.textContent?.trim() === text);
  if (!line) throw new Error(`no line labelled "${text}"`);
  const rect = line.getBoundingClientRect();
  const top = outerFrame.getBoundingClientRect().top - outerWin.scrollY +
      innerFrame.getBoundingClientRect().top + innerWin.scrollY + rect.top;
  return {top: Math.round(top), bottom: Math.round(top + rect.height)};
}, label);

// Scroll the editor (the ace_outer document) to an absolute offset; anything
// past the end is clamped by the browser, so a big number means "the end".
const scrollEditorTo = async (page: Page, y: number) => page.evaluate((target) => {
  const outerFrame = document.getElementsByName('ace_outer')[0] as HTMLIFrameElement;
  outerFrame.contentWindow!.scrollTo(0, target);
}, y);

// Wait until the editor stops scrolling on its own. Opening the keyboard makes
// the editor bring the caret line back into view (see pad_editbar.ts), which
// happens on a timer inside the editor and would otherwise land in the middle
// of the measurements below.
const waitForEditorToSettle = async (page: Page) => {
  let previous = -1;
  await expect.poll(async () => {
    const y = await page.evaluate(() => (document.getElementsByName('ace_outer')[0] as
        HTMLIFrameElement).contentWindow!.scrollY);
    const settled = y === previous;
    previous = y;
    return settled;
  }, {message: 'the editor stops scrolling'}).toBe(true);
};

const LINE_COUNT = 40;

// A pad long enough to overflow the space the keyboard leaves behind. Ends
// with the caret on the last line, the way typing does.
const fillPad = async (page: Page) => {
  await clearPadContent(page);
  await writeToPad(page, Array.from({length: LINE_COUNT}, (_v, i) => `line ${i + 1}`).join('\n'));
};

test.beforeEach(async ({page}) => {
  await installVisualViewportStandIn(page);
  // Narrow enough for the pad to use its mobile layout, where the pad actions
  // become a bar pinned to the bottom of the screen.
  await page.setViewportSize({width: 420, height: 800});
  await goToNewPad(page);
  await expect.poll(() => page.evaluate(
      () => document.body.classList.contains('mobile-layout'))).toBe(true);
});

test('the pad action bar stays above the on-screen keyboard', async ({page}) => {
  // Keyboard closed: the bar is pinned to the bottom of the window, as before.
  expect(Math.abs(await actionBarBottom(page) - await visibleAreaBottom(page)))
      .toBeLessThanOrEqual(1);

  await setKeyboardHeight(page, 300);
  // The bar moves up with the keyboard, so there is no gap between the two and
  // no part of it is hidden behind the keyboard.
  await expect.poll(async () => Math.abs(
      await actionBarBottom(page) - await visibleAreaBottom(page))).toBeLessThanOrEqual(1);

  await setKeyboardHeight(page, 0);
  await expect.poll(async () => Math.abs(
      await actionBarBottom(page) - await visibleAreaBottom(page))).toBeLessThanOrEqual(1);
});

test('the formatting toolbar stays at the top of the screen', async ({page}) => {
  // Opening the keyboard is what makes iOS Safari scroll the page to reveal
  // the caret (all three screenshots in the issue have the keyboard open;
  // with the keyboard closed the pad page cannot scroll at all, since html
  // and body are `overflow: hidden`). Raise the keyboard first, then make the
  // page scrollable the way Safari does and scroll it.
  await setKeyboardHeight(page, 300);
  await page.evaluate(() => {
    document.documentElement.style.height = '200%';
    window.scrollTo(0, 200);
  });
  expect(await page.evaluate(() => window.scrollY)).toBeGreaterThan(0);

  const toolbarTop = await page.locator('#editbar').evaluate(
      (el) => Math.round(el.getBoundingClientRect().top));
  expect(toolbarTop).toBe(0);
});

// How much of the window the fake keyboard covers in the tests below. Leaves
// a band of 420px, which fits about a dozen lines — enough for 40 lines to
// overflow it several times over.
const KEYBOARD_HEIGHT = 380;

test('the editor stays between the two bars while the keyboard is open', async ({page}) => {
  await fillPad(page);

  // Keyboard closed: nothing moves. The editor keeps the space it had, right
  // up to the bottom bar.
  expect(await page.evaluate(() => getComputedStyle(
      document.getElementById('editorcontainerbox')!).marginTop)).toBe('0px');

  await setKeyboardHeight(page, KEYBOARD_HEIGHT);
  await waitForEditorToSettle(page);

  // Scrolled to the top: the formatting toolbar is pinned over the editor
  // while the keyboard is open, so the first line has to sit below it instead
  // of underneath it.
  await scrollEditorTo(page, 0);
  const firstLine = await lineBox(page, 'line 1');
  expect(firstLine.top).toBeGreaterThanOrEqual((await barBox(page, '#editbar')).bottom);

  // Scrolled to the end: the last line has to be reachable above the bottom
  // bar and inside the part of the window the keyboard leaves visible, not
  // stuck behind either of them out of reach.
  await scrollEditorTo(page, 100000);
  const lastLine = await lineBox(page, `line ${LINE_COUNT}`);
  const bandBottom = Math.min(
      (await barBox(page, '#editbar .menu_right')).top, await visibleAreaBottom(page));
  expect(lastLine.bottom).toBeLessThanOrEqual(bandBottom + 1);
});

test('the line being edited comes back into view when the keyboard opens', async ({page}) => {
  await fillPad(page); // leaves the caret on the last line

  // Reading at the very end of the pad puts the last line at the bottom of the
  // window: perfectly visible while the keyboard is closed, and exactly where
  // the keyboard will cover once it opens.
  await scrollEditorTo(page, 100000);
  const bandBottom = await page.evaluate(() => window.innerHeight) - KEYBOARD_HEIGHT;
  expect((await lineBox(page, `line ${LINE_COUNT}`)).bottom).toBeGreaterThan(bandBottom);

  await setKeyboardHeight(page, KEYBOARD_HEIGHT);

  // The editor scrolls the caret line back into the part of the pad that is
  // still visible: above the bottom bar and inside the band the keyboard
  // leaves. It happens on a timer inside the editor, so poll.
  const visibleBandBottom = Math.min(
      (await barBox(page, '#editbar .menu_right')).top, await visibleAreaBottom(page));
  await expect.poll(async () => (await lineBox(page, `line ${LINE_COUNT}`)).bottom)
      .toBeLessThanOrEqual(visibleBandBottom + 1);
});

// Safari does not only shrink the visible area while the keyboard is open, it
// also pans the page underneath it to bring the caret into view — that is what
// the first screenshot of the issue shows. The bars are pinned with
// `position: fixed`, which follows the layout viewport, so both have to be
// moved back onto the visible area by hand.
const PAN = 100;

test('the bars stay on the visible area when the page is panned', async ({page}) => {
  await fillPad(page);
  await setKeyboardHeight(page, KEYBOARD_HEIGHT);
  await panPage(page, PAN);
  await waitForEditorToSettle(page);

  // The formatting toolbar sits at the top of what is left of the screen, the
  // action bar right above the keyboard.
  expect(Math.abs((await barBox(page, '#editbar')).top - await visibleAreaTop(page)))
      .toBeLessThanOrEqual(1);
  expect(Math.abs((await barBox(page, '#editbar .menu_right')).bottom -
      await visibleAreaBottom(page))).toBeLessThanOrEqual(1);

  // And the whole pad is still reachable between the two bars.
  await scrollEditorTo(page, 0);
  expect((await lineBox(page, 'line 1')).top)
      .toBeGreaterThanOrEqual((await barBox(page, '#editbar')).bottom);
  await scrollEditorTo(page, 100000);
  expect((await lineBox(page, `line ${LINE_COUNT}`)).bottom)
      .toBeLessThanOrEqual((await barBox(page, '#editbar .menu_right')).top + 1);
});

// Panning as far as it goes: the visible area reaches the bottom of the window,
// so nothing of the layout viewport is left below it and the keyboard covers no
// part of it at all. The keyboard is none the less still open, and the bars
// still have to sit on the visible area.
test('the bars stay on the visible area when the page is panned all the way', async ({page}) => {
  await fillPad(page);
  await setKeyboardHeight(page, KEYBOARD_HEIGHT);
  await panPage(page, KEYBOARD_HEIGHT); // innerHeight - visible height
  await waitForEditorToSettle(page);

  expect(await visibleAreaBottom(page))
      .toBe(await page.evaluate(() => window.innerHeight));
  expect(Math.abs((await barBox(page, '#editbar')).top - await visibleAreaTop(page)))
      .toBeLessThanOrEqual(1);
  expect(Math.abs((await barBox(page, '#editbar .menu_right')).bottom -
      await visibleAreaBottom(page))).toBeLessThanOrEqual(1);

  await scrollEditorTo(page, 0);
  expect((await lineBox(page, 'line 1')).top)
      .toBeGreaterThanOrEqual((await barBox(page, '#editbar')).bottom);
  await scrollEditorTo(page, 100000);
  expect((await lineBox(page, `line ${LINE_COUNT}`)).bottom)
      .toBeLessThanOrEqual((await barBox(page, '#editbar .menu_right')).top + 1);
});
