import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import type { ThemeId, ThemeDefinition } from '../../shared/types';
import type { PluginContext, ThemeInfo } from '../../shared/plugin-types';

vi.mock('../themes/apply-theme', () => ({
  applyTheme: vi.fn(),
}));

const mockApp = {
  updateTitleBarOverlay: vi.fn(),
  syncPluginThemes: vi.fn(),
  syncActiveTheme: vi.fn(),
};
vi.stubGlobal('window', { clubhouse: { app: mockApp } });
vi.stubGlobal('localStorage', { getItem: vi.fn(), setItem: vi.fn(), removeItem: vi.fn() });

import { useThemeStore } from '../stores/themeStore';
import { THEMES, getTheme, registerTheme, unregisterTheme } from '../themes';
import { createThemeAPI } from './plugin-api-theme';

const packTheme: ThemeDefinition = {
  ...THEMES['dracula'],
  id: 'plugin:pack:sunset',
  name: 'Sunset',
};

beforeEach(() => {
  mockApp.updateTitleBarOverlay.mockResolvedValue(undefined);
  mockApp.syncPluginThemes.mockResolvedValue(undefined);
  mockApp.syncActiveTheme.mockResolvedValue(undefined);
});

function api() {
  const ctx = { subscriptions: [] as { dispose: () => void }[] } as unknown as PluginContext;
  return createThemeAPI(ctx);
}

describe('fonts and gradients', () => {
  it.each([
    { background: 'linear-gradient(#000, #000)', override: { text: '#000', accent: '#000', emphasis: undefined }, solid: '#202020' },
    { background: 'linear-gradient(#fff, #bbb)', override: {}, solid: '#6821b3' },
  ])('publishes the active highlight on both gradient toggles for $background', ({ background, override, solid }) => {
    const light = THEMES['catppuccin-latte'];
    const colors = { ...light.colors, ...override };
    const id = packTheme.id;
    registerTheme({ ...light, id, colors, gradients: { background } });
    const theme = getTheme(id)!;
    const previous = useThemeStore.getState();
    useThemeStore.setState({ themeId: id, theme, experimentalGradients: true });
    const plugin = api();
    const events: ThemeInfo[] = [];
    const sub = plugin.onDidChange(t => events.push(t));
    try {
      const on = plugin.getColor('emphasis');
      expect(on).not.toBe(solid);
      useThemeStore.setState({ experimentalGradients: false });
      expect(plugin.getCurrent().colors.emphasis).toBe(solid);
      expect(plugin.getColor('emphasis')).toBe(solid);
      expect(events[0].colors.emphasis).toBe(solid);
      expect(events[0].gradients).toBeUndefined();
      useThemeStore.setState({ experimentalGradients: true });
      expect(events.map(t => t.colors.emphasis)).toEqual([solid, on]);
      expect(plugin.getColor('emphasis')).toBe(on);
      expect(plugin.getCurrent().gradients?.background).toBe(background);
    } finally {
      sub.dispose();
      useThemeStore.setState(previous);
      unregisterTheme(id);
    }
  });

  it('are exposed by default and hidden, with an onDidChange, when the setting turns off', () => {
    const fancy = { ...THEMES['catppuccin-mocha'], fonts: { ui: 'Inter' }, gradients: { background: 'linear-gradient(red, blue)' } };
    useThemeStore.setState({ themeId: fancy.id as ThemeId, theme: fancy, experimentalGradients: true });
    const api = createThemeAPI({ subscriptions: [] } as never);
    expect(api.getCurrent()).toMatchObject({ fonts: { ui: 'Inter' }, gradients: { background: 'linear-gradient(red, blue)' } });

    const seen: ThemeInfo[] = [];
    const sub = api.onDidChange((t) => seen.push(t));
    useThemeStore.setState({ experimentalGradients: false });
    sub.dispose();

    expect(seen).toHaveLength(1);
    expect(seen[0].fonts).toBeUndefined();
    expect(seen[0].gradients).toBeUndefined();
    expect(api.getCurrent().fonts).toBeUndefined();
  });
});

describe('theme.onDidChange', () => {
  beforeEach(() => {
    registerTheme(packTheme);
    useThemeStore.setState({ themeId: packTheme.id as ThemeId, theme: packTheme, experimentalGradients: false });
  });

  afterEach(() => {
    unregisterTheme(packTheme.id);
  });

  it('fires with the fallback when the selected pack theme is unregistered, and again when it returns', () => {
    const seen: string[] = [];
    const sub = api().onDidChange((t) => seen.push(t.id));

    unregisterTheme(packTheme.id);
    // The selection is kept; only the applied theme falls back
    expect(useThemeStore.getState().themeId).toBe(packTheme.id);
    expect(seen).toEqual(['catppuccin-mocha']);

    registerTheme(packTheme);
    expect(seen).toEqual(['catppuccin-mocha', packTheme.id]);
    sub.dispose();
  });

  it('re-registering the active theme with new colours updates getCurrent() and fires onDidChange (#2123)', () => {
    const seen: string[] = [];
    const sub = api().onDidChange((t) => seen.push(t.colors.base));
    const updated: ThemeDefinition = { ...packTheme, colors: { ...packTheme.colors, base: '#123456' } };
    registerTheme(updated);
    expect(api().getCurrent().colors.base).toBe('#123456');
    expect(seen).toEqual(['#123456']);
    // Re-registering the identical definition again changes nothing.
    registerTheme(updated);
    expect(seen).toEqual(['#123456']);
    sub.dispose();
  });

  it('does not fire for unrelated store updates', () => {
    const cb = vi.fn();
    const sub = api().onDidChange(cb);
    useThemeStore.setState({ availableThemeIds: [] });
    expect(cb).not.toHaveBeenCalled();
    sub.dispose();
  });
});
