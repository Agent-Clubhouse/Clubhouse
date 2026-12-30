import { describe, it, expect, vi, beforeEach } from 'vitest';
import { ThemeDefinition } from '../../shared/types';
import { contrastRatio, gradientBackdrops, mixColors, withCompletePalette } from '../../shared/theme-colors';
import { THEME_PAIRS, getThemePair, themeSidePalette, type PairedAppearance, type ThemeSide } from '../../shared/theme-pairs';
import { PAIRED_DARK_PALETTES } from '../../shared/theme-palettes/paired-dark-palettes';
import { toolLinkColor } from './theme-contrast';

// Mock DOM environment
const mockSetProperty = vi.fn();
const mockRemoveProperty = vi.fn();
const mockClassList = { add: vi.fn(), remove: vi.fn(), toggle: (name: string, on: boolean) => (on ? mockClassList.add : mockClassList.remove)(name) };
const mockLocalStorage = new Map<string, string>();

// Set up globals before importing
Object.defineProperty(globalThis, 'document', {
  value: {
    documentElement: {
      style: { setProperty: mockSetProperty, removeProperty: mockRemoveProperty },
      classList: mockClassList,
    },
  },
  writable: true,
});

Object.defineProperty(globalThis, 'localStorage', {
  value: {
    setItem: (key: string, value: string) => mockLocalStorage.set(key, value),
    getItem: (key: string) => mockLocalStorage.get(key) ?? null,
    removeItem: (key: string) => mockLocalStorage.delete(key),
  },
  writable: true,
});

import { catppuccinMocha } from './catppuccin-mocha';
import { BUILTIN_THEMES } from './index';
import { NEON_CYBERPUNK_THEME } from '../../shared/__fixtures__/neon-cyberpunk-theme';
import { applyTheme, hexToRgbChannels, selectChevron, themeToStyleVars } from './apply-theme';

function makeTheme(overrides?: Partial<ThemeDefinition>): ThemeDefinition {
  return {
    id: 'mocha' as any,
    name: 'Mocha',
    type: 'dark',
    colors: {
      base: '#1e1e2e',
      mantle: '#181825',
      crust: '#11111b',
      text: '#cdd6f4',
      subtext0: '#a6adc8',
      subtext1: '#bac2de',
      surface0: '#313244',
      surface1: '#45475a',
      surface2: '#585b70',
      accent: '#cba6f7',
      link: '#89b4fa',
      warning: '#f9e2af',
      error: '#f38ba8',
      info: '#89b4fa',
      success: '#a6e3a1',
      accent2: '#74c7ec',
      overlay: '#7f849c',
      overlay0: '#6c7086',
      overlay1: '#7f849c',
    },
    hljs: {
      keyword: '#cba6f7',
      string: '#a6e3a1',
      number: '#fab387',
      comment: '#6c7086',
      function: '#89b4fa',
      type: '#f9e2af',
      variable: '#cdd6f4',
      regexp: '#f5c2e7',
      tag: '#f38ba8',
      attribute: '#89b4fa',
      symbol: '#f2cdcd',
      meta: '#f5c2e7',
      addition: '#a6e3a1',
      deletion: '#f38ba8',
      property: '#89dceb',
      punctuation: '#bac2de',
    },
    terminal: catppuccinMocha.terminal,
    ...overrides,
  };
}

describe('hexToRgbChannels', () => {
  it('converts a hex color to space-separated RGB channels', () => {
    expect(hexToRgbChannels('#1e1e2e')).toBe('30 30 46');
    expect(hexToRgbChannels('#ffffff')).toBe('255 255 255');
    expect(hexToRgbChannels('#000000')).toBe('0 0 0');
  });

  it('returns "0 0 0" for an undefined color (plugin-contributed theme missing a slot)', () => {
    expect(hexToRgbChannels(undefined as unknown as string)).toBe('0 0 0');
  });

  it('returns "0 0 0" for an empty string', () => {
    expect(hexToRgbChannels('')).toBe('0 0 0');
  });
});

describe('themeToStyleVars', () => {
  it('fills missing slots from the zone palette instead of inheriting from the app', () => {
    const theme = makeTheme();
    delete (theme.colors as any).accent2;

    let result: Record<string, string> | undefined;
    expect(() => { result = themeToStyleVars(theme); }).not.toThrow();
    expect(result!['--ctp-accent2']).toBe('203 166 247');
    expect(result!['--ctp-base']).toBe('30 30 46');
  });

  it('gives a zone its own emphasis even for a legacy palette', () => {
    const theme = makeTheme();
    expect(themeToStyleVars(NEON_CYBERPUNK_THEME as unknown as ThemeDefinition)['--ctp-emphasis']).toBe('255 60 158');
    theme.colors.emphasis = '#fab387';
    expect(themeToStyleVars(theme)['--ctp-emphasis']).toBe('250 179 135');
  });

  it('sets camelCase colorScheme and accentColor for scoped React zones (avoiding hyphenated style warnings)', () => {
    const darkVars = themeToStyleVars(makeTheme({ type: 'dark' }));
    expect(darkVars.colorScheme).toBe('dark');
    expect(darkVars['color-scheme']).toBeUndefined();
    expect(darkVars.accentColor).toBe('#cba6f7');

    const lightVars = themeToStyleVars(makeTheme({ type: 'light' }));
    expect(lightVars.colorScheme).toBe('light');
    expect(lightVars['color-scheme']).toBeUndefined();
  });

  it('derives contrast-safe placeholder, caret, and selection vars for scoped zones', () => {
    const vars = themeToStyleVars(makeTheme());
    expect(vars['--ctp-placeholder']).toMatch(/^\d+ \d+ \d+$/);
    expect(vars['--ctp-caret']).toMatch(/^\d+ \d+ \d+$/);
    expect(vars['--ctp-selection-bg']).toMatch(/^\d+ \d+ \d+$/);
    expect(vars['--ctp-selection-fg']).toMatch(/^\d+ \d+ \d+$/);
  });

  it('gives a zone its theme\'s Codex tint, else its own text color', () => {
    const theme = makeTheme();
    expect(themeToStyleVars(theme)['--brand-codex']).toBe('205 214 244');
    theme.colors.brandCodex = '#010203';
    expect(themeToStyleVars(theme)['--brand-codex']).toBe('1 2 3');
  });
});

describe('applyTheme', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockLocalStorage.clear();
  });

  describe('color CSS variables', () => {
    it('sets all 15 color CSS variables as space-separated RGB channels', () => {
      applyTheme(makeTheme());

      // --ctp-base = #1e1e2e → "30 30 46"
      expect(mockSetProperty).toHaveBeenCalledWith('--ctp-base', '30 30 46');
      // --ctp-text = #cdd6f4 → "205 214 244"
      expect(mockSetProperty).toHaveBeenCalledWith('--ctp-text', '205 214 244');
      // --ctp-accent = #cba6f7 → "203 166 247"
      expect(mockSetProperty).toHaveBeenCalledWith('--ctp-accent', '203 166 247');
      // Text on the accent (#3086): Mocha's crust reads best on its mauve accent.
      expect(mockSetProperty).toHaveBeenCalledWith('--ctp-on-accent', '17 17 27');
    });

    it('converts pure white (#ffffff) correctly', () => {
      const theme = makeTheme();
      theme.colors.text = '#ffffff';
      applyTheme(theme);

      expect(mockSetProperty).toHaveBeenCalledWith('--ctp-text', '255 255 255');
    });

    it('converts pure black (#000000) correctly', () => {
      const theme = makeTheme();
      theme.colors.base = '#000000';
      applyTheme(theme);

      expect(mockSetProperty).toHaveBeenCalledWith('--ctp-base', '0 0 0');
    });
  });

  describe('hljs CSS variables', () => {
    it('sets all 16 hljs CSS variables as raw hex values', () => {
      applyTheme(makeTheme());

      // hljs vars should be set as hex, not RGB channels
      expect(mockSetProperty).toHaveBeenCalledWith('--hljs-keyword', '#cba6f7');
      expect(mockSetProperty).toHaveBeenCalledWith('--hljs-string', '#a6e3a1');
      expect(mockSetProperty).toHaveBeenCalledWith('--hljs-number', '#fab387');
      expect(mockSetProperty).toHaveBeenCalledWith('--hljs-comment', '#6c7086');
      expect(mockSetProperty).toHaveBeenCalledWith('--hljs-function', '#89b4fa');
      expect(mockSetProperty).toHaveBeenCalledWith('--hljs-punctuation', '#bac2de');
    });
  });

  describe('font override', () => {
    it('adds theme-mono class and stores font when fontOverride is set', () => {
      applyTheme(makeTheme({ fontOverride: 'Fira Code' }));

      expect(mockClassList.add).toHaveBeenCalledWith('theme-mono');
      expect(mockLocalStorage.get('clubhouse-theme-font')).toBe('Fira Code');
    });

    it('removes theme-mono class and clears font when no fontOverride', () => {
      applyTheme(makeTheme());

      expect(mockClassList.remove).toHaveBeenCalledWith('theme-mono');
      expect(mockLocalStorage.has('clubhouse-theme-font')).toBe(false);
    });
  });

  describe('persistCache: false (pop-outs, #5635)', () => {
    it('applies the theme but leaves the main window\'s flash-prevention cache and font alone', () => {
      mockLocalStorage.set('clubhouse-theme-vars', '{"--ctp-base":"plugin"}');
      mockLocalStorage.set('clubhouse-theme-font', 'Fira Code');

      applyTheme(makeTheme(), { persistCache: false });

      expect(mockSetProperty).toHaveBeenCalledWith('--ctp-base', hexToRgbChannels('#1e1e2e'));
      expect(mockClassList.remove).toHaveBeenCalledWith('theme-mono');
      expect(mockLocalStorage.get('clubhouse-theme-vars')).toBe('{"--ctp-base":"plugin"}');
      expect(mockLocalStorage.get('clubhouse-theme-font')).toBe('Fira Code');
    });

    it('does not write a font override either', () => {
      applyTheme(makeTheme({ fontOverride: 'Fira Code' }), { persistCache: false });

      expect(mockClassList.add).toHaveBeenCalledWith('theme-mono');
      expect(mockLocalStorage.has('clubhouse-theme-font')).toBe(false);
    });

    it('still applies gradients while leaving the cache', () => {
      applyTheme(makeTheme({ gradients: { background: 'linear-gradient(#000, #111)' } }), { experimentalGradients: true, persistCache: false });

      expect(mockSetProperty).toHaveBeenCalledWith('--theme-gradient-bg', 'linear-gradient(#000, #111)');
      expect(mockLocalStorage.has('clubhouse-theme-vars')).toBe(false);
    });

    it('caches as before when the option is unset or true', () => {
      applyTheme(makeTheme());
      expect(mockLocalStorage.has('clubhouse-theme-vars')).toBe(true);
      mockLocalStorage.clear();
      applyTheme(makeTheme(), { persistCache: true });
      expect(mockLocalStorage.has('clubhouse-theme-vars')).toBe(true);
    });
  });

  describe('localStorage cache', () => {
    it('caches all CSS variables to localStorage for flash prevention', () => {
      applyTheme(makeTheme());

      const cached = JSON.parse(mockLocalStorage.get('clubhouse-theme-vars')!);
      // Should include both color (RGB) and hljs (hex) vars
      expect(cached['--ctp-base']).toBe('30 30 46');
      expect(cached['--hljs-keyword']).toBe('#cba6f7');
    });

    it('overwrites previous cache on theme change', () => {
      applyTheme(makeTheme());
      const first = mockLocalStorage.get('clubhouse-theme-vars');

      const theme2 = makeTheme();
      theme2.colors.base = '#ffffff';
      applyTheme(theme2);

      const second = mockLocalStorage.get('clubhouse-theme-vars');
      expect(second).not.toBe(first);
      const cached = JSON.parse(second!);
      expect(cached['--ctp-base']).toBe('255 255 255');
    });
  });

  describe('select chevron (#2443)', () => {
    it('draws the chevron in the theme\'s overlay1 color, and caches it', () => {
      const theme = makeTheme();
      theme.colors.overlay1 = '#4c4f69';
      applyTheme(theme);
      const chevron = selectChevron('#4c4f69');
      expect(decodeURIComponent(chevron)).toContain("stroke='rgb(76,79,105)'");
      expect(chevron).toMatch(/^url\("data:image\/svg\+xml,[^"]+"\)$/);
      expect(mockSetProperty).toHaveBeenCalledWith('--select-chevron', chevron);
      expect(JSON.parse(mockLocalStorage.get('clubhouse-theme-vars')!)['--select-chevron']).toBe(chevron);
    });

    it('sets it for a zone too, so a zone with another theme draws its own', () => {
      const theme = makeTheme();
      theme.colors.overlay1 = '#9ca0b0';
      expect(themeToStyleVars(theme)['--select-chevron']).toBe(selectChevron('#9ca0b0'));
    });
  });

  describe('shadow CSS variables (theme-aware)', () => {
    it('sets dark theme shadows for dark themes', () => {
      applyTheme(makeTheme({ type: 'dark' }));

      expect(mockSetProperty).toHaveBeenCalledWith('--shadow-depth', '0 4px 24px rgba(0, 0, 0, 0.5)');
      expect(mockSetProperty).toHaveBeenCalledWith('--shadow-elevation', '0 12px 40px rgba(0, 0, 0, 0.6)');
      expect(mockSetProperty).toHaveBeenCalledWith('--grid-dot-color', 'rgba(255, 255, 255, 0.1)');
    });

    it('sets light theme shadows for light themes', () => {
      applyTheme(makeTheme({ type: 'light' }));

      expect(mockSetProperty).toHaveBeenCalledWith('--shadow-depth', '0 4px 24px rgba(0, 0, 0, 0.1)');
      expect(mockSetProperty).toHaveBeenCalledWith('--shadow-elevation', '0 12px 40px rgba(0, 0, 0, 0.08)');
      expect(mockSetProperty).toHaveBeenCalledWith('--grid-dot-color', 'rgba(0, 0, 0, 0.08)');
    });

    it('includes shadow variables in localStorage cache', () => {
      applyTheme(makeTheme({ type: 'light' }));

      const cached = JSON.parse(mockLocalStorage.get('clubhouse-theme-vars')!);
      expect(cached['--shadow-depth']).toBe('0 4px 24px rgba(0, 0, 0, 0.1)');
      expect(cached['--shadow-elevation']).toBe('0 12px 40px rgba(0, 0, 0, 0.08)');
      expect(cached['--grid-dot-color']).toBe('rgba(0, 0, 0, 0.08)');
    });
  });

  describe('chat emphasis', () => {
    it('sets and caches the theme\'s emphasis', () => {
      const theme = makeTheme();
      theme.colors.emphasis = '#fab387';
      applyTheme(theme);
      expect(mockSetProperty).toHaveBeenCalledWith('--ctp-emphasis', '250 179 135');
      expect(JSON.parse(mockLocalStorage.get('clubhouse-theme-vars')!)['--ctp-emphasis']).toBe('250 179 135');
    });

    it.each([undefined, '', 'red', '#fff00000', 7, '#0c0c18'])('replaces the previous theme at root, first paint and in a separate zone for %s', emphasis => {
      applyTheme(BUILTIN_THEMES['cherry-blossom']);
      const theme = {
        ...NEON_CYBERPUNK_THEME, colors: { ...NEON_CYBERPUNK_THEME.colors, emphasis },
      } as unknown as ThemeDefinition;
      const before = mockLocalStorage.get('clubhouse-theme-vars')!;
      expect(themeToStyleVars(theme)['--ctp-emphasis']).toBe('255 60 158');
      expect(mockLocalStorage.get('clubhouse-theme-vars')).toBe(before);
      mockSetProperty.mockClear();
      applyTheme(theme);
      expect(mockSetProperty).toHaveBeenCalledWith('--ctp-emphasis', '255 60 158');
      expect(JSON.parse(mockLocalStorage.get('clubhouse-theme-vars')!)['--ctp-emphasis']).toBe('255 60 158');
    });

    it('clears an oversized background from the window and cache while keeping the solid palette', () => {
      const background = `linear-gradient(#000, ${' '.repeat(8192)}#000)`;
      const light = BUILTIN_THEMES['catppuccin-latte'];
      applyTheme({ ...light, gradients: { background } }, { experimentalGradients: true });
      const cached = JSON.parse(mockLocalStorage.get('clubhouse-theme-vars')!);
      expect(mockRemoveProperty).toHaveBeenCalledWith('--theme-gradient-bg');
      expect(cached).not.toHaveProperty('--theme-gradient-bg');
      expect(cached['--ctp-emphasis']).toBe(hexToRgbChannels(light.colors.emphasis));
    });

    it('drops a partial plugin gradient from the window and cache and uses the solid highlight', () => {
      const light = BUILTIN_THEMES['catppuccin-latte'];
      const colors = { ...light.colors, text: '#000', accent: '#000', emphasis: undefined };
      applyTheme({ ...light, colors, gradients: { background: 'linear-gradient(#000, #12g)' } }, { experimentalGradients: true });
      const cached = JSON.parse(mockLocalStorage.get('clubhouse-theme-vars')!);
      expect(mockRemoveProperty).toHaveBeenCalledWith('--theme-gradient-bg');
      expect(mockClassList.remove).toHaveBeenCalledWith('theme-gradient-bg');
      expect(cached).not.toHaveProperty('--theme-gradient-bg');
      expect(cached).not.toHaveProperty('gradientVersion');
      expect(mockSetProperty).toHaveBeenCalledWith('--ctp-emphasis', '32 32 32');
      expect(cached['--ctp-emphasis']).toBe('32 32 32');
    });

    it('ignores an inactive background when the window or Canvas zone paints a solid theme', () => {
      const light = BUILTIN_THEMES['catppuccin-latte'];
      const plugin = withCompletePalette({
        ...light, id: 'plugin:contrast',
        colors: { ...light.colors, text: '#000', accent: '#000', emphasis: undefined },
        gradients: { background: 'linear-gradient(#000, #000)' },
      });
      // The dark gradient and the light surfaces cannot share one AA shade.
      expect(plugin.colors.emphasis).not.toBe('#202020');
      applyTheme(plugin, { experimentalGradients: true });
      expect(mockSetProperty).toHaveBeenCalledWith('--ctp-emphasis', hexToRgbChannels(plugin.colors.emphasis!));
      mockSetProperty.mockClear();
      applyTheme(plugin, { experimentalGradients: false });
      expect(mockSetProperty).toHaveBeenCalledWith('--ctp-emphasis', '32 32 32');
      expect(JSON.parse(mockLocalStorage.get('clubhouse-theme-vars')!)['--ctp-emphasis']).toBe('32 32 32');
      expect(themeToStyleVars(plugin)['--ctp-emphasis']).toBe('32 32 32');
    });

    it.each([false, true])('publishes all built-in chat colours to the root, cache and scoped styles (gradients=%s)', experimentalGradients => {
      for (const theme of Object.values(BUILTIN_THEMES)) {
        mockSetProperty.mockClear();
        applyTheme(theme, { experimentalGradients });
        const zone = themeToStyleVars(theme);
        const applied = Object.fromEntries(mockSetProperty.mock.calls);
        const cached = JSON.parse(mockLocalStorage.get('clubhouse-theme-vars')!);
        const stops = experimentalGradients ? gradientBackdrops(theme.gradients?.background, theme.colors.base) : [];
        const toolLink = hexToRgbChannels(toolLinkColor(theme.colors, stops));
        for (const vars of [applied, cached]) expect(vars['--ctp-tool-link']).toBe(toolLink);
        expect(zone['--ctp-tool-link']).toBe(hexToRgbChannels(toolLinkColor(theme.colors, [])));
        for (const [key, color] of Object.entries(theme.colors)) {
          if (key.startsWith('brand')) continue;
          const name = `--ctp-${key}`;
          const expected = hexToRgbChannels(color);
          expect([applied[name], zone[name], cached[name]], `${theme.id} ${name}`).toEqual([expected, expected, expected]);
        }
      }
    });

    it('replaces every chat role in a sparse legacy zone even after the opposite theme was applied', () => {
      applyTheme(BUILTIN_THEMES['catppuccin-mocha']);
      const legacy = {
        type: 'light', colors: { base: '#fff', text: '#222', accent: '#be5e77', link: 'bad', accent2: null },
      } as unknown as ThemeDefinition;
      const zone = themeToStyleVars(legacy);
      expect(zone).toMatchObject({
        '--ctp-emphasis': '154 76 97', '--ctp-text': '34 34 34', '--ctp-base': '255 255 255',
        '--ctp-accent2': '190 94 119', '--ctp-link': '190 94 119',
      });
      mockSetProperty.mockClear();
      applyTheme(legacy);
      const root = Object.fromEntries(mockSetProperty.mock.calls);
      const cached = JSON.parse(mockLocalStorage.get('clubhouse-theme-vars')!);
      for (const [name, value] of Object.entries(zone)) {
        if (!name.startsWith('--ctp-')) continue;
        expect([root[name], cached[name]]).toEqual([value, value]);
      }
    });
  });

  describe('color-scheme (native form controls and scrollbars)', () => {
    it('sets color-scheme to dark for dark themes and light for light themes, and caches it', () => {
      applyTheme(makeTheme({ type: 'dark' }));
      expect(mockSetProperty).toHaveBeenCalledWith('color-scheme', 'dark');
      expect(JSON.parse(mockLocalStorage.get('clubhouse-theme-vars')!)['color-scheme']).toBe('dark');

      vi.clearAllMocks();
      applyTheme(makeTheme({ type: 'light' }));
      expect(mockSetProperty).toHaveBeenCalledWith('color-scheme', 'light');
      expect(JSON.parse(mockLocalStorage.get('clubhouse-theme-vars')!)['color-scheme']).toBe('light');
    });
  });

  describe('derived contrast-safe input tokens', () => {
    it('sets and caches --ctp-placeholder, --ctp-caret, --ctp-selection-bg and --ctp-selection-fg', () => {
      applyTheme(catppuccinMocha);
      expect(mockSetProperty).toHaveBeenCalledWith('--ctp-placeholder', '148 155 180');
      expect(mockSetProperty).toHaveBeenCalledWith('--ctp-caret', '137 180 250');
      expect(mockSetProperty).toHaveBeenCalledWith('--ctp-selection-bg', '62 75 107');
      expect(mockSetProperty).toHaveBeenCalledWith('--ctp-selection-fg', '205 214 244');
      const cached = JSON.parse(mockLocalStorage.get('clubhouse-theme-vars')!);
      expect(cached['--ctp-placeholder']).toBe('148 155 180');
      expect(cached['--ctp-caret']).toBe('137 180 250');
      expect(cached['--ctp-selection-bg']).toBe('62 75 107');
      expect(cached['--ctp-selection-fg']).toBe('205 214 244');
    });
  });

  describe('total variable count', () => {
    it('sets exactly 49 CSS properties for a plain theme (color-scheme + 20 colors + on-accent + tool link + 2 text roles + 4 derived input tokens + select chevron + 16 hljs + 3 shadows)', () => {
      applyTheme(makeTheme());
      expect(mockSetProperty).toHaveBeenCalledTimes(49);
      expect(mockSetProperty).toHaveBeenCalledWith('--ctp-muted-text', '108 112 134');
      expect(mockSetProperty).toHaveBeenCalledWith('--ctp-secondary-text', '127 132 156');
    });
  });

  describe('missing color slots (plugin-contributed themes)', () => {
    it('does not throw when accent2 is undefined', () => {
      const theme = makeTheme();
      delete (theme.colors as any).accent2;
      expect(() => applyTheme(theme)).not.toThrow();
    });

    it('fills a missing secondary accent from the primary one', () => {
      const theme = makeTheme();
      delete (theme.colors as any).accent2;
      applyTheme(theme);
      expect(mockSetProperty).toHaveBeenCalledWith('--ctp-accent2', '203 166 247');
    });

    it('still sets all other color variables when one is missing', () => {
      const theme = makeTheme();
      delete (theme.colors as any).accent2;
      applyTheme(theme);
      expect(mockSetProperty).toHaveBeenCalledWith('--ctp-accent', '203 166 247');
      expect(mockSetProperty).toHaveBeenCalledWith('--ctp-base', '30 30 46');
    });
  });

  describe('experimental gradients (disabled by default)', () => {
    it('does not set any font/gradient CSS variables when flag is off', () => {
      const theme = makeTheme({
        fonts: { ui: 'Inter', mono: 'JetBrains Mono' },
        gradients: { background: 'linear-gradient(#1e1e2e, #000)' },
      });
      applyTheme(theme);

      expect(mockSetProperty).not.toHaveBeenCalledWith('--theme-font-ui', expect.anything());
      expect(mockSetProperty).not.toHaveBeenCalledWith('--theme-font-mono', expect.anything());
      expect(mockSetProperty).not.toHaveBeenCalledWith('--theme-gradient-bg', expect.anything());
    });

    it('cleans up experimental variables when flag is off', () => {
      applyTheme(makeTheme());

      expect(mockRemoveProperty).toHaveBeenCalledWith('--theme-font-ui');
      expect(mockRemoveProperty).toHaveBeenCalledWith('--theme-font-mono');
      expect(mockRemoveProperty).toHaveBeenCalledWith('--theme-gradient-bg');
      expect(mockRemoveProperty).toHaveBeenCalledWith('--theme-gradient-surface');
      expect(mockRemoveProperty).toHaveBeenCalledWith('--theme-gradient-accent');
    });

    it('removes experimental classes when flag is off', () => {
      applyTheme(makeTheme());

      expect(mockClassList.remove).toHaveBeenCalledWith('theme-font-ui');
      expect(mockClassList.remove).toHaveBeenCalledWith('theme-font-mono');
      expect(mockClassList.remove).toHaveBeenCalledWith('theme-gradient-bg');
    });
  });

  describe('experimental gradients (enabled)', () => {
    it('sets font CSS variables and classes when theme has fonts', () => {
      const theme = makeTheme({
        fonts: { ui: 'Inter', mono: 'JetBrains Mono' },
      });
      applyTheme(theme, { experimentalGradients: true });

      expect(mockSetProperty).toHaveBeenCalledWith('--theme-font-ui', 'Inter');
      expect(mockSetProperty).toHaveBeenCalledWith('--theme-font-mono', 'JetBrains Mono');
      expect(mockClassList.add).toHaveBeenCalledWith('theme-font-ui');
      expect(mockClassList.add).toHaveBeenCalledWith('theme-font-mono');
    });

    it('sets gradient CSS variables when theme has gradients', () => {
      const theme = makeTheme({
        gradients: {
          background: 'linear-gradient(#1e1e2e, #000)',
          surface: 'linear-gradient(#313244, #45475a)',
          accent: 'linear-gradient(#cba6f7, #89b4fa)',
        },
      });
      applyTheme(theme, { experimentalGradients: true });

      expect(mockSetProperty).toHaveBeenCalledWith('--theme-gradient-bg', 'linear-gradient(#1e1e2e, #000)');
      expect(mockSetProperty).toHaveBeenCalledWith('--theme-gradient-surface', 'linear-gradient(#313244, #45475a)');
      expect(mockSetProperty).toHaveBeenCalledWith('--theme-gradient-accent', 'linear-gradient(#cba6f7, #89b4fa)');
      expect(mockClassList.add).toHaveBeenCalledWith('theme-gradient-bg');
    });

    it('removes font classes when theme has no fonts but flag is on', () => {
      applyTheme(makeTheme(), { experimentalGradients: true });

      expect(mockRemoveProperty).toHaveBeenCalledWith('--theme-font-ui');
      expect(mockRemoveProperty).toHaveBeenCalledWith('--theme-font-mono');
      expect(mockClassList.remove).toHaveBeenCalledWith('theme-font-ui');
      expect(mockClassList.remove).toHaveBeenCalledWith('theme-font-mono');
    });

    it('removes gradient body class when theme has no background gradient', () => {
      applyTheme(makeTheme(), { experimentalGradients: true });

      expect(mockRemoveProperty).toHaveBeenCalledWith('--theme-gradient-bg');
      expect(mockClassList.remove).toHaveBeenCalledWith('theme-gradient-bg');
    });

    it('caches font/gradient values to localStorage when enabled', () => {
      const theme = makeTheme({
        fonts: { ui: 'Inter' },
        gradients: { background: 'linear-gradient(#1e1e2e, #000)' },
      });
      applyTheme(theme, { experimentalGradients: true });

      const cached = JSON.parse(mockLocalStorage.get('clubhouse-theme-vars')!);
      expect(cached['--theme-font-ui']).toBe('Inter');
      expect(cached['--theme-gradient-bg']).toBe('linear-gradient(#1e1e2e, #000)');
      expect(cached.gradientVersion).toBe('1');
      expect(mockSetProperty).not.toHaveBeenCalledWith('gradientVersion', expect.anything());
    });

    it('does not cache font/gradient values when flag is off', () => {
      const theme = makeTheme({
        fonts: { ui: 'Inter' },
        gradients: { background: 'linear-gradient(#1e1e2e, #000)' },
      });
      applyTheme(theme);

      const cached = JSON.parse(mockLocalStorage.get('clubhouse-theme-vars')!);
      expect(cached['--theme-font-ui']).toBeUndefined();
      expect(cached['--theme-gradient-bg']).toBeUndefined();
      expect(cached).not.toHaveProperty('gradientVersion');
    });

    it('handles partial fonts (only ui, no mono)', () => {
      const theme = makeTheme({ fonts: { ui: 'Inter' } });
      applyTheme(theme, { experimentalGradients: true });

      expect(mockSetProperty).toHaveBeenCalledWith('--theme-font-ui', 'Inter');
      expect(mockClassList.add).toHaveBeenCalledWith('theme-font-ui');
      expect(mockRemoveProperty).toHaveBeenCalledWith('--theme-font-mono');
      expect(mockClassList.remove).toHaveBeenCalledWith('theme-font-mono');
    });

    it('handles partial gradients (only background)', () => {
      const theme = makeTheme({
        gradients: { background: 'linear-gradient(#1e1e2e, #000)' },
      });
      applyTheme(theme, { experimentalGradients: true });

      expect(mockSetProperty).toHaveBeenCalledWith('--theme-gradient-bg', 'linear-gradient(#1e1e2e, #000)');
      expect(mockRemoveProperty).toHaveBeenCalledWith('--theme-gradient-surface');
      expect(mockRemoveProperty).toHaveBeenCalledWith('--theme-gradient-accent');
    });
  });
});

it.each(THEME_PAIRS.filter((pair) => pair.dark.palette))('keeps $name chat foregrounds readable and scoped in root and zone vars', (pair) => {
  const fallback = BUILTIN_THEMES[pair.dark.id];
  const theme = themeSidePalette(pair.dark, fallback);
  const { colors } = theme;
  for (const experimentalGradients of [false, true]) {
    applyTheme(theme, { experimentalGradients });
    const stock = themeToStyleVars(fallback);
    const zone = themeToStyleVars(theme);
    const styles = [
      ['--ctp-muted-text', colors.subtext0, stock['--ctp-overlay0']],
      ['--ctp-secondary-text', colors.subtext1, stock['--ctp-overlay1']],
    ] as const;
    for (const [token, color, legacy] of styles) {
      expect(mockSetProperty).toHaveBeenCalledWith(token, hexToRgbChannels(color));
      expect(zone[token]).toBe(hexToRgbChannels(color));
      expect(stock[token]).toBe(legacy);
      for (const bg of [colors.base, colors.mantle, colors.crust, colors.surface0, colors.surface1, colors.surface2,
        ...gradientBackdrops(theme.gradients?.background, colors.base)]) {
        expect(contrastRatio(color, bg)).toBeGreaterThanOrEqual(4.5);
      }
    }
    expect(zone['--ctp-emphasis']).toBe(hexToRgbChannels(colors.emphasis!));
    expect(mockSetProperty.mock.calls.filter(([name]) => name === '--ctp-emphasis').at(-1))
      .toEqual(['--ctp-emphasis', hexToRgbChannels(colors.emphasis!)]);
    expect(zone['--ctp-overlay0']).toBe(hexToRgbChannels(colors.overlay0));
    expect(zone['--ctp-overlay1']).toBe(hexToRgbChannels(colors.overlay1));
    applyTheme(fallback, { experimentalGradients });
    for (const [token, , legacy] of styles) {
      expect(mockSetProperty.mock.calls.filter(([name]) => name === token).at(-1)).toEqual([token, legacy]);
    }
  }
});

describe('chat turn footer colour', () => {
  const FOOTER = '--turn-footer-text';
  const STOP = '--turn-stop-text';
  const ERROR = '--turn-error-text';
  const TURN_VARS = [FOOTER, STOP, ERROR];
  // From the palettes, so that an added one is covered too.
  const darkIds = Object.keys(PAIRED_DARK_PALETTES) as (keyof typeof PAIRED_DARK_PALETTES)[];
  // Either side can be authored.
  const authoredPairs = THEME_PAIRS.filter((pair) => pair.light.palette || pair.dark.palette);
  const sideOf = (pairId: string, side: ThemeSide) => {
    const reference = getThemePair(pairId)![side];
    const paired: PairedAppearance = { pairId, appearance: side, side };
    return { paired, theme: themeSidePalette(reference, BUILTIN_THEMES[reference.id]) };
  };
  const apply = (theme: ThemeDefinition, options?: Parameters<typeof applyTheme>[1]) => {
    mockSetProperty.mockClear();
    mockRemoveProperty.mockClear();
    mockLocalStorage.clear();
    applyTheme(theme, options);
    return {
      vars: Object.fromEntries(mockSetProperty.mock.calls) as Record<string, string>,
      removed: mockRemoveProperty.mock.calls.map(([name]) => name as string),
      cache: mockLocalStorage.get('clubhouse-theme-vars'),
    };
  };
  const toHex = (channels: string) => '#' + channels.split(' ').map((c) => Number(c).toString(16).padStart(2, '0')).join('');

  // White surfaces and one grey gradient stop: all three usual colors read until the stop counts.
  const gradientOnly = () => {
    const { theme, paired } = sideOf('mist', 'light');
    const white = '#ffffff';
    const grey = '#707070';
    return {
      paired,
      theme: {
        ...theme,
        colors: {
          ...theme.colors, base: white, mantle: white, crust: white, text: '#000000',
          overlay0: grey, subtext0: grey, subtext1: grey, error: '#d00000',
        },
        gradients: { background: 'linear-gradient(#ffffff, #dddddd)' },
      } as ThemeDefinition,
    };
  };

  it('covers every pair that has an authored dark palette', () => {
    expect(THEME_PAIRS.filter((pair) => pair.dark.palette).map((pair) => pair.id).sort()).toEqual([...darkIds].sort());
  });

  it.each(darkIds)('resolves %s to its own authored dark palette', (id) => {
    expect(getThemePair(id)?.dark.palette).toBe(PAIRED_DARK_PALETTES[id]);
  });

  it.each([
    ['daffodil', '#c5bfb3', '#cbc4b8'],
    ['pumpkin-spice', '#cbaf9b', '#d3b7a3'],
  ] as const)('preserves both reviewed %s overlay colours', (id, overlay0, overlay1) => {
    const { theme, paired } = sideOf(id, 'dark');
    expect(theme.colors).toMatchObject({ overlay0, overlay1 });
    const { vars } = apply(theme, { paired });
    expect(toHex(vars['--ctp-overlay0'])).toBe(overlay0);
    expect(toHex(vars['--ctp-overlay1'])).toBe(overlay1);
  });

  describe.each(authoredPairs)('$name', (pair) => {
    it.each([
      ['light', false], ['light', true], ['dark', false], ['dark', true],
    ] as const)('reads on the %s side and changes nothing else (gradients=%s)', (side, experimentalGradients) => {
      const { theme, paired } = sideOf(pair.id, side);
      const palette = JSON.stringify(theme);
      const single = apply(theme, { experimentalGradients });
      const result = apply(theme, { experimentalGradients, paired });
      const { [FOOTER]: footer, [STOP]: stop, [ERROR]: error, ...others } = result.vars;
      expect(single.removed).toEqual(expect.arrayContaining(TURN_VARS));
      expect(others).toEqual(single.vars);
      expect(result.cache).toBe(single.cache);
      expect(JSON.stringify(theme)).toBe(palette);

      const { colors } = theme;
      const stops = experimentalGradients ? gradientBackdrops(theme.gradients?.background, colors.base) : [];
      const backdrops = [colors.base, colors.mantle, colors.crust, ...stops];
      const reads = (color: string) => backdrops.every((bg) => contrastRatio(color, bg) >= 4.55);
      const muted = toHex(result.vars['--ctp-muted-text']);
      expect(footer === undefined).toBe(reads(muted));
      expect(reads(footer === undefined ? muted : toHex(footer))).toBe(true);
      // An authored dark side already reads, and the original light side beside it
      // needs the change. An authored light side goes by its own contrast alone.
      if (pair.dark.palette && !(side === 'light' && pair.light.palette)) {
        expect(footer === undefined).toBe(side === 'dark');
      }
      for (const [label, token] of [[stop, '--ctp-subtext0'], [error, '--ctp-error']]) {
        const usual = toHex(result.vars[token]);
        // Set only where the usual color fails, and then a shade between it and text.
        expect(label === undefined, token).toBe(reads(usual));
        expect(reads(label === undefined ? usual : toHex(label)), token).toBe(true);
        if (label !== undefined) {
          expect(Array.from({ length: 256 }, (_, i) => mixColors(usual, colors.text, i / 255)), token).toContain(toHex(label));
        }
      }
    });
  });

  it('counts the enabled background gradient stops for all three colors', () => {
    const { theme, paired } = gradientOnly();
    const off = apply(theme, { paired });
    const on = apply(theme, { paired, experimentalGradients: true });
    for (const name of TURN_VARS) {
      expect(off.vars[name], name).toBeUndefined();
      expect(off.removed, name).toContain(name);
      expect(on.vars[name], name).toBeDefined();
      expect(contrastRatio(toHex(on.vars[name]), '#dddddd'), name).toBeGreaterThanOrEqual(4.55);
    }
    expect(on.cache).toBeDefined();
    expect(on.cache).not.toContain('--turn-');
  });

  it('clears the colours for every unpaired state, and sets them again on reactivation', () => {
    const { theme, paired } = gradientOnly();
    const show = (shown: ThemeDefinition, selection?: PairedAppearance) =>
      apply(shown, { paired: selection, experimentalGradients: true });
    const plugin = { ...theme, id: 'plugin:local:palette' } as ThemeDefinition;
    const off: [string, ThemeDefinition, PairedAppearance | undefined][] = [
      ['single or paused', theme, undefined],
      ['paired mode with no pair selected', theme, { appearance: 'light', side: 'light' }],
      ['a fallback that is not the selected side', BUILTIN_THEMES['catppuccin-latte'], paired],
      ['a plugin theme', plugin, paired],
    ];
    for (const [state, shown, selection] of off) {
      const active = show(theme, paired).vars;
      const result = show(shown, selection);
      for (const name of TURN_VARS) {
        expect(active[name], `${state} ${name}`).toBeDefined();
        expect(result.vars[name], `${state} ${name}`).toBeUndefined();
        expect(result.removed, `${state} ${name}`).toContain(name);
      }
    }
    const again = show(theme, paired).vars;
    for (const name of TURN_VARS) expect(again[name], name).toBeDefined();
  });

  it('gives a paired zone its own colour and resets every other zone', () => {
    const { theme } = sideOf('mist', 'light');
    expect(themeToStyleVars(theme, { pairedSide: true })[FOOTER]).toBe(hexToRgbChannels(theme.colors.subtext1));
    expect(themeToStyleVars(theme)[FOOTER]).toBe('initial');
    expect(themeToStyleVars(theme, { pairedSide: false })[FOOTER]).toBe('initial');
    expect(themeToStyleVars(sideOf('mist', 'dark').theme, { pairedSide: true })[FOOTER]).toBe('initial');

    // Zones paint no gradient, so its stop doesn't count; a dim surface does.
    const flat = gradientOnly().theme;
    const dim = { ...flat, colors: { ...flat.colors, crust: '#dddddd' } };
    for (const name of TURN_VARS) {
      expect(themeToStyleVars(flat, { pairedSide: true })[name], name).toBe('initial');
      expect(themeToStyleVars(dim, { pairedSide: true })[name], name).toMatch(/^\d+ \d+ \d+$/);
      expect(themeToStyleVars(dim)[name], name).toBe('initial');
    }
  });
});
