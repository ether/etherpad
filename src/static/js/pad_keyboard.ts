'use strict';

/*
 * Keeps the pad inside the visible part of the screen while an on-screen
 * keyboard is open.
 *
 * iOS Safari (and Chrome on Android) don't make the page smaller for the
 * keyboard. They only shrink the visual viewport and then pan the page to the
 * caret, which moves the toolbar off the top of the screen. While the keyboard
 * is open we size the pad to the visual viewport and follow its position, so
 * the toolbar stays at the top and the text ends right above the keyboard.
 */

// Ignore small differences, e.g. browser bars sliding in and out.
const MIN_KEYBOARD_HEIGHT = 150;

// Scrolls the editor when the keyboard has covered the line being edited.
const showCaret = () => {
  const outerFrame = document.querySelector<HTMLIFrameElement>('iframe[name="ace_outer"]');
  if (outerFrame == null || document.activeElement !== outerFrame) return;
  const outerWin = outerFrame.contentWindow;
  const innerFrame =
      outerFrame.contentDocument?.querySelector<HTMLIFrameElement>('iframe[name="ace_inner"]');
  const selection = innerFrame?.contentDocument?.getSelection();
  if (outerWin == null || innerFrame == null || !selection || selection.rangeCount === 0) return;
  const range = selection.getRangeAt(0);
  // An empty line has no text rectangle, so fall back to the line itself.
  const node = range.startContainer;
  const element = node.nodeType === Node.ELEMENT_NODE ? node as Element : node.parentElement;
  const rect = range.getClientRects()[0] || element?.getBoundingClientRect();
  if (rect == null) return;
  const frameTop = innerFrame.getBoundingClientRect().top;
  const top = frameTop + rect.top;
  const bottom = frameTop + rect.bottom;
  const height = outerWin.document.documentElement.clientHeight;
  const margin = 10;
  if (bottom + margin > height) outerWin.scrollBy(0, bottom + margin - height);
  else if (top < 0) outerWin.scrollBy(0, top - margin);
};

export const init = () => {
  const viewport = window.visualViewport;
  if (viewport == null) return;
  const {body, documentElement} = document;
  let lastHeight = 0;

  const update = () => {
    const covered = documentElement.clientHeight - viewport.height;
    // A pinch zoom also shrinks the visual viewport; leave the page alone then.
    const open = covered >= MIN_KEYBOARD_HEIGHT && viewport.scale < 1.05;
    body.classList.toggle('keyboard-open', open);
    if (!open) {
      lastHeight = 0;
      body.style.removeProperty('--visible-height');
      body.style.removeProperty('--visible-top');
      return;
    }
    body.style.setProperty('--visible-height', `${viewport.height}px`);
    body.style.setProperty('--visible-top', `${viewport.pageTop}px`);
    if (viewport.height !== lastHeight) {
      lastHeight = viewport.height;
      requestAnimationFrame(showCaret);
    }
  };

  viewport.addEventListener('resize', update);
  viewport.addEventListener('scroll', update);
  update();
};
