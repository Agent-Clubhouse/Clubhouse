import { createHash } from 'crypto';
import { describe, it, expect } from 'vitest';
import { BUILTIN_THEMES } from '../renderer/themes';
import { completeTheme, completeThemePalette, contrastRatio, gradientBackdrops, mixColors, rgbDistance, withCompletePalette, type ThemeSource } from './theme-colors';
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
      emphasis: '#ff3c9e',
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

  it.each([undefined, '', 'plum', '#12345', '#be5e7700', '#ffffff', '#222222', 42, null])('replaces missing, invalid or unreadable emphasis (%s) with a shade of the theme accent', emphasis => {
    const colors = { ...latte.colors, text: '#222222', accent: '#be5e77', emphasis };
    const resolved = completeThemePalette({ type: 'light', colors }).colors;
    expect(resolved.emphasis).toBe('#834152');
    expect(contrastRatio(resolved.emphasis, colors.surface0)).toBeGreaterThanOrEqual(4.5);
    expect(colors.emphasis).toBe(emphasis);
  });

  it.each([
    { type: 'dark', base: '#000', text: '#fff', accent: '#09f', stop: '#555', warning: '#fff' },
    { type: 'light', base: '#fff', text: '#111', accent: '#fa6192', stop: '#bbb', warning: '#000' },
  ])('uses the background gradient to find a readable $type shade, including short hex', ({ type, stop, ...colors }) => {
    const gradients = { background: `linear-gradient(${colors.base}, ${stop} 70%)` };
    const c = completeThemePalette({ type, colors, gradients }).colors;
    const last = stop.replace(/[0-9a-f]/g, '$&$&');
    expect(rgbDistance(c.emphasis, c.text)).toBeGreaterThanOrEqual(40);
    for (const bg of [c.base, c.mantle, c.crust, c.surface0, last]) {
      expect(contrastRatio(c.emphasis, bg)).toBeGreaterThanOrEqual(4.5);
      expect(contrastRatio(c.emphasis, mixColors(bg, c.warning, 0.04))).toBeGreaterThanOrEqual(4.5);
    }
    expect(completeThemePalette({ type, colors: c, gradients }).colors).toBe(c);
  });

  it.each(['rgb(187 187 187)', 'RGB(187, 187, 187)', 'rgba(119 119 119 / 50%)', '#77777780', '#bbb'])(
    'checks the composited RGB stop %s when resolving a missing highlight', stop => {
      const colors = { base: '#fff', text: '#222', accent: '#be5e77' };
      const gradients = { background: `linear-gradient(transparent, ${stop})` };
      const { emphasis } = completeThemePalette({ type: 'light', colors, gradients }).colors;
      expect(gradientBackdrops(gradients.background, '#ffffff')).toEqual(['#ffffff', '#bbbbbb']);
      expect(contrastRatio(emphasis, '#bbbbbb')).toBeGreaterThanOrEqual(4.5);
    },
  );

  it('checks between opposing gradient stops even when the authored colour passes at both ends', () => {
    const colors = {
      base: '#fff', text: '#000', accent: '#be5e77', emphasis: '#351a21',
      warning: '#ad6400', success: '#028832', error: '#e61816',
    };
    const gradients = { background: 'linear-gradient(#ff5555, #00b0ff)' };
    for (const end of ['#ff5555', '#00b0ff']) expect(contrastRatio(colors.emphasis, end)).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(colors.emphasis, '#8083aa')).toBeLessThan(4.5);
    const { emphasis } = completeThemePalette({ type: 'light', colors, gradients }).colors;
    for (let i = 0; i <= 100; i++) {
      const bg = mixColors('#ff5555', '#00b0ff', i / 100);
      for (const surface of [bg, mixColors(bg, colors.error, 0.1), mixColors(bg, colors.success, 0.1)]) {
        expect(contrastRatio(emphasis, surface)).toBeGreaterThanOrEqual(4.5);
      }
    }
  });

  it.each(['rgb(,0,0)', 'rgb(0,,0)', 'rgb(0,0,0 / 1)', 'rgb(0 0 0 1)', 'rgb(0 0 0 /)', 'rgb(0 0 0 / / 1)'])(
    'ignores the entire invalid gradient rather than inventing a stop for %s', stop => {
      const background = `linear-gradient(#000, ${stop})`;
      expect(gradientBackdrops(background, '#ffffff')).toEqual([]);
      const active = withCompletePalette({ ...latte, gradients: { background } });
      expect(active.gradients).toBeUndefined();
      expect(active.colors.emphasis).toBe(latte.colors.emphasis);
    },
  );

  it.each([
    '#000, #12g', '#fffffg, #000', '#000, #ggg, #fff', '#000, #ff', '#000, bogus',
    '#000', '90deg, #000', '#000,, #fff', '#000, #fff,', '#000 #fff', '#000, #fff 50oops',
    '#000, rgb(1 2 3', '#000, #fff)', '#000, #fff) junk(', '#000, #fff, rgba(0,0,0,)',
    '#000,\u00a0#fff', '#000, rgb(0%, 0%, 0)', 'to left right, #000, #fff', '#000, #fff 0% 20% 50%',
  ])('rejects the whole background for a malformed list (%s)', list => {
    const background = `linear-gradient(${list})`;
    expect(gradientBackdrops(background, latte.colors.base)).toEqual([]);
    const accent = 'linear-gradient(red, blue)';
    const theme = withCompletePalette({ ...latte, gradients: { background, accent } });
    expect(theme.gradients).toEqual({ accent });
    expect(theme.colors.emphasis).toBe(latte.colors.emphasis);
  });

  it('requires one complete gradient and rejects extra text or layers', () => {
    for (const background of ['broken-linear-gradient(#000,#fff)', 'linear-gradient(#000,#fff) trailing',
      'linear-gradient(#000,#fff), linear-gradient(#fff,#000)']) {
      expect(gradientBackdrops(background, latte.colors.base)).toEqual([]);
    }
  });

  it('preserves all built-in backgrounds and counts complete stops before deduplication', () => {
    for (const theme of Object.values(BUILTIN_THEMES)) {
      expect(withCompletePalette(theme).gradients, theme.id).toEqual(theme.gradients);
    }
    expect(gradientBackdrops('linear-gradient(to bottom right, #000 0% 50%, #000 75%)', '#ffffff')).toEqual(['#000000']);
    expect(gradientBackdrops('linear-gradient(red, blue)', '#ffffff')).toEqual(expect.arrayContaining(['#ff0000', '#0000ff']));
    expect(gradientBackdrops('linear-gradient(#0008, rgb(0 0 0 / 100%))', '#ffffff')).toEqual(['#777777', '#000000']);
    expect(gradientBackdrops('radial-gradient(circle at center, #000, #fff)', '#ffffff')).toEqual(['#000000', '#ffffff']);
    expect(gradientBackdrops('repeating-conic-gradient(from 90deg, #000, #fff 10deg)', '#ffffff')).toEqual(['#000000', '#ffffff']);
  });

  it.each([
    ['length', `linear-gradient(#000, ${' '.repeat(8192)}#222)`],
    ['stop count', `linear-gradient(${Array(129).fill('#000').join(',')})`],
  ])('bounds the background before expansion by %s, keeping unrelated gradients', (_reason, background) => {
    const accent = 'linear-gradient(#abcdef, #fedcba)';
    expect(gradientBackdrops(background, '#ffffff')).toEqual([]);
    const active = withCompletePalette({ ...latte, gradients: { background, accent } });
    expect(active.gradients).toEqual({ accent });
    expect(active.colors.emphasis).toBe(latte.colors.emphasis);
  });

  it('accepts comma, slash and percentage RGB gradients within the stop budget', () => {
    const gradient = `linear-gradient(${Array(126).fill('#ff0000').join(',')}, rgba(0,0,0,0.5), rgb(100% 100% 100% / 50%))`;
    expect(gradientBackdrops(gradient, '#ffffff')).toEqual(expect.arrayContaining(['#ff0000', '#808080', '#ffffff']));
  });

  it('preserves an authored shade, normalizes shorthand and ignores invalid gradients', () => {
    const colors = { ...latte.colors, emphasis: '#639' };
    expect(completeThemePalette({ type: 'light', colors, gradients: { background: 42 } }).colors.emphasis).toBe('#663399');
    const mono = completeThemePalette({ colors: { base: '#000', text: '#fff', accent: '#fff' } }).colors;
    expect(mono.emphasis).not.toBe(mono.text);
    expect(contrastRatio(mono.emphasis, mono.surface0)).toBeGreaterThanOrEqual(4.5);
  });

  it('keeps the fallback opaque when no distinct shade reaches the contrast floor', () => {
    const colors = { base: '#fff', text: '#000', accent: '#00000000', surface0: '#777', warning: '#fff' };
    const resolved = completeThemePalette({ type: 'light', colors }).colors;
    expect(resolved.emphasis).toBe('#000000');
    expect(contrastRatio(resolved.emphasis, resolved.surface0)).toBeGreaterThanOrEqual(4.5);
    expect(resolved.accent).toBe(colors.accent);
  });

  it('ignores inherited emphasis and derives from the incoming palette even without an accent', () => {
    const legacy = Object.assign(Object.create({ emphasis: '#116633' }), {
      base: '#fff', text: '#222', link: '#be5e77',
    });
    const result = completeThemePalette({ type: 'light', colors: legacy });
    expect(result.colors.emphasis).toBe('#9a4c61');
    expect(result.colors.link).toBe('#be5e77');
    expect(Object.hasOwn(legacy, 'emphasis')).toBe(false);
  });

  it('keeps a sparse palette’s own green link as the source on repeated completion', () => {
    const colors = { base: '#fff', text: '#111', link: '#116633', surface0: '#9a9a9a' };
    const first = completeThemePalette({ type: 'light', colors });
    const again = completeThemePalette({ type: 'light', colors: first.colors });
    expect(first.colors.emphasis).toBe('#09361b');
    expect(again.colors.emphasis).toBe(first.colors.emphasis);
    expect(again.colors.accent).toBe(latte.colors.accent);
    expect(colors).not.toHaveProperty('accent');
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
    'catppuccin-mocha': 'af5a8baa', 'catppuccin-latte': '3927165a', 'solarized-dark': '39946c07', 'terminal': 'e2151b93',
    'nord': '6779cde4', 'dracula': 'f3694949', 'tokyo-night': '6c15fd57', 'gruvbox-dark': '3970265b', 'cyberpunk': '24624448',
    'aurora': '5264dbd3', 'canyon': '821b25b4', 'daybreak': '66d05b12', 'mist': 'e0f57a6f', 'nightbloom': 'c84f950a', 'orchid-dusk': '832afb0e', 'mulberry': 'dbd146dc', 'moonrise': 'd4bb35f9', 'seaglass': '56e2e823', 'peony': '32c9f26f', 'sweet-pea': '0318749b', 'bluebell': '801772f5', 'maple': '30dc886f', 'harvest': '9f0de965',
    'pumpkin-spice': '8a3148a8', 'amber-forest': '5b7e2ba1', 'twilight-ember': '5786b304', 'frost': '70bd183a', 'evergreen': '25b946c5',
    'northern-lights': 'dc54c18e', 'snowfall': 'de08c4f5', 'polar-night': 'e545b3f0', 'cherry-blossom': '2bec5f5d',
    'spring-meadow': 'c709072b', 'wisteria': '8b22c0b4', 'daffodil': '356a142e', 'moonlit-garden': '1963ae00',
    'sunset-beach': '6a5f3ed2', 'ocean-breeze': 'fbb6d165', 'tropical': '916ca039', 'golden-hour': '4a7ab3ae',
    'midnight-swim': 'd18f8904', 'coral-reef': 'a14fec3b', 'tide-pool': 'cd4247fc', 'pacific': '46abe651', 'deep-sea': 'ce3cb159',
    'abyssal': '76078c57', 'redmond': 'e4765216', 'mountain-view': '67185cae', 'cupertino': 'a25fe836', 'ai-lab': 'beeef88f',
    'seattle': 'b83d3a9a', 'neon-cyberpunk': 'bc438032', 'synthwave': 'bae756dc', 'neon-tokyo': '99e62363', 'electric': '1dd4efdc',
    'vaporwave': '1791d141',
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
    const { emphasis: _emphasis, ...legacy } = colors;
    // @ts-expect-error A built-in must choose its own emphasis, even though plugins can omit it.
    expect(() => completeTheme({ ...source, colors: legacy })).toThrow('colors.emphasis');
    const { warning: _warning, ...withoutWarning } = colors;
    // @ts-expect-error A built-in cannot silently take another theme's chat warning color.
    expect(() => completeTheme({ ...source, colors: withoutWarning })).toThrow('colors.warning');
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
