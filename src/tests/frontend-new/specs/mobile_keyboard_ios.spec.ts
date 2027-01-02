import {expect, Page, test} from '@playwright/test';
import {
  clearPadContent, goToNewPad, writeToPad,
} from '../helper/padHelper';

// What a real iPhone (iOS 26 Safari) showed while testing "Keep the toolbar
// fixed on mobile" (#8597), none of which the desktop stand-in tests cover:
//
//  - dragging the pad up to read earlier text snapped it back to the caret
//    line about a second later, every time;
//  - right after the keyboard opened, the bottom bar stayed behind the
//    keyboard's suggestion strip for seconds;
//  - the two pinned bars lagged behind a pan and jumped when it ended.
//
// As for mobile_keyboard_toolbar.spec.ts, the Visual Viewport API is stood in
// for before the pad loads so the same numbers can be produced everywhere. The
// helpers are deliberately duplicated rather than shared: this file describes
// what iOS does *between* the events the other spec drives.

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
    // The same geometry, changed with no event at all. This is what iOS does
    // while the keyboard, its suggestion strip and the accessory bar animate
    // in: `resize` arrives part way through, and often nothing at all once the
    // animation has finished.
    Object.defineProperty(window, '__setFakeViewportSilently', {
      configurable: true,
      value: (changes: FakeViewport) => {
        if (changes.height !== undefined) state.height = changes.height;
        if (changes.scale !== undefined) state.scale = changes.scale;
        if (changes.offsetTop !== undefined) state.offsetTop = changes.offsetTop;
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

// How far the editor (the ace_outer document) is scrolled.
const editorScrollY = (page: Page) => page.evaluate(() => {
  const outerFrame = document.getElementsByName('ace_outer')[0] as HTMLIFrameElement;
  return outerFrame.contentWindow!.scrollY;
});

// A finger going down in the pad, and then moving: what a drag looks like to
// the page. Dispatched rather than synthesised through the touchscreen API so
// that it lands on the editor's own documents, which is where the pad listens.
const touchPad = async (page: Page, type: 'touchstart'|'touchmove') => page.evaluate((kind) => {
  const outerFrame = document.getElementsByName('ace_outer')[0] as HTMLIFrameElement;
  const outerDoc = outerFrame.contentWindow!.document;
  const innerFrame = outerDoc.getElementsByName('ace_inner')[0] as HTMLIFrameElement;
  const innerDoc = innerFrame.contentWindow!.document;
  innerDoc.dispatchEvent(new Event(kind, {bubbles: true}));
  outerDoc.dispatchEvent(new Event(kind, {bubbles: true}));
}, type);

// A pointer going down somewhere on the page itself — the toolbar, or the
// space around the editor — rather than inside the pad. Dispatched on the
// top-level document, which is where such a gesture lands.
const pointerDownOnPage = async (page: Page) => page.evaluate(() => {
  document.dispatchEvent(new Event('pointerdown', {bubbles: true}));
});

// Where a pad line sits in window coordinates. The lines live in the ace_inner
// iframe nested inside ace_outer, so the two frames' rectangles have to be
// walked up to end up in the same coordinates as everything else here.
const lineBox = async (page: Page, label: string) => page.evaluate((text) => {
  const outerFrame = document.getElementsByName('ace_outer')[0] as HTMLIFrameElement;
  const outerWin = outerFrame.contentWindow!;
  const innerFrame = outerWin.document.getElementsByName('ace_inner')[0] as HTMLIFrameElement;
  const innerWin = innerFrame.contentWindow!;
  const lines = [...innerWin.document.querySelectorAll('#innerdocbody > div')] as HTMLElement[];
  const line = lines.find((l) => l.textContent?.trim() === text);
  if (!line) throw new Error(`no line labelled "${text}"`);
  const rect = line.getBoundingClientRect();
  const top = outerFrame.getBoundingClientRect().top +
      innerFrame.getBoundingClientRect().top + rect.top;
  return Math.round(top);
}, label);

// Scroll the editor until the line `label` sits at absolute position y in the
// window, corrected until it stays there (the editor keeps working after the
// last thing a test does to it — see waitForEditorToSettle).
const scrollLineToWindowY = async (page: Page, label: string, y: number) => {
  for (let attempt = 0; attempt < 20; attempt++) {
    const top = await lineBox(page, label);
    if (Math.abs(top - y) <= 1) {
      await waitForEditorToSettle(page);
      if (Math.abs((await lineBox(page, label)) - y) <= 1) return;
    }
    await page.evaluate((delta) => {
      const outerFrame = document.getElementsByName('ace_outer')[0] as HTMLIFrameElement;
      outerFrame.contentWindow!.scrollBy(0, delta);
    }, top - y);
  }
  throw new Error(`line "${label}" never settled at ${y}px`);
};

// Wait until the editor has stopped moving on its own, and keeps still (see
// mobile_keyboard_toolbar.spec.ts for why sampling beats guessing a duration).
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

const LINE_COUNT = 40;

// How much of the window the fake keyboard covers here. Leaves a band of
// 420px, which fits about a dozen lines — enough for 40 lines to overflow it
// several times over.
const KEYBOARD_HEIGHT = 380;

// A pad long enough to overflow the space the keyboard leaves behind. Ends
// with the caret on the last line, the way typing does.
const fillPad = async (page: Page) => {
  await clearPadContent(page);
  await writeToPad(page, Array.from({length: LINE_COUNT}, (_v, i) => `line ${i + 1}`).join('\n'));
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

// Symptom 1: dragging the pad up to read earlier text snapped it back to the
// caret line about a second later, every time. On iOS a drag that reaches the
// pad's scroll limit — or any page pan — moves the visual viewport and fires
// visualViewport 'scroll'. A pan does not change the band the editor gets (the
// body is pinned at --viewport-top with the bars), so it must never count as
// "the caret went out of sight".
test('panning the page with the keyboard open does not drag the pad back to the caret',
    async ({page}) => {
      await fillPad(page);
      await setKeyboardHeight(page, KEYBOARD_HEIGHT);
      await waitForEditorToSettle(page);
      // The caret is on the last line, at the very bottom of the pad, and the
      // reveal above brought it into view — so a pan from here sees the caret
      // on screen, which is exactly when the old code decided to bring it back.
      // Asserted rather than assumed: with the keyboard open the pad has been
      // scrolled down to reach that line.
      expect(await editorScrollY(page)).toBeGreaterThan(0);

      // On the phone the pan and the drag that follows it are one gesture: the
      // visual viewport moves while the finger is already dragging the pad. So
      // both happen in the same turn of the event loop, before any timer can
      // have run (the reveal waits 150ms, see scroll.ts).
      await page.evaluate(({distance}) => {
        const set = (window as unknown as {__setFakeViewport: (changes: FakeViewport) => void})
            .__setFakeViewport;
        // A pan: only the visible area moves, the keyboard covers the same amount.
        set({offsetTop: distance});
        // ...and the user drags the pad up, away from the caret.
        const outerFrame = document.getElementsByName('ace_outer')[0] as HTMLIFrameElement;
        outerFrame.contentWindow!.scrollTo(0, 0);
      }, {distance: KEYBOARD_HEIGHT});

      // Well past the delay the reveal runs on (see scroll.ts), and past the
      // point where anything could still have been queued.
      await page.waitForTimeout(1000);
      expect(await editorScrollY(page)).toBe(0);
    });

// The other half of symptom 1: whatever is queued has to lose to the user. The
// reveal runs on a timer 150ms after the keyboard opened, and a finger going
// down in the pad in that moment means the user has taken over.
test('a touch in the pad cancels the caret reveal the keyboard just queued',
    async ({page}) => {
      await fillPad(page);
      // Put the caret on a middle line, not the last one.
      const lines = page.frameLocator('iframe[name="ace_outer"]')
          .frameLocator('iframe[name="ace_inner"]').locator('#innerdocbody > div');
      await lines.nth(24).click();
      // Low in the window: perfectly visible while the keyboard is closed, and
      // exactly where the keyboard will cover once it opens.
      await scrollLineToWindowY(page, 'line 25', 600);
      const before = await editorScrollY(page);

      await setKeyboardHeight(page, KEYBOARD_HEIGHT);
      // The finger comes down while the reveal is still waiting for its timer.
      await page.waitForTimeout(60);
      await touchPad(page, 'touchstart');
      await page.waitForTimeout(200);
      await touchPad(page, 'touchmove');
      await page.waitForTimeout(800);

      expect(await editorScrollY(page)).toBe(before);
    });

// Symptom 2: iOS fires visualViewport 'resize' while the keyboard, its
// suggestion strip and the accessory bar are still animating in, and often
// fires nothing at all once that has finished. Sampling only on events then
// publishes the first, too small, height and the bottom bar stays behind the
// keyboard until some later event happens to come along.
test('the keyboard inset follows a keyboard that finishes animating in silently',
    async ({page}) => {
      await fillPad(page);

      // The keyboard starts coming in — this is the `resize` event — and the
      // rest of the animation happens with no event at all, in the same turn of
      // the event loop so that no frame can have been sampled in between.
      await page.evaluate((keyboardHeight) => {
        const set = (window as unknown as {__setFakeViewport: (changes: FakeViewport) => void})
            .__setFakeViewport;
        const setSilently =
            (window as unknown as {__setFakeViewportSilently: (c: FakeViewport) => void})
                .__setFakeViewportSilently;
        set({height: window.innerHeight - 120});
        setSilently({height: window.innerHeight - keyboardHeight});
      }, KEYBOARD_HEIGHT);

      // The final geometry is published even though nothing announced it.
      await expect.poll(async () => page.evaluate(() => parseInt(
          getComputedStyle(document.body).getPropertyValue('--keyboard-inset'), 10)),
          {timeout: 3000, message: '--keyboard-inset reaches the final keyboard height'})
          .toBe(KEYBOARD_HEIGHT);
    });


// The keyboard reports its height in steps, and the step that matters can
// arrive silently long after the movement has looked finished: iOS animates
// the keyboard, then its suggestion strip, then the accessory bar, and often
// announces none of the later ones. Sampling that stops as soon as a few frames
// agree therefore publishes an intermediate height and leaves the bottom bar
// behind the keyboard for good.
test('the keyboard inset follows a final height that arrives many frames after the resize',
    async ({page}) => {
      await fillPad(page);

      // The keyboard starts coming in — this is the `resize` event — and the
      // rest of the animation happens with no event at all, well past the ten
      // frames a "nothing moved" heuristic would have waited for (~170ms at
      // 60fps, against a one second sampling window).
      await page.evaluate(async (keyboardHeight) => {
        const set = (window as unknown as {__setFakeViewport: (changes: FakeViewport) => void})
            .__setFakeViewport;
        const setSilently =
            (window as unknown as {__setFakeViewportSilently: (c: FakeViewport) => void})
                .__setFakeViewportSilently;
        set({height: window.innerHeight - 120});
        // Wait on wall clock, not a fixed frame count: the resampling window is
        // 1000ms of wall clock, so a frame-counted wait overshoots it on a slow
        // runner (30 frames take ~1s at 30fps) and the silent change then lands
        // after sampling has stopped. Both conditions must hold before the
        // silent change: at least 12 frames (clearly past the ten unchanged
        // frames an older heuristic gave up on, ~170ms at 60fps) AND at least
        // 250ms elapsed. The 5000ms cap only stops the test hanging; hitting it
        // first is a failure, not something to carry on past.
        const startedAt = Date.now();
        let frames = 0;
        while (!(frames >= 12 && Date.now() - startedAt >= 250)) {
          if (Date.now() - startedAt > 5000) {
            throw new Error(
                `keyboard inset wait timed out after ${frames} frames and ` +
                `${Date.now() - startedAt}ms without reaching 12 frames and 250ms`);
          }
          await new Promise((resolve) => requestAnimationFrame(resolve));
          frames++;
        }
        setSilently({height: window.innerHeight - keyboardHeight});
      }, KEYBOARD_HEIGHT);

      // The final geometry is published even though nothing announced it, and
      // not a moment before the change happened.
      await expect.poll(async () => page.evaluate(() => parseInt(
          getComputedStyle(document.body).getPropertyValue('--keyboard-inset'), 10)),
          {timeout: 3000, message: '--keyboard-inset reaches the final keyboard height'})
          .toBe(KEYBOARD_HEIGHT);
    });

// The other half of symptom 1, for the gestures that do not happen inside the
// editor: a pan started on the toolbar, or the editor's scrollbar dragged with
// a mouse. Both are the user taking over, so both have to beat a reveal that
// is still waiting for its timer.
test('a pointer down on the page cancels the caret reveal the keyboard just queued',
    async ({page}) => {
      await fillPad(page);
      // Put the caret on a middle line, not the last one.
      const lines = page.frameLocator('iframe[name="ace_outer"]')
          .frameLocator('iframe[name="ace_inner"]').locator('#innerdocbody > div');
      await lines.nth(24).click();
      // Low in the window: perfectly visible while the keyboard is closed, and
      // exactly where the keyboard will cover once it opens.
      await scrollLineToWindowY(page, 'line 25', 600);
      const before = await editorScrollY(page);

      await setKeyboardHeight(page, KEYBOARD_HEIGHT);
      // The pointer goes down outside the editor while the reveal is still
      // waiting for its timer.
      await page.waitForTimeout(60);
      await pointerDownOnPage(page);
      await page.waitForTimeout(800);

      expect(await editorScrollY(page)).toBe(before);
    });
