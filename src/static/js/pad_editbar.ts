// @ts-nocheck
'use strict';

/**
 * This code is mostly from the old Etherpad. Please help us to comment this code.
 * This helps other people to understand this code better and helps them to improve it.
 * TL;DR COMMENTS ON THIS FILE ARE HIGHLY APPRECIATED
 */

/**
 * Copyright 2009 Google Inc.
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *      http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS-IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

const hooks = require('./pluginfw/hooks');
import {getHomeUrl} from './getHomeUrl';
import {focusedLineNode} from './scroll';
import {getReturnToPadUrl} from './timesliderReturnUrl';
import padutils from "./pad_utils";
const padeditor = require('./pad_editor').padeditor;
const padsavedrevs = require('./pad_savedrevs');
const _ = require('underscore');
require('./vendors/nice-select');

// Height of one of the two pinned bars, or 0 when the pad does not show it
// (?showControls / ?showMenuRight hide them): an element that is not rendered
// has no box, and reserving space for a bar that isn't there would leave the
// editor short of the keyboard.
const renderedHeight = (selector: string): number => {
  const element = document.querySelector(selector);
  return element ? Math.round(element.getBoundingClientRect().height) : 0;
};

// Whether the on-screen keyboard, if one is open, is there for a text field
// other than the pad: the chat box, a popup's input, a plugin's field. Asked
// the other way round (is the pad focused?), a tap on a button — the chat
// icon, a toolbar button — would count as leaving the pad, and bring the
// bottom bar back in the middle of that very tap; the chat icon sits on the
// editor's box, so it moves with the bar and the tap would miss it.
const keyboardIsForAnotherField = (): boolean => {
  const element = document.activeElement;
  if (!element || element === document.body) return false;
  return element.matches(
      'textarea, select, [contenteditable]:not([contenteditable="false"]), ' +
      'input:not([type="button"], [type="submit"], [type="reset"], [type="checkbox"], ' +
      '[type="radio"], [type="range"], [type="color"], [type="file"], [type="image"], ' +
      '[type="hidden"])');
};

// Whether the line being edited is on screen at this very moment, i.e. inside
// the box layout.css leaves the editor between the two pinned bars. Overlap,
// not containment: a paragraph taller than the screen is never contained in
// it, and what has to come back is the row the caret is on.
//
// False when there is nothing being edited to bring back, or when it cannot be
// found: moving the pad is only ever justified by a change that took the line
// out of sight, so an unanswered question must not be read as "it did".
const caretIsOnScreen = (): boolean => {
  const outerFrame = document.getElementsByName('ace_outer')[0];
  const innerFrame = outerFrame?.contentDocument?.getElementsByName('ace_inner')[0];
  const innerDoc = innerFrame?.contentDocument;
  if (!outerFrame || !innerFrame || !innerDoc) return false;
  const lineNode = focusedLineNode(innerDoc);
  if (!lineNode) return false;
  // Window coordinates: each rectangle is relative to its own viewport, and
  // they compose by simple addition.
  const editorBox = outerFrame.getBoundingClientRect();
  const lineBox = lineNode.getBoundingClientRect();
  const top = editorBox.top + innerFrame.getBoundingClientRect().top + lineBox.top;
  return top + lineBox.height >= editorBox.top && top <= editorBox.bottom;
};

class ToolbarItem {
  constructor(element) {
    this.$el = element;
  }

  getCommand() {
    return this.$el.attr('data-key');
  }

  getValue() {
    if (this.isSelect()) {
      return this.$el.find('select').val();
    }
  }

  setValue(val) {
    if (this.isSelect()) {
      return this.$el.find('select').val(val);
    }
  }

  getType() {
    return this.$el.attr('data-type');
  }

  isSelect() {
    return this.getType() === 'select';
  }

  isButton() {
    return this.getType() === 'button';
  }

  bind(callback) {
    if (this.isButton()) {
      this.$el.on('click', (event) => {
        // Stash the clicked button as the focus-restore target BEFORE we
        // blur :focus — but only for dropdown-opening buttons. Non-dropdown
        // commands (list toggles, bold, etc.) return focus to the ace editor
        // and should not touch _lastTrigger (it would retain a stale
        // reference and mess with later popup Esc-close focus handling).
        const cmd = this.getCommand();
        // @ts-ignore — padeditbar is the exported singleton defined below
        const isDropdownTrigger = exports.padeditbar.dropdowns.indexOf(cmd) !== -1;
        if (isDropdownTrigger) {
          const trigger = (this.$el.find('button')[0] as HTMLElement | undefined) ||
              (this.$el[0] as HTMLElement);
          // @ts-ignore
          if (trigger) exports.padeditbar._lastTrigger = trigger;
        }
        $(':focus').trigger('blur');
        callback(cmd, this);
        event.preventDefault();
      });
    } else if (this.isSelect()) {
      this.$el.find('select').on('change', () => {
        callback(this.getCommand(), this);
      });
    }
  }
}

const syncAnimation = (() => {
  const SYNCING = -100;
  const DONE = 100;
  let state = DONE;
  const fps = 25;
  const step = 1 / fps;
  const T_START = -0.5;
  const T_FADE = 1.0;
  const T_GONE = 1.5;
  const animator = padutils.makeAnimationScheduler(() => {
    if (state === SYNCING || state === DONE) {
      return false;
    } else if (state >= T_GONE) {
      state = DONE;
      $('#syncstatussyncing').css('display', 'none');
      $('#syncstatusdone').css('display', 'none');
      return false;
    } else if (state < 0) {
      state += step;
      if (state >= 0) {
        $('#syncstatussyncing').css('display', 'none');
        $('#syncstatusdone').css('display', 'block').css('opacity', 1);
      }
      return true;
    } else {
      state += step;
      if (state >= T_FADE) {
        $('#syncstatusdone').css('opacity', (T_GONE - state) / (T_GONE - T_FADE));
      }
      return true;
    }
  }, step * 1000);
  return {
    syncing: () => {
      state = SYNCING;
      $('#syncstatussyncing').css('display', 'block');
      $('#syncstatusdone').css('display', 'none');
    },
    done: () => {
      state = T_START;
      animator.scheduleAnimation();
    },
  };
})();

exports.padeditbar = new class {
  constructor() {
    this._editbarPosition = 0;
    this.commands = {};
    this.dropdowns = [];
    this._lastTrigger = null;
    this._openedPopup = false;
    this._lastKeyboardState = '';
    // The one pending animation frame of an update, if there is one.
    this._keyboardInsetFrame = null;
    // Timestamp until which the geometry is re-sampled every frame (see
    // startKeyboardInsetResampling).
    this._resampleUntil = 0;
  }

  init() {
    $('#editbar .editbarbutton').attr('unselectable', 'on'); // for IE
    this.enable();
    $('#editbar [data-key]').each((i, elt) => {
      $(elt).off('click');
      new ToolbarItem($(elt)).bind((command, item) => {
        this.triggerCommand(command, item);
      });
    });

    // Lighthouse / axe-core's `listitem` rule fires on every <li> child of an
    // element whose role isn't `list` — and role="toolbar" on our <ul>s
    // overrides the implicit list role. Core's toolbar.ts emits its <li>s
    // with role="presentation" already; plugins ship their own editbarButtons
    // EJS templates (ep_headings2, ep_align, ep_font_*, ep_print, ...) that
    // emit <li> directly without the role, which kept the Lighthouse error
    // alive. Sweep here once the toolbar DOM is fully built — runs before
    // postToolbarInit hooks so anything plugins add even later still has the
    // role attribute added to it the moment it lands (covered by the same
    // sweep on the next init() call). role="presentation" only affects the
    // accessibility tree, so CSS / JS selectors keep working. #7255.
    $('#editbar .menu_left > li, #editbar .menu_right > li, #history-controls > li')
        .filter((_i, el) => !el.hasAttribute('role'))
        .attr('role', 'presentation');
    $('#editbar .menu_left > li > a, #editbar .menu_right > li > a, #history-controls > li > a')
        .filter((_i, el) => !el.hasAttribute('role'))
        .attr('role', 'presentation');

    $('body:not(#editorcontainerbox)').on('keydown', (evt) => {
      this._bodyKeyEvent(evt);
    });

    // After any toolbar-select change (e.g. ep_headings style picker,
    // ep_font_size), return keyboard focus to the pad editor so the caret
    // is back at its previous location. Plugin-provided <select> elements
    // aren't always wired through Button.bind (which requires data-key on
    // the wrapping <li>); covering them at the #editbar level means every
    // toolbar dropdown restores focus consistently. setTimeout(0) defers
    // the focus call until plugin change handlers (bound on the same
    // event) have finished, so their ace.callWithAce work is done before
    // we return focus. Fixes #7589.
    $('#editbar').on('change', 'select', () => {
      setTimeout(() => {
        if (padeditor.ace) padeditor.ace.focus();
      }, 0);
    });

    $('.show-more-icon-btn').on('click', () => {
      const expanded = $('.toolbar').toggleClass('full-icons').hasClass('full-icons');
      $('.show-more-icon-btn').attr('aria-expanded', String(expanded));
    });
    // The pinned toolbar's height is published as --editbar-height so the
    // editor can stay clear of it (see updateKeyboardInset). It changes
    // without any viewport event when the toolbar is expanded or collapsed,
    // so watch its size rather than sampling it only on viewport updates.
    if (typeof ResizeObserver !== 'undefined') {
      // The bottom bar is out of flow like the toolbar, so a skin or a plugin
      // can change its height without any viewport event either. The border
      // box, not the content box: padding is what a skin usually adds, and it
      // leaves the content box untouched.
      const observed = [document.getElementById('editbar'),
        document.querySelector('.toolbar .menu_right')].filter(Boolean) as Element[];
      const observer = new ResizeObserver(() => this.updateKeyboardInset());
      observed.forEach((element) => observer.observe(element, {box: 'border-box'}));
    }
    this.checkAllIconsAreDisplayedInToolbar();
    $(window).on('resize', _.debounce(() => this.checkAllIconsAreDisplayedInToolbar(), 100));

    // The on-screen keyboard of a phone shrinks the *visual* viewport only, so
    // anything pinned with `bottom: 0` ends up behind it. Track it here and let
    // CSS move the mobile bottom bar above the keyboard (see toolbar.css).
    this.updateKeyboardInset();
    // Publish synchronously on every event, so that anything reading the
    // geometry right after one sees it; the re-sampling only adds frames on
    // top of that, it does not replace it.
    // A resize means something is being laid out — most often the on-screen
    // keyboard coming in, which iOS animates over several frames and reports
    // only part way through. Re-sample for a while afterwards so the final
    // geometry is published even when no further event ever arrives.
    window.visualViewport?.addEventListener('resize', () => {
      this.updateKeyboardInset();
      this.startKeyboardInsetResampling();
    });
    // A pan moves the visible area without changing what the bars leave for
    // the editor, so it never brings the caret back; it still has to be
    // followed, or the pinned bars lag behind the pan.
    window.visualViewport?.addEventListener('scroll', () => {
      // Only the coalesced frame update: a pan cannot keep changing silently
      // the way a keyboard animating in can, and measuring twice per event —
      // once here, once on the frame the resampler schedules — would put two
      // layout reads into every frame of a drag.
      this.scheduleKeyboardInsetUpdate();
    });
    // Same for the two events that happen outside the Visual Viewport API but
    // mean the same thing: the window was resized, or focus went somewhere
    // that raises a keyboard.
    $(window).on('resize', () => {
      this.updateKeyboardInset();
      this.startKeyboardInsetResampling();
    });
    $(document).on('focusin', () => {
      this.updateKeyboardInset();
      this.startKeyboardInsetResampling();
    });
    // Focus moving into the editor's iframes fires no focusin up here, only a
    // blur of this window (and a focus when it comes back). Both can change
    // which field the keyboard is open for, which hides or shows the bottom
    // bar.
    $(window).on('blur focus', () => {
      this.updateKeyboardInset();
      this.startKeyboardInsetResampling();
    });

    this._registerDefaultCommands();

    hooks.callAll('postToolbarInit', {
      toolbar: this,
      ace: padeditor.ace,
    });

    $('select').niceSelect();

    // When editor is scrolled, we add a class to style the editbar differently
    $('iframe[name="ace_outer"]').contents().on('scroll', (ev) => {
      $('#editbar').toggleClass('editor-scrolled', $(ev.currentTarget).scrollTop() > 2);
    });
  }
  isEnabled() { return true; }
  disable() {
    $('#editbar').addClass('disabledtoolbar').removeClass('enabledtoolbar');
  }
  enable() {
    $('#editbar').addClass('enabledtoolbar').removeClass('disabledtoolbar');
  }
  registerCommand(cmd, callback) {
    this.commands[cmd] = callback;
    return this;
  }
  registerDropdownCommand(cmd, dropdown) {
    dropdown = dropdown || cmd;
    this.dropdowns.push(dropdown);
    this.registerCommand(cmd, () => {
      this.toggleDropDown(dropdown);
    });
  }
  registerAceCommand(cmd, callback) {
    this.registerCommand(cmd, (cmd, ace, item) => {
      ace.callWithAce((ace) => {
        callback(cmd, ace, item);
      }, cmd, true);
    });
  }
  triggerCommand(cmd, item) {
    this._openedPopup = false;
    if (this.isEnabled() && this.commands[cmd]) {
      this.commands[cmd](cmd, padeditor.ace, item);
    }
    // A command that opened a popup has already moved focus into it (see
    // toggleDropDown). Sending focus back to the editor here would undo that,
    // and Escape and typing would then go to the editor instead of the popup.
    if (padeditor.ace && !this._openedPopup) padeditor.ace.focus();
  }

  // cb is deprecated (this function is synchronous so a callback is unnecessary).
  toggleDropDown(moduleName, cb = null) {
    let cbErr = null;
    try {
      // do nothing if users are sticked
      if (moduleName === 'users' && $('#users').hasClass('stickyUsers')) {
        return;
      }

      $('.nice-select').removeClass('open');
      $('.toolbar-popup').removeClass('popup-show');

      // Remember the trigger so we can restore focus when the dialog closes.
      // The Button click handler pre-sets `_lastTrigger` before calling blur(),
      // because blur would make document.activeElement === <body>. For other
      // paths (keyboard shortcut, programmatic open) fall back to whatever has
      // focus right now.
      const wasAnyOpen = $('.popup.popup-show').length > 0;
      if (!wasAnyOpen && moduleName !== 'none' && !this._lastTrigger) {
        const active = document.activeElement;
        if (active && active !== document.body) this._lastTrigger = active;
      }

      let openedModule = null;

      // hide all modules and remove highlighting of all buttons
      if (moduleName === 'none') {
        for (const thisModuleName of this.dropdowns) {
          // skip the userlist
          if (thisModuleName === 'users') continue;

          const module = $(`#${thisModuleName}`);

          // skip any "force reconnect" message
          const isAForceReconnectMessage = module.find('button#forcereconnect:visible').length > 0;
          if (isAForceReconnectMessage) continue;
          if (module.hasClass('popup-show')) {
            $(`li[data-key=${thisModuleName}] > a`).removeClass('selected');
            module.removeClass('popup-show');
          }
        }
      } else {
        // hide all modules that are not selected and remove highlighting
        // respectively add highlighting to the corresponding button
        for (const thisModuleName of this.dropdowns) {
          const module = $(`#${thisModuleName}`);

          if (module.hasClass('popup-show')) {
            $(`li[data-key=${thisModuleName}] > a`).removeClass('selected');
            module.removeClass('popup-show');
          } else if (thisModuleName === moduleName) {
            $(`li[data-key=${thisModuleName}] > a`).addClass('selected');
            module.addClass('popup-show');
            openedModule = module;
          }
        }
      }

      if (openedModule) {
        this._openedPopup = true;
        // Move focus into the now-visible popup so keyboard users land inside the dialog.
        // Skip if a command handler already placed focus inside this popup — the Embed
        // command focuses #linkinput deliberately, which is different from the first
        // tabbable element (a readonly checkbox) and should win.
        // Fallback: if no focusable descendant exists (e.g. #users where the only
        // input is disabled), focus the popup div itself so keydown events fire on
        // the outer document instead of being trapped in the ace editor iframe.
        const target = openedModule;
        requestAnimationFrame(() => {
          // If a command handler already placed focus inside the popup (e.g.
          // the Embed command focuses #linkinput, showusers focuses
          // #myusernameedit), honour that.
          if (target[0].contains(document.activeElement)) return;
          // Otherwise focus the popup container itself. This keeps keydown
          // events on the outer document (so Esc always dismisses the popup,
          // even when the popup has no directly-focusable descendants like
          // #users does), and it works uniformly across browsers without
          // getting tripped up by `visibility: hidden` nested popups.
          // Keyboard users can Tab from here into the popup's controls.
          if (!target.attr('tabindex')) target.attr('tabindex', '-1');
          target[0].focus();
        });
      } else if (wasAnyOpen && $('.popup.popup-show').length === 0 && this._lastTrigger) {
        // A popup was open at entry and is now closed — restore focus to the
        // trigger that opened it. Gated on `wasAnyOpen` so background callers
        // (e.g. connectivity-modal setup, periodic state handling) that
        // dispatch `toggleDropDown('none')` with no popup open don't yank
        // focus away from the editor to a stale toolbar button.
        const trigger = this._lastTrigger;
        this._lastTrigger = null;
        if (document.body.contains(trigger)) trigger.focus();
      }
    } catch (err) {
      cbErr = err || new Error(err);
    } finally {
      if (cb) Promise.resolve().then(() => cb(cbErr));
    }
  }
  setSyncStatus(status) {
    if (status === 'syncing') {
      syncAnimation.syncing();
    } else if (status === 'done') {
      syncAnimation.done();
    }
  }
  setEmbedLinks() {
    const padUrl = window.location.href.split('?')[0];
    const params = '?showControls=true&showChat=true&showLineNumbers=true&useMonospaceFont=false';
    const props = 'width="100%" height="600" frameborder="0"';

    if ($('#readonlyinput').is(':checked')) {
      const urlParts = padUrl.split('/');
      urlParts.pop();
      const readonlyLink = `${urlParts.join('/')}/${clientVars.readOnlyId}`;
      $('#embedinput')
          .val(`<iframe name="embed_readonly" src="${readonlyLink}${params}" ${props}></iframe>`);
      $('#linkinput').val(readonlyLink);
    } else {
      $('#embedinput')
          .val(`<iframe name="embed_readwrite" src="${padUrl}${params}" ${props}></iframe>`);
      $('#linkinput').val(padUrl);
    }
  }
  // Publish how much of the window the on-screen keyboard covers as
  // --keyboard-inset, where the top of the visible area sits as
  // --viewport-top, plus a body class so the rules only apply while a
  // keyboard is actually open. Browsers without the Visual Viewport API keep
  // the current behaviour, and so does every browser whose visual viewport is
  // the full window (desktops, phones with the keyboard closed).
  updateKeyboardInset() {
    const vv = window.visualViewport;
    if (!vv) return;
    // Whether the keyboard layout applies at all. A keyboard shrinks the
    // visual viewport while the layout viewport keeps its size; so does a
    // pinch zoom, but there the visual viewport is magnified by vv.scale, so
    // what it covers of the layout viewport (vv.height * scale) is unchanged —
    // which keeps a zoom without a keyboard out of the keyboard layout. Safari
    // also pans the page under the pinned bars, and at full pan nothing is left
    // over below the visible area even though the keyboard is still open, so
    // this is judged on sizes only and the pan is handled below.
    const covered = Math.round(window.innerHeight - vv.height * (vv.scale || 1));
    // Where the top of the visible area sits inside the layout viewport: 0
    // unless the browser panned the page to show the caret.
    const viewportTop = Math.round(vv.offsetTop);
    // Where the visible area ends. A magnified viewport reports its own size
    // in the zoomed space, but the pinned bars are positioned in the layout
    // space, and what a real 2x page zoom in Chromium shows is offsetTop plus
    // the reported height — not that height multiplied by the scale.
    const visibleBottom = viewportTop + Math.round(vv.height);
    // How much of the bottom of the window the keyboard hides behind the pan.
    const inset = Math.max(0, window.innerHeight - visibleBottom);
    // Heights of the two pinned bars, so layout.css can keep the editor clear
    // of them: the formatting toolbar's, and the bottom bar's, so the editor
    // ends right where that bar starts, whatever height the skin or the font
    // size gives it.
    const editbarHeight = renderedHeight('#editbar');
    // While the keyboard is open for the pad itself on a phone, the bottom bar
    // is hidden (toolbar.css): typing only needs the formatting toolbar, the
    // pad gets the bar's height back, and a bar that is not there can neither
    // end up behind the keyboard's suggestion strip nor jump about when a
    // finger that meant to scroll lands on it. #8597. It comes back as soon as
    // the keyboard closes or another text field (the chat box, a popup's
    // input) takes the focus.
    // Set before the bar is measured, so the height reserved for it below is
    // that of the collapsed bar in the same update that hides it.
    const typingInPad = covered > 0 &&
        document.body.classList.contains('mobile-layout') && !keyboardIsForAnotherField();
    document.body.classList.toggle('keyboard-open-in-pad', typingInPad);
    const actionBarHeight = renderedHeight('.toolbar .menu_right');
    // The pinned bars leave the editor only the part of the window that is
    // still visible (see toolbar.css / layout.css), so moving or resizing them
    // can push the line being edited out of sight. Bring it back — with a
    // caret-relative scroll: the caret may be on any line, not just the last.
    //
    // Only when the change is what took it out of sight, though. The bars are
    // restyled while the pad is scrolled (a skin draws a border on the toolbar
    // once the editor has moved), which changes their height without anything
    // about the visible area changing — and pulling the caret back after the
    // user has scrolled away from it fights them, every time they scroll. So
    // ask whether the line is on screen *before* publishing anything below:
    // that is the last moment the geometry it was measured against can still
    // be seen.
    //
    // Only what can take the line out of sight belongs in that comparison: how
    // much keyboard there is, and how tall the two bars are. Where the visible
    // area sits, and how much of the window the keyboard hides behind a pan,
    // do not — a pan leaves the band the editor gets exactly as it was (the
    // body is pinned at --viewport-top with the bars), yet counting one as a
    // change dragged the pad back to the caret every time the user scrolled
    // away from it, because iOS fires visualViewport 'scroll' for every pan,
    // including the ones that only reach the pad's scroll limit. #8597.
    const state = `${covered}:${editbarHeight}:${actionBarHeight}`;
    const changed = state !== this._lastKeyboardState;
    const bringCaretBack = changed && covered > 0 && caretIsOnScreen();
    if (changed) this._lastKeyboardState = state;
    // Everything above was measured against the geometry as it is; nothing is
    // published until then, so that the decision cannot be made half way
    // through an update. All four go on before the class does, so the first
    // paint with the keyboard open already has the right numbers, and they are
    // published whatever the state is, so a bar that appears or disappears
    // (showControls=false, showMenuRight=false, a skin changing its padding)
    // never leaves a stale height reserved behind it.
    document.body.style.setProperty('--keyboard-inset', `${inset}px`);
    document.body.style.setProperty('--viewport-top', `${viewportTop}px`);
    document.body.style.setProperty('--editbar-height', `${editbarHeight}px`);
    document.body.style.setProperty('--actionbar-height', `${actionBarHeight}px`);
    document.body.classList.toggle('keyboard-open', covered > 0);
    if (bringCaretBack && padeditor?.ace) {
      padeditor.ace.callWithAce((ace) => ace.ace_scrollSelectionIntoView(false));
    }
  }

  // Run an update on the next animation frame, at most one pending at a time.
  // Events arrive in bursts (a pan fires 'scroll' every frame, a resize several
  // times while the keyboard animates in) and each update measures the layout,
  // so they are coalesced rather than run once per event.
  scheduleKeyboardInsetUpdate() {
    if (this._keyboardInsetFrame !== null) return;
    this._keyboardInsetFrame = requestAnimationFrame(() => {
      this._keyboardInsetFrame = null;
      this.updateKeyboardInset();
      this._continueKeyboardInsetResampling();
    });
  }

  // Keep re-sampling the geometry every frame for about a second after
  // something started moving it. iOS Safari fires visualViewport 'resize' while
  // the keyboard, its suggestion strip and the accessory bar are still
  // animating in, and often fires nothing at all once that has finished — so
  // sampling only on events publishes the first, too small, height and leaves
  // the bottom bar behind the keyboard until the next event happens to come.
  // Samples for the whole window rather than stopping as soon as a few frames
  // agree: iOS reports the keyboard's height in steps, and the step that
  // matters (the final one, with the suggestion strip and the accessory bar in
  // place) can arrive silently well after the movement has looked finished.
  // Stopping on "nothing changed for a while" then leaves the bottom bar
  // behind the keyboard for good, until some later event happens to come.
  startKeyboardInsetResampling(durationMs = 1000) {
    this._resampleUntil = Date.now() + durationMs;
    this.scheduleKeyboardInsetUpdate();
  }

  _continueKeyboardInsetResampling() {
    if (this._resampleUntil === 0) return;
    if (Date.now() >= this._resampleUntil) {
      this._resampleUntil = 0;
      return;
    }
    this.scheduleKeyboardInsetUpdate();
  }

  checkAllIconsAreDisplayedInToolbar() {
    // reset style
    $('.toolbar').removeClass('cropped');
    $('body').removeClass('mobile-layout');
    const menuLeft = $('.toolbar .menu_left')[0];

    // this is approximate, we cannot measure it because on mobile
    // Layout it takes the full width on the bottom of the page
    const menuRightWidth = 280;
    if (menuLeft && menuLeft.scrollWidth > $('.toolbar').width() - menuRightWidth ||
        $('.toolbar').width() < 1000) {
      $('body').addClass('mobile-layout');
    }
    if (menuLeft && menuLeft.scrollWidth > $('.toolbar').width()) {
      $('.toolbar').addClass('cropped');
    }
  }

  _bodyKeyEvent(evt) {
    // Escape while any popup is open: close it. We don't restrict to
    // `:focus inside popup` because some popups (e.g. #users) have no
    // focusable content on open — focus stays in the ace editor iframe —
    // but Esc should still dismiss them for keyboard users.
    if (evt.keyCode === 27 && $('.popup.popup-show').length > 0) {
      // Manually close popups that toggleDropDown('none') can't close:
      //   * #users — explicitly skipped by the 'none' branch of
      //     toggleDropDown so switching between other popups doesn't
      //     hide the user list. Close here unless pinned (stickyUsers).
      //   * Popups opened outside the editbar framework that were never
      //     registered as dropdowns (e.g. #mycolorpicker, toggled
      //     directly by pad_userlist.ts). toggleDropDown iterates only
      //     this.dropdowns so these are invisible to it.
      // Leave registered-dropdown popups (settings/embed/etc.) for
      // toggleDropDown('none') so its `wasAnyOpen` detection still sees
      // them as open and its focus-restore branch fires for the trigger.
      const registered = this.dropdowns;
      $('.popup.popup-show').each((_, el) => {
        const $p = $(el);
        const id = $p.attr('id') || '';
        if (id === 'users' && $p.hasClass('stickyUsers')) return;
        if (id !== 'users' && id !== '' && registered.indexOf(id) !== -1) return;
        $p.removeClass('popup-show');
        if (id) $(`li[data-key="${id}"] > a`).removeClass('selected');
      });
      this.toggleDropDown('none');
      evt.preventDefault();
      return;
    }
    // If the event is Alt F9 or Escape & we're already in the editbar menu
    // Send the users focus back to the pad
    if ((evt.keyCode === 120 && evt.altKey) || evt.keyCode === 27) {
      if ($(':focus').parents('.toolbar').length === 1) {
        // If we're in the editbar already..
        // Close any dropdowns we have open..
        this.toggleDropDown('none');
        // Shift focus away from any drop downs
        $(':focus').trigger('blur'); // required to do not try to remove!
        // Check we're on a pad and not on the timeslider
        // Or some other window I haven't thought about!
        if (typeof pad === 'undefined') {
          // Timeslider probably..
          $('#editorcontainerbox').trigger('focus'); // Focus back onto the pad
        } else {
          padeditor.ace.focus(); // Sends focus back to pad
          // The above focus doesn't always work in FF, you have to hit enter afterwards
          evt.preventDefault();
        }
      } else {
        // Focus on the editbar :)
        const firstEditbarElement = $('#editbar button').first();

        $(evt.currentTarget).trigger('blur');
        firstEditbarElement.trigger('focus');
        evt.preventDefault();
      }
    }
    // Are we in the toolbar??
    if ($(':focus').parents('.toolbar').length === 1) {
      // On arrow keys go to next/previous button item in editbar
      if (evt.keyCode !== 39 && evt.keyCode !== 37) return;

      // Get all the focusable items in the editbar
      const focusItems = $('#editbar').find('button, select');

      // On left arrow move to next button in editbar
      if (evt.keyCode === 37) {
        // If a dropdown is visible or we're in an input don't move to the next button
        if ($('.popup').is(':visible') || evt.target.localName === 'input') return;

        this._editbarPosition--;
        // Allow focus to shift back to end of row and start of row
        if (this._editbarPosition === -1) this._editbarPosition = focusItems.length - 1;
        $(focusItems[this._editbarPosition]).trigger('focus');
      }

      // On right arrow move to next button in editbar
      if (evt.keyCode === 39) {
        // If a dropdown is visible or we're in an input don't move to the next button
        if ($('.popup').is(':visible') || evt.target.localName === 'input') return;

        this._editbarPosition++;
        // Allow focus to shift back to end of row and start of row
        if (this._editbarPosition >= focusItems.length) this._editbarPosition = 0;
        $(focusItems[this._editbarPosition]).trigger('focus');
      }
    }
  }

  _registerDefaultCommands() {
    this.registerDropdownCommand('showusers', 'users');
    this.registerDropdownCommand('settings');
    this.registerDropdownCommand('connectivity');
    this.registerDropdownCommand('import_export');
    this.registerDropdownCommand('embed');
    this.registerCommand('home', () => {
      window.location.href = getHomeUrl(window.location.href);
    });

    this.registerCommand('settings', () => {
      this.toggleDropDown('settings');
      $('#options-stickychat').trigger('focus');
    });

    this.registerCommand('import_export', () => {
      this.toggleDropDown('import_export');
      // If Import file input exists then focus on it..
      if ($('#importfileinput').length !== 0) {
        setTimeout(() => {
          $('#importfileinput').trigger('focus');
        }, 100);
      } else {
        $('.exportlink').first().trigger('focus');
      }
    });

    this.registerCommand('showusers', () => {
      this.toggleDropDown('users');
      $('#myusernameedit').trigger('focus');
    });

    this.registerCommand('embed', () => {
      this.setEmbedLinks();
      this.toggleDropDown('embed');
      $('#linkinput').trigger('focus').trigger('select');
    });

    this.registerCommand('savedRevision', () => {
      padsavedrevs.saveNow();
    });

    this.registerCommand('showTimeSlider', () => {
      // Issue #7659: enter history in-place rather than navigating away. The
      // PadModeController owns the iframe lifecycle, banner, and URL hash.
      try {
        require('./pad_mode').padMode.enterHistory();
      } catch (_e) {
        // Fallback for the unlikely case the controller failed to load.
        document.location = `${document.location.pathname}/timeslider`;
      }
    });

    const aceAttributeCommand = (cmd, ace) => {
      ace.ace_toggleAttributeOnSelection(cmd);
    };
    this.registerAceCommand('bold', aceAttributeCommand);
    this.registerAceCommand('italic', aceAttributeCommand);
    this.registerAceCommand('underline', aceAttributeCommand);
    this.registerAceCommand('strikethrough', aceAttributeCommand);

    this.registerAceCommand('undo', (cmd, ace) => {
      ace.ace_doUndoRedo(cmd);
    });

    this.registerAceCommand('redo', (cmd, ace) => {
      ace.ace_doUndoRedo(cmd);
    });

    this.registerAceCommand('insertunorderedlist', (cmd, ace) => {
      ace.ace_doInsertUnorderedList();
    });

    this.registerAceCommand('insertorderedlist', (cmd, ace) => {
      ace.ace_doInsertOrderedList();
    });

    this.registerAceCommand('indent', (cmd, ace) => {
      if (!ace.ace_doIndentOutdent(false)) {
        ace.ace_doInsertUnorderedList();
      }
    });

    this.registerAceCommand('outdent', (cmd, ace) => {
      ace.ace_doIndentOutdent(true);
    });

    this.registerAceCommand('clearauthorship', (cmd, ace) => {
      // If we have the whole document selected IE control A has been hit
      const rep = ace.ace_getRep();
      let doPrompt = false;
      const lastChar = rep.lines.atIndex(rep.lines.length() - 1).width - 1;
      const lastLineIndex = rep.lines.length() - 1;
      if (rep.selStart[0] === 0 && rep.selStart[1] === 0) {
        // nesting intentionally here to make things readable
        if (rep.selEnd[0] === lastLineIndex && rep.selEnd[1] === lastChar) {
          doPrompt = true;
        }
      }
      /*
       * NOTICE: This command isn't fired on Control Shift C.
       * I intentionally didn't create duplicate code because if you are hitting
       * Control Shift C we make the assumption you are a "power user"
       * and as such we assume you don't need the prompt to bug you each time!
       * This does make wonder if it's worth having a checkbox to avoid being
       * prompted again but that's probably overkill for this contribution.
       */

      // if we don't have any text selected, we have a caret or we have already said to prompt
      if ((!(rep.selStart && rep.selEnd)) || ace.ace_isCaret() || doPrompt) {
        if (window.confirm(html10n.get('pad.editbar.clearcolors'))) {
          ace.ace_performDocumentApplyAttributesToCharRange(0, ace.ace_getRep().alltext.length, [
            ['author', ''],
          ]);
        }
      } else {
        ace.ace_setAttributeOnSelection('author', '');
      }
    });

    this.registerCommand('timeslider_returnToPad', (cmd) => {
      document.location = getReturnToPadUrl(document.referrer, document.location.href);
    });
  }
}();
