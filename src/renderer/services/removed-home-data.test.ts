import { describe, it, expect, beforeEach, vi } from 'vitest';

const logs = vi.hoisted(() => [] as unknown[][]);
vi.mock('../plugins/renderer-logger', () => ({ rendererLog: (...args: unknown[]) => { logs.push(args); } }));
import { removeHomeViewData, SHORTCUT_OVERRIDES_KEY, VIEW_PREFS_KEY } from './removed-home-data';

describe('removeHomeViewData', () => {
  beforeEach(() => { localStorage.clear(); logs.length = 0; });

  it('removes the Home display preference and preserves the entire shortcut payload', () => {
    localStorage.setItem(VIEW_PREFS_KEY, JSON.stringify({ showHome: true }));
    const shortcuts = JSON.stringify({ 'go-home': 'Meta+H', 'command-palette': 'Meta+P' });
    localStorage.setItem(SHORTCUT_OVERRIDES_KEY, shortcuts);

    expect(removeHomeViewData()).toEqual([VIEW_PREFS_KEY]);
    expect(localStorage.getItem(VIEW_PREFS_KEY)).toBeNull();
    expect(localStorage.getItem(SHORTCUT_OVERRIDES_KEY)).toBe(shortcuts);
    expect(logs).toEqual([['core:startup', 'info', 'Removed data left by the Home view', { meta: { keys: [VIEW_PREFS_KEY] } }]]);
  });

  it('writes nothing when there is nothing to remove', () => {
    localStorage.setItem(SHORTCUT_OVERRIDES_KEY, JSON.stringify({ 'command-palette': 'Meta+P' }));
    expect(removeHomeViewData()).toEqual([]);
    expect(localStorage.getItem(SHORTCUT_OVERRIDES_KEY)).toBe(JSON.stringify({ 'command-palette': 'Meta+P' }));
    expect(logs).toEqual([]);
  });

  it('leaves a corrupt overrides value alone', () => {
    localStorage.setItem(SHORTCUT_OVERRIDES_KEY, '{not json');
    expect(removeHomeViewData()).toEqual([]);
    expect(localStorage.getItem(SHORTCUT_OVERRIDES_KEY)).toBe('{not json');
  });
});
