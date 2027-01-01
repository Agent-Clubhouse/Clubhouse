import { describe, it, expect, afterEach } from 'vitest';
import { aurora, canyon, nightbloom, orchidDusk, mulberry, moonrise, seaglass, daybreak, peony, sweetPea, mist, bluebell } from './gradient-themes';
import { BUILTIN_THEMES, THEMES, PACK_THEMES, registerTheme, unregisterTheme, getTheme, getAllThemeIds, onRegistryChange } from './index';
import { SELECTION_SURFACE_MIN_DISTANCE, caretColor, onAccentColor, placeholderColor, selectionColors, toolLinkColor } from './theme-contrast';
import { BUILTIN_THEME_IDS, ThemeId, ThemeDefinition } from '../../shared/types';
import { NEON_CYBERPUNK_THEME } from '../../shared/__fixtures__/neon-cyberpunk-theme';
import { CALLOUT_FILL_ALPHA, contrastRatio as floorRatio, gradientBackdrops, mixColors, rgbDistance, withCompletePalette } from '../../shared/theme-colors';

const THEME_IDS = Object.keys(THEMES) as ThemeId[];
const GRADIENT_THEMES = [aurora, canyon, nightbloom, orchidDusk, mulberry, moonrise, seaglass, daybreak, peony, sweetPea, mist, bluebell];

/**
 * Contrast floors for built-in themes (#2753), as WCAG 2 contrast ratios.
 *
 * Every built-in theme meets the gate: primary text and the four notification
 * colors at 4.5:1 against `base` (WCAG AA for normal text).
 *
 * The Workshop pack themes (`./packs`) and the gradient themes
 * (`./gradient-themes.ts`, #2916) also meet the secondary, syntax and
 * terminal floors below. Each is checked against its usual background and
 * every color stop of the theme's background gradient: gradients are on by
 * default, and then the app's base, code blocks and terminals go transparent
 * over the gradient. The original nine built-ins aren't held to these: their
 * lowest values are Solarized Dark's link and accent (4.08), subtext0 (3.37),
 * and Catppuccin Latte's syntax colors (string 2.96, type 2.31).
 *
 * Every theme keeps chat emphasis at 4.5:1 on replies, plans, sent prompts and gradients.
 *
 * Every theme also keeps `error`, the danger button's text (#5826), at 3:1 on base, mantle,
 * every gradient stop and `surface0`, the button's hover fill (checked below).
 *
 * A pack color that missed a floor was moved in OKLCH lightness only, keeping
 * its hue (and chroma where sRGB allows), just far enough to pass with a 0.05
 * margin. Dimmer roles keep low floors on purpose: overlays and comments are
 * meant to recede.
 */

/** Secondary UI floors for pack themes, against `base` and the background gradient's stops. */
const UI_FLOORS = {
  text: 4.5,
  warning: 4.5,
  error: 4.5,
  info: 4.5,
  success: 4.5,
  subtext1: 4.5,
  link: 4.5,
  emphasis: 4.5,
  subtext0: 3,
  accent: 3,
  accent2: 3,
  overlay1: 2.5,
  overlay: 2.5,
  overlay0: 1.8,
} as const;

/** Syntax colors for pack themes, against `base`, `mantle` (code blocks sit on either) and the gradient stops. */
const SYNTAX_FLOOR = 3;
/** Comments are meant to recede; this is the original built-ins' lowest comment. */
const SYNTAX_COMMENT_FLOOR = 2.3;

/**
 * Terminal colors for pack themes, against the terminal background and the
 * gradient stops (terminals are transparent over a gradient). The neutrals
 * (black, white and their bright forms) and every other theme's terminal
 * colors are held in `terminal-contrast.test.ts` (#6835).
 */
const TERMINAL_FOREGROUND_FLOOR = 4.5;
const TERMINAL_COLOR_FLOOR = 3;
const TERMINAL_COLOR_KEYS = [
  'cursor', 'red', 'green', 'yellow', 'blue', 'magenta', 'cyan',
  'brightRed', 'brightGreen', 'brightYellow', 'brightBlue', 'brightMagenta', 'brightCyan',
] as const;
const TERMINAL_DARK_ONLY_KEYS = ['white', 'brightWhite'] as const;

/** The `#rrggbb` color stops of a CSS gradient. */
function gradientStops(gradient: string | undefined): string[] {
  return gradient ? (gradient.match(/#[0-9a-fA-F]{6}\b/g) ?? []) : [];
}

/**
 * Convert a hex color (#rrggbb) to its WCAG relative luminance.
 * See https://www.w3.org/TR/WCAG20/#relativeluminancedef
 */
function relativeLuminance(hex: string): number {
  const h = hex.replace('#', '');
  const r = parseInt(h.substring(0, 2), 16) / 255;
  const g = parseInt(h.substring(2, 4), 16) / 255;
  const b = parseInt(h.substring(4, 6), 16) / 255;
  const toLinear = (c: number) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
  return 0.2126 * toLinear(r) + 0.7152 * toLinear(g) + 0.0722 * toLinear(b);
}

/**
 * WCAG 2.0 contrast ratio between two colors.
 * Returns a value >= 1 (identical colors = 1).
 */
function contrastRatio(hex1: string, hex2: string): number {
  const l1 = relativeLuminance(hex1);
  const l2 = relativeLuminance(hex2);
  const lighter = Math.max(l1, l2);
  const darker = Math.min(l1, l2);
  return (lighter + 0.05) / (darker + 0.05);
}

describe('theme registry', () => {
  it('exports all 56 themes: the original nine, twelve gradient themes (#2916) and 35 from the Workshop packs (#2753)', () => {
    expect(THEME_IDS).toHaveLength(56);
    expect(Object.keys(THEMES)).toHaveLength(56);
    expect(GRADIENT_THEMES).toHaveLength(12);
    expect(PACK_THEMES).toHaveLength(35);
  });

  it('contains all expected theme IDs', () => {
    const expected: ThemeId[] = [
      'catppuccin-mocha',
      'catppuccin-latte',
      'solarized-dark',
      'terminal',
      'nord',
      'dracula',
      'tokyo-night',
      'gruvbox-dark',
    ];
    for (const id of expected) {
      expect(THEMES[id]).toBeDefined();
    }
  });

  it('each theme has required properties', () => {
    for (const [id, theme] of Object.entries(THEMES)) {
      expect(theme.id).toBe(id);
      expect(theme.name).toBeDefined();
      expect(theme.type).toMatch(/^(dark|light)$/);
    }
  });

  it('catppuccin-latte is the only light theme among the original nine', () => {
    const lightThemes = THEME_IDS.filter((id) => THEMES[id].type === 'light' && !THEMES[id].collection);
    expect(lightThemes).toEqual(['catppuccin-latte']);
  });

  it('terminal theme has a fontOverride', () => {
    expect(THEMES['terminal'].fontOverride).toBeDefined();
  });

  it('non-terminal, non-cyberpunk themes do not have fontOverride', () => {
    const themesWithFontOverride = new Set(['terminal', 'cyberpunk']);
    for (const id of THEME_IDS) {
      if (!themesWithFontOverride.has(id)) {
        expect(THEMES[id].fontOverride).toBeUndefined();
      }
    }
  });

  describe('theme colors', () => {
    const requiredColorKeys = [
      'base', 'mantle', 'crust', 'text', 'subtext0', 'subtext1',
      'surface0', 'surface1', 'surface2', 'accent', 'link', 'emphasis',
      'warning', 'error', 'info', 'success', 'accent2', 'overlay', 'overlay0', 'overlay1',
    ];

    for (const id of THEME_IDS) {
      it(`${id} has all required color keys`, () => {
        const colors = THEMES[id].colors;
        for (const key of requiredColorKeys) {
          expect(colors).toHaveProperty(key);
          expect((colors as unknown as Record<string, string>)[key]).toMatch(/^#[0-9a-fA-F]{6}$/);
        }
      });
    }
  });

  describe('theme hljs', () => {
    const requiredHljsKeys = [
      'keyword', 'string', 'number', 'comment', 'function', 'type',
      'variable', 'regexp', 'tag', 'attribute', 'symbol', 'meta',
      'addition', 'deletion', 'property', 'punctuation',
    ];

    for (const id of THEME_IDS) {
      it(`${id} has all required hljs keys`, () => {
        const hljs = THEMES[id].hljs;
        for (const key of requiredHljsKeys) {
          expect(hljs).toHaveProperty(key);
          expect((hljs as unknown as Record<string, string>)[key]).toMatch(/^#[0-9a-fA-F]{6}$/);
        }
      });
    }
  });

  describe('theme terminal', () => {
    const requiredTerminalKeys = [
      'background', 'foreground', 'cursor', 'cursorAccent',
      'selectionBackground', 'selectionForeground',
      'black', 'red', 'green', 'yellow', 'blue', 'magenta', 'cyan', 'white',
      'brightBlack', 'brightRed', 'brightGreen', 'brightYellow',
      'brightBlue', 'brightMagenta', 'brightCyan', 'brightWhite',
    ];

    for (const id of THEME_IDS) {
      it(`${id} has all required terminal keys`, () => {
        const terminal = THEMES[id].terminal;
        for (const key of requiredTerminalKeys) {
          expect(terminal).toHaveProperty(key);
          // Terminal colors can include alpha (e.g. selectionBackground: '#585b7066')
          expect((terminal as unknown as Record<string, string>)[key]).toMatch(/^#[0-9a-fA-F]{6,8}$/);
        }
      });
    }
  });

  describe('WCAG AA contrast compliance', () => {
    // WCAG AA requires 4.5:1 for normal text, 3:1 for large text.
    // Notification text in banners and badges is normal-size, so we require 4.5:1.
    const WCAG_AA_NORMAL = 4.5;

    const notificationColorKeys = ['warning', 'error', 'info', 'success'] as const;

    for (const id of THEME_IDS) {
      describe(`${id}`, () => {
        const theme = THEMES[id];

        for (const key of notificationColorKeys) {
          it(`${key} text meets WCAG AA contrast (>= ${WCAG_AA_NORMAL}:1) against base`, () => {
            const fg = theme.colors[key];
            const bg = theme.colors.base;
            const ratio = contrastRatio(fg, bg);
            expect(ratio).toBeGreaterThanOrEqual(WCAG_AA_NORMAL);
          });
        }

        it('primary text meets WCAG AA contrast against base', () => {
          const ratio = contrastRatio(theme.colors.text, theme.colors.base);
          expect(ratio).toBeGreaterThanOrEqual(WCAG_AA_NORMAL);
        });
      });
    }
  });

  describe('dynamic theme registry', () => {
    const pluginTheme: ThemeDefinition = {
      id: 'plugin:test:cherry-blossom',
      name: 'Cherry Blossom',
      type: 'light',
      colors: { base: '#fef6f8', mantle: '#fceef2', crust: '#fae5ec', text: '#3d2233', subtext0: '#846b78', subtext1: '#6e5462', surface0: '#f5d5df', surface1: '#f0c5d2', surface2: '#e8b3c3', accent: '#d4728a', link: '#c4607a', warning: '#b8892e', error: '#c44d5e', info: '#6b8fb8', success: '#5d9068' },
      hljs: { keyword: '#b85e8a', string: '#5d9068', number: '#c07838', comment: '#b0a0a8', function: '#6b8fb8', type: '#b8892e', variable: '#3d2233', regexp: '#d4728a', tag: '#6b8fb8', attribute: '#4e9898', symbol: '#b85e8a', meta: '#8b6e9e', addition: '#5d9068', deletion: '#c44d5e', property: '#4e9898', punctuation: '#6e5462' },
      terminal: { background: '#fef6f8', foreground: '#3d2233', cursor: '#d4728a', cursorAccent: '#fef6f8', selectionBackground: '#f0c5d2', selectionForeground: '#3d2233', black: '#3d2233', red: '#c44d5e', green: '#5d9068', yellow: '#b8892e', blue: '#6b8fb8', magenta: '#b85e8a', cyan: '#4e9898', white: '#fae5ec', brightBlack: '#846b78', brightRed: '#d45e70', brightGreen: '#6ea078', brightYellow: '#c89a40', brightBlue: '#7ba0c8', brightMagenta: '#c86e9a', brightCyan: '#60a8a8', brightWhite: '#fef6f8' },
    };

    afterEach(() => {
      // Clean up any registered plugin themes
      unregisterTheme('plugin:test:cherry-blossom');
    });

    it('registerTheme adds a plugin theme to the registry', () => {
      registerTheme(pluginTheme);
      expect(getTheme('plugin:test:cherry-blossom')).toBeDefined();
      expect(getTheme('plugin:test:cherry-blossom')?.name).toBe('Cherry Blossom');
    });

    it('unregisterTheme removes a plugin theme', () => {
      registerTheme(pluginTheme);
      unregisterTheme('plugin:test:cherry-blossom');
      expect(getTheme('plugin:test:cherry-blossom')).toBeUndefined();
    });

    it('unregisterTheme does not remove builtin themes', () => {
      unregisterTheme('catppuccin-mocha');
      expect(getTheme('catppuccin-mocha')).toBeDefined();
    });

    it('getAllThemeIds includes plugin themes', () => {
      registerTheme(pluginTheme);
      const ids = getAllThemeIds();
      expect(ids).toContain('plugin:test:cherry-blossom');
      expect(ids).toContain('catppuccin-mocha');
    });

    it('onRegistryChange fires when a theme is registered', () => {
      let called = false;
      const sub = onRegistryChange(() => { called = true; });
      registerTheme(pluginTheme);
      expect(called).toBe(true);
      sub.dispose();
    });

    it('onRegistryChange fires when a theme is unregistered', () => {
      registerTheme(pluginTheme);
      let called = false;
      const sub = onRegistryChange(() => { called = true; });
      unregisterTheme('plugin:test:cherry-blossom');
      expect(called).toBe(true);
      sub.dispose();
    });
  });

  describe('catppuccin-mocha default values match original hardcoded values', () => {
    const mocha = THEMES['catppuccin-mocha'];

    it('base colors match original CSS values', () => {
      expect(mocha.colors.base).toBe('#1e1e2e');
      expect(mocha.colors.mantle).toBe('#181825');
      expect(mocha.colors.crust).toBe('#11111b');
      expect(mocha.colors.text).toBe('#cdd6f4');
      expect(mocha.colors.subtext0).toBe('#a6adc8');
      expect(mocha.colors.subtext1).toBe('#bac2de');
      expect(mocha.colors.surface0).toBe('#313244');
      expect(mocha.colors.surface1).toBe('#45475a');
      expect(mocha.colors.surface2).toBe('#585b70');
    });

    it('terminal colors match original CATPPUCCIN_THEME constant', () => {
      expect(mocha.terminal.background).toBe('#1e1e2e');
      expect(mocha.terminal.foreground).toBe('#cdd6f4');
      expect(mocha.terminal.cursor).toBe('#f5e0dc');
      expect(mocha.terminal.red).toBe('#f38ba8');
      expect(mocha.terminal.green).toBe('#a6e3a1');
      expect(mocha.terminal.blue).toBe('#89b4fa');
    });
  });
});

describe('Workshop pack themes (#2753)', () => {
  const COLLECTIONS = ['Fall', 'Winter', 'Spring', 'Summer', 'Ocean', 'Tech Modern', 'Neon'];

  it('are 35 new, unique ids in seven collections of five, none replacing an original', () => {
    const ids = PACK_THEMES.map((t) => t.id);
    expect(new Set(ids).size).toBe(35);
    expect(ids).not.toContain('cyberpunk');
    expect(THEMES['cyberpunk'].collection).toBeUndefined();
    for (const name of COLLECTIONS) expect(PACK_THEMES.filter((t) => t.collection === name)).toHaveLength(5);
    for (const t of PACK_THEMES) expect(THEMES[t.id]).toBe(t);
  });

  it('gives the Neon pack\'s Cyberpunk its own id and name', () => {
    const neon = THEMES['neon-cyberpunk'];
    expect(neon.name).toBe('Neon Cyberpunk');
    expect(neon.collection).toBe('Neon');
    expect(new Set(THEME_IDS.map((id) => THEMES[id].name)).size).toBe(56);
  });

  it('has no two themes with the same palette', () => {
    const palettes = THEME_IDS.map((id) => JSON.stringify([THEMES[id].colors, THEMES[id].hljs, THEMES[id].terminal]));
    expect(new Set(palettes).size).toBe(56);
  });

  it('keeps each dimmer step dimmer: overlay0 <= overlay1 <= subtext0 in contrast', () => {
    for (const t of [...GRADIENT_THEMES, ...PACK_THEMES]) {
      const c = t.colors;
      const r = (k: keyof typeof c) => floorRatio(c[k]!, c.base);
      expect(r('overlay0'), `${t.id} overlay0`).toBeLessThanOrEqual(r('overlay1') + 0.01);
      expect(r('overlay1'), `${t.id} overlay1`).toBeLessThanOrEqual(r('subtext0') + 0.01);
    }
  });

  // The gradient themes (#2916) are held to the same floors.
  for (const t of [...GRADIENT_THEMES, ...PACK_THEMES]) {
    describe(t.id, () => {
      // With gradients on (the default) the background gradient replaces base, so text must read on every stop.
      const backdrops = [t.colors.base, ...gradientStops(t.gradients?.background)];

      it('meets the UI floors against base and every background gradient stop', () => {
        for (const [key, floor] of Object.entries(UI_FLOORS)) {
          for (const bg of backdrops) {
            expect(floorRatio(t.colors[key as keyof typeof UI_FLOORS]!, bg), `${key} on ${bg}`).toBeGreaterThanOrEqual(floor);
          }
        }
      });

      // Code blocks and terminals go transparent over the gradient too, so they're checked on its stops as well.
      const stops = gradientStops(t.gradients?.background);

      it('meets the syntax floors against base, mantle and every background gradient stop', () => {
        for (const [key, color] of Object.entries(t.hljs)) {
          const floor = key === 'comment' ? SYNTAX_COMMENT_FLOOR : SYNTAX_FLOOR;
          for (const bg of [t.colors.base, t.colors.mantle, ...stops]) {
            expect(floorRatio(color, bg), `${key} on ${bg}`).toBeGreaterThanOrEqual(floor);
          }
        }
      });

      it('meets the terminal floors against the terminal background and every background gradient stop', () => {
        const keys = [...TERMINAL_COLOR_KEYS, ...(t.type === 'dark' ? TERMINAL_DARK_ONLY_KEYS : [])];
        for (const bg of [t.terminal.background, ...stops]) {
          expect(floorRatio(t.terminal.foreground, bg), `foreground on ${bg}`).toBeGreaterThanOrEqual(TERMINAL_FOREGROUND_FLOOR);
          for (const key of keys) expect(floorRatio(t.terminal[key], bg), `${key} on ${bg}`).toBeGreaterThanOrEqual(TERMINAL_COLOR_FLOOR);
        }
      });
    });
  }
});

// Skydive's audit: Aurora's muted text was unreadable over the green part of its gradient. The app
// writes real text in every one of these colors, so each meets 4.5:1 wherever it can sit.
describe('Aurora text over its whole gradient', () => {
  const { colors, gradients } = THEMES.aurora;
  const stops = gradientStops(gradients?.background);
  const layout = [...stops, ...gradientBackdrops(gradients?.background, colors.base), colors.base, colors.mantle, colors.crust, colors.surface0, colors.surface1];
  it.each(['text', 'subtext1', 'subtext0', 'overlay1', 'overlay0', 'link', 'accent', 'warning', 'error', 'success', 'info'] as const)('%s reads at 4.5:1 on every stop, between stops, and on cards and selected rows', (key) => {
    expect(stops).toHaveLength(5);
    const worst = Math.min(...layout.map((bg) => contrastRatio(colors[key]!, bg)));
    expect(worst).toBeGreaterThanOrEqual(4.5);
  });
  it('keeps the muted steps apart', () => {
    const on = (key: 'overlay0' | 'overlay1' | 'subtext0' | 'subtext1') => contrastRatio(colors[key]!, colors.base);
    expect(on('overlay0')).toBeLessThan(on('overlay1'));
    expect(on('overlay1')).toBeLessThan(on('subtext0'));
    expect(on('subtext0')).toBeLessThan(on('subtext1'));
  });
});

describe('chat emphasis', () => {
  // Anchor the hue to a role, never to a list of approved hex values. The
  // keyword, cyan or gold in these palettes is more characteristic than the
  // control accent. New themes default to their own primary accent.
  function reference(theme: ThemeDefinition): string {
    switch (theme.id) {
      case 'cherry-blossom':
      case 'catppuccin-latte':
      case 'catppuccin-mocha':
      case 'moonlit-garden': return theme.hljs.keyword;
      case 'solarized-dark': return theme.colors.accent2;
      case 'gruvbox-dark': return theme.hljs.function;
      default: return theme.colors.accent;
    }
  }

  // Angle around the grey axis of the RGB cube. Lightening or darkening
  // a hue preserves this angle. Reject near-grey replacements too.
  function hue(hex: string): number {
    const [r, g, b] = [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16));
    expect(Math.max(r, g, b) - Math.min(r, g, b), hex).toBeGreaterThanOrEqual(32);
    return Math.atan2(Math.sqrt(3) * (g - b), 2 * r - g - b) * 180 / Math.PI;
  }

  it('covers every built-in, including newly registered collections', () => {
    expect(THEME_IDS.slice().sort()).toEqual([...BUILTIN_THEME_IDS].sort());
  });

  for (const [id, theme] of Object.entries(BUILTIN_THEMES)) {
    const { colors, gradients } = theme;
    const stops = gradientStops(gradients?.background);

    it(`${id}: shares its palette's hue but is distinct from body text, links and alerts`, () => {
      const delta = Math.abs(hue(colors.emphasis) - hue(reference(theme)));
      expect(Math.min(delta, 360 - delta), `${colors.emphasis} vs ${reference(theme)}`).toBeLessThanOrEqual(10);
      expect([colors.text, colors.accent, colors.link, colors.warning, colors.error]).not.toContain(colors.emphasis);
      expect(rgbDistance(colors.emphasis, colors.text), `${id} emphasis vs text separation`).toBeGreaterThanOrEqual(40);
    });

    it(`${id}: reads at 4.5:1 on replies, plans, prompts, gradients and tinted backgrounds`, () => {
      const gradient = [...stops];
      if (gradients?.background) {
        // Catch new colour formats that the built-in hex stop parser would skip.
        const parts = gradients.background.slice(gradients.background.indexOf('(') + 1, -1).split(',');
        expect(parts.filter(p => !p.includes('deg'))).toHaveLength(stops.length);
        expect(stops.length).toBeGreaterThanOrEqual(2);
      }
      for (let i = 1; i < stops.length; i++) {
        // Each sRGB channel stays between its endpoints. Bound the entire
        // segment using the darkest and lightest possible channel values.
        const a = stops[i - 1], b = stops[i];
        for (const bound of [Math.min, Math.max]) {
          const hex = [1, 3, 5].map(j => bound(parseInt(a.slice(j, j + 2), 16), parseInt(b.slice(j, j + 2), 16)));
          gradient.push('#' + hex.map(x => x.toString(16).padStart(2, '0')).join(''));
        }
      }
      const backdrops = [colors.base, colors.mantle, colors.crust, colors.surface0, ...gradient];
      const fills = backdrops.map(bg => mixColors(bg, colors.warning, CALLOUT_FILL_ALPHA));
      // Transparent wrappers expose the zone base or the active gradient.
      const diff = [colors.base, colors.mantle, ...gradient].flatMap(bg =>
        [colors.success, colors.error].map(tint => mixColors(bg, tint, 0.1)));
      const ratios = [...backdrops, ...fills, ...diff].map(bg => [bg, contrastRatio(colors.emphasis, bg)] as const);
      expect(ratios.filter(([, ratio]) => !(ratio >= UI_FLOORS.emphasis))).toEqual([]);
      const outputLink = toolLinkColor(colors, stops);
      for (const bg of [colors.base, colors.crust, ...gradient]) {
        expect(contrastRatio(outputLink, bg), `${id} tool link on ${bg}`).toBeGreaterThanOrEqual(4.5);
      }
    });
  }

  it('keeps body text at 4.5:1 on the "Needs you" fill in every theme', () => {
    for (const id of THEME_IDS) {
      const { colors, gradients } = THEMES[id];
      for (const bg of [colors.base, colors.mantle, ...gradientStops(gradients?.background)]) {
        expect(floorRatio(colors.text, mixColors(bg, colors.warning, CALLOUT_FILL_ALPHA)), `${id} on ${bg}`).toBeGreaterThanOrEqual(4.5);
      }
    }
  });
});

describe('cross-theme input, link, accent, caret, placeholder and selection invariants (all 56 themes)', () => {
  for (const id of THEME_IDS) {
    const theme = THEMES[id];
    const { colors, gradients, type } = theme;
    const stops = gradientStops(gradients?.background);
    const inputSurfaces = [colors.base, colors.mantle, colors.crust, colors.surface0, ...stops];
    const chromeSurfaces = [colors.base, colors.mantle, ...stops];

    it(`${id}: keeps input text, derived placeholder, derived caret, links, accents and selection readable on every surface`, () => {
      // Primary text stays >= 4.5:1 on every input/surface backdrop (base, mantle, crust, surface0, gradient stops).
      for (const bg of inputSurfaces) {
        expect(floorRatio(colors.text, bg), `text on ${bg}`).toBeGreaterThanOrEqual(4.5);
      }
      // Link reads at WCAG AA (>= 4.5:1) and accents read at >= 3:1 on base, mantle and every gradient stop.
      for (const bg of chromeSurfaces) {
        expect(floorRatio(colors.link, bg), `link on ${bg}`).toBeGreaterThanOrEqual(4.5);
        expect(floorRatio(colors.accent, bg), `accent on ${bg}`).toBeGreaterThanOrEqual(3);
        expect(floorRatio(colors.accent2, bg), `accent2 on ${bg}`).toBeGreaterThanOrEqual(3);
      }
      // Dimmer overlay hierarchy stays ordered on base.
      const ov0 = floorRatio(colors.overlay0, colors.base);
      const ov1 = floorRatio(colors.overlay1, colors.base);
      const sub0 = floorRatio(colors.subtext0, colors.base);
      expect(ov1, 'overlay1 on base').toBeGreaterThanOrEqual(2.5);
      expect(ov0, 'overlay0 <= overlay1').toBeLessThanOrEqual(ov1 + 0.01);
      expect(ov1, 'overlay1 <= subtext0').toBeLessThanOrEqual(sub0 + 0.01);
      // Derived --ctp-placeholder meets WCAG AA (>= 4.5:1) on base, mantle, crust, surface0 and every gradient stop.
      const ph = placeholderColor(colors, stops);
      for (const bg of inputSurfaces) {
        expect(floorRatio(ph, bg), `placeholder ${ph} on ${bg}`).toBeGreaterThanOrEqual(4.5);
      }
      // Derived --ctp-caret / focus-ring meets WCAG AA non-text (>= 3:1) on base, mantle, crust, surface0 and gradient stops.
      const caret = caretColor(colors, type, stops);
      for (const bg of inputSurfaces) {
        expect(floorRatio(caret, bg), `caret ${caret} on ${bg}`).toBeGreaterThanOrEqual(3);
      }
      // Derived opaque ::selection foreground on background meets WCAG AA (>= 4.5:1) and stays visibly distinct from input surfaces.
      const sel = selectionColors(colors);
      expect(floorRatio(sel.fg, sel.bg), `selection ${sel.fg} on ${sel.bg}`).toBeGreaterThanOrEqual(4.5);
      for (const surface of [colors.base, colors.mantle, colors.crust, colors.surface0]) {
        expect(rgbDistance(sel.bg, surface), `selection ${sel.bg} separation from ${surface}`).toBeGreaterThanOrEqual(SELECTION_SURFACE_MIN_DISTANCE);
      }
    });
  }
});

describe('danger button contrast (#5826)', () => {
  // `Button`'s danger kind is `text-ctp-red` (the `error` token) on a transparent fill, and on `surface0` while hovered.
  // The transparent fill shows base, mantle (side panels) or, with gradients on, a background gradient stop.
  const DANGER_FLOOR = 3;

  for (const id of THEME_IDS) {
    const { colors, gradients } = THEMES[id];
    const rested = [colors.base, colors.mantle, ...gradientStops(gradients?.background)];

    it(`${id}: danger text reads at ${DANGER_FLOOR}:1 on base, mantle, every gradient stop and the hover fill`, () => {
      for (const bg of rested) expect(floorRatio(colors.error, bg), `rest on ${bg}`).toBeGreaterThanOrEqual(DANGER_FLOOR);
      expect(floorRatio(colors.error, colors.surface0), `hover on surface0 ${colors.surface0}`).toBeGreaterThanOrEqual(DANGER_FLOOR);
    });
  }
});

describe('text on the accent (#3086)', () => {
  it('picks whichever of crust, text and white reads best at >= 4.5:1, falling back to black when none reach AA', () => {
    expect(onAccentColor({ accent: '#5ee6a8', crust: '#050e14', text: '#e3f1ef' })).toBe('#050e14');
    expect(onAccentColor({ accent: '#1e66f5', crust: '#dce0e8', text: '#4c4f69' })).toBe('#ffffff');
    expect(onAccentColor({ accent: '#e0a060', crust: '#f2e8dc', text: '#3a2a2a' })).toBe('#3a2a2a');
    expect(onAccentColor({ accent: '#d86455', crust: '#ece2dc', text: '#2a2022' })).toBe('#000000');
  });

  it('reads at WCAG AA (4.5:1) or better on every built-in, never worse than the white it replaced', () => {
    for (const id of THEME_IDS) {
      const { colors } = THEMES[id];
      const onAccent = floorRatio(onAccentColor(colors), colors.accent);
      expect(onAccent, id).toBeGreaterThanOrEqual(4.5);
      expect(onAccent, id).toBeGreaterThanOrEqual(floorRatio('#ffffff', colors.accent));
    }
  });
});

describe('gradient themes (#2916)', () => {
  it('are twelve built-ins in their own collection, dark and light, after the originals', () => {
    const ids = ['aurora', 'canyon', 'nightbloom', 'orchid-dusk', 'mulberry', 'moonrise', 'seaglass', 'daybreak', 'peony', 'sweet-pea', 'mist', 'bluebell'];
    expect(GRADIENT_THEMES.map((t) => t.id)).toEqual(ids);
    // The picker lists themes in registry order.
    expect(THEME_IDS.slice(9, 9 + ids.length)).toEqual(ids);
    for (const t of GRADIENT_THEMES) {
      expect(THEMES[t.id]).toBe(t);
      expect(t.collection).toBe('Gradients');
    }
    expect(GRADIENT_THEMES.filter((t) => t.type === 'dark').map((t) => t.id)).toEqual(['aurora', 'canyon', 'nightbloom', 'orchid-dusk', 'mulberry', 'moonrise']);
    expect(GRADIENT_THEMES.filter((t) => t.type === 'light').map((t) => t.id)).toEqual(['seaglass', 'daybreak', 'peony', 'sweet-pea', 'mist', 'bluebell']);
    expect(THEME_IDS.indexOf('aurora')).toBe(9);
  });

  it('are designed around a background gradient of at least three stops, and no font or glow', () => {
    for (const t of GRADIENT_THEMES) {
      expect(gradientStops(t.gradients?.background).length, t.id).toBeGreaterThanOrEqual(3);
      expect(t.fonts, t.id).toBeUndefined();
      expect(t.fontOverride, t.id).toBeUndefined();
      expect(JSON.stringify(t.gradients), t.id).not.toMatch(/shadow|blur|glow/);
    }
  });

  it('keep the gradient close to base, so turning gradients off changes the mood, not the reading', () => {
    // Every stop sits within a small lightness step of base, so a flat base reads like the gradient.
    // Readability itself is the floors above, which every color meets on every stop.
    for (const t of GRADIENT_THEMES) {
      for (const stop of gradientStops(t.gradients?.background)) {
        expect(floorRatio(stop, t.colors.base), `${t.id} ${stop}`).toBeLessThan(1.5);
      }
    }
  });
});

describe('Nightbloom, Orchid Dusk and Mulberry', () => {
  const INK = '#1a1022';
  const APPROVED = [
    {
      theme: nightbloom,
      floor: 6.3,
      background: 'linear-gradient(165deg, #150c20 0%, #2b1138 34%, #47163f 62%, #2d1b56 88%, #24194c 100%)',
      accent: 'linear-gradient(120deg, #ff8ac6, #d79bf5 55%, #a99bff)',
    },
    {
      theme: orchidDusk,
      floor: 5.6,
      background: 'linear-gradient(180deg, #110f24 0%, #221741 42%, #42204f 76%, #5b264c 100%)',
      accent: 'linear-gradient(120deg, #c7a2ff, #ff9fcf)',
    },
    {
      theme: mulberry,
      floor: 5.7,
      background: 'linear-gradient(170deg, #1b151f 0%, #2b1e31 40%, #3a2438 70%, #2a2340 100%)',
      accent: 'linear-gradient(120deg, #e9a9c8, #b9a8e8)',
    },
  ];

  for (const { theme, floor, background, accent } of APPROVED) {
    describe(theme.id, () => {
      const { colors, hljs, terminal } = theme;
      // Every stop plus bounds on the colors painted between them.
      const painted = gradientBackdrops(background, colors.base);
      const surfaces = [colors.base, colors.mantle, colors.surface0, colors.surface1];

      it('keeps its gradients exactly', () => {
        expect(theme.gradients).toEqual({ background, accent });
        for (const stop of gradientStops(background)) expect(painted).toContain(stop);
      });

      it('reads text, accents, link and alerts on surfaces and all along the background gradient', () => {
        const roles = ['text', 'subtext0', 'subtext1', 'accent', 'accent2', 'link', 'error', 'success', 'warning', 'info'] as const;
        // The theme's own floor on solids and stops; 5.5 on the conservative bounds between stops;
        // 4.5 on surface2, the lightest fill.
        const checks = [
          [floor, [...surfaces, ...gradientStops(background)]],
          [5.5, painted],
          [4.5, [colors.surface2]],
        ] as const;
        for (const [min, backdrops] of checks) {
          for (const role of roles) {
            for (const bg of backdrops) expect(floorRatio(colors[role], bg), `${role} on ${bg}`).toBeGreaterThanOrEqual(min);
          }
        }
      });

      it('keeps accents, link and status colors apart, coral error included', () => {
        const roles = ['accent', 'accent2', 'link', 'error', 'success', 'warning'] as const;
        roles.forEach((a, i) => {
          for (const b of roles.slice(i + 1)) expect(rgbDistance(colors[a], colors[b]), `${a} vs ${b}`).toBeGreaterThanOrEqual(40);
        });
        for (const role of ['text', ...roles] as const) {
          expect(rgbDistance(colors.info, colors[role]), `info vs ${role}`).toBeGreaterThanOrEqual(30);
        }
        expect(rgbDistance(colors.accent, colors.error)).toBeGreaterThanOrEqual(60);
      });

      it('colors syntax by role and keeps terminal blue blue', () => {
        expect(hljs).toMatchObject({ keyword: colors.accent2, function: colors.link, string: colors.success, comment: colors.subtext0 });
        expect(terminal.blue).toBe(colors.link);
      });

      it('puts the dark ink on accent fills, readable all along the accent gradient', () => {
        expect(onAccentColor(colors)).toBe(INK);
        for (const bg of gradientBackdrops(accent, colors.base)) {
          expect(floorRatio(INK, bg), `ink on ${bg}`).toBeGreaterThanOrEqual(7);
        }
      });

      it('has the same palette with gradients on and off', () => {
        const on = withCompletePalette(theme, true);
        const off = withCompletePalette(theme, false);
        expect(on).toBe(theme);
        expect(off.gradients).toBeUndefined();
        for (const part of ['colors', 'hljs', 'terminal'] as const) expect(off[part]).toBe(theme[part]);
      });
    });
  }
});

describe('Moonrise, Seaglass, Peony, Sweet Pea and Bluebell', () => {
  const APPROVED = [
    {
      theme: moonrise,
      name: 'Moonrise',
      background: 'linear-gradient(160deg, #0c1122 0%, #13224c 36%, #1f3070 68%, #342b69 100%)',
      accent: 'linear-gradient(120deg, #7fb4ff, #b9a6ff)',
    },
    {
      theme: seaglass,
      name: 'Seaglass',
      background: 'linear-gradient(165deg, #effaf8 0%, #d3f0ee 38%, #d6f0dc 68%, #e3e6f8 100%)',
      accent: 'linear-gradient(120deg, #0c6b5c, #1d6787)',
    },
    {
      theme: peony,
      name: 'Peony',
      background: 'linear-gradient(165deg, #fff4fa 0%, #fcdcec 36%, #f3d6f5 66%, #e2dafb 100%)',
      accent: 'linear-gradient(120deg, #b02a78, #7446b8)',
    },
    {
      theme: sweetPea,
      name: 'Sweet Pea',
      background: 'linear-gradient(180deg, #f2f2ff 0%, #e8e0fa 42%, #f6daee 76%, #fcd3df 100%)',
      accent: 'linear-gradient(120deg, #7442b5, #b02f73)',
    },
    {
      theme: bluebell,
      name: 'Bluebell',
      background: 'linear-gradient(160deg, #f3f9ff 0%, #d9eafd 36%, #d5dcfb 72%, #e6dcfa 100%)',
      accent: 'linear-gradient(120deg, #2b5bb5, #5e4bb3)',
    },
  ];

  /** The colors painted between the stops, channel by channel. */
  const painted = (gradient: string) => gradientStops(gradient).slice(1).flatMap((to, i) =>
    Array.from({ length: 257 }, (_, step) => mixColors(gradientStops(gradient)[i], to, step / 256)));

  for (const { theme, name, background, accent } of APPROVED) {
    describe(theme.id, () => {
      const { colors, hljs, terminal } = theme;
      const dark = theme.type === 'dark';
      const floor = dark ? 5.8 : 4.7;
      const surfaces = [colors.base, colors.mantle, colors.surface0, colors.surface1];
      const ink = dark ? '#1a1022' : '#ffffff';

      it('keeps its name and gradients exactly', () => {
        expect(theme.name).toBe(name);
        expect(theme.gradients).toEqual({ background, accent });
      });

      it('reads text, accents, link and alerts on surfaces and all along the background gradient', () => {
        const roles = ['text', 'subtext0', 'subtext1', 'accent', 'accent2', 'link', 'error', 'success', 'warning', 'info'] as const;
        // The conservative channel bounds include shades the gradient never paints, so they have a lower floor.
        const checks = [
          [floor, [...surfaces, ...painted(background)]],
          [dark ? 5.5 : 4.5, gradientBackdrops(background, colors.base)],
          [4.5, [colors.surface2]],
        ] as const;
        for (const [min, backdrops] of checks) {
          for (const role of roles) {
            for (const bg of backdrops) expect(floorRatio(colors[role], bg), `${role} on ${bg}`).toBeGreaterThanOrEqual(min);
          }
        }
        expect(floorRatio(colors.emphasis, colors.surface2), 'emphasis on surface2').toBeGreaterThanOrEqual(4.5);
      });

      it('keeps accents, link and status colors apart', () => {
        const roles = ['accent', 'accent2', 'link', 'error', 'success', 'warning'] as const;
        roles.forEach((a, i) => {
          for (const b of roles.slice(i + 1)) {
            // Moonrise's cyan link and blue accent are 38.8 apart, told apart by hue (below).
            const min = theme.id === 'moonrise' && a === 'accent' && b === 'link' ? 38 : 40;
            expect(rgbDistance(colors[a], colors[b]), `${a} vs ${b}`).toBeGreaterThanOrEqual(min);
          }
        });
        expect(rgbDistance(colors.accent, colors.error)).toBeGreaterThanOrEqual(60);
      });

      it('colors syntax by role and keeps terminal blue blue', () => {
        expect(hljs).toMatchObject({ keyword: colors.accent2, function: colors.link, string: colors.success });
        expect(terminal.blue).toBe(colors.link);
      });

      it('puts its ink on accent fills, readable all along the accent gradient', () => {
        expect(onAccentColor(colors)).toBe(ink);
        for (const bg of [colors.accent, ...painted(accent)]) {
          expect(floorRatio(ink, bg), `ink on ${bg}`).toBeGreaterThanOrEqual(dark ? 7 : 5.8);
        }
      });

      it('has the same palette with gradients on and off', () => {
        const on = withCompletePalette(theme, true);
        const off = withCompletePalette(theme, false);
        expect(on).toBe(theme);
        expect(off.gradients).toBeUndefined();
        for (const part of ['colors', 'hljs', 'terminal'] as const) expect(off[part]).toBe(theme[part]);
      });
    });
  }

  it('gives Moonrise a cyan link beside its blue accent', () => {
    const [r, g, b] = [1, 3, 5].map((i) => parseInt(moonrise.colors.link.slice(i, i + 2), 16));
    expect(g).toBeGreaterThan(r + 60);
    expect(b - g).toBeLessThan(40);
    const accentChannels = [1, 3, 5].map((i) => parseInt(moonrise.colors.accent.slice(i, i + 2), 16));
    expect(accentChannels[2] - accentChannels[1]).toBeGreaterThan(60);
  });
});

describe('registerTheme color fallbacks (#2472)', () => {
  const id = 'plugin:test-neon:cyberpunk' as ThemeId;
  afterEach(() => unregisterTheme(id));

  it('derives the colors a pack theme omits', () => {
    registerTheme({ ...NEON_CYBERPUNK_THEME, id } as unknown as ThemeDefinition);
    expect(getTheme(id)?.colors).toMatchObject({
      ...NEON_CYBERPUNK_THEME.colors,
      accent2: '#ff2090',
      overlay: '#5d5d83',
      overlay0: '#434365',
      overlay1: '#5d5d83',
      emphasis: '#ff3c9e',
    });
  });

  it('completes a theme with only base, text and accent, and no terminal or syntax colors', () => {
    registerTheme({ id, name: 'Minimal', type: 'light', colors: { base: '#fafafa', text: '#202020', accent: '#0066cc' } } as unknown as ThemeDefinition);
    const theme = getTheme(id)!;
    expect(Object.keys(theme.colors).sort()).toEqual(Object.keys(THEMES['catppuccin-latte'].colors).sort());
    expect(theme.colors).toMatchObject({ base: '#fafafa', accent2: '#0066cc', error: THEMES['catppuccin-latte'].colors.error });
    expect(theme.terminal).toMatchObject({ background: '#fafafa', foreground: '#202020' });
    expect(theme.hljs).toMatchObject({ keyword: '#0066cc', variable: '#202020' });
  });

  it('stores a complete theme as is', () => {
    const complete = { ...THEMES.dracula, id };
    registerTheme(complete);
    expect(getTheme(id)).toBe(complete);
  });
});
