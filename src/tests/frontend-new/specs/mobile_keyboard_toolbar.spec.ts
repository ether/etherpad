import {expect, Page, test} from '@playwright/test';
import {
  appendQueryParams, clearPadContent, goToNewPad, showChat, writeToPad,
} from '../helper/padHelper';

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

type FakeViewport = {height?: number; offsetTop?: number; scale?: number};

const setFakeViewport = async (page: Page, changes: FakeViewport) => page.evaluate((c) => {
  (window as unknown as {__setFakeViewport: (changes: FakeViewport) => void})
      .__setFakeViewport(c);
}, changes);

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
        let resized = false;
        if (changes.height !== undefined) { state.height = changes.height; resized = true; }
        if (changes.scale !== undefined) { state.scale = changes.scale; resized = true; }
        if (changes.offsetTop !== undefined) state.offsetTop = changes.offsetTop;
        // A browser fires `resize` when the viewport changes size and `scroll`
        // when it only moves; production listens to both, so emit the one that
        // matches what changed.
        if (resized) target.dispatchEvent(new Event('resize'));
        if (changes.offsetTop !== undefined) target.dispatchEvent(new Event('scroll'));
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

// Bottom edge of the band the two bars leave for the pad.
const bandBottom = async (page: Page) => Math.min(
    (await barBox(page, '#editbar .menu_right')).top, await visibleAreaBottom(page));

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
  // All three rectangles are already viewport-relative and compose by simple
  // addition: each frame's rectangle accounts for its own document's scroll,
  // so applying the scroll offsets separately would double-count them.
  const top = outerFrame.getBoundingClientRect().top +
      innerFrame.getBoundingClientRect().top + rect.top;
  return {top: Math.round(top), bottom: Math.round(top + rect.height)};
}, label);

// The same measurement for a line picked by its position among the pad's
// lines instead of by its text — a blank line has no text to look for.
const lineBoxAtIndex = async (page: Page, index: number) => page.evaluate((i) => {
  const outerFrame = document.getElementsByName('ace_outer')[0] as HTMLIFrameElement;
  const outerWin = outerFrame.contentWindow!;
  const innerFrame = outerWin.document.getElementsByName('ace_inner')[0] as HTMLIFrameElement;
  const innerWin = innerFrame.contentWindow!;
  const lines = [...innerWin.document.querySelectorAll('#innerdocbody > div')] as HTMLElement[];
  const line = lines[i];
  if (!line) throw new Error(`no line at index ${i}`);
  const rect = line.getBoundingClientRect();
  const top = outerFrame.getBoundingClientRect().top +
      innerFrame.getBoundingClientRect().top + rect.top;
  return {top: Math.round(top), bottom: Math.round(top + rect.height)};
}, index);

// The box of the rendered row the caret is on, in window coordinates. One
// logical pad line can wrap onto many more rows than fit on the screen, so
// this is not the same thing as the line's own box.
const caretRowBox = async (page: Page) => page.evaluate(() => {
  const outerFrame = document.getElementsByName('ace_outer')[0] as HTMLIFrameElement;
  const outerWin = outerFrame.contentWindow!;
  const innerFrame = outerWin.document.getElementsByName('ace_inner')[0] as HTMLIFrameElement;
  const innerWin = innerFrame.contentWindow!;
  const selection = innerWin.getSelection();
  const caret = selection?.rangeCount ? selection.getRangeAt(0) : null;
  if (!caret) throw new Error('there is no selection in the editor');
  // The line the caret is on.
  let line: HTMLElement|null = caret.startContainer.nodeType === Node.ELEMENT_NODE ?
    caret.startContainer as HTMLElement : caret.startContainer.parentElement;
  while (line && line.parentElement?.id !== 'innerdocbody') line = line.parentElement;
  if (!line || line.parentElement?.id !== 'innerdocbody') {
    throw new Error('the caret is not inside a line of the pad');
  }
  // The row it is on. The caret's own box is the best answer when the browser
  // gives one: at the end of a wrapped row (where a click on the left edge of
  // a right-to-left line puts it) everything after the caret starts on the
  // next row, so measuring that would name the wrong row.
  const own = [...caret.getClientRects()].find((rect) => rect.height > 0);
  // Otherwise, the first fragment of everything after the caret inside that
  // line. Measuring the single character the caret sits in instead would need
  // the node holding the caret to have text in it, and a click on the edge of a
  // line can leave the caret in an empty text node — which Firefox does, and
  // where there is no character to measure.
  const rest = innerWin.document.createRange();
  rest.setStart(caret.startContainer, caret.startOffset);
  rest.setEndAfter(line);
  const rects = [...rest.getClientRects()].filter((rect) => rect.height > 0);
  const rect = own ?? rects[0] ?? caret.getBoundingClientRect();
  if (!rect || rect.height === 0) throw new Error('the caret has no box to measure');
  const top = outerFrame.getBoundingClientRect().top +
      innerFrame.getBoundingClientRect().top + rect.top;
  return {top: Math.round(top), bottom: Math.round(top + rect.height)};
});

// How far the editor (the ace_outer document) is scrolled.
const editorScrollY = (page: Page) => page.evaluate(() => {
  const outerFrame = document.getElementsByName('ace_outer')[0] as HTMLIFrameElement;
  return outerFrame.contentWindow!.scrollY;
});

// Scroll the editor (the ace_outer document) to an absolute offset; anything
// past the end is clamped by the browser, so a big number means "the end".
const scrollEditorTo = async (page: Page, y: number) => page.evaluate((target) => {
  const outerFrame = document.getElementsByName('ace_outer')[0] as HTMLIFrameElement;
  outerFrame.contentWindow!.scrollTo(0, target);
}, y);

type Box = Promise<{top: number; bottom: number}>;

// Scroll the editor so that the line `getBox` measures ends up at absolute
// position y in the window.
//
// Corrected repeatedly until the line sits at the target *and stays there*:
// putting the caret in the pad makes the editor scroll by itself —
// synchronously while the selection is applied, and afterwards from the timers
// the typing paths arm — so a single measurement plus one scrollBy() can
// easily start from a different place in every browser. Only the caller's
// target is fixed here; nothing about what the tests assert is relaxed.
const scrollLineTo = async (page: Page, getBox: () => Box, y: number, what: string) => {
  for (let attempt = 0; attempt < 20; attempt++) {
    const box = await getBox();
    if (Math.abs(box.top - y) <= 1) {
      // At the target. Check that it stays: the editor may still have deferred
      // work that moves it again once this call has returned.
      await waitForEditorToSettle(page);
      const settled = await getBox();
      if (Math.abs(settled.top - y) <= 1) return;
    }
    await page.evaluate((delta) => {
      const outerFrame = document.getElementsByName('ace_outer')[0] as HTMLIFrameElement;
      outerFrame.contentWindow!.scrollBy(0, delta);
    }, box.top - y);
  }
  throw new Error(`line "${what}" never settled at ${y}px`);
};

const scrollEditorSoLineIsAt = async (page: Page, label: string, y: number) =>
    scrollLineTo(page, () => lineBox(page, label), y, label);

const scrollEditorSoLineAtIndexIsAt = async (page: Page, index: number, y: number) =>
    scrollLineTo(page, () => lineBoxAtIndex(page, index), y, `index ${index}`);

// Which pad line the caret is on, read from the selection inside the editor.
const caretLineText = async (page: Page) => page.evaluate(() => {
  const outerFrame = document.getElementsByName('ace_outer')[0] as HTMLIFrameElement;
  const innerFrame = outerFrame.contentWindow!.document
      .getElementsByName('ace_inner')[0] as HTMLIFrameElement;
  const sel = innerFrame.contentWindow!.getSelection();
  let node: Node | null = sel?.anchorNode ?? null;
  while (node && node.parentElement?.id !== 'innerdocbody') node = node.parentElement;
  return node?.textContent?.trim() ?? null;
});

// Wait until the editor has stopped moving on its own, and keeps still.
//
// The editor keeps working after the last thing a test does to it: typed text
// is folded into its model by the idle work timer (up to 200ms later), and the
// scroll that folding arms runs on a timer of its own (150ms when the caret is
// below the viewport). Two readings taken close together agree just as well
// while such a timer is still pending as once everything has happened, which is
// how a test ends up measuring a position the editor is about to change.
// Sampling the scroll position instead — until it has not changed for quietMs —
// waits for that condition rather than guessing at a duration. Bounded, so a
// page that never settles fails on its assertions instead of hanging.
const waitForEditorToSettle = async (page: Page, quietMs = 600) => {
  await page.evaluate(async (quiet) => {
    const outerFrame = document.getElementsByName('ace_outer')[0] as HTMLIFrameElement;
    const started = performance.now();
    let lastY = -1;
    let lastChange = started;
    while (performance.now() - started < 10000) {
      await new Promise((resolve) => setTimeout(resolve, 16));
      const y = outerFrame.contentWindow!.scrollY;
      if (y !== lastY) {
        lastY = y;
        lastChange = performance.now();
      } else if (performance.now() - lastChange >= quiet) {
        return;
      }
    }
  }, quietMs);
};

// The same, but held: typing leaves work pending inside the editor whose
// scrolls land whenever its timers get round to them (see
// waitForEditorToSettle), so a position forced once can be undone right after
// it was set — in whichever browser happens to be slower. Corrected until the
// editor sits at the target *and stays there*, so what a test measures next is
// the state it thinks it is measuring.
const holdEditorAt = async (page: Page, y: number) => {
  for (let attempt = 0; attempt < 10; attempt++) {
    await scrollEditorTo(page, y);
    await waitForEditorToSettle(page);
    if (await editorScrollY(page) === y) return;
  }
  throw new Error(`the editor never settled at ${y}px`);
};

const LINE_COUNT = 40;

// How much of the window the fake keyboard covers in the tests below. Leaves
// a band of 420px, which fits about a dozen lines — enough for 40 lines to
// overflow it several times over.
const KEYBOARD_HEIGHT = 380;

// A pad long enough to overflow the space the keyboard leaves behind. Ends
// with the caret on the last line, the way typing does.
const fillPad = async (page: Page) => {
  await clearPadContent(page);
  await writeToPad(page, Array.from({length: LINE_COUNT}, (_v, i) => `line ${i + 1}`).join('\n'));
  // Typing leaves work pending inside the editor (see waitForEditorToSettle),
  // whose scrolls would otherwise land in the middle of whatever the test does
  // next — e.g. move the line the test has just placed.
  await waitForEditorToSettle(page);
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
  await fillPad(page);
  await setKeyboardHeight(page, 300);
  await page.evaluate(() => {
    document.documentElement.style.height = '200%';
    window.scrollTo(0, 200);
  });
  expect(await page.evaluate(() => window.scrollY)).toBeGreaterThan(0);

  const toolbarTop = await page.locator('#editbar').evaluate(
      (el) => Math.round(el.getBoundingClientRect().top));
  expect(toolbarTop).toBe(0);

  // Scrolling the page must not have slid the editor out from under the
  // pinned bars: the whole pad is still reachable between them.
  await scrollEditorTo(page, 0);
  expect((await lineBox(page, 'line 1')).top)
      .toBeGreaterThanOrEqual((await barBox(page, '#editbar')).bottom);
  await scrollEditorTo(page, 100000);
  expect((await lineBox(page, `line ${LINE_COUNT}`)).bottom)
      .toBeLessThanOrEqual(await bandBottom(page) + 1);
});

test('the editor stays between the two bars while the keyboard is open', async ({page}) => {
  await fillPad(page);

  // Keyboard closed: nothing moves. The editor keeps the space it had, right
  // up to the bottom bar.
  expect(await page.evaluate(() => getComputedStyle(document.body).paddingTop))
      .toBe('0px');

  await setKeyboardHeight(page, KEYBOARD_HEIGHT);
  await waitForEditorToSettle(page);

  // The space for the pinned toolbar is reserved on <body>, so any content a
  // plugin puts between the toolbar and the editor is pushed below it.
  expect(await page.evaluate(() => parseInt(
      getComputedStyle(document.body).paddingTop, 10))).toBeGreaterThan(0);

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
  expect(lastLine.bottom).toBeLessThanOrEqual(await bandBottom(page) + 1);
});

// Put the caret on a middle line — not the last one — and scroll the editor so
// that the line sits low in the window: perfectly visible while the keyboard is
// closed, and exactly where the keyboard will cover once it opens. A jump to
// the end of the pad would leave this line far above the visible area instead
// of bringing it into view.
const tapMiddleLineLowInTheWindow = async (page: Page) => {
  const lines = page.frameLocator('iframe[name="ace_outer"]')
      .frameLocator('iframe[name="ace_inner"]').locator('#innerdocbody > div');
  await lines.nth(24).click();
  await scrollEditorSoLineIsAt(page, 'line 25', 600);
  const futureKeyboardEdge = await page.evaluate(() => window.innerHeight) - KEYBOARD_HEIGHT;
  const before = await lineBox(page, 'line 25');
  expect(before.top).toBeGreaterThan(futureKeyboardEdge);
  expect(before.bottom).toBeLessThan(await page.evaluate(() => window.innerHeight));
};

// Whether a line sits inside that band, as a condition to wait for rather than
// an assertion (see expectLineBetweenTheBars, which asserts the same thing).
const lineIsBetweenTheBars = async (page: Page, label: string) => {
  const line = await lineBox(page, label);
  return line.top >= (await barBox(page, '#editbar')).bottom &&
      line.bottom <= await bandBottom(page) + 1;
};

// Wait until the line being edited is back between the two bars, and then until
// the editor has stopped moving. Bringing the line back happens on a timer
// inside the editor (see pad_editbar.ts), so measuring straight after opening
// the keyboard would look at the state from before it ran.
const waitForCaretLineBackInTheBand = async (page: Page, label: string) => {
  await expect.poll(() => lineIsBetweenTheBars(page, label),
      {message: `line "${label}" comes back between the bars`}).toBe(true);
  await waitForEditorToSettle(page);
};

// The same line is still the one being edited, and it now sits between the two
// bars instead of off screen.
const expectLineBetweenTheBars = async (page: Page, label: string) => {
  expect(await caretLineText(page)).toBe(label);
  const after = await lineBox(page, label);
  expect(after.top).toBeGreaterThanOrEqual((await barBox(page, '#editbar')).bottom);
  expect(after.bottom).toBeLessThanOrEqual(await bandBottom(page) + 1);
};

test('the line being edited comes back into view when the keyboard opens', async ({page}) => {
  await fillPad(page);
  await tapMiddleLineLowInTheWindow(page);

  await setKeyboardHeight(page, KEYBOARD_HEIGHT);
  await waitForCaretLineBackInTheBand(page, 'line 25');

  await expectLineBetweenTheBars(page, 'line 25');
});

// On a phone the tap is what raises the keyboard, so the two happen almost at
// the same instant — long before the editor has folded the tapped position into
// its own model of the selection (that waits for its idle work timer, up to
// 200ms after the pointer went down). Scrolling for whatever line the editor
// still believes the caret is on would then bring the wrong line into view.
test('the line being edited comes back into view when the keyboard opens right after the tap',
    async ({page}) => {
      await fillPad(page);
      // Scroll first, tap second, and open the keyboard straight away: no round
      // trip between the tap and the keyboard, so the editor cannot have caught
      // up with the tapped line yet.
      await scrollEditorSoLineIsAt(page, 'line 25', 600);
      const lines = page.frameLocator('iframe[name="ace_outer"]')
          .frameLocator('iframe[name="ace_inner"]').locator('#innerdocbody > div');
      await lines.nth(24).click();
      await setKeyboardHeight(page, KEYBOARD_HEIGHT);
      await waitForCaretLineBackInTheBand(page, 'line 25');

      await expectLineBetweenTheBars(page, 'line 25');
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

// Pinch zoom shrinks the visual viewport too, but nothing is covered by a
// keyboard: the bars must stay put and the keyboard layout must not engage.
test('a pinch zoom without a keyboard does not open the keyboard layout', async ({page}) => {
  await fillPad(page);
  await setFakeViewport(page, {scale: 2, height: 400});
  expect(await page.evaluate(() =>
      document.body.classList.contains('keyboard-open'))).toBe(false);
  expect(await page.evaluate(() => parseInt(
      getComputedStyle(document.body).paddingTop, 10))).toBe(0);
  // The action bar stays pinned to the bottom of the window.
  expect(Math.abs(await actionBarBottom(page) -
      await page.evaluate(() => window.innerHeight))).toBeLessThanOrEqual(1);
});

// A keyboard on top of a pinch zoom: the visible area is both smaller and
// magnified. Where its bottom edge falls is offsetTop + height — measured
// against a real 2x page zoom in Chromium (mobile emulation, 390x800 window,
// scale set through the DevTools protocol): it reports scale 2, height 400,
// innerHeight 800, and a `position: fixed` strip ending at offsetTop + height
// lands exactly on the bottom edge of the screen while one ending at
// offsetTop + height * scale is off screen. The scale only tells the two apart
// from a keyboard (see the test above), it does not move that edge.
test('the bottom bar sits on the visible area when a zoom and a keyboard combine',
    async ({page}) => {
      const SCALE = 2;
      const VISUAL_HEIGHT = 250;
      const OFFSET = 100;
      await setFakeViewport(page, {scale: SCALE, height: VISUAL_HEIGHT, offsetTop: OFFSET});
      expect(await page.evaluate(() =>
          document.body.classList.contains('keyboard-open'))).toBe(true);

      const visibleBottom = OFFSET + VISUAL_HEIGHT;
      expect(Math.abs((await barBox(page, '#editbar .menu_right')).bottom - visibleBottom))
          .toBeLessThanOrEqual(1);
      expect(Math.abs((await barBox(page, '#editbar')).top - OFFSET)).toBeLessThanOrEqual(1);
    });

// The editor reserves the formatting toolbar's height so the pinned toolbar
// cannot cover the first lines. The toolbar changes height without any
// viewport event when it is expanded or collapsed, so the reserved height has
// to follow.
test('the editor reserves the toolbar height when the toolbar grows', async ({page}) => {
  await fillPad(page);
  // The show-more button only shows while the toolbar is cropped, i.e. when
  // the formatting buttons do not fit in one row. They need 357px, so the
  // 420px width of the other tests never crops the toolbar — narrow the window
  // to get the button.
  await page.setViewportSize({width: 320, height: 800});
  await expect(page.locator('.show-more-icon-btn')).toBeVisible();
  await setKeyboardHeight(page, KEYBOARD_HEIGHT);
  await waitForEditorToSettle(page);
  const reservedBefore = await page.evaluate(() => parseInt(
      getComputedStyle(document.body).getPropertyValue('--editbar-height'), 10));

  // Expand the toolbar the way the show-more button does.
  await page.locator('.show-more-icon-btn').click();
  const expanded = await page.evaluate(() => Math.round(
      document.getElementById('editbar')!.getBoundingClientRect().height));
  expect(expanded).toBeGreaterThan(reservedBefore);

  // Without any viewport event, the reserved height follows the toolbar.
  await expect.poll(async () => page.evaluate(() => parseInt(
      getComputedStyle(document.body).getPropertyValue('--editbar-height'), 10)))
      .toBe(expanded);
});

// Plugins can render content between the toolbar and the editor (the
// afterEditbar hook). When the keyboard pins the toolbar out of the flow, that
// content must be pushed below it instead of sliding underneath.
test('plugin content between the toolbar and the editor stays visible', async ({page}) => {
  await fillPad(page);
  await page.evaluate(() => {
    const banner = document.createElement('div');
    banner.id = 'plugin-banner';
    banner.textContent = 'plugin content';
    banner.style.height = '40px';
    document.getElementById('editorcontainerbox')!.before(banner);
  });
  await setKeyboardHeight(page, KEYBOARD_HEIGHT);
  await waitForEditorToSettle(page);

  const banner = await page.locator('#plugin-banner').evaluate((el) => {
    const rect = el.getBoundingClientRect();
    return {top: Math.round(rect.top), bottom: Math.round(rect.bottom)};
  });
  // Below the pinned toolbar, not under it.
  expect(banner.top).toBeGreaterThanOrEqual((await barBox(page, '#editbar')).bottom);
  // And the editor starts below the plugin content.
  await scrollEditorTo(page, 0);
  expect((await lineBox(page, 'line 1')).top).toBeGreaterThanOrEqual(banner.bottom);
});

// A paragraph that wraps onto many more rows than fit between the bars. The
// row being edited has to come into view on its own: bringing the whole block
// into view would align its bottom with the bottom of the editor and push that
// row back off the top.
//
// It sits low in the pad on purpose. The test places it at 600px, which is only
// reachable by scrolling *down* to it — a line near the top of the pad already
// sits below that when the editor is scrolled to the top, and no amount of
// scrolling can move it further down.
const TALL_PARAGRAPH_INDEX = 30;

const fillPadWithTallParagraph = async (page: Page) => {
  const lines = Array.from({length: LINE_COUNT}, (_v, i) =>
    i === TALL_PARAGRAPH_INDEX ? `paragraph ${'word '.repeat(500)}` : `line ${i + 1}`);
  await clearPadContent(page);
  await writeToPad(page, lines.join('\n'));
  await waitForEditorToSettle(page);
};

test('the row being edited comes into view when a long paragraph opens the keyboard',
    async ({page}) => {
      await fillPadWithTallParagraph(page);
      const lines = page.frameLocator('iframe[name="ace_outer"]')
          .frameLocator('iframe[name="ace_inner"]').locator('#innerdocbody > div');
      // The caret on the first row of the paragraph — the one furthest from
      // its bottom, so revealing the block is what would lose it.
      await lines.nth(TALL_PARAGRAPH_INDEX).click({position: {x: 4, y: 4}});
      // Low in the window: perfectly visible while the keyboard is closed, and
      // exactly where the keyboard will cover it once it opens.
      await scrollEditorSoLineAtIndexIsAt(page, TALL_PARAGRAPH_INDEX, 600);

      await setKeyboardHeight(page, KEYBOARD_HEIGHT);
      await waitForEditorToSettle(page);

      const caretLine = await caretLineText(page);
      expect(caretLine?.startsWith('paragraph')).toBe(true);
      const row = await caretRowBox(page);
      expect(row.top).toBeGreaterThanOrEqual((await barBox(page, '#editbar')).bottom);
      expect(row.bottom).toBeLessThanOrEqual(await visibleAreaBottom(page));
    });

// Tapping a line that holds no text puts the selection on the line element
// itself rather than on a text node inside it, which is the case the lookup of
// the line being edited has to handle: falling back to the model there would
// reveal whatever line the editor last knew about instead.
test('a tapped blank line comes back into view when the keyboard opens', async ({page}) => {
  const lines = Array.from({length: LINE_COUNT}, (_v, i) => i === 24 ? '' : `line ${i + 1}`);
  await clearPadContent(page);
  await writeToPad(page, lines.join('\n'));
  await waitForEditorToSettle(page);

  const lineLocators = page.frameLocator('iframe[name="ace_outer"]')
      .frameLocator('iframe[name="ace_inner"]').locator('#innerdocbody > div');
  await lineLocators.nth(24).click();
  await scrollEditorSoLineAtIndexIsAt(page, 24, 600);

  await setKeyboardHeight(page, KEYBOARD_HEIGHT);
  await waitForEditorToSettle(page);

  const blank = await lineBoxAtIndex(page, 24);
  expect(blank.top).toBeGreaterThanOrEqual((await barBox(page, '#editbar')).bottom);
  expect(blank.bottom).toBeLessThanOrEqual(await bandBottom(page) + 1);
});

// The end of a selection the user moved is the one worth keeping on screen:
// the other end stayed where it was. Selecting downwards from a line near the
// top of the pad to one below where the keyboard will open must reveal the
// second line, not the first.
test('the end of the selection that was moved comes into view when the keyboard opens',
    async ({page}) => {
      await fillPad(page);
      const lines = page.frameLocator('iframe[name="ace_outer"]')
          .frameLocator('iframe[name="ace_inner"]').locator('#innerdocbody > div');
      await lines.nth(4).click();
      await lines.nth(29).click({modifiers: ['Shift']});
      await scrollEditorSoLineIsAt(page, 'line 30', 600);

      await setKeyboardHeight(page, KEYBOARD_HEIGHT);
      await waitForEditorToSettle(page);

      const focusLine = await lineBox(page, 'line 30');
      expect(focusLine.top).toBeGreaterThanOrEqual((await barBox(page, '#editbar')).bottom);
      expect(focusLine.bottom).toBeLessThanOrEqual(await bandBottom(page) + 1);
    });

// The reveal runs on a timer, so it can land after the keyboard is gone again.
// Scrolling for an edit the user has moved away from then looks exactly like
// the pad jumping back to an old edit.
test('closing the keyboard again before the reveal runs leaves the pad where it is',
    async ({page}) => {
      await fillPad(page);
      // The caret is on the last line, far below the top of the pad: a reveal
      // that ran anyway would scroll the whole way down to it.
      await holdEditorAt(page, 0);

      // Open and close the keyboard without giving the timer a chance to run
      // in between — both changes happen in the same turn of the event loop.
      await page.evaluate((keyboardHeight) => {
        const set = (window as unknown as {__setFakeViewport: (changes: FakeViewport) => void})
            .__setFakeViewport;
        set({height: window.innerHeight - keyboardHeight});
        set({height: window.innerHeight});
      }, KEYBOARD_HEIGHT);
      await waitForEditorToSettle(page);

      expect(await editorScrollY(page)).toBe(0);
      expect((await lineBox(page, 'line 1')).top)
          .toBeGreaterThanOrEqual((await barBox(page, '#editbar')).bottom);
    });

// Bringing the caret back exists for changes to the *visible area*. It must not
// fight a scroll made afterwards: scrolling the pad restyles the toolbar (a
// skin draws its border once the editor has moved), which changes the height
// the editor reserves, and acting on that dragged the pad straight back to the
// caret — the user could not scroll away from it at all, however far.
test('scrolling away from the caret with the keyboard open stays where the user scrolled',
    async ({page}) => {
      await fillPad(page);
      await setKeyboardHeight(page, KEYBOARD_HEIGHT);
      await waitForEditorToSettle(page);
      // The caret is on the last line, at the very bottom of the pad.
      await scrollEditorTo(page, 100000);
      await waitForEditorToSettle(page);
      expect(await editorScrollY(page)).toBeGreaterThan(0);

      // Away from the caret. Waited out well past the delay the reveal runs on
      // (see scroll.ts) rather than measured straight away: a jump that comes
      // later than the measurement is invisible to it.
      await scrollEditorTo(page, 0);
      await page.waitForTimeout(1000);
      expect(await editorScrollY(page)).toBe(0);
      // What is under the toolbar is the top of the pad, as scrolled to.
      expect((await lineBox(page, 'line 1')).top)
          .toBeGreaterThanOrEqual((await barBox(page, '#editbar')).bottom);

      // And part way down again, which is the same change to the toolbar in
      // the other direction.
      await scrollEditorTo(page, 200);
      await page.waitForTimeout(1000);
      expect(await editorScrollY(page)).toBe(200);
      // The caret never came along: it is still on the last line, far below
      // what is on screen.
      expect(await caretLineText(page)).toBe(`line ${LINE_COUNT}`);
    });

// The bottom bar is out of flow like the formatting toolbar, so a skin or a
// plugin can change its height without any viewport event happening. The
// editor reserves that height, so it has to follow.
test('the editor reserves the bottom bar height when the bottom bar grows', async ({page}) => {
  await fillPad(page);
  await setKeyboardHeight(page, KEYBOARD_HEIGHT);
  await waitForEditorToSettle(page);
  const reservedBefore = await page.evaluate(() => parseInt(
      getComputedStyle(document.body).getPropertyValue('--actionbar-height'), 10));

  await page.addStyleTag(
      {content: '.mobile-layout .toolbar .menu_right { padding-bottom: 40px; }'});
  const grown = await page.evaluate(() => Math.round(
      document.querySelector('.toolbar .menu_right')!.getBoundingClientRect().height));
  expect(grown).toBeGreaterThan(reservedBefore);

  // Without any viewport event, the reserved height follows the bottom bar.
  await expect.poll(async () => page.evaluate(() => parseInt(
      getComputedStyle(document.body).getPropertyValue('--actionbar-height'), 10)))
      .toBe(grown);
});

// A pad that hides the bottom bar (?showMenuRight=false) must not reserve
// space for it: the editor would otherwise stop short of the keyboard.
test('a hidden bottom bar reserves no space', async ({page}) => {
  await appendQueryParams(page, {showMenuRight: 'false'});
  await expect(page.locator('#editbar .menu_right')).toBeHidden();
  await fillPad(page);
  await expect.poll(() => page.evaluate(
      () => document.body.classList.contains('mobile-layout'))).toBe(true);

  await setKeyboardHeight(page, KEYBOARD_HEIGHT);
  await waitForEditorToSettle(page);

  expect(await page.evaluate(() => parseInt(
      getComputedStyle(document.body).getPropertyValue('--actionbar-height'), 10))).toBe(0);
  // The editor runs right up to the keyboard.
  await scrollEditorTo(page, 100000);
  expect((await lineBox(page, `line ${LINE_COUNT}`)).bottom)
      .toBeLessThanOrEqual(await visibleAreaBottom(page) + 1);
});

// The other half of "the pad must not jump back to an old edit": the keyboard
// is not only raised for the pad. Tapping the chat box raises it too, and the
// last edit is then off screen — scrolling for it would drag the user away from
// what they are typing into the chat.
test('opening the keyboard for the chat box leaves the pad where it is', {
  tag: '@feature:chat',
}, async ({page}) => {
  await fillPad(page);
  // The caret is on the last line, far below the top of the pad: a reveal that
  // ran anyway would scroll the whole way down to it.
  await holdEditorAt(page, 0);

  await showChat(page);
  await page.locator('#chatinput').click();
  await setKeyboardHeight(page, KEYBOARD_HEIGHT);
  await waitForEditorToSettle(page);

  expect(await editorScrollY(page)).toBe(0);
});
