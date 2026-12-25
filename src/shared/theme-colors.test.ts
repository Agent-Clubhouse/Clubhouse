import { createHash } from 'crypto';
import { describe, it, expect } from 'vitest';
import { BUILTIN_THEMES } from '../renderer/themes';
import { completeTheme, completeThemePalette, mixColors, type ThemeSource } from './theme-colors';
import { NEON_CYBERPUNK_THEME } from './__fixtures__/neon-cyberpunk-theme';

const mocha = BUILTIN_THEMES['catppuccin-mocha'];
const latte = BUILTIN_THEMES['catppuccin-latte'];
const HEX = /^#[0-9a-f]{6}([0-9a-f]{2})?$/i;

function expectFull(palette: object, keys: object): void {
  for (const key of Object.keys(keys)) expect((palette as Record<string, string>)[key], key).toMatch(HEX);
}

describe('completeThemePalette (#2472)', () => {
  it.each(Object.entries(BUILTIN_THEMES))('returns built-in %s unchanged', (_id, theme) => {
    const palette = completeThemePalette(theme);
    expect(palette.colors).toBe(theme.colors);
    expect(palette.terminal).toBe(theme.terminal);
    expect(palette.hljs).toBe(theme.hljs);
  });

  it('derives accent2 and overlay* for a pack theme that omits them, keeping the rest', () => {
    const palette = completeThemePalette(NEON_CYBERPUNK_THEME);
    expect(palette.colors).toEqual({
      ...NEON_CYBERPUNK_THEME.colors,
      accent2: '#ff2090',
      overlay: '#5d5d83',
      overlay0: '#434365',
      overlay1: '#5d5d83',
      emphasis: NEON_CYBERPUNK_THEME.colors.text,
    });
    expect(palette.terminal).toBe(NEON_CYBERPUNK_THEME.terminal);
    expect(palette.hljs).toBe(NEON_CYBERPUNK_THEME.hljs);
  });

  it('derives a full palette from only base, text and accent', () => {
    const base = '#101820';
    const text = '#e0f0ff';
    const accent = '#ff8800';
    const { colors, terminal, hljs } = completeThemePalette({ type: 'dark', colors: { base, text, accent } });
    expectFull(colors, mocha.colors);
    expectFull(terminal, mocha.terminal);
    expectFull(hljs, mocha.hljs);
    expect(colors).toMatchObject({
      base, text, accent,
      mantle: mixColors(base, '#000000', 0.2),
      crust: mixColors(base, '#000000', 0.4),
      subtext0: mixColors(text, base, 0.2),
      surface0: mixColors(base, text, 0.1),
      link: accent, info: accent, accent2: accent,
      // No counterpart: from the dark base.
      success: mocha.colors.success, warning: mocha.colors.warning, error: mocha.colors.error,
    });
    expect(colors.overlay0).toBe(mixColors(colors.surface2, colors.subtext0, 1 / 3));
    expect(terminal).toMatchObject({ background: base, foreground: text, cursor: accent, red: mocha.terminal.red, magenta: mocha.terminal.magenta });
    expect(hljs).toMatchObject({ keyword: accent, variable: text, comment: colors.overlay0, string: mocha.hljs.string });
  });

  it('gives a theme without an emphasis its own text color, not the base theme\'s emphasis, and keeps one it names', () => {
    const { emphasis: _emphasis, ...without } = latte.colors;
    const colors = { ...without, text: '#222222' };
    expect(completeThemePalette({ type: 'light', colors }).colors.emphasis).toBe('#222222');
    expect(completeThemePalette({ type: 'light', colors: { ...colors, emphasis: 'plum' } }).colors.emphasis).toBe('#222222');
    expect(completeThemePalette({ type: 'light', colors: { ...colors, emphasis: '#663399' } }).colors.emphasis).toBe('#663399');
  });

  it.each([
    ['dark', mocha],
    ['light', latte],
  ] as const)('fills an empty %s theme with its base palette', (type, base) => {
    expect(completeThemePalette({ type, colors: {} })).toEqual({ colors: base.colors, terminal: base.terminal, hljs: base.hljs });
  });

  it('treats malformed values like missing ones', () => {
    const { colors, terminal } = completeThemePalette({
      type: 'dark',
      colors: { ...NEON_CYBERPUNK_THEME.colors, base: 'cyber-black', text: 42, accent: '', link: 'rgb(0, 216, 255)' },
      terminal: { ...NEON_CYBERPUNK_THEME.terminal, red: 'red' },
    });
    expect(colors).toMatchObject({ base: mocha.colors.base, text: mocha.colors.text, accent: mocha.colors.accent, link: mocha.colors.link });
    expect(colors.mantle).toBe(NEON_CYBERPUNK_THEME.colors.mantle);
    expect(terminal.red).toBe(NEON_CYBERPUNK_THEME.colors.error);
  });

  it('expands #rgb and keeps #rrggbbaa', () => {
    const { colors, terminal } = completeThemePalette({
      type: 'dark',
      colors: { ...NEON_CYBERPUNK_THEME.colors, accent: '#f09' },
      terminal: { ...NEON_CYBERPUNK_THEME.terminal, selectionBackground: '#28284866' },
    });
    expect(colors.accent).toBe('#ff0099');
    expect(terminal.selectionBackground).toBe('#28284866');
  });

  it('copes with no colors at all', () => {
    expect(completeThemePalette({}).colors).toEqual(mocha.colors);
  });
});

describe('mixColors', () => {
  it('mixes hex colors, ignoring alpha', () => {
    expect(mixColors('#000000', '#ffffff', 0.5)).toBe('#808080');
    expect(mixColors('#282848', '#7878A0', 1)).toBe('#7878a0');
    expect(mixColors('#28284866', '#7878a0', 0)).toBe('#282848');
  });
});

describe('the built-in themes, which leave out what the rules give them', () => {
  /** One per theme, over its whole palette. If a rule changed on purpose, look at each theme listed here before you update it. */
  const PALETTES: Record<string, string> = {
    'catppuccin-mocha': '48c4efe3', 'catppuccin-latte': 'f62f1f97', 'solarized-dark': '8f60a94a', 'terminal': '3a04c432',
    'nord': '150be801', 'dracula': '65be5960', 'tokyo-night': '398d6313', 'gruvbox-dark': 'ea12537d', 'cyberpunk': '517cf43d',
    'aurora': '89f55d0b', 'canyon': '2e7d90dc', 'daybreak': '5bf500fd', 'mist': '127af0de', 'maple': 'd56038c1', 'harvest': 'c77443cd',
    'pumpkin-spice': '14a60dd6', 'amber-forest': '0d81f2ad', 'twilight-ember': '97baf332', 'frost': '820d480c', 'evergreen': '74e94ece',
    'northern-lights': 'c3163eab', 'snowfall': '9a482a03', 'polar-night': 'de87fbcb', 'cherry-blossom': '78c6d8d1',
    'spring-meadow': '19ab7f59', 'wisteria': '73358363', 'daffodil': '8e154999', 'moonlit-garden': '9e2667d1',
    'sunset-beach': '549c6836', 'ocean-breeze': '519fe008', 'tropical': '450250d9', 'golden-hour': '0199145c',
    'midnight-swim': '220dfb77', 'coral-reef': '7a1d9807', 'tide-pool': '0076de3c', 'pacific': '04e0d107', 'deep-sea': '214316f3',
    'abyssal': '112c1cc6', 'redmond': 'c111642a', 'mountain-view': '8c571917', 'cupertino': 'bb90b669', 'ai-lab': 'd62b244b',
    'seattle': 'ba77d36f', 'neon-cyberpunk': '24d11f5d', 'synthwave': '87924a72', 'neon-tokyo': 'f3787e84', 'electric': '50cf824f',
    'vaporwave': '2fc6aae8',
  };
  const fingerprint = (theme: object) => {
    const { colors, hljs, terminal } = theme as Record<string, object>;
    return createHash('sha256').update(JSON.stringify([colors, hljs, terminal].map(part => Object.entries(part).sort(([a], [b]) => (a < b ? -1 : 1))))).digest('hex').slice(0, 8);
  };

  it('keep every color they had', () => {
    expect(Object.fromEntries(Object.entries(BUILTIN_THEMES).map(([id, theme]) => [id, fingerprint(theme)]))).toEqual(PALETTES);
  });

  it('keep a color they name, and get the rest from their own colors', () => {
    const { colors, hljs, terminal, ...rest } = mocha;
    const { variable: _variable, ...ownHljs } = hljs;
    const { background: _background, ...ownTerminal } = terminal;
    const source: ThemeSource = { ...rest, id: 'plugin:x:y', colors: { ...colors, base: '#010203', text: '#fefefe' }, hljs: ownHljs, terminal: { ...ownTerminal, foreground: '#abcdef' } };
    const theme = completeTheme(source);
    expect(theme).toMatchObject({ id: 'plugin:x:y', name: mocha.name, hljs: { variable: '#fefefe' }, terminal: { background: '#010203', foreground: '#abcdef' } });
    // @ts-expect-error A color no rule derives must be named: `brightRed` would come from Mocha.
    const incomplete: ThemeSource['terminal'] = (({ brightRed: _brightRed, ...others }) => others)(terminal);
    expect(incomplete).not.toHaveProperty('brightRed');
  });

  it('share a color between roles that nothing but a built-in theme derives', () => {
    const { tag: _tag, ...ownHljs } = mocha.hljs;
    const { red: _red, brightWhite: _brightWhite, ...ownTerminal } = mocha.terminal;
    const incomplete = { ...mocha, hljs: { ...ownHljs, function: '#111111', deletion: '#222222' }, terminal: ownTerminal };
    expect(completeTheme(incomplete)).toMatchObject({ hljs: { tag: '#111111' }, terminal: { red: '#222222', brightWhite: mocha.colors.text } });
    expect(completeThemePalette(incomplete)).toMatchObject({ hljs: { tag: mocha.hljs.tag }, terminal: { red: mocha.colors.error, brightWhite: mocha.terminal.brightWhite } });
  });

  it.each([['colors', 'accent'], ['hljs', 'keyword'], ['terminal', 'magenta']] as const)('refuse a mistyped %s.%s instead of replacing it', (part, key) => {
    for (const typo of ['#ff00f', '#abc', 'red', '']) {
      const source: ThemeSource = { ...mocha, id: 'plugin:x:typo', [part]: { ...mocha[part], [key]: typo } };
      expect(() => completeTheme(source)).toThrow(`plugin:x:typo: ${part}.${key} is not a full hex color`);
    }
  });
});
