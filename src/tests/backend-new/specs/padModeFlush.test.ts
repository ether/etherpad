'use strict';

import {afterEach, describe, expect, it, vi} from 'vitest';
import {JSDOM} from 'jsdom';
import {createBeforeEnterHistoryHook, PadModeController} from '../../../static/js/pad_mode';

describe('PadModeController beforeEnterHistory flush (#8595)', () => {
  const originalWindow = globalThis.window;
  const originalDocument = globalThis.document;
  const originalHistory = globalThis.history;

  afterEach(() => {
    vi.restoreAllMocks();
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

  it('still enters history mode and logs diagnostic if beforeEnterHistory throws', () => {
    const dom = setupDom();
    const flushError = new Error('flush failed');
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const controller = new PadModeController({
      beforeEnterHistory: () => {
        throw flushError;
      },
    });

    expect(() => controller.enterHistory()).not.toThrow();
    expect(dom.window.document.body.classList.contains('history-mode')).toBe(true);
    expect(controller.getMode()).toBe('history');
    expect(errorSpy).toHaveBeenCalledTimes(1);
    expect(errorSpy.mock.calls[0][0]).toContain('history');
    expect(errorSpy.mock.calls[0][1]).toBe(flushError);
  });

  it('does not re-run beforeEnterHistory when already in history mode', () => {
    setupDom();
    const beforeEnterHistory = vi.fn();
    const controller = new PadModeController({beforeEnterHistory});

    controller.enterHistory(1);
    controller.enterHistory(2);

    expect(beforeEnterHistory).toHaveBeenCalledTimes(1);
  });

  it('defers normalization and flush until active IME composition ends', async () => {
    setupDom();
    let resolveComposition!: () => void;
    let composition: Promise<void> | null = new Promise<void>((resolve) => {
      resolveComposition = resolve;
    });
    const events: string[] = [];

    const controller = new PadModeController({
      beforeEnterHistory: createBeforeEnterHistoryHook(() => ({
        getComposition: () => composition,
        incorporate: () => { events.push('incorporate'); },
        flush: () => { events.push('flush'); },
      })),
    });

    controller.enterHistory();
    expect(events).toEqual([]);
    expect(controller.getMode()).toBe('history');

    composition = null;
    resolveComposition();
    await Promise.resolve();
    await Promise.resolve();

    expect(events).toEqual(['incorporate', 'flush']);
  });

  it('logs diagnostic when deferred post-composition flush throws', async () => {
    setupDom();
    let resolveComposition!: () => void;
    let composition: Promise<void> | null = new Promise<void>((resolve) => {
      resolveComposition = resolve;
    });
    const deferredError = new Error('deferred flush failed');
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    const controller = new PadModeController({
      beforeEnterHistory: createBeforeEnterHistoryHook(() => ({
        getComposition: () => composition,
        incorporate: () => {},
        flush: () => { throw deferredError; },
      })),
    });

    controller.enterHistory();
    composition = null;
    resolveComposition();
    await Promise.resolve();
    await Promise.resolve();

    expect(errorSpy).toHaveBeenCalledTimes(1);
    expect(errorSpy.mock.calls[0][1]).toBe(deferredError);
  });
});
