import { BUILTIN_THEMES, getTheme } from '../renderer/themes';
import { PAIRED_DARK_PALETTES } from './theme-palettes/paired-dark-palettes';
import { CALLOUT_FILL_ALPHA, contrastRatio, gradientBackdrops, mixColors, rgbDistance } from './theme-colors';
import { onAccentColor, selectionColors } from '../renderer/themes/theme-contrast';
import { describe, expect, it } from 'vitest';
import { BUILTIN_THEME_IDS, type BuiltinThemeId } from './types';
import { canvasPairSelection, getThemePair, resolveCanvasThemeId, THEME_MOOD_GROUPS, THEME_PAIRS, originalThemePair, resolveThemeSide, themeSidePalette } from './theme-pairs';

describe('experimental theme catalog', () => {
  it('covers every original exactly once with seven ordered moods and no stand-ins left', () => {
    expect(THEME_MOOD_GROUPS).toEqual(['Classics', 'Garden', 'Firelight', 'Sky', 'Water', 'Workspace', 'Neon']);
    expect(THEME_PAIRS).toHaveLength(39);
    const sides = THEME_PAIRS.flatMap((pair) => [pair.light, pair.dark]);
    expect(sides.filter((side) => side.standIn)).toHaveLength(0);
    expect(sides.filter((side) => !side.standIn && !side.palette).map((side) => side.id).sort()).toEqual([...BUILTIN_THEME_IDS].sort());
  });

  it.each(BUILTIN_THEME_IDS)('keeps %s owned by its original side and resolves it by reference', (id) => {
    const owner = originalThemePair(id)!;
    const reference = resolveThemeSide(owner.pairId, owner.side)!;
    const original = BUILTIN_THEMES[id];
    const before = structuredClone(original);
    expect(reference.id).toBe(id);
    const effective = themeSidePalette(reference, getTheme(id)!);
    // A tuned side changes only its own UI colors.
    if (reference.colorOverrides) expect(effective).toEqual({ ...original, colors: { ...original.colors, ...reference.colorOverrides } });
    else expect(effective).toBe(original);
    expect(original).toEqual(before);
  });

  it('can overlay a side without changing its original registry palette or another side using it', () => {
    const seattle = BUILTIN_THEMES.seattle;
    const reference = getThemePair('seattle')!.dark;
    expect(themeSidePalette(reference, seattle)).toBe(seattle);
    const overridden = themeSidePalette({ ...reference, colorOverrides: { accent: seattle.colors.text } }, seattle);
    expect(overridden.colors).not.toBe(seattle.colors);
    expect(overridden.colors).toEqual({ ...seattle.colors, accent: seattle.colors.text });
    expect(seattle.colors.accent).not.toBe(seattle.colors.text);
  });

  it('resolves prior pack IDs before matching and keeps original ownership and legacy fallback IDs distinct from pair palettes', () => {
    expect(originalThemePair('plugin:winter-themes:polar-night')).toEqual({ pairId: 'frost', side: 'dark' });
    expect(originalThemePair('seattle')).toEqual({ pairId: 'seattle', side: 'dark' });
    expect(resolveThemeSide('daffodil', 'dark')?.id).toBe('seattle');
    expect(resolveThemeSide('golden-hour', 'dark')?.id).toBe('seattle');
    expect(resolveThemeSide('daffodil', 'light')?.id).toBe('daffodil');
    expect(resolveThemeSide('golden-hour', 'light')?.id).toBe('golden-hour');
    expect(originalThemePair('plugin:example:seattle')).toBeUndefined();
    const daffodil = canvasPairSelection(getThemePair('daffodil')!, 'dark');
    const goldenHour = canvasPairSelection(getThemePair('golden-hour')!, 'dark');
    expect([daffodil, goldenHour]).toEqual(['daffodil', 'golden-hour']);
    expect([resolveCanvasThemeId(daffodil, 'dark'), resolveCanvasThemeId(goldenHour, 'dark')]).toEqual(['seattle', 'seattle']);
    expect(resolveCanvasThemeId('plugin:winter-themes:polar-night', 'light')).toBe('frost');
    expect(resolveCanvasThemeId('plugin:acme:polar-night', 'light')).toBe('plugin:acme:polar-night');
  });
});

describe('authored dark palettes', () => {
  const palettes = Object.entries(PAIRED_DARK_PALETTES);

  it('keeps warm charcoal and pumpkin separate from the other Garden and Firelight backgrounds', () => {
    expect(PAIRED_DARK_PALETTES.daffodil.colors.base).toBe('#242322');
    expect(PAIRED_DARK_PALETTES['pumpkin-spice'].colors.base).toBe('#352113');
    expect(PAIRED_DARK_PALETTES['pumpkin-spice'].colors.base).not.toBe(PAIRED_DARK_PALETTES.harvest.colors.base);
  });

  it.each(palettes)('%s ships a complete palette with AA text and status colors', (pairId, palette) => {
    const pair = getThemePair(pairId)!;
    const fallback = BUILTIN_THEMES[pair.dark.id];
    expect(pair.dark.standIn).toBe(false);
    const effective = themeSidePalette(pair.dark, fallback);
    expect(effective).toEqual({ ...palette, id: fallback.id });
    expect(themeSidePalette(pair.dark, fallback)).toBe(effective);
    expect(getTheme(palette.id)).toBeUndefined();
    expect(getTheme(fallback.id)).toBe(fallback);
    expect(originalThemePair(palette.id)).toBeUndefined();
    expect(Object.keys(palette.gradients ?? {}).sort()).toEqual(Object.keys(BUILTIN_THEMES[pair.light.id].gradients ?? {}).sort());
    const { colors, hljs, terminal, gradients } = palette;
    const stops = gradientBackdrops(gradients?.background, colors.base);
    for (const bg of [colors.base, colors.mantle, colors.crust, colors.surface0, colors.surface1, colors.surface2, ...stops]) {
      for (const role of ['text', 'subtext0', 'subtext1', 'accent', 'accent2', 'link', 'emphasis', 'info', 'success', 'warning', 'error'] as const) {
        expect(contrastRatio(colors[role], bg), `${pairId} ${role} on ${bg}`).toBeGreaterThanOrEqual(4.5);
      }
    }
    for (const bg of [colors.base, colors.mantle, colors.surface0, colors.surface1, colors.surface2, ...stops]) {
      for (const [role, color] of Object.entries(hljs)) {
        expect(contrastRatio(color, bg), `${pairId} syntax ${role} on ${bg}`).toBeGreaterThanOrEqual(4.5);
      }
    }
    for (const bg of [terminal.background, ...stops]) {
      for (const [role, color] of Object.entries(terminal)) {
        if (['background', 'black', 'cursorAccent', 'selectionBackground'].includes(role)) continue;
        expect(contrastRatio(color, bg), `${pairId} terminal ${role} on ${bg}`).toBeGreaterThanOrEqual(4.5);
      }
    }
    expect(contrastRatio(terminal.selectionForeground, terminal.selectionBackground)).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(terminal.cursorAccent, terminal.cursor)).toBeGreaterThanOrEqual(4.5);
  });

  it('separates each palette by its work surfaces and accents', () => {
    const goldAccented = new Set(['golden-hour', 'harvest', 'amber-forest']);
    for (const [index, [firstId, { colors: first }]] of palettes.entries()) {
      for (const [secondId, { colors: second }] of palettes.slice(index + 1)) {
        const pair = `${firstId} and ${secondId}`;
        const surface = rgbDistance(first.surface0, second.surface0);
        const accent = rgbDistance(first.accent, second.accent);
        const secondary = rgbDistance(first.accent2, second.accent2);
        expect(Math.hypot(surface * 2, accent, secondary), pair).toBeGreaterThanOrEqual(54);
        if (goldAccented.has(firstId) && goldAccented.has(secondId)) {
          expect(surface, `${pair} surfaces`).toBeGreaterThanOrEqual(20);
          expect(accent, `${pair} accents`).toBeGreaterThanOrEqual(24);
        }
      }
    }
  });
});

const NEON_SIDES = ['electric', 'neon-tokyo', 'cyberpunk', 'neon-cyberpunk'];

describe('authored light palettes', () => {
  it.each([
    ['gruvbox', 'harvest', 'harvest', 'gruvbox-dark'],
    ['solarized', 'pacific', 'pacific', 'solarized-dark'],
    ['dracula', 'sweet-pea', 'orchid', 'dracula'],
    ['tokyo-night', 'bluebell', 'horizon', 'tokyo-night'],
    ['terminal', 'spring-meadow', 'spring-meadow', 'terminal'],
    ['seattle', 'golden-hour', 'golden-hour', 'seattle'],
    ['electric', 'mountain-view', 'mountain-view', 'electric'],
    ['neon-tokyo', 'coral-reef', 'coral-reef', 'neon-tokyo'],
    ['cyberpunk', 'tropical', 'tropical', 'cyberpunk'],
    ['neon-cyberpunk', 'tropical', 'tropical', 'neon-cyberpunk'],
  ] satisfies [string, BuiltinThemeId, string, BuiltinThemeId][])(
    '%s supplies a light palette and preserves the legacy ID and Canvas anchor',
    (pairId, legacyId, originalPairId, darkId) => {
      const pair = getThemePair(pairId)!;
      const legacy = BUILTIN_THEMES[legacyId];
      expect(pair.light).toMatchObject({ id: legacyId, standIn: false });
      expect(originalThemePair(legacyId)).toEqual({ pairId: originalPairId, side: 'light' });
      expect(originalThemePair(darkId)).toEqual({ pairId, side: 'dark' });
      expect(canvasPairSelection(pair, 'light')).toBe(darkId);
      expect(resolveCanvasThemeId(darkId, 'light')).toBe(legacyId);

      const { colors, hljs, terminal, gradients, id, type } = themeSidePalette(pair.light, legacy);
      expect(id).toBe(legacyId);
      expect(type).toBe('light');
      expect(colors).not.toEqual(legacy.colors);
      expect(hljs).not.toEqual(legacy.hljs);
      expect(terminal).not.toEqual(legacy.terminal);
      // A neon side always colors its sidebar with a gradient, even where the dark side has none.
      const gradientKeys = NEON_SIDES.includes(pairId) ? ['accent', 'background'] : Object.keys(BUILTIN_THEMES[darkId].gradients ?? {});
      expect(Object.keys(gradients ?? {}).sort()).toEqual(gradientKeys.sort());
      const stops = gradientBackdrops(gradients?.background, colors.base);

      const surfaces = ['base', 'mantle', 'crust', 'surface0', 'surface1', 'surface2'] as const;
      const textRoles = [
        'text', 'subtext0', 'subtext1', 'accent', 'accent2', 'link', 'emphasis',
        'info', 'success', 'warning', 'error', 'overlay', 'overlay0', 'overlay1',
      ] as const;
      for (const role of textRoles) {
        for (const surface of surfaces) {
          expect(contrastRatio(colors[role]!, colors[surface]), `UI color ${role} on ${surface}`).toBeGreaterThanOrEqual(4.5);
        }
        for (const stop of stops) {
          expect(contrastRatio(colors[role]!, stop), `UI color ${role} on gradient ${stop}`).toBeGreaterThanOrEqual(4.5);
        }
      }
      for (const [role, foreground] of Object.entries(hljs)) {
        for (const backdrop of [colors.base, colors.crust, colors.surface0, ...stops]) {
          expect(contrastRatio(foreground, backdrop), `Syntax color ${role} on ${backdrop}`).toBeGreaterThanOrEqual(4.5);
        }
      }

      const { background, cursor, cursorAccent, selectionBackground, selectionForeground, ...terminalText } = terminal;
      for (const [role, foreground] of Object.entries(terminalText)) {
        // With gradients on, the terminal shows the page gradient.
        for (const backdrop of [background, ...stops]) {
          expect(contrastRatio(foreground, backdrop), `Terminal color ${role} on ${backdrop}`).toBeGreaterThanOrEqual(4.5);
        }
      }
      expect(contrastRatio(cursorAccent, cursor)).toBeGreaterThanOrEqual(4.5);
      const selection = selectionBackground.length === 9
        ? mixColors(background, selectionBackground, parseInt(selectionBackground.slice(7), 16) / 255)
        : selectionBackground;
      expect(contrastRatio(selectionForeground, selection)).toBeGreaterThanOrEqual(4.5);
    },
  );

  it('gives both Cyberpunk pairs the same light side', () => {
    expect(getThemePair('neon-cyberpunk')!.light).toBe(getThemePair('cyberpunk')!.light);
  });

  it.each(NEON_SIDES)('%s is a bold light twin of its dark side', (pairId) => {
    const pair = getThemePair(pairId)!;
    const { colors: light, gradients } = themeSidePalette(pair.light, BUILTIN_THEMES[pair.light.id]);
    const stops = gradientBackdrops(gradients?.background, light.base);
    const dark = BUILTIN_THEMES[pair.dark.id].colors;
    const channels = (hex: string) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));
    const spread = (hex: string) => Math.max(...channels(hex)) - Math.min(...channels(hex));
    expect(hueDistance(light.accent, dark.accent), 'accent hue').toBeLessThanOrEqual(25);
    for (const role of ['accent', 'emphasis'] as const) expect(spread(light[role]), role).toBeGreaterThanOrEqual(150);
    // Colored sidebar, bars and selected items; pale chat and code.
    for (const role of ['mantle', 'surface0'] as const) expect(spread(light[role]), role).toBeGreaterThanOrEqual(45);
    for (const role of ['base', 'crust'] as const) expect(spread(light[role]), role).toBeLessThanOrEqual(24);
    expect(hueDistance(light.mantle, light.surface0), 'two neons').toBeGreaterThanOrEqual(40);
    // Text on a filled button, and the browser selection.
    expect(contrastRatio(onAccentColor(light), light.accent)).toBeGreaterThanOrEqual(4.5);
    const selection = selectionColors(light);
    expect(contrastRatio(selection.fg, selection.bg)).toBeGreaterThanOrEqual(4.5);
    // Words on a tint of their own color: "+ New" in the sidebar, badges and notices in chat.
    for (const bg of [light.mantle, ...stops]) {
      expect(contrastRatio(light.accent, mixColors(bg, light.accent, 0.15)), `+ New on ${bg}`).toBeGreaterThanOrEqual(4.5);
    }
    // Added and removed lines, on a solid diff card or the pale page behind it.
    for (const role of ['success', 'error'] as const) {
      for (const bg of [light.mantle, light.base]) {
        expect(contrastRatio(light[role], mixColors(bg, light[role], 0.1)), `${role} line on ${bg}`).toBeGreaterThanOrEqual(4.5);
      }
    }
    // Diff line numbers and callouts use emphasis: the rule themes.test.ts has for every built-in.
    const callouts = [light.base, light.mantle, light.crust, light.surface0, ...stops]
      .map((bg) => mixColors(bg, light.warning, CALLOUT_FILL_ALPHA));
    const diff = [light.base, light.mantle, ...stops]
      .flatMap((bg) => [light.success, light.error].map((tint) => mixColors(bg, tint, 0.1)));
    for (const bg of [...callouts, ...diff]) {
      expect(contrastRatio(light.emphasis, bg), `emphasis on ${bg}`).toBeGreaterThanOrEqual(4.5);
    }
    for (const role of ['accent', 'info', 'success', 'warning', 'error'] as const) {
      expect(contrastRatio(light[role], mixColors(light.base, light[role], 0.2)), `${role} tint`).toBeGreaterThanOrEqual(4.5);
    }
  });

  it('keeps the new light palettes distinct from the other authored light sides', () => {
    const authored = THEME_PAIRS.filter(({ light }) => !light.standIn);
    const roles = ['base', 'surface0', 'text', 'accent', 'accent2', 'success'] as const;
    for (const pair of authored.filter(({ light }) => light.palette)) {
      const { colors } = themeSidePalette(pair.light, BUILTIN_THEMES[pair.light.id]);
      for (const other of authored.filter(({ light }) => light !== pair.light)) {
        const { colors: compare } = themeSidePalette(other.light, BUILTIN_THEMES[other.light.id]);
        const meanDistance = roles.reduce((sum, role) => sum + rgbDistance(colors[role], compare[role]), 0) / roles.length;
        expect(meanDistance, `${pair.name} and ${other.name}`).toBeGreaterThanOrEqual(30);
      }
    }
  });
});

/** Degrees around the color wheel: a light side has to be darker, so the hue is what can match. */
function hueDistance(a: string, b: string): number {
  const hue = (hex: string) => {
    const [r, g, bl] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));
    const max = Math.max(r, g, bl);
    const spread = max - Math.min(r, g, bl);
    if (spread === 0) return 0;
    const sector = max === r ? (g - bl) / spread : max === g ? (bl - r) / spread + 2 : (r - g) / spread + 4;
    return (sector * 60 + 360) % 360;
  };
  const gap = Math.abs(hue(a) - hue(b));
  return Math.min(gap, 360 - gap);
}

describe('tuned pairs', () => {
  it.each([
    ['graphite', ['accent'], ['accent', 'link', 'emphasis']],
    ['retrowave', ['accent', 'accent2'], ['accent', 'accent2', 'link']],
  ] as const)('brings the two sides of %s closer without making the light side harder to read', (pairId, matched, tuned) => {
    const pair = getThemePair(pairId)!;
    const original = BUILTIN_THEMES[pair.light.id];
    const before = structuredClone(original);
    const dark = BUILTIN_THEMES[pair.dark.id].colors;
    const { colors } = themeSidePalette(pair.light, original);
    expect(Object.keys(pair.light.colorOverrides!).sort()).toEqual([...tuned].sort());
    for (const role of matched) {
      expect(hueDistance(colors[role], dark[role]), role).toBeLessThan(hueDistance(original.colors[role], dark[role]));
    }
    const backdrops = [colors.base, colors.mantle, ...gradientBackdrops(original.gradients?.background, colors.base)];
    for (const role of tuned) {
      for (const bg of backdrops) {
        expect(contrastRatio(colors[role], bg), `${role} on ${bg}`).toBeGreaterThanOrEqual(4.5);
      }
      for (const bg of [colors.crust, colors.surface0, colors.surface1, colors.surface2]) {
        expect(contrastRatio(colors[role], bg), `${role} on ${bg}`).toBeGreaterThanOrEqual(contrastRatio(original.colors[role], bg));
      }
    }
    expect(original).toEqual(before);
  });
});
