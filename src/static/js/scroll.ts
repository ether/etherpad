import {getBottomOfNextBrowserLine, getNextVisibleLine, getPosition, getPositionTopOfPreviousBrowserLine, getPreviousVisibleLine} from './caretPosition';
import {Position, RepModel, RepNode} from "./types/RepModel";


// The line the caret is on, taken from the editor's live DOM selection.
// rep only catches up with a click once the editor's idle work timer runs —
// up to 200ms after the pointer went down (handleClick arms it with atMost) —
// and this can run before that: tapping a line is what raises an on-screen
// keyboard. Scrolling for the line rep still points at would then bring a
// different line into view, e.g. the last one when the pad was just typed
// into, which looks exactly like a jump to the end of the pad.
//
// Exported because callers outside the editor need the very same answer — the
// pad asks whether the line being edited is on screen before it decides
// whether a change to the visible area has to bring it back (see
// pad_editbar.ts), and two lookups that could disagree would make that
// decision wrong.
export const focusedLineNode = (innerDoc: Document): HTMLElement | null => {
  const selection = innerDoc.defaultView?.getSelection();
  // The end the user moved to: for a selection extended over several lines
  // the anchor is the end that stayed where it was.
  const anchor = selection?.focusNode ?? selection?.anchorNode ?? null;
  // The node belongs to the editor's own document, so it cannot be tested
  // against this window's HTMLElement constructor — and an empty line holds
  // the selection on the line element itself, which instanceof would reject.
  let node: HTMLElement | null = anchor ?
    (anchor.nodeType === Node.ELEMENT_NODE ? anchor as HTMLElement : anchor.parentElement) :
    null;
  while (node && node.parentElement && node.parentElement.id !== 'innerdocbody') {
    node = node.parentElement;
  }
  return node?.parentElement?.id === 'innerdocbody' ? node : null;
};

class Scroll {
  private readonly outerWin: HTMLIFrameElement;
  private readonly doc: Document;
  private rootDocument: Document;
  private scrollSettings: any;
  // The keyboard reveal queued below, so that a second one replaces it instead
  // of piling up behind it.
  private pendingCaretReveal: ReturnType<typeof setTimeout>|null = null;
  // The editor documents the user-gesture listeners below are already on, so
  // that they are not added twice when the inner document is replaced.
  private readonly gestureWatchedDocs = new WeakSet<Document>();

  constructor(outerWin: HTMLIFrameElement) {
    // @ts-ignore
    this.scrollSettings = window.clientVars.scrollWhenFocusLineIsOutOfViewport;

    // DOM reference
    this.outerWin = outerWin;
    this.doc = this.outerWin.contentDocument!;
    this.rootDocument = document;
    this._watchUserGestures(this.doc);
    // The top-level page too: a pan that starts on the toolbar or on the page
    // around the editor is a takeover just as much as one inside the pad.
    this._watchUserGestures(this.rootDocument);
  }

  // A queued caret reveal loses to the user. It runs 150ms after something
  // outside the editor changed the visible area (an on-screen keyboard coming
  // in), and by then the user may have taken over the pad — dragging it up to
  // read earlier text, which iOS Safari turns into a page pan as often as into
  // a pad scroll. Scrolling for the caret then looks like the pad jumping back
  // by itself, every single time.
  //
  // Only gestures count here, never 'scroll': the pad scrolls itself
  // programmatically (the typing paths, the reveal itself), and cancelling on
  // those would defeat the reveal entirely. Pointer events are included so
  // that a mouse drag — the editor's scrollbar, a selection dragged out of the
  // visible area — counts as well; 'pointerdown' covers touch, pen and mouse
  // alike, so it does not double up with the touch listeners above.
  _watchUserGestures(doc: Document | null) {
    if (!doc || this.gestureWatchedDocs.has(doc)) return;
    this.gestureWatchedDocs.add(doc);
    const cancel = () => this.cancelPendingCaretReveal();
    ['touchstart', 'touchmove', 'wheel', 'pointerdown'].forEach((type) => {
      doc.addEventListener(type, cancel, {passive: true});
    });
  }

  cancelPendingCaretReveal() {
    if (this.pendingCaretReveal !== null) {
      clearTimeout(this.pendingCaretReveal);
      this.pendingCaretReveal = null;
    }
  }

  // `outerWin` is the ace_outer *iframe element*, not a window — this module is
  // bundled into the pad's top-level window and ace2_inner.ts hands us the
  // element. Scrolling therefore has to go through its contentWindow: calling
  // scrollTo()/scrollBy() on the element itself silently does nothing, because
  // an iframe element has no scrollable box of its own.
  _getOuterWin(): Window | null {
    return this.outerWin.contentWindow;
  };

  scrollWhenCaretIsInTheLastLineOfViewportWhenNecessary(rep: RepModel, isScrollableEvent: boolean, innerHeight: number) {
    // are we placing the caret on the line at the bottom of viewport?
    // And if so, do we need to scroll the editor, as defined on the settings.json?
    const shouldScrollWhenCaretIsAtBottomOfViewport =
      this.scrollSettings.scrollWhenCaretIsInTheLastLineOfViewport;
    if (shouldScrollWhenCaretIsAtBottomOfViewport) {
      // avoid scrolling when selection includes multiple lines --
      // user can potentially be selecting more lines
      // than it fits on viewport
      const multipleLinesSelected = rep.selStart[0] !== rep.selEnd[0];

      // avoid scrolling when pad loads
      if (isScrollableEvent && !multipleLinesSelected && this._isCaretAtTheBottomOfViewport(rep)) {
        // when scrollWhenFocusLineIsOutOfViewport.percentage is 0, pixelsToScroll is 0
        const pixelsToScroll = this._getPixelsRelativeToPercentageOfViewport(innerHeight);
        this._scrollYPage(pixelsToScroll);
      }
    }
  }

  scrollWhenPressArrowKeys(arrowUp: boolean, rep: RepModel, innerHeight: number) {
    // if percentageScrollArrowUp is 0, let the scroll to be handled as default, put the previous
    // rep line on the top of the viewport
    if (this._arrowUpWasPressedInTheFirstLineOfTheViewport(arrowUp, rep)) {
      const pixelsToScroll = this._getPixelsToScrollWhenUserPressesArrowUp(innerHeight);

      // by default, the browser scrolls to the middle of the viewport. To avoid the twist made
      // when we apply a second scroll, we made it immediately (without animation)
      this._scrollYPageWithoutAnimation(-pixelsToScroll);
    } else {
      this.scrollNodeVerticallyIntoView(rep, innerHeight);
    }
  }

  // The ace_inner iframe nested inside ace_outer, and its document — the one
  // the pad's lines live in. This module runs in the pad's top-level window, so
  // every caret measurement has to be made against that document rather than
  // the ambient one. Resolved on demand because browsers (Firefox in
  // particular) may replace an iframe's document after load.
  _getInnerFrame(): HTMLIFrameElement | null {
    return (this.doc.getElementsByName('ace_inner')[0] as HTMLIFrameElement) ?? null;
  };

  _getInnerDoc(): Document | null {
    const innerFrame = this._getInnerFrame();
    return innerFrame ? innerFrame.contentDocument : null;
  };

  _isCaretAtTheBottomOfViewport(rep: RepModel) {
    const innerDoc = this._getInnerDoc();
    if (!innerDoc) return false;
    // computing a line position using getBoundingClientRect() is expensive.
    // (obs: getBoundingClientRect() is called on caretPosition.getPosition())
    // To avoid that, we only call this function when it is possible that the
    // caret is in the bottom of viewport
    const caretLine = rep.selStart[0];
    const lineAfterCaretLine = caretLine + 1;
    const firstLineVisibleAfterCaretLine = getNextVisibleLine(lineAfterCaretLine, rep);
    const caretLineIsPartiallyVisibleOnViewport =
      this._isLinePartiallyVisibleOnViewport(caretLine, rep);
    const lineAfterCaretLineIsPartiallyVisibleOnViewport =
      this._isLinePartiallyVisibleOnViewport(firstLineVisibleAfterCaretLine, rep);
    if (caretLineIsPartiallyVisibleOnViewport || lineAfterCaretLineIsPartiallyVisibleOnViewport) {
      // check if the caret is in the bottom of the viewport
      const caretLinePosition = getPosition(innerDoc);
      // no caret in the pad (e.g. focus is outside the editor), so nothing to scroll to
      if (!caretLinePosition) return false;
      const viewportBottom = this._getViewPortTopBottom().bottom;
      const nextLineBottom = getBottomOfNextBrowserLine(caretLinePosition, rep, innerDoc);
      return nextLineBottom > viewportBottom;
    }
    return false;
  };

  _isLinePartiallyVisibleOnViewport(lineNumber: number, rep: RepModel){
    const lineNode = rep.lines.atIndex(lineNumber);
    const linePosition = this._getLineEntryTopBottom(lineNode);
    const lineTop = linePosition.top;
    const lineBottom = linePosition.bottom;
    const viewport = this._getViewPortTopBottom();
    const viewportBottom = viewport.bottom;
    const viewportTop = viewport.top;

    const topOfLineIsAboveOfViewportBottom = lineTop < viewportBottom;
    const bottomOfLineIsOnOrBelowOfViewportBottom = lineBottom >= viewportBottom;
    const topOfLineIsBelowViewportTop = lineTop >= viewportTop;
    const topOfLineIsAboveViewportBottom = lineTop <= viewportBottom;
    const bottomOfLineIsAboveViewportBottom = lineBottom <= viewportBottom;
    const bottomOfLineIsBelowViewportTop = lineBottom >= viewportTop;

    return (topOfLineIsAboveOfViewportBottom && bottomOfLineIsOnOrBelowOfViewportBottom) ||
      (topOfLineIsBelowViewportTop && topOfLineIsAboveViewportBottom) ||
      (bottomOfLineIsAboveViewportBottom && bottomOfLineIsBelowViewportTop);
  };

  _getViewPortTopBottom() {
    const theTop = this.getScrollY();
    const doc = this.doc;
    const height = doc.documentElement.clientHeight; // includes padding

    // we have to get the exactly height of the viewport.
    // So it has to subtract all the values which changes
    // the viewport height (E.g. padding, position top)
    const viewportExtraSpacesAndPosition =
      this._getEditorPositionTop() + this._getPaddingTopAddedWhenPageViewIsEnable();
    return {
      top: theTop,
      bottom: (theTop + height - viewportExtraSpacesAndPosition),
    };
  };

  _getEditorPositionTop() {
    const editor = document.getElementsByTagName('iframe');
    const editorPositionTop = editor[0].offsetTop;
    return editorPositionTop;
  };

  _getPaddingTopAddedWhenPageViewIsEnable() {
    const aceOuter = this.rootDocument.getElementsByName('ace_outer');
    const aceOuterPaddingTop = parseInt($(aceOuter).css('padding-top'));
    return aceOuterPaddingTop;
  };

  _getScrollXY() {
    const win = this._getOuterWin();
    const odoc = this.doc;
    if (win && typeof (win.pageYOffset) === 'number') {
      return {
        x: win.pageXOffset,
        y: win.pageYOffset,
      };
    }
    const docel = odoc.documentElement;
    if (docel && typeof (docel.scrollTop) === 'number') {
      return {
        x: docel.scrollLeft,
        y: docel.scrollTop,
      };
    }
    return {x: 0, y: 0};
  };

  getScrollX() {
    return this._getScrollXY().x;
  };

 getScrollY () {
    return this._getScrollXY().y;
  };

  setScrollX(x: number) {
    this.setScrollXY(x, this.getScrollY());
  };

  setScrollY(y: number) {
    this.setScrollXY(this.getScrollX(), y);
  };

  setScrollXY(x: number, y: number) {
    const win = this._getOuterWin();
    if (win) win.scrollTo(x, y);
  };

  _isCaretAtTheTopOfViewport(rep: RepModel) {
    const innerDoc = this._getInnerDoc();
    if (!innerDoc) return false;
    const caretLine = rep.selStart[0];
    const linePrevCaretLine = caretLine - 1;
    const firstLineVisibleBeforeCaretLine =
      getPreviousVisibleLine(linePrevCaretLine, rep);
    const caretLineIsPartiallyVisibleOnViewport =
      this._isLinePartiallyVisibleOnViewport(caretLine, rep);
    const lineBeforeCaretLineIsPartiallyVisibleOnViewport =
      this._isLinePartiallyVisibleOnViewport(firstLineVisibleBeforeCaretLine, rep);
    if (caretLineIsPartiallyVisibleOnViewport || lineBeforeCaretLineIsPartiallyVisibleOnViewport) {
      const caretLinePosition = getPosition(innerDoc); // get the position of the browser line
      // no caret in the pad (e.g. focus is outside the editor), so nothing to scroll to
      if (!caretLinePosition) return false;
      const viewportPosition = this._getViewPortTopBottom();
      const viewportTop = viewportPosition.top;
      const viewportBottom = viewportPosition.bottom;
      const caretLineIsBelowViewportTop = caretLinePosition.bottom >= viewportTop;
      const caretLineIsAboveViewportBottom = caretLinePosition.top < viewportBottom;
      const caretLineIsInsideOfViewport =
        caretLineIsBelowViewportTop && caretLineIsAboveViewportBottom;
      if (caretLineIsInsideOfViewport) {
        const prevLineTop = getPositionTopOfPreviousBrowserLine(caretLinePosition, rep, innerDoc);
        const previousLineIsAboveViewportTop = prevLineTop < viewportTop;
        return previousLineIsAboveViewportTop;
      }
    }
    return false;
  };

  // By default, when user makes an edition in a line out of viewport, this line goes
// to the edge of viewport. This function gets the extra pixels necessary to get the
// caret line in a position X relative to Y% viewport.
  _getPixelsRelativeToPercentageOfViewport(innerHeight: number, aboveOfViewport?: boolean) {
      let pixels = 0;
      const scrollPercentageRelativeToViewport = this._getPercentageToScroll(aboveOfViewport);
      if (scrollPercentageRelativeToViewport > 0 && scrollPercentageRelativeToViewport <= 1) {
        pixels = parseInt(String(innerHeight * scrollPercentageRelativeToViewport));
      }
      return pixels;
    };

  // we use different percentages when change selection. It depends on if it is
// either above the top or below the bottom of the page
  _getPercentageToScroll(aboveOfViewport: boolean|undefined) {
    let percentageToScroll = this.scrollSettings.percentage.editionBelowViewport;
    if (aboveOfViewport) {
      percentageToScroll = this.scrollSettings.percentage.editionAboveViewport;
    }
    return percentageToScroll;
  };

  _getPixelsToScrollWhenUserPressesArrowUp(innerHeight: number) {
    let pixels = 0;
    const percentageToScrollUp = this.scrollSettings.percentageToScrollWhenUserPressesArrowUp;
    if (percentageToScrollUp > 0 && percentageToScrollUp <= 1) {
      pixels = parseInt(String(innerHeight * percentageToScrollUp));
    }
    return pixels;
  };

  _scrollYPage(pixelsToScroll: number) {
    const durationOfAnimationToShowFocusline = this.scrollSettings.duration;
    if (durationOfAnimationToShowFocusline) {
      this._scrollYPageWithAnimation(pixelsToScroll, durationOfAnimationToShowFocusline);
    } else {
      this._scrollYPageWithoutAnimation(pixelsToScroll);
    }
  };

  _scrollYPageWithoutAnimation(pixelsToScroll: number) {
    const win = this._getOuterWin();
    if (win) win.scrollBy(0, pixelsToScroll);
  };

  _scrollYPageWithAnimation(pixelsToScroll: number, durationOfAnimationToShowFocusline: number) {
      const outerDocBody = this.doc.getElementById('outerdocbody');

      // it works on later versions of Chrome
      const $outerDocBody = $(outerDocBody!);
      this._triggerScrollWithAnimation(
        $outerDocBody, pixelsToScroll, durationOfAnimationToShowFocusline);

      // it works on Firefox and earlier versions of Chrome
      const $outerDocBodyParent = $outerDocBody.parent();
      this._triggerScrollWithAnimation(
        $outerDocBodyParent, pixelsToScroll, durationOfAnimationToShowFocusline);
    };

  _triggerScrollWithAnimation($elem:any, pixelsToScroll: number, durationOfAnimationToShowFocusline: number) {
      // clear the queue of animation
      $elem.stop('scrollanimation');
      $elem.animate({
        scrollTop: `+=${pixelsToScroll}`,
      }, {
        duration: durationOfAnimationToShowFocusline,
        queue: 'scrollanimation',
      }).dequeue('scrollanimation');
    };



  // scrollToPadEnd: when the caret is below the viewport, jump to the end of
  // the pad (the typing behavior, see PR #4639) or only scroll far enough to
  // bring the caret line into view. The latter is for callers outside the
  // editor — e.g. the on-screen keyboard opening shrinks the visible area —
  // where jumping to the end would take the user past the line they were
  // editing.
  scrollNodeVerticallyIntoView(rep: RepModel, innerHeight: number, scrollToPadEnd = true) {
    const innerDoc = this._getInnerDoc();
    if (!innerDoc) return;
    // A caller outside the editor does not care about the editor's own
    // viewport: what matters is the part of the window left between the bars
    // pinned over the editor, which the measurements below know nothing about.
    // Measure that directly instead. The timer is the one the typing paths use,
    // as the line might not be fully rendered onto the pad yet.
    if (!scrollToPadEnd) {
      // One reveal at a time: the bars can change size repeatedly while they
      // are being laid out, and each queued callback would scroll for a
      // selection that has since moved.
      this.cancelPendingCaretReveal();
      // The inner document can be replaced after load, so it is watched from
      // here too rather than only once at construction time.
      this._watchUserGestures(innerDoc);
      this.pendingCaretReveal = setTimeout(() => {
        this.pendingCaretReveal = null;
        // The timer runs 150ms after whatever changed the layout, by which
        // time the keyboard may be closed again, or may have been opened for
        // an input outside the editor (the chat box). Scrolling then would
        // take the user back to an edit they are no longer looking at.
        if (!this.rootDocument.body.classList.contains('keyboard-open')) return;
        const focused = this.rootDocument.activeElement;
        if (focused && (focused.tagName === 'TEXTAREA' || focused.tagName === 'INPUT')) {
          return;
        }
        this._scrollCaretLineIntoVisibleArea(rep);
      }, 150);
      return;
    }
    const viewport = this._getViewPortTopBottom();

    // when the selection changes outside of the viewport the browser automatically scrolls the line
    // to inside of the viewport. Tested on IE, Firefox, Chrome in releases from 2015 until now
    // So, when the line scrolled gets outside of the viewport we let the browser handle it.
    const linePosition = getPosition(innerDoc);
    if (linePosition) {
      const distanceOfTopOfViewport = linePosition.top - viewport.top;
      const distanceOfBottomOfViewport = viewport.bottom - linePosition.bottom - linePosition.height;
      const caretIsAboveOfViewport = distanceOfTopOfViewport < 0;
      const caretIsBelowOfViewport = distanceOfBottomOfViewport < 0;
      if (caretIsAboveOfViewport) {
        const pixelsToScroll =
          distanceOfTopOfViewport - this._getPixelsRelativeToPercentageOfViewport(innerHeight, true);
        this._scrollYPage(pixelsToScroll);
      } else if (caretIsBelowOfViewport) {
        // setTimeout is required here as line might not be fully rendered onto the pad
        setTimeout(() => {
          const outer = this._getOuterWin();
          // scroll to the very end of the pad outer. The inner frame is as tall
          // as the whole document, so its scrollHeight is the end of the pad;
          // scrollTo() clamps to the outer frame's maximum scroll offset.
          if (outer) outer.scrollTo(0, innerDoc.documentElement.scrollHeight);
        }, 150);
        // if the above setTimeout and functionality is removed then hitting an enter
        // key while on the last line wont be an optimal user experience
        // Details at: https://github.com/ether/etherpad-lite/pull/4639/files
      }
    }
  };

  // Scroll just far enough that what is being edited sits in the part of the
  // window the user can still see, and no further — in particular never
  // to the end of the pad, which would take them past the line they were
  // editing. Used when something outside the editor changed that part of the
  // window, e.g. an on-screen keyboard opening.
  //
  // The typing paths cannot be reused as they are: the editor document's
  // viewport runs underneath the bars the keyboard pins over it. So measure
  // what is being edited against the editor iframe's rectangle, which
  // layout.css lays out inside exactly the space those bars leave.
  _scrollCaretLineIntoVisibleArea(rep: RepModel) {
    // The timer above gives time for the selection to move or disappear.
    if (!rep.selStart) return;
    const innerFrame = this._getInnerFrame();
    const innerDoc = innerFrame?.contentDocument ?? null;
    if (!innerFrame || !innerDoc) return;
    const lineNode = this._getFocusedLineNode(innerDoc) ?? this._getRepFocusLineNode(rep);
    if (!lineNode) return;
    // Window coordinates. Each rectangle is relative to its own viewport and
    // they compose by simple addition.
    const editorRect = this.outerWin.getBoundingClientRect();
    const innerRect = innerFrame.getBoundingClientRect();
    const lineRect = lineNode.getBoundingClientRect();
    let lineTop = editorRect.top + innerRect.top + lineRect.top;
    let lineBottom = lineTop + lineRect.height;
    // A long paragraph wraps onto more rows than fit between the bars. Bring
    // the row the caret is on into view instead of the whole block: aligning
    // the bottom of a block taller than the band would push the row being
    // edited back off the top. Only then — a block that fits is brought into
    // view whole, as before.
    if (lineRect.height > editorRect.height) {
      const rowRect = this._getCaretRowRect(innerDoc);
      if (rowRect) {
        lineTop = editorRect.top + innerRect.top + rowRect.top;
        lineBottom = lineTop + rowRect.height;
      }
    }
    let pixelsToScroll = 0;
    if (lineBottom > editorRect.bottom) pixelsToScroll = lineBottom - editorRect.bottom;
    else if (lineTop < editorRect.top) pixelsToScroll = lineTop - editorRect.top;
    if (pixelsToScroll !== 0) this._scrollYPage(pixelsToScroll);
  };

  _getFocusedLineNode(innerDoc: Document): HTMLElement | null {
    return focusedLineNode(innerDoc);
  };

  // The box of the rendered row the caret sits on, in the editor document's
  // coordinates, or null when it cannot be measured.
  _getCaretRowRect(innerDoc: Document): {top: number; height: number}|null {
    const selection = innerDoc.defaultView?.getSelection();
    const focusNode = selection?.focusNode;
    if (!selection || !focusNode) return null;
    const range = innerDoc.createRange();
    try {
      range.setStart(focusNode, selection.focusOffset);
      range.setEnd(focusNode, selection.focusOffset);
    } catch {
      return null;
    }
    const rect = range.getBoundingClientRect();
    if (rect.height > 0) return {top: rect.top, height: rect.height};
    // No box of its own: the browser parked the caret in an empty text node,
    // which is where both engines put it when a wrapped paragraph is tapped.
    // What it reports there is no use either — Chromium says top 0, Firefox
    // the top of the row below — so the row is recovered from the line
    // instead. Without one the caller falls back to the whole block, and for a
    // paragraph taller than the screen that pushes the row being edited out of
    // sight.
    const lineNode = focusedLineNode(innerDoc);
    if (!lineNode) return null;
    // Where the caret sits in the line's text. Counted rather than read off
    // the node, because the node holding it may hold no text at all — or be
    // the line itself, when a blank line was tapped.
    const before = innerDoc.createRange();
    let caretOffset = -1;
    try {
      before.setStart(lineNode, 0);
      before.setEnd(focusNode, selection.focusOffset);
      caretOffset = before.toString().length;
    } catch {
      return null;
    }
    return this._getRowRectAtTextOffset(innerDoc, lineNode, caretOffset);
  };

  // The box of the row of `lineNode` holding the character at `offset` in the
  // line's text, or the one before it when the line has no character there —
  // the caret sits at its end. Every row of a line is the same height, so any
  // character on it answers for the row.
  _getRowRectAtTextOffset(innerDoc: Document, lineNode: HTMLElement,
      offset: number): {top: number; height: number}|null {
    const texts: Text[] = [];
    const walker = innerDoc.createTreeWalker(lineNode, NodeFilter.SHOW_TEXT);
    while (walker.nextNode()) texts.push(walker.currentNode as Text);
    const range = innerDoc.createRange();
    // Forwards first, so that a caret at the end of the line still gets a row.
    for (const at of [offset, offset - 1]) {
      let start = 0;
      for (const text of texts) {
        const end = start + text.data.length;
        if (at < start || at >= end) {
          start = end;
          continue;
        }
        try {
          range.setStart(text, at - start);
          range.setEnd(text, at - start + 1);
        } catch {
          break;
        }
        const rect = range.getBoundingClientRect();
        if (rect.height > 0) return {top: rect.top, height: rect.height};
        break;
      }
    }
    return null;
  };

  // Fallback for when there is no selection inside the editor to read (focus
  // somewhere else on the page), where rep is all there is.
  _getRepFocusLineNode(rep: RepModel): HTMLElement | null {
    const focusLine = rep.selFocusAtStart ? rep.selStart[0] : rep.selEnd[0];
    // RepModel types the DOM nodes loosely (see types/RepModel.ts).
    const lineNode = rep.lines.atIndex(focusLine)?.lineNode as unknown as HTMLElement|undefined;
    return lineNode ?? null;
  };

  _partOfRepLineIsOutOfViewport(viewportPosition: Position, rep: RepModel) {
    const focusLine = (rep.selFocusAtStart ? rep.selStart[0] : rep.selEnd[0]);
    const line = rep.lines.atIndex(focusLine);
    const linePosition = this._getLineEntryTopBottom(line);
    const lineIsAboveOfViewport = linePosition.top < viewportPosition.top;
    const lineIsBelowOfViewport = linePosition.bottom > viewportPosition.bottom;

    return lineIsBelowOfViewport || lineIsAboveOfViewport;
  };

  _getLineEntryTopBottom(entry: RepNode, destObj?: Position) {
    const dom = entry.lineNode;
    const top = dom.offsetTop;
    const height = dom.offsetHeight;
    const obj = (destObj || {}) as Position;
    obj.top = top;
    obj.bottom = (top + height);
    return obj;
  };

  _arrowUpWasPressedInTheFirstLineOfTheViewport(arrowUp: boolean, rep: RepModel) {
    const percentageScrollArrowUp = this.scrollSettings.percentageToScrollWhenUserPressesArrowUp;
    return percentageScrollArrowUp && arrowUp && this._isCaretAtTheTopOfViewport(rep);
  };

  getVisibleLineRange(rep: RepModel) {
    const viewport = this._getViewPortTopBottom();
    // console.log("viewport top/bottom: %o", viewport);
    const obj = {} as Position;
    const self = this;
    const start = rep.lines.search((e) => self._getLineEntryTopBottom(e, obj).bottom > viewport.top);
    // return the first line that the top position is greater or equal than
    // the viewport. That is the first line that is below the viewport bottom.
    // So the line that is in the bottom of the viewport is the very previous one.
    let end = rep.lines.search((e) => self._getLineEntryTopBottom(e, obj).top >= viewport.bottom);
    if (end < start) end = start; // unlikely
    // top.console.log(start+","+(end -1));
    return [start, end - 1];
  };

  getVisibleCharRange(rep: RepModel) {
    const lineRange = this.getVisibleLineRange(rep);
    return [rep.lines.offsetOfIndex(lineRange[0]), rep.lines.offsetOfIndex(lineRange[1])];
  };
}

export default Scroll
