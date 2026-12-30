import { BUILTIN_THEMES, getTheme } from '../renderer/themes';
import { PAIRED_DARK_PALETTES } from './theme-palettes/paired-dark-palettes';
import { contrastRatio, gradientBackdrops, mixColors, rgbDistance } from './theme-colors';
import { describe, expect, it } from 'vitest';
import { BUILTIN_THEME_IDS, type BuiltinThemeId } from './types';
import { canvasPairSelection, getThemePair, resolveCanvasThemeId, THEME_MOOD_GROUPS, THEME_PAIRS, originalThemePair, resolveThemeSide, themeSidePalette } from './theme-pairs';

describe('experimental theme catalog', () => {
  it('covers every original exactly once with seven ordered moods and 8 explicit stand-ins', () => {
    expect(THEME_MOOD_GROUPS).toEqual(['Classics', 'Garden', 'Firelight', 'Sky', 'Water', 'Workspace', 'Neon']);
    expect(THEME_PAIRS).toHaveLength(39);
    const sides = THEME_PAIRS.flatMap((pair) => [pair.light, pair.dark]);
    expect(sides.filter((side) => side.standIn)).toHaveLength(8);
    expect(sides.filter((side) => !side.standIn && !side.palette).map((side) => side.id).sort()).toEqual([...BUILTIN_THEME_IDS].sort());
  });

  it.each(BUILTIN_THEME_IDS)('keeps %s owned by its original side and resolves it by reference', (id) => {
    const owner = originalThemePair(id)!;
    const reference = resolveThemeSide(owner.pairId, owner.side)!;
    const original = BUILTIN_THEMES[id];
    const before = structuredClone(original);
    expect(reference.id).toBe(id);
    expect(themeSidePalette(reference, getTheme(id)!)).toBe(original);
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

describe('classic light palettes', () => {
  it.each([
    ['gruvbox', 'harvest', 'harvest', 'gruvbox-dark'],
    ['solarized', 'pacific', 'pacific', 'solarized-dark'],
    ['dracula', 'sweet-pea', 'orchid', 'dracula'],
    ['tokyo-night', 'bluebell', 'horizon', 'tokyo-night'],
    ['terminal', 'spring-meadow', 'spring-meadow', 'terminal'],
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
      expect(Object.keys(gradients ?? {})).toEqual(Object.keys(BUILTIN_THEMES[darkId].gradients ?? {}));

      const surfaces = ['base', 'mantle', 'crust', 'surface0', 'surface1', 'surface2'] as const;
      const textRoles = [
        'text', 'subtext0', 'subtext1', 'accent', 'accent2', 'link', 'emphasis',
        'info', 'success', 'warning', 'error', 'overlay', 'overlay0', 'overlay1',
      ] as const;
      for (const role of textRoles) {
        for (const surface of surfaces) {
          expect(contrastRatio(colors[role]!, colors[surface]), `UI color ${role} on ${surface}`).toBeGreaterThanOrEqual(4.5);
        }
      }
      for (const [role, foreground] of Object.entries(hljs)) {
        for (const backdrop of [colors.base, colors.crust, colors.surface0]) {
          expect(contrastRatio(foreground, backdrop), `Syntax color ${role} on ${backdrop}`).toBeGreaterThanOrEqual(4.5);
        }
      }

      const { background, cursor, cursorAccent, selectionBackground, selectionForeground, ...terminalText } = terminal;
      for (const [role, foreground] of Object.entries(terminalText)) {
        expect(contrastRatio(foreground, background), `Terminal color ${role}`).toBeGreaterThanOrEqual(4.5);
      }
      expect(contrastRatio(cursorAccent, cursor)).toBeGreaterThanOrEqual(4.5);
      const selection = selectionBackground.length === 9
        ? mixColors(background, selectionBackground, parseInt(selectionBackground.slice(7), 16) / 255)
        : selectionBackground;
      expect(contrastRatio(selectionForeground, selection)).toBeGreaterThanOrEqual(4.5);
    },
  );

  it('keeps the new light palettes distinct from the other authored light sides', () => {
    const authored = THEME_PAIRS.filter(({ light }) => !light.standIn);
    const roles = ['base', 'surface0', 'text', 'accent', 'accent2', 'success'] as const;
    for (const pair of authored.filter(({ light }) => light.palette)) {
      const { colors } = themeSidePalette(pair.light, BUILTIN_THEMES[pair.light.id]);
      for (const other of authored.filter(({ id }) => id !== pair.id)) {
        const { colors: compare } = themeSidePalette(other.light, BUILTIN_THEMES[other.light.id]);
        const meanDistance = roles.reduce((sum, role) => sum + rgbDistance(colors[role], compare[role]), 0) / roles.length;
        expect(meanDistance, `${pair.name} and ${other.name}`).toBeGreaterThanOrEqual(30);
      }
    }
  });
});
