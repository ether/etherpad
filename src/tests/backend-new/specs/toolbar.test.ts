'use strict';

import {describe, expect, it} from 'vitest';

// @ts-ignore
import * as toolbarModule from '../../../node/utils/toolbar';

const toolbar: any = (toolbarModule as any).default ?? toolbarModule;

const menu = (groups: string[][]) => toolbar.menu(groups, false, 'left', 'pad');

describe('toolbar.menu with a button that is not registered', () => {
  // For example a plugin button that is still listed in settings.json after
  // the plugin was uninstalled.
  it('skips the button when it is alone in its group', () => {
    const expected = menu([['bold', 'italic']]);
    expect(menu([['bold', 'italic'], ['removed_plugin_button']])).toBe(expected);
    expect(menu([['removed_plugin_button'], ['bold', 'italic']])).toBe(expected);
  });

  it.each([
    ['first', ['removed_plugin_button', 'bold', 'italic']],
    ['in the middle', ['bold', 'removed_plugin_button', 'italic']],
    ['last', ['bold', 'italic', 'removed_plugin_button']],
  ])('renders the same as without it when it is %s', (_position, group) => {
    expect(menu([group])).toBe(menu([['bold', 'italic']]));
  });
});
