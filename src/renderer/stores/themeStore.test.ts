import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { THEME_PREVIEW_CHANGED_MESSAGE, resolveThemeSide, themeSidePalette } from '../../shared/theme-pairs';
import type { ThemeId, ThemeDefinition } from '../../shared/types';

// ---------- mock applyTheme before importing store ----------
vi.mock('../themes/apply-theme', () => ({
  applyTheme: vi.fn(),
}));

vi.mock('../plugins/renderer-logger', () => ({
  rendererLog: vi.fn(),
}));

// ---------- IPC mock ----------
const mockApp = {
  getTheme: vi.fn<() => Promise<{ themeId: string } | null>>(),
  saveTheme: vi.fn().mockResolvedValue(undefined),
  updateTitleBarOverlay: vi.fn().mockResolvedValue(undefined),
  getExperimentalSettings: vi.fn().mockResolvedValue({} as Record<string, boolean>),
  setThemeGradients: vi.fn().mockResolvedValue(undefined),
  syncPluginThemes: vi.fn().mockResolvedValue(undefined),
  syncActiveTheme: vi.fn(),
};

vi.stubGlobal('window', {
  clubhouse: { app: mockApp },
});

// localStorage mock for flash-prevention cache tests
const localStorageStore: Record<string, string> = {};
vi.stubGlobal('localStorage', {
  getItem: vi.fn((k: string) => localStorageStore[k] ?? null),
  setItem: vi.fn((k: string, v: string) => { localStorageStore[k] = v; }),
  removeItem: vi.fn((k: string) => { delete localStorageStore[k]; }),
  clear: vi.fn(() => { for (const k of Object.keys(localStorageStore)) delete localStorageStore[k]; }),
});

import { useThemeStore } from './themeStore';
import { THEMES, registerTheme, unregisterTheme } from '../themes';
import { applyTheme } from '../themes/apply-theme';
import { completeThemePalette, withCompletePalette } from '../../shared/theme-colors';
import { rendererLog } from '../plugins/renderer-logger';
import { NEON_CYBERPUNK_THEME } from '../../shared/__fixtures__/neon-cyberpunk-theme';

// ---------- helpers ----------
function getState() {
  return useThemeStore.getState();
}

// ---------- tests ----------
describe('themeStore', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    for (const k of Object.keys(localStorageStore)) delete localStorageStore[k];
    mockApp.updateTitleBarOverlay.mockResolvedValue(undefined);
    mockApp.getExperimentalSettings.mockResolvedValue({} as Record<string, boolean>);
    useThemeStore.setState({
      themeId: 'catppuccin-mocha',
      theme: THEMES['catppuccin-mocha'],
      experimentalGradients: true,
      manifestPending: false,
      paired: undefined,
    });
  });

  it('applies a changed pair under the same ID and keeps pop-outs on the host palette', async () => {
    const original = THEMES.seattle;
    const authored = themeSidePalette(resolveThemeSide('golden-hour', 'dark')!, original);
    const select = (pairId: string) => ({
      themeId: 'seattle',
      paired: { pairId, appearance: 'dark', side: 'dark' },
    });
    mockApp.getTheme.mockResolvedValueOnce(select('daffodil')).mockResolvedValueOnce(select('golden-hour'));
    await getState().loadTheme();
    expect(getState().theme).toBe(themeSidePalette(resolveThemeSide('daffodil', 'dark')!, original));
    await getState().loadTheme();
    expect(getState().theme).toBe(authored);
    expect(mockApp.syncActiveTheme).toHaveBeenLastCalledWith(expect.objectContaining({
      id: 'seattle', colors: authored.colors, terminal: authored.terminal,
    }));
    const bridge = window.clubhouse as unknown as { window?: { isPopout: () => boolean } };
    const previous = bridge.window;
    bridge.window = { isPopout: () => true };
    try {
      mockApp.getTheme.mockResolvedValueOnce(select('golden-hour'));
      await getState().loadTheme();
      expect(applyTheme).toHaveBeenLastCalledWith(authored, {
        experimentalGradients: true, persistCache: false, paired: select('golden-hour').paired,
      });
      expect(mockApp.syncActiveTheme).toHaveBeenCalledTimes(2);
    } finally {
      bridge.window = previous;
    }
    mockApp.getTheme.mockResolvedValueOnce({ themeId: 'seattle' });
    await getState().loadTheme();
    expect(getState().theme).toBe(original);
  });

  it('passes the paired selection on every re-apply, and drops it when paired mode ends', async () => {
    const paired = { pairId: 'mist', appearance: 'light' as const, side: 'light' as const };
    const lastPaired = () => vi.mocked(applyTheme).mock.lastCall![1]?.paired;
    const reapply = () => {
      const id = 'plugin:footer:other';
      vi.mocked(applyTheme).mockClear();
      registerTheme({ ...THEMES.nord, id });
      unregisterTheme(id);
      expect(applyTheme).toHaveBeenCalled();
    };
    mockApp.setThemeGradients = vi.fn().mockResolvedValue(undefined);
    for (const selection of [paired, undefined, paired]) {
      mockApp.getTheme.mockResolvedValueOnce({ themeId: 'mist', ...(selection ? { paired: selection } : {}) });
      await getState().loadTheme();
      expect(lastPaired()).toEqual(selection);
      reapply();
      expect(lastPaired()).toEqual(selection);
      await getState().setThemeGradients(false);
      expect(lastPaired()).toEqual(selection);
    }
  });

  // ---- the setting ----
  describe('setThemeGradients', () => {
    it('applies to the current theme after saving, keeping other flags', async () => {
      mockApp.setThemeGradients = vi.fn().mockResolvedValue(undefined);
      await getState().setThemeGradients(false);
      expect(applyTheme).toHaveBeenLastCalledWith(getState().theme, { experimentalGradients: false });
      expect(getState().experimentalGradients).toBe(false);
      expect(mockApp.setThemeGradients).toHaveBeenCalledWith(false);
    });

    it('goes back to what is saved when the save is refused, and a retry works', async () => {
      mockApp.setThemeGradients = vi.fn().mockRejectedValueOnce(new Error('refused')).mockResolvedValue(undefined);
      expect(await getState().setThemeGradients(false)).toBe(false);
      expect(getState().experimentalGradients).toBe(true);
      expect(applyTheme).toHaveBeenLastCalledWith(getState().theme, { experimentalGradients: true });

      expect(await getState().setThemeGradients(false)).toBe(true);
      expect(getState().experimentalGradients).toBe(false);
      expect(applyTheme).toHaveBeenLastCalledWith(getState().theme, { experimentalGradients: false });
      expect(mockApp.setThemeGradients).toHaveBeenCalledTimes(2);
    });

    it.each([
      [false, false, true],
      [true, false, false],
      [false, true, true],
    ])('settles two quick writes (%s, %s) at the committed gradient flag %s', async (firstSaved, secondSaved, expected) => {
      let finish!: () => void;
      const gate = new Promise<void>((resolve) => { finish = resolve; });
      const save = vi.fn<(on: boolean) => Promise<void>>()
        .mockImplementationOnce(async () => { await gate; if (!firstSaved) throw new Error('first refused'); })
        .mockImplementationOnce(async () => { if (!secondSaved) throw new Error('second refused'); });
      mockApp.setThemeGradients = save;
      const first = getState().setThemeGradients(false);
      const second = getState().setThemeGradients(true);
      await Promise.resolve();
      expect(getState().experimentalGradients).toBe(true);
      expect(save.mock.calls).toEqual([[false]]);
      finish();
      await expect(Promise.all([first, second])).resolves.toEqual([firstSaved, secondSaved]);
      expect(save.mock.calls).toEqual([[false], [true]]);
      expect(getState().experimentalGradients).toBe(expected);
      expect(applyTheme).toHaveBeenLastCalledWith(getState().theme, { experimentalGradients: expected });
    });

    it('retains a newer committed host gradient flag after a pending local write is rejected', async () => {
      let refuse!: (error: Error) => void;
      mockApp.setThemeGradients = vi.fn(() => new Promise<void>((_resolve, reject) => { refuse = reject; }));
      mockApp.getTheme.mockResolvedValue({ themeId: 'nord' });
      const pending = getState().setThemeGradients(false);
      await Promise.resolve();
      mockApp.getExperimentalSettings.mockResolvedValue({ themeGradients: false });
      await getState().loadTheme();
      refuse(new Error('refused'));
      await expect(pending).resolves.toBe(false);
      expect(getState().experimentalGradients).toBe(false);
      expect(applyTheme).toHaveBeenLastCalledWith(THEMES.nord, { experimentalGradients: false });
    });

    it('does not read unrelated flags before submitting a single gradient change', async () => {
      mockApp.setThemeGradients = vi.fn().mockResolvedValue(undefined);
      expect(await getState().setThemeGradients(false)).toBe(true);
      expect(mockApp.getExperimentalSettings).not.toHaveBeenCalled();
      expect(mockApp.setThemeGradients).toHaveBeenCalledExactlyOnceWith(false);
    });
  });

  // ---- defaults ----
  describe('initialization', () => {
    it('defaults to catppuccin-mocha', () => {
      const s = getState();
      expect(s.themeId).toBe('catppuccin-mocha');
      expect(s.theme).toBe(THEMES['catppuccin-mocha']);
    });
  });

  // ---- loadTheme ----
  describe('loadTheme', () => {
    it('applies fonts and gradients unless the flag is saved off', async () => {
      mockApp.getTheme.mockResolvedValue({ themeId: 'dracula' });
      await getState().loadTheme();
      expect(getState().experimentalGradients).toBe(true);

      mockApp.getExperimentalSettings.mockResolvedValueOnce({ themeGradients: false });
      await getState().loadTheme();
      expect(getState().experimentalGradients).toBe(false);
      expect(applyTheme).toHaveBeenLastCalledWith(THEMES['dracula'], { experimentalGradients: false });

      // A saved true means what it did before.
      mockApp.getExperimentalSettings.mockResolvedValueOnce({ themeGradients: true });
      await getState().loadTheme();
      expect(getState().experimentalGradients).toBe(true);
    });

    it('drops older reads that finish after a newer theme was applied', async () => {
      let resolveOlder!: (value: { themeId: string }) => void;
      let resolveNewer!: (value: { themeId: string }) => void;
      mockApp.getTheme
        .mockImplementationOnce(() => new Promise((resolve) => { resolveOlder = resolve; }))
        .mockImplementationOnce(() => new Promise((resolve) => { resolveNewer = resolve; }));
      const older = getState().loadTheme();
      const newer = getState().loadTheme();
      resolveNewer({ themeId: 'nord' });
      await newer;
      resolveOlder({ themeId: 'dracula' });
      await older;

      expect(getState().themeId).toBe('nord');
      expect(applyTheme).toHaveBeenCalledExactlyOnceWith(THEMES['nord'], { experimentalGradients: true });
      expect(mockApp.syncActiveTheme).toHaveBeenCalledTimes(1);
      expect(mockApp.syncActiveTheme).toHaveBeenCalledWith(expect.objectContaining({ id: 'nord' }));
      expect(mockApp.updateTitleBarOverlay).toHaveBeenCalledTimes(1);
    });

    it('retains a verified first-paint palette until its pack registers', async () => {
      const themeId = 'plugin:acme:dawn';
      const manifest = { ...THEMES['catppuccin-latte'], id: themeId, colors: { ...THEMES['catppuccin-latte'].colors, base: '#aabbcc' } };
      const saved = { themeId, themeType: 'light', manifestTheme: manifest };
      mockApp.getTheme.mockResolvedValue(saved);
      await getState().loadTheme();
      expect(getState().theme.colors.base).toBe('#aabbcc');

      const mismatched = { ...saved, manifestTheme: { ...manifest, id: 'plugin:acme:old' } };
      mockApp.getTheme.mockResolvedValue(mismatched);
      await getState().loadTheme();
      expect(getState().theme.id).toBe('catppuccin-latte');
    });

    it('keeps pack B through pack A registration, then applies B and its unload fallback', async () => {
      const light = THEMES['catppuccin-latte'];
      const packA = { ...light, id: 'plugin:first:dawn' };
      const packB = { ...light, id: 'plugin:second:dawn', colors: { ...light.colors, base: '#aabbcc', mantle: '#bbaacc' } };
      const saved = { themeId: packB.id, themeType: 'light', manifestTheme: packB };
      mockApp.getTheme.mockResolvedValue(saved);
      try {
        await getState().loadTheme();
        registerTheme(packA);
        await vi.waitFor(() => expect(mockApp.getTheme).toHaveBeenCalledTimes(2));
        await vi.waitFor(() => expect(mockApp.updateTitleBarOverlay).toHaveBeenCalledTimes(2));
        expect(mockApp.updateTitleBarOverlay.mock.calls.map(([colors]) => colors.color)).toEqual(['#bbaacc', '#bbaacc']);
        expect(vi.mocked(applyTheme).mock.calls.map(([theme]) => theme.id)).toEqual([packB.id, packB.id]);
        expect(mockApp.syncActiveTheme.mock.lastCall?.[0]).toMatchObject({ id: packB.id, provisional: true });

        registerTheme(packB);
        expect(mockApp.syncActiveTheme.mock.lastCall?.[0]).not.toHaveProperty('provisional');
        unregisterTheme(packB.id);
        expect(getState().theme.id).toBe(light.id);
        expect(mockApp.syncActiveTheme.mock.lastCall?.[0]).toMatchObject({ id: packB.id, colors: { base: light.colors.base } });
        await getState().loadTheme();
        expect(getState().theme.id).toBe(light.id);
      } finally {
        unregisterTheme(packA.id);
        unregisterTheme(packB.id);
        mockApp.getTheme.mockReset();
      }
    });

    it('falls back when the selected manifest owner settles without registering or the theme is code-only', async () => {
      const light = THEMES['catppuccin-latte'];
      const pack = { ...light, id: 'plugin:withdrawn:dawn' };
      const saved = { themeId: pack.id, themeType: 'light', manifestTheme: pack };
      mockApp.getTheme.mockResolvedValue(saved);
      await getState().loadTheme();
      await getState().finishManifestStartup('unrelated');
      expect(getState().theme.id).toBe(pack.id);
      await getState().finishManifestStartup('withdrawn');
      expect(getState().theme.id).toBe(light.id);
      mockApp.getTheme.mockResolvedValue({ themeId: 'plugin:code-only:dawn', themeType: 'light' } as never);
      await getState().loadTheme();
      expect(getState().theme.id).toBe(light.id);
    });

    it('refreshes the host theme after a refused selection and still reports the refusal', async () => {
      mockApp.getTheme.mockResolvedValue({ themeId: 'dracula' });
      mockApp.saveTheme.mockRejectedValueOnce(new Error(THEME_PREVIEW_CHANGED_MESSAGE));
      await expect(getState().changeSelection({ appearance: 'light' })).rejects.toThrow('Preview changed');
      expect(getState().themeId).toBe('dracula');
    });

    it('does not apply a stale error fallback over a newer theme', async () => {
      let rejectOlder!: (error: Error) => void;
      mockApp.getTheme
        .mockImplementationOnce(() => new Promise((_resolve, reject) => { rejectOlder = reject; }))
        .mockResolvedValueOnce({ themeId: 'nord' });
      const older = getState().loadTheme();
      await getState().loadTheme();
      rejectOlder(new Error('late IPC error'));
      await older;
      expect(getState().themeId).toBe('nord');
      expect(applyTheme).toHaveBeenCalledExactlyOnceWith(THEMES['nord'], { experimentalGradients: true });
    });

    it('keeps a direct theme selection when an older read finishes', async () => {
      let resolveOlder!: (value: { themeId: string }) => void;
      mockApp.getTheme.mockImplementationOnce(() => new Promise((resolve) => { resolveOlder = resolve; }));
      const older = getState().loadTheme();
      await getState().setTheme('nord');
      resolveOlder({ themeId: 'dracula' });
      await older;
      expect(getState().themeId).toBe('nord');
      expect(applyTheme).toHaveBeenCalledExactlyOnceWith(THEMES['nord'], { experimentalGradients: true });
    });

    it('loads theme from IPC settings', async () => {
      mockApp.getTheme.mockResolvedValueOnce({ themeId: 'dracula' });

      await getState().loadTheme();

      expect(getState().themeId).toBe('dracula');
      expect(getState().theme).toBe(THEMES['dracula']);
      expect(applyTheme).toHaveBeenCalledWith(THEMES['dracula'], { experimentalGradients: true });
      expect(mockApp.updateTitleBarOverlay).toHaveBeenCalledWith({
        color: THEMES['dracula'].colors.mantle,
        symbolColor: THEMES['dracula'].colors.text,
      });
    });

    it('falls back to catppuccin-mocha when themeId is missing', async () => {
      mockApp.getTheme.mockResolvedValueOnce({ themeId: '' });

      await getState().loadTheme();

      expect(getState().themeId).toBe('catppuccin-mocha');
      expect(getState().theme).toBe(THEMES['catppuccin-mocha']);
    });

    it('falls back to catppuccin-mocha for unknown theme ID', async () => {
      mockApp.getTheme.mockResolvedValueOnce({ themeId: 'nonexistent-theme' });

      await getState().loadTheme();

      // The `||` fallback means both themeId and theme fall back to default
      // because THEMES['nonexistent-theme'] is undefined (falsy)
      // Code: const id = (settings?.themeId || 'catppuccin-mocha') — id stays as raw string
      // Code: const theme = THEMES[id] || THEMES['catppuccin-mocha'] — theme falls back
      // The raw id IS stored even if invalid; the theme object is the fallback
      expect(getState().themeId).toBe('nonexistent-theme');
      expect(getState().theme).toBe(THEMES['catppuccin-mocha']);
    });

    it('falls back to catppuccin-mocha when getTheme returns null', async () => {
      mockApp.getTheme.mockResolvedValueOnce(null);

      await getState().loadTheme();

      expect(getState().themeId).toBe('catppuccin-mocha');
      expect(getState().theme).toBe(THEMES['catppuccin-mocha']);
    });

    it('applies default theme on error', async () => {
      mockApp.getTheme.mockRejectedValueOnce(new Error('ipc failed'));

      await getState().loadTheme();

      expect(applyTheme).toHaveBeenCalledWith(THEMES['catppuccin-mocha']);
      // State remains at defaults
      expect(getState().themeId).toBe('catppuccin-mocha');
    });

    describe('in a pop-out window (#1662)', () => {
      const bridge = () => window.clubhouse as unknown as { window?: { isPopout: () => boolean } };
      beforeEach(() => { bridge().window = { isPopout: () => true }; });
      afterEach(() => { delete bridge().window; });

      it('does not push the fallback for a theme it does not have', async () => {
        mockApp.getTheme.mockResolvedValueOnce({ themeId: 'plugin:pack:ocean' });

        await getState().loadTheme();

        expect(getState().theme).toBe(THEMES['catppuccin-mocha']);
        expect(mockApp.syncActiveTheme).not.toHaveBeenCalled();
        expect(mockApp.updateTitleBarOverlay).toHaveBeenCalled();
      });

      it('updates its own title bar for a known theme', async () => {
        mockApp.getTheme.mockResolvedValueOnce({ themeId: 'nord' });

        await getState().loadTheme();

        expect(mockApp.syncActiveTheme).not.toHaveBeenCalled();
        expect(mockApp.updateTitleBarOverlay).toHaveBeenCalled();
      });
    });
  });

  // ---- pop-out windows (#5635) ----
  describe('loadTheme in a pop-out window (#5635)', () => {
    const bridge = () => window.clubhouse as unknown as { window?: { isPopout: () => boolean } };
    const plugin: ThemeDefinition = {
      id: 'plugin:workshop:forge',
      name: 'Forge',
      type: 'dark',
      colors: { ...THEMES['catppuccin-mocha'].colors, accent: '#ff8800' },
      hljs: THEMES['catppuccin-mocha'].hljs,
      terminal: THEMES['catppuccin-mocha'].terminal,
      fonts: { ui: 'Inter' },
      gradients: { accent: 'linear-gradient(90deg, #ff8800, #ffcc00)' },
    };
    const mocha = THEMES['catppuccin-mocha'];
    beforeEach(() => { bridge().window = { isPopout: () => true }; });
    afterEach(() => { delete bridge().window; });

    it('applies the plugin theme main synced, without caching it or pushing it back', async () => {
      mockApp.getTheme.mockResolvedValueOnce({ themeId: plugin.id, activeTheme: plugin } as never);

      await getState().loadTheme();

      expect(applyTheme).toHaveBeenCalledExactlyOnceWith(plugin, { experimentalGradients: true, persistCache: false });
      expect(getState().theme).toBe(plugin);
      expect(getState().themeId).toBe(plugin.id);
      // Pushing it back would loop with main's notice; the title bar still needs its colors.
      expect(mockApp.syncActiveTheme).not.toHaveBeenCalled();
      expect(mockApp.updateTitleBarOverlay).toHaveBeenCalledWith({ color: plugin.colors.mantle, symbolColor: plugin.colors.text });
    });

    it.each([undefined, 'bad colour'])('replaces the previous pop-out hue for a legacy definition (%s)', async emphasis => {
      mockApp.getTheme.mockResolvedValueOnce({ themeId: plugin.id, activeTheme: plugin } as never);
      await getState().loadTheme();
      const legacy = { ...plugin, colors: { ...plugin.colors, emphasis } };
      mockApp.getTheme.mockResolvedValueOnce({ themeId: plugin.id, activeTheme: legacy } as never);
      await getState().loadTheme();

      expect(getState().theme.colors.emphasis).toBe('#ff9720');
      expect(applyTheme).toHaveBeenLastCalledWith(getState().theme, { experimentalGradients: true, persistCache: false });
      expect(mockApp.syncActiveTheme).not.toHaveBeenCalled();
      expect(legacy.colors.emphasis).toBe(emphasis);
    });

    it('converges: the Mocha fallback before main syncs, the plugin theme once it re-reads, neither cached', async () => {
      mockApp.getTheme.mockResolvedValueOnce({ themeId: plugin.id });
      await getState().loadTheme();
      expect(getState().theme).toBe(mocha);
      expect(applyTheme).toHaveBeenLastCalledWith(mocha, { experimentalGradients: true, persistCache: false });

      mockApp.getTheme.mockResolvedValueOnce({ themeId: plugin.id, activeTheme: plugin } as never);
      await getState().loadTheme();
      expect(getState().theme).toBe(plugin);
      expect(applyTheme).toHaveBeenLastCalledWith(plugin, { experimentalGradients: true, persistCache: false });
      expect(mockApp.syncActiveTheme).not.toHaveBeenCalled();
    });

    it('follows a switch between plugin themes and back to a built-in', async () => {
      const other = { ...plugin, id: 'plugin:workshop:anvil', name: 'Anvil' } as ThemeDefinition;
      for (const next of [plugin, other]) {
        mockApp.getTheme.mockResolvedValueOnce({ themeId: next.id, activeTheme: next } as never);
        await getState().loadTheme();
        expect(getState().theme).toBe(next);
      }
      mockApp.getTheme.mockResolvedValueOnce({ themeId: 'nord' });
      await getState().loadTheme();
      expect(getState().theme).toBe(THEMES['nord']);
      expect(applyTheme).toHaveBeenLastCalledWith(THEMES['nord'], { experimentalGradients: true, persistCache: false });
    });

    it('applies the gradients setting to the synced theme, and again when it is toggled', async () => {
      mockApp.getTheme.mockResolvedValue({ themeId: plugin.id, activeTheme: plugin } as never);
      mockApp.getExperimentalSettings.mockResolvedValueOnce({ themeGradients: false });
      try {
        await getState().loadTheme();
        expect(applyTheme).toHaveBeenLastCalledWith(plugin, { experimentalGradients: false, persistCache: false });
        expect(getState().experimentalGradients).toBe(false);

        await getState().loadTheme();
        expect(applyTheme).toHaveBeenLastCalledWith(plugin, { experimentalGradients: true, persistCache: false });
        expect(getState().experimentalGradients).toBe(true);
      } finally {
        mockApp.getTheme.mockReset();
      }
    });

    it.each([
      ['for a different theme', { ...plugin, id: 'plugin:workshop:anvil' }],
      ['without colors', { ...plugin, colors: undefined }],
      ['without a terminal palette', { ...plugin, terminal: undefined }],
      ['without highlight colors', { ...plugin, hljs: undefined }],
      ['that is not an object', 'forge'],
    ])('falls back to Mocha, uncached and unpushed, for a synced theme %s', async (_label, activeTheme) => {
      mockApp.getTheme.mockResolvedValueOnce({ themeId: plugin.id, activeTheme } as never);

      await getState().loadTheme();

      expect(getState().theme).toBe(mocha);
      expect(applyTheme).toHaveBeenCalledExactlyOnceWith(mocha, { experimentalGradients: true, persistCache: false });
      expect(mockApp.syncActiveTheme).not.toHaveBeenCalled();
      expect(mockApp.updateTitleBarOverlay).toHaveBeenCalled();
    });

    it('prefers its own copy of a built-in theme over anything main sent', async () => {
      mockApp.getTheme.mockResolvedValueOnce({ themeId: 'nord', activeTheme: { ...plugin, id: 'nord' } } as never);
      await getState().loadTheme();
      expect(getState().theme).toBe(THEMES['nord']);
    });

    it('never caches what it applies, and the error fallback does not either', async () => {
      mockApp.getTheme.mockRejectedValueOnce(new Error('ipc failed'));
      await getState().loadTheme();
      expect(applyTheme).toHaveBeenCalledExactlyOnceWith(mocha, { persistCache: false });
    });
  });

  describe('loadTheme in the main window caches as before (#5635)', () => {
    it('passes no cache option for what it applies', async () => {
      mockApp.getTheme.mockResolvedValueOnce({ themeId: 'nord', activeTheme: { ...THEMES['nord'] } } as never);
      await getState().loadTheme();
      expect(applyTheme).toHaveBeenCalledExactlyOnceWith(THEMES['nord'], { experimentalGradients: true });
    });

    it('does not use a synced theme for an unregistered one: the main window registers its own plugins', async () => {
      mockApp.getTheme.mockResolvedValueOnce({ themeId: 'plugin:workshop:forge', activeTheme: THEMES['nord'] } as never);
      await getState().loadTheme();
      expect(getState().theme).toBe(THEMES['catppuccin-mocha']);
      expect(applyTheme).toHaveBeenCalledExactlyOnceWith(THEMES['catppuccin-mocha'], { experimentalGradients: true });
    });
  });

  // ---- setTheme ----
  describe('setTheme', () => {
    it('applies and persists a valid theme', async () => {
      await getState().setTheme('nord');

      expect(getState().themeId).toBe('nord');
      expect(getState().theme).toBe(THEMES['nord']);
      expect(applyTheme).toHaveBeenCalledWith(THEMES['nord'], { experimentalGradients: true });
      expect(mockApp.updateTitleBarOverlay).toHaveBeenCalledWith({
        color: THEMES['nord'].colors.mantle,
        symbolColor: THEMES['nord'].colors.text,
      });
      expect(mockApp.saveTheme).toHaveBeenCalledWith({ themeId: 'nord' });
    });

    it('keeps the committed document and title bar when a single selection fails', async () => {
      mockApp.saveTheme.mockRejectedValueOnce(new Error('disk full'));
      await expect(getState().setTheme('nord')).rejects.toThrow('disk full');
      expect(getState().themeId).toBe('catppuccin-mocha');
      expect(applyTheme).not.toHaveBeenCalled();
      expect(mockApp.updateTitleBarOverlay).not.toHaveBeenCalled();
      expect(mockApp.syncActiveTheme).not.toHaveBeenCalled();
    });

    it('does not repaint over a newer successful selection when an earlier request fails', async () => {
      let rejectOlder!: (err: Error) => void;
      mockApp.saveTheme.mockImplementationOnce(() => new Promise<void>((_, reject) => { rejectOlder = reject; }));
      const older = getState().setTheme('nord');
      const refused = expect(older).rejects.toThrow('disk full');
      await getState().setTheme('dracula');
      rejectOlder(new Error('disk full'));
      await refused;
      expect(getState().themeId).toBe('dracula');
      expect(applyTheme).toHaveBeenCalledExactlyOnceWith(THEMES.dracula, { experimentalGradients: true });
    });

    it('does nothing for an unknown theme ID', async () => {
      useThemeStore.setState({ themeId: 'dracula', theme: THEMES['dracula'] });

      await getState().setTheme('nonexistent' as ThemeId);

      expect(getState().themeId).toBe('dracula');
      expect(applyTheme).not.toHaveBeenCalled();
      expect(mockApp.saveTheme).not.toHaveBeenCalled();
    });

    it('can switch through all available themes', async () => {
      for (const id of Object.keys(THEMES) as ThemeId[]) {
        await getState().setTheme(id);
        expect(getState().themeId).toBe(id);
        expect(getState().theme).toBe(THEMES[id]);
      }
    });
  });

  // ---- selector stability ----
  describe('selector stability', () => {
    it('theme reference is stable when themeId is unchanged', () => {
      const ref1 = getState().theme;
      const ref2 = getState().theme;
      expect(ref1).toBe(ref2);
    });

    it('theme reference from THEMES map is used directly (no copies)', async () => {
      await getState().setTheme('terminal');
      expect(getState().theme).toBe(THEMES['terminal']);
    });
  });

  // ---- onRegistryChange callbacks ----
  describe('onRegistryChange', () => {
    const fakePluginTheme: ThemeDefinition = {
      id: 'plugin:test:deferred',
      name: 'Deferred',
      type: 'dark',
      colors: THEMES['catppuccin-mocha'].colors,
      hljs: THEMES['catppuccin-mocha'].hljs,
      terminal: THEMES['catppuccin-mocha'].terminal,
    };

    afterEach(() => {
      unregisterTheme(fakePluginTheme.id);
    });

    it('re-applies preferred plugin theme when it registers after a fallback load', () => {
      // Simulate the race: user's saved preference is the plugin theme, but it wasn't
      // registered at startup so loadTheme fell back — themeId points to the plugin
      // but theme is still the mocha fallback.
      useThemeStore.setState({
        themeId: fakePluginTheme.id as ThemeId,
        theme: THEMES['catppuccin-mocha'],
      });
      vi.clearAllMocks();

      // Plugin registers — triggers onRegistryChange
      registerTheme(fakePluginTheme);

      expect(applyTheme).toHaveBeenCalledWith(fakePluginTheme, { experimentalGradients: true });
      expect(mockApp.updateTitleBarOverlay).toHaveBeenCalledWith({
        color: fakePluginTheme.colors.mantle,
        symbolColor: fakePluginTheme.colors.text,
      });
      expect(useThemeStore.getState().theme).toBe(fakePluginTheme);
      // themeId is unchanged — only the applied theme object is updated
      expect(useThemeStore.getState().themeId).toBe(fakePluginTheme.id);
    });

    it('re-applies (for cache consistency) when registry fires and active theme is still valid', () => {
      // Both themeId and theme are the plugin theme. Registry fires for another
      // reason (different plugin registers/unregisters). The fix always re-applies
      // to atomically regenerate the flash-prevention localStorage cache so it
      // stays consistent with the CSS variables written to the document.
      registerTheme(fakePluginTheme);
      useThemeStore.setState({
        themeId: fakePluginTheme.id as ThemeId,
        theme: fakePluginTheme,
      });
      vi.clearAllMocks();

      const otherTheme: ThemeDefinition = {
        ...fakePluginTheme,
        id: 'plugin:test:other',
        name: 'Other',
      };
      registerTheme(otherTheme);
      unregisterTheme(otherTheme.id);

      // applyTheme is called to regenerate the flash-prevention cache atomically
      expect(applyTheme).toHaveBeenCalledWith(fakePluginTheme, { experimentalGradients: true });
    });

    it('falls back to catppuccin-mocha when the active plugin theme is unregistered', async () => {
      registerTheme(fakePluginTheme);
      await getState().setTheme(fakePluginTheme.id as ThemeId);
      vi.clearAllMocks();

      unregisterTheme(fakePluginTheme.id);

      expect(applyTheme).toHaveBeenCalledWith(THEMES['catppuccin-mocha'], { experimentalGradients: true });
      expect(mockApp.updateTitleBarOverlay).toHaveBeenCalledWith({
        color: THEMES['catppuccin-mocha'].colors.mantle,
        symbolColor: THEMES['catppuccin-mocha'].colors.text,
      });
      // themeId keeps the user's selection; only the applied theme falls back
      expect(mockApp.syncActiveTheme).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        id: fakePluginTheme.id, colors: THEMES['catppuccin-mocha'].colors,
      }));
      expect(mockApp.syncActiveTheme.mock.lastCall?.[0]).not.toHaveProperty('definition');
      expect(useThemeStore.getState().themeId).toBe(fakePluginTheme.id);
      expect(useThemeStore.getState().theme).toBe(THEMES['catppuccin-mocha']);
      expect(mockApp.saveTheme).not.toHaveBeenCalled();
    });

    it('restores the selected theme when a pack refresh unregisters and re-registers it (#2096)', async () => {
      registerTheme(fakePluginTheme);
      await getState().setTheme(fakePluginTheme.id as ThemeId);
      vi.clearAllMocks();

      unregisterTheme(fakePluginTheme.id);
      registerTheme(fakePluginTheme);

      expect(useThemeStore.getState().themeId).toBe(fakePluginTheme.id);
      expect(useThemeStore.getState().theme).toBe(fakePluginTheme);
      expect(applyTheme).toHaveBeenLastCalledWith(fakePluginTheme, { experimentalGradients: true });
      expect(mockApp.saveTheme).not.toHaveBeenCalled();
    });

    it('does not re-apply the fallback on every registry change while the selection is missing', async () => {
      registerTheme(fakePluginTheme);
      await getState().setTheme(fakePluginTheme.id as ThemeId);
      unregisterTheme(fakePluginTheme.id);
      vi.clearAllMocks();

      const other: ThemeDefinition = { ...fakePluginTheme, id: 'plugin:test:other', name: 'Other' };
      registerTheme(other);
      unregisterTheme(other.id);

      expect(applyTheme).not.toHaveBeenCalled();
      expect(useThemeStore.getState().themeId).toBe(fakePluginTheme.id);
    });

    it('respects experimentalGradients when re-applying deferred theme', () => {
      useThemeStore.setState({
        themeId: fakePluginTheme.id as ThemeId,
        theme: THEMES['catppuccin-mocha'],
        experimentalGradients: true,
      });
      vi.clearAllMocks();

      registerTheme(fakePluginTheme);

      expect(applyTheme).toHaveBeenCalledWith(fakePluginTheme, { experimentalGradients: true });
    });
  });

  // ---- plugin theme sync to main ----
  describe('active theme sync (Annex colors)', () => {
    const workshop: ThemeDefinition = {
      id: 'plugin:workshop:forge',
      name: 'Forge',
      type: 'dark',
      colors: { ...THEMES['catppuccin-mocha'].colors, accent: '#ff8800' },
      hljs: THEMES['catppuccin-mocha'].hljs,
      terminal: THEMES['catppuccin-mocha'].terminal,
      gradients: { accent: 'linear-gradient(90deg, #ff8800, #ffcc00)' },
    };

    const forgeDefinition = {
      id: workshop.id,
      name: 'Forge',
      type: 'dark',
      colors: workshop.colors,
      hljs: workshop.hljs,
      terminal: workshop.terminal,
      gradients: workshop.gradients,
    };

    afterEach(() => {
      unregisterTheme(workshop.id);
    });

    it('pushes the applied theme, with gradients, when one is selected', async () => {
      registerTheme(workshop);
      mockApp.syncActiveTheme.mockClear();
      await getState().setTheme(workshop.id as ThemeId);
      expect(mockApp.syncActiveTheme).toHaveBeenCalledWith({
        id: workshop.id,
        type: 'dark',
        colors: workshop.colors,
        terminal: workshop.terminal,
        gradients: workshop.gradients,
        definition: forgeDefinition,
      });
    });

    it('sends the whole plugin theme for pop-outs, whatever the gradients setting, and nothing extra for a built-in (#5635)', async () => {
      registerTheme({ ...workshop, fonts: { ui: 'Inter' }, fontOverride: 'Fira Code', collection: 'Forge' } as ThemeDefinition);
      useThemeStore.setState({ experimentalGradients: false });
      await getState().setTheme(workshop.id as ThemeId);
      const sent = mockApp.syncActiveTheme.mock.lastCall?.[0];
      expect(sent).not.toHaveProperty('gradients');
      expect(sent.definition).toEqual({ ...forgeDefinition, fonts: { ui: 'Inter' }, fontOverride: 'Fira Code' });
      expect(sent.definition).not.toHaveProperty('collection');

      await getState().setTheme('dracula');
      expect(mockApp.syncActiveTheme.mock.lastCall?.[0]).not.toHaveProperty('definition');
    });

    it('keeps gradients from phones with the setting off, and pushes again when it changes', async () => {
      registerTheme(workshop);
      useThemeStore.setState({ experimentalGradients: false });
      mockApp.syncActiveTheme.mockClear();
      await getState().setTheme(workshop.id as ThemeId);
      expect(mockApp.syncActiveTheme).toHaveBeenLastCalledWith({
        id: workshop.id, type: 'dark', colors: workshop.colors, terminal: workshop.terminal, definition: forgeDefinition,
      });

      mockApp.setThemeGradients = vi.fn().mockResolvedValue(undefined);
      await getState().setThemeGradients(true);
      expect(mockApp.syncActiveTheme).toHaveBeenLastCalledWith(expect.objectContaining({ gradients: workshop.gradients }));
      await getState().setThemeGradients(false);
      expect(mockApp.syncActiveTheme.mock.lastCall?.[0]).not.toHaveProperty('gradients');
    });

    it('keeps the supplied green link as the source after desktop IPC cloning', async () => {
      const colors = { base: '#fff', text: '#111', link: '#116633', surface0: '#9a9a9a' };
      registerTheme({ ...workshop, type: 'light', colors: colors as ThemeDefinition['colors'] });
      await getState().setTheme(workshop.id);
      const sent = structuredClone(mockApp.syncActiveTheme.mock.lastCall![0]);
      expect(sent.colors.emphasis).toBe('#09361b');
      expect(completeThemePalette(sent).colors.emphasis).toBe('#09361b');
      expect(withCompletePalette(sent.definition).colors.emphasis).toBe('#09361b');
      expect(sent.colors).not.toHaveProperty('emphasisSource');
    });

    it('preserves the original solid colour through registration, toggles and a cloned pop-out', async () => {
      const light = THEMES['catppuccin-latte'];
      const gradients = { background: 'linear-gradient(#fff, #bbb)' };
      registerTheme({ ...light, id: workshop.id, gradients });
      await getState().setTheme(workshop.id);
      const on = mockApp.syncActiveTheme.mock.lastCall![0].colors.emphasis;
      expect(on).not.toBe(light.colors.emphasis);
      mockApp.setThemeGradients = vi.fn().mockResolvedValue(undefined);
      await getState().setThemeGradients(false);
      const sent = structuredClone(mockApp.syncActiveTheme.mock.lastCall![0]);
      expect(sent.colors.emphasis).toBe(light.colors.emphasis);
      expect(sent.gradients).toBeUndefined();
      const popout = withCompletePalette(sent.definition);
      expect(withCompletePalette(popout, false).colors.emphasis).toBe(light.colors.emphasis);
      expect(popout.colors.emphasis).toBe(on);
      await getState().setThemeGradients(true);
      expect(mockApp.syncActiveTheme.mock.lastCall![0].colors.emphasis).toBe(on);
      expect(light.colors.emphasis).toBe('#6821b3');
    });

    it('sends the solid highlight to phones when gradients are disabled and retains the full pop-out definition', async () => {
      const gradients = { background: 'linear-gradient(#000, #000)' };
      const colors = { ...THEMES['catppuccin-latte'].colors, text: '#000', accent: '#000', emphasis: undefined };
      registerTheme({ ...workshop, type: 'light', colors, gradients });
      useThemeStore.setState({ experimentalGradients: false });
      await getState().setTheme(workshop.id as ThemeId);
      const sent = mockApp.syncActiveTheme.mock.lastCall?.[0];
      expect(sent).not.toHaveProperty('gradients');
      expect(sent.colors.emphasis).toBe('#202020');
      expect(sent.definition.gradients).toEqual(gradients);
      expect(sent.definition.colors.emphasis).not.toBe(sent.colors.emphasis);
    });

    it('keeps the failed gradient preview out of the phone palette', async () => {
      registerTheme(workshop);
      useThemeStore.setState({ themeId: workshop.id as ThemeId, theme: workshop, experimentalGradients: true });
      mockApp.setThemeGradients = vi.fn().mockRejectedValue(new Error('refused'));
      mockApp.syncActiveTheme.mockClear();
      expect(await getState().setThemeGradients(false)).toBe(false);
      expect(mockApp.syncActiveTheme).not.toHaveBeenCalled();
      expect(getState().experimentalGradients).toBe(true);
    });

    it('pushes a selected plugin theme once it registers after a fallback load', () => {
      useThemeStore.setState({ themeId: workshop.id as ThemeId, theme: THEMES['catppuccin-mocha'] });
      mockApp.syncActiveTheme.mockClear();
      registerTheme(workshop);
      expect(mockApp.syncActiveTheme).toHaveBeenLastCalledWith(expect.objectContaining({ id: workshop.id, colors: workshop.colors }));
    });

    it('pushes a pack theme with the colors it omits derived (#2472)', async () => {
      const id = 'plugin:test-neon:cyberpunk' as ThemeId;
      registerTheme({ ...NEON_CYBERPUNK_THEME, id } as unknown as ThemeDefinition);
      try {
        mockApp.syncActiveTheme.mockClear();
        await getState().setTheme(id);
        expect(mockApp.syncActiveTheme.mock.calls[0][0].colors).toEqual({
          ...NEON_CYBERPUNK_THEME.colors,
          accent2: '#ff2090',
          overlay: '#5d5d83',
          overlay0: '#434365',
          overlay1: '#5d5d83',
          emphasis: '#ff3c9e',
        });
      } finally {
        unregisterTheme(id);
      }
    });

    it('logs a sync main rejects instead of swallowing it (#2472)', async () => {
      mockApp.syncActiveTheme.mockRejectedValueOnce(new Error('theme.colors is missing surface2'));
      await getState().setTheme('dracula');
      await vi.waitFor(() => expect(rendererLog).toHaveBeenCalledWith('core:theme', 'warn', 'Active theme sync failed', {
        meta: { themeId: 'dracula', error: 'theme.colors is missing surface2' },
      }));
    });

    it('leaves gradients out for a theme without them', async () => {
      mockApp.syncActiveTheme.mockClear();
      await getState().setTheme('dracula');
      expect(mockApp.syncActiveTheme.mock.calls[0][0]).not.toHaveProperty('gradients');
    });
  });

  describe('plugin theme sync', () => {
    const fakePluginTheme: ThemeDefinition = {
      id: 'plugin:test:ocean',
      name: 'Ocean',
      type: 'dark',
      colors: THEMES['catppuccin-mocha'].colors,
      hljs: THEMES['catppuccin-mocha'].hljs,
      terminal: THEMES['catppuccin-mocha'].terminal,
    };

    afterEach(() => {
      unregisterTheme(fakePluginTheme.id);
    });

    it('syncs plugin themes to main when a theme is registered', () => {
      mockApp.syncPluginThemes.mockClear();
      registerTheme(fakePluginTheme);

      expect(mockApp.syncPluginThemes).toHaveBeenCalledTimes(1);
      const synced = mockApp.syncPluginThemes.mock.calls[0][0];
      const ids = synced.map((t: { id: string }) => t.id);
      expect(ids).toContain('plugin:test:ocean');
      // Builtins should NOT be in the synced list
      expect(ids).not.toContain('catppuccin-mocha');
    });

    it('syncs updated list when a plugin theme is unregistered', () => {
      registerTheme(fakePluginTheme);
      mockApp.syncPluginThemes.mockClear();
      unregisterTheme(fakePluginTheme.id);

      expect(mockApp.syncPluginThemes).toHaveBeenCalledTimes(1);
      const synced = mockApp.syncPluginThemes.mock.calls[0][0];
      const ids = synced.map((t: { id: string }) => t.id);
      expect(ids).not.toContain('plugin:test:ocean');
    });

    it('refreshes availableThemeIds when registry changes', () => {
      registerTheme(fakePluginTheme);
      expect(getState().availableThemeIds).toContain('plugin:test:ocean');

      unregisterTheme(fakePluginTheme.id);
      expect(getState().availableThemeIds).not.toContain('plugin:test:ocean');
    });
  });

  // ── LB-SP-006: registry change — cache consistency ──────────────────

  describe('flash-prevention cache consistency on registry change (LB-SP-006)', () => {
    const pluginTheme: ThemeDefinition = {
      id: 'plugin:test:cache-test',
      name: 'Cache Test',
      type: 'dark',
      colors: THEMES['catppuccin-mocha'].colors,
      hljs: THEMES['catppuccin-mocha'].hljs,
      terminal: THEMES['catppuccin-mocha'].terminal,
    };

    afterEach(() => {
      unregisterTheme(pluginTheme.id);
    });

    it('does NOT remove localStorage cache when active theme is still registered', () => {
      registerTheme(pluginTheme);
      useThemeStore.setState({
        themeId: pluginTheme.id as ThemeId,
        theme: pluginTheme,
      });
      vi.clearAllMocks();

      // Trigger registry change by registering another theme
      const other: ThemeDefinition = { ...pluginTheme, id: 'plugin:test:other2', name: 'Other' };
      registerTheme(other);
      unregisterTheme(other.id);

      expect(localStorage.removeItem).not.toHaveBeenCalledWith('clubhouse-theme-vars');
    });

    it('re-applies theme (regenerating cache) when registry fires with valid theme', () => {
      registerTheme(pluginTheme);
      useThemeStore.setState({
        themeId: pluginTheme.id as ThemeId,
        theme: pluginTheme,
      });
      vi.clearAllMocks();

      const other: ThemeDefinition = { ...pluginTheme, id: 'plugin:test:other3', name: 'Other3' };
      registerTheme(other);
      unregisterTheme(other.id);

      // applyTheme must be called to keep CSS vars and flash-prevention cache in sync
      expect(applyTheme).toHaveBeenCalledWith(pluginTheme, { experimentalGradients: true });
    });

    it('removes localStorage cache when active plugin theme is unregistered', async () => {
      registerTheme(pluginTheme);
      await getState().setTheme(pluginTheme.id as ThemeId);
      localStorageStore['clubhouse-theme-vars'] = 'stale-vars';
      vi.clearAllMocks();

      unregisterTheme(pluginTheme.id);

      expect(localStorage.removeItem).toHaveBeenCalledWith('clubhouse-theme-vars');
    });

    it('applies catppuccin-mocha and does not leave stale cache when theme unregistered', async () => {
      registerTheme(pluginTheme);
      await getState().setTheme(pluginTheme.id as ThemeId);
      localStorageStore['clubhouse-theme-vars'] = 'stale-vars';
      vi.clearAllMocks();

      unregisterTheme(pluginTheme.id);

      expect(useThemeStore.getState().theme).toBe(THEMES['catppuccin-mocha']);
      expect(applyTheme).toHaveBeenCalledWith(THEMES['catppuccin-mocha'], { experimentalGradients: true });
      // Cache was removed, not left stale
      expect(localStorageStore['clubhouse-theme-vars']).toBeUndefined();
    });
  });
});

describe('replaced and missing themes (#2755)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // An earlier test can leave these returning nothing; loadTheme needs promises.
    mockApp.updateTitleBarOverlay.mockResolvedValue(undefined);
    mockApp.saveTheme.mockResolvedValue(undefined);
    mockApp.getExperimentalSettings.mockResolvedValue({} as Record<string, boolean>);
    useThemeStore.setState({ themeId: 'catppuccin-mocha', theme: THEMES['catppuccin-mocha'], experimentalGradients: true });
  });

  it('loads and saves an old pack id as the built-in, never showing a fallback', async () => {
    mockApp.getTheme.mockResolvedValueOnce({ themeId: 'plugin:fall-themes:maple' });
    await getState().loadTheme();
    expect(getState().themeId).toBe('maple');
    expect(applyTheme).toHaveBeenCalledExactlyOnceWith(THEMES.maple, expect.anything());

    await getState().setTheme('plugin:neon-themes:cyberpunk' as ThemeId);
    expect(getState().themeId).toBe('neon-cyberpunk');
    expect(mockApp.saveTheme).toHaveBeenLastCalledWith({ themeId: 'neon-cyberpunk' });
  });

  it('shows Latte for a missing light theme, keeps the choice and returns to it', async () => {
    const id = 'plugin:acme:dawn' as ThemeId;
    mockApp.getTheme.mockResolvedValueOnce({ themeId: id, themeType: 'light' } as never);
    await getState().loadTheme();
    expect(getState()).toMatchObject({ themeId: id, theme: THEMES['catppuccin-latte'] });
    try {
      registerTheme({ ...THEMES['catppuccin-latte'], id, name: 'Dawn' });
      expect(getState().theme.id).toBe(id);
      unregisterTheme(id);
      expect(getState()).toMatchObject({ themeId: id, theme: THEMES['catppuccin-latte'] });
    } finally {
      unregisterTheme(id);
    }
  });
});
