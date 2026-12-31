import {devices, expect, Page, test} from '@playwright/test';
import {
  clearPadContent, goToNewPad, showChat, writeToPad,
} from '../helper/padHelper';

// While typing into the pad on a phone, the bottom bar (the pad actions) is
// hidden: typing only needs the formatting toolbar, and the pad gets the space
// back (#8597). On a real iPhone that bar, pinned above the keyboard, ended up
// under the keyboard's suggestion strip and jumped up and down when a finger
// meant to scroll landed on it; a hidden bar can do neither.
//
// As in mobile_keyboard_toolbar.spec.ts and mobile_keyboard_ios.spec.ts, no
// browser raises an on-screen keyboard here, so the Visual Viewport API is
// stood in for before the pad loads. The helpers are duplicated on purpose,
// as those two files do, so each file reads on its own.

type FakeViewport = {height?: number; offsetTop?: number; scale?: number};

const installVisualViewportStandIn = async (page: Page) => {
  await page.addInitScript(() => {
    const state = {height: window.innerHeight, offsetTop: 0, scale: 1};
    const target = new EventTarget();
    const standIn = {
      get height() { return state.height; },
      get offsetTop() { return state.offsetTop; },
      get pageTop() { return state.offsetTop; },
      width: window.innerWidth,
      offsetLeft: 0,
      pageLeft: 0,
      get scale() { return state.scale; },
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
        if (changes.height !== undefined) target.dispatchEvent(new Event('resize'));
        if (changes.offsetTop !== undefined) target.dispatchEvent(new Event('scroll'));
      },
    });
    // The same geometry, changed with no event at all: what iOS does once the
    // suggestion strip and the accessory bar have finished animating in.
    Object.defineProperty(window, '__setFakeViewportSilently', {
      configurable: true,
      value: (changes: FakeViewport) => {
        if (changes.height !== undefined) state.height = changes.height;
        if (changes.offsetTop !== undefined) state.offsetTop = changes.offsetTop;
      },
    });
  });
};

const setKeyboardHeight = async (page: Page, keyboardHeight: number) => {
  await page.evaluate((height) => {
    (window as unknown as {__setFakeViewport: (changes: FakeViewport) => void})
        .__setFakeViewport({height: window.innerHeight - height});
  }, keyboardHeight);
};

const setKeyboardHeightSilently = async (page: Page, keyboardHeight: number) => {
  await page.evaluate((height) => {
    (window as unknown as {__setFakeViewportSilently: (changes: FakeViewport) => void})
        .__setFakeViewportSilently({height: window.innerHeight - height});
  }, keyboardHeight);
};

const visibleAreaBottom = (page: Page) => page.evaluate(() => {
  const vv = window.visualViewport!;
  return Math.round(vv.height + vv.offsetTop);
});

const bottomBar = (page: Page) => page.locator('#editbar .menu_right');

// Where the last pad line ends, in window coordinates, once the editor is
// scrolled to its end.
const lastLineBottomAtEnd = async (page: Page) => page.evaluate(() => {
  const outerFrame = document.getElementsByName('ace_outer')[0] as HTMLIFrameElement;
  const outerWin = outerFrame.contentWindow!;
  outerWin.scrollTo(0, 100000);
  const innerFrame = outerWin.document.getElementsByName('ace_inner')[0] as HTMLIFrameElement;
  const lines = innerFrame.contentWindow!.document.querySelectorAll('#innerdocbody > div');
  const last = lines[lines.length - 1] as HTMLElement;
  return Math.round(outerFrame.getBoundingClientRect().top +
      innerFrame.getBoundingClientRect().top + last.getBoundingClientRect().bottom);
});

const KEYBOARD_HEIGHT = 300;

// An iPhone-sized touch screen (the device profile minus its browser choice
// and isMobile, which Firefox does not support), narrow enough for the pad's
// mobile layout, where the pad actions become a bar pinned to the bottom.
const {viewport, userAgent, deviceScaleFactor, hasTouch} = devices['iPhone 13'];
test.use({viewport, userAgent, deviceScaleFactor, hasTouch});

test.beforeEach(async ({page}) => {
  await installVisualViewportStandIn(page);
  await goToNewPad(page);
  await expect.poll(() => page.evaluate(
      () => document.body.classList.contains('mobile-layout'))).toBe(true);
  await clearPadContent(page);
  await writeToPad(page, Array.from({length: 40}, (_v, i) => `line ${i + 1}`).join('\n'));
});

test('the bottom bar is hidden while the keyboard is open for the pad', async ({page}) => {
  await expect(bottomBar(page)).toBeVisible();

  await setKeyboardHeight(page, KEYBOARD_HEIGHT);

  await expect(bottomBar(page)).toBeHidden();
  // The formatting toolbar stays where #8672 put it: pinned to the top.
  await expect(page.locator('#editbar .menu_left')).toBeVisible();
  expect(await page.locator('#editbar').evaluate(
      (el) => Math.round(el.getBoundingClientRect().top))).toBe(0);
  // A finger landing just above the keyboard, where the bar used to be, hits
  // the pad rather than the bar.
  const hitsBar = await page.evaluate((y) => {
    const hit = document.elementFromPoint(window.innerWidth / 2, y);
    return hit != null && hit.closest('.menu_right') != null;
  }, await visibleAreaBottom(page) - 5);
  expect(hitsBar).toBe(false);
  // The pad gets the bar's space: its last line reaches the keyboard.
  await expect.poll(async () => Math.abs(
      await lastLineBottomAtEnd(page) - await visibleAreaBottom(page)))
      .toBeLessThanOrEqual(30);
  expect(await page.evaluate(() => parseInt(
      getComputedStyle(document.body).getPropertyValue('--actionbar-height'), 10))).toBe(0);
});

const expectBottomBarOnVisibleBottom = async (page: Page) => {
  await expect(bottomBar(page)).toBeVisible();
  await expect.poll(async () => {
    const box = (await bottomBar(page).boundingBox())!;
    return Math.abs(Math.round(box.y + box.height) - await visibleAreaBottom(page));
  }).toBeLessThanOrEqual(1);
};

test('the bottom bar comes back when the keyboard closes', async ({page}) => {
  await setKeyboardHeight(page, KEYBOARD_HEIGHT);
  await expect(bottomBar(page)).toBeHidden();

  await setKeyboardHeight(page, 0);

  await expectBottomBarOnVisibleBottom(page);
  await expect(page.locator('#editbar .menu_left')).toBeVisible();
});

// The keyboard is also raised for the chat box; that is not typing into the
// pad, so the pad actions come back above the keyboard as soon as the chat
// input takes the focus, without the keyboard closing in between. Opening the
// chat from the pad goes through a tap on the chat icon, which must not bring
// the bar back by itself: the icon sits on the editor's box and would move
// with the bar in the middle of the tap, which then misses it.
test('the bottom bar comes back when focus moves to the chat box', {
  tag: '@feature:chat',
}, async ({page}) => {
  await setKeyboardHeight(page, KEYBOARD_HEIGHT);
  await expect(bottomBar(page)).toBeHidden();

  await showChat(page);
  await expect(bottomBar(page)).toBeHidden();
  await page.locator('#chatinput').click();

  await expectBottomBarOnVisibleBottom(page);
});

// The keyboard opening with the caret low on the screen, and iOS reporting its
// final height (suggestion strip included) only later and without an event:
// at no point may any of the bar show up, under the strip or anywhere else.
test('the bottom bar stays hidden while the keyboard finishes opening silently',
    async ({page}) => {
      await setKeyboardHeight(page, 200);
      await expect(bottomBar(page)).toBeHidden();
      await setKeyboardHeightSilently(page, KEYBOARD_HEIGHT);
      await page.waitForTimeout(300);
      await expect(bottomBar(page)).toBeHidden();
      await expect.poll(async () => Math.abs(
          await lastLineBottomAtEnd(page) - await visibleAreaBottom(page)))
          .toBeLessThanOrEqual(30);
    });
