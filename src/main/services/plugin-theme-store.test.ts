import { describe, it, expect, beforeEach } from 'vitest';
import {
  syncPluginThemes,
  getPluginThemes,
  _reset,
} from './plugin-theme-store';

describe('plugin-theme-store', () => {
  beforeEach(() => {
    _reset();
  });

  it('starts empty', () => {
    expect(getPluginThemes()).toEqual([]);
  });

  it('stores synced themes', () => {
    const themes = [
      { id: 'plugin:foo:ocean', name: 'Ocean', type: 'dark' as const },
      { id: 'plugin:foo:sunrise', name: 'Sunrise', type: 'light' as const },
    ];
    syncPluginThemes(themes);
    expect(getPluginThemes()).toEqual(themes);
  });

  it('replaces themes on subsequent syncs', () => {
    syncPluginThemes([{ id: 'plugin:a:one', name: 'One', type: 'dark' }]);
    syncPluginThemes([{ id: 'plugin:b:two', name: 'Two', type: 'light' }]);
    expect(getPluginThemes()).toHaveLength(1);
    expect(getPluginThemes()[0].id).toBe('plugin:b:two');
  });

});
