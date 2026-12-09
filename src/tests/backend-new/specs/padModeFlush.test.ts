'use strict';

import {afterEach, describe, expect, it, vi} from 'vitest';
import {JSDOM} from 'jsdom';
import {PadModeController} from '../../../static/js/pad_mode';

describe('PadModeController beforeEnterHistory flush (#8595)', () => {
  const originalWindow = globalThis.window;
  const originalDocument = globalThis.document;
  const originalHistory = globalThis.history;

  afterEach(() => {
    (globalThis as any).window = originalWindow;
    (globalThis as any).document = originalDocument;
    (globalThis as any).history = originalHistory;
  });

  const setupDom = () => {
    const dom = new JSDOM(
      `<!DOCTYPE html><body>
        <div id="history-banner" hidden>
          <span id="history-banner-rev"></span>
          <span id="history-banner-date"></span>
          <button id="history-banner-return"></button>
        </div>
        <div id="history-controls" hidden></div>
        <div id="history-frame-mount" hidden></div>
      </body>`,
      {url: 'http://localhost:9001/p/test-pad'},
    );
    (globalThis as any).window = dom.window;
    (globalThis as any).document = dom.window.document;
    (globalThis as any).history = dom.window.history;
    return dom;
  };

  it('invokes beforeEnterHistory while live editor is still visible (before adding history-mode)', () => {
    const dom = setupDom();
    const events: string[] = [];
    let hasHistoryClassDuringFlush: boolean | null = null;

    const controller = new PadModeController({
      beforeEnterHistory: () => {
        hasHistoryClassDuringFlush = dom.window.document.body.classList.contains('history-mode');
        events.push('flush');
      },
    });

    controller.enterHistory();

    expect(events).toEqual(['flush']);
    expect(hasHistoryClassDuringFlush).toBe(false);
    expect(dom.window.document.body.classList.contains('history-mode')).toBe(true);
    expect(controller.getMode()).toBe('history');
  });

  it('still enters history mode if beforeEnterHistory throws', () => {
    const dom = setupDom();
    const controller = new PadModeController({
      beforeEnterHistory: () => {
        throw new Error('flush failed');
      },
    });

    expect(() => controller.enterHistory()).not.toThrow();
    expect(dom.window.document.body.classList.contains('history-mode')).toBe(true);
    expect(controller.getMode()).toBe('history');
  });

  it('does not re-run beforeEnterHistory when already in history mode', () => {
    setupDom();
    const beforeEnterHistory = vi.fn();
    const controller = new PadModeController({beforeEnterHistory});

    controller.enterHistory(1);
    controller.enterHistory(2);

    expect(beforeEnterHistory).toHaveBeenCalledTimes(1);
  });
});
