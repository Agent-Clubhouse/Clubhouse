import { BUILTIN_THEMES } from '../renderer/themes';
import { describe, expect, it } from 'vitest';
import { BUILTIN_THEME_IDS } from './types';
import { canvasPairSelection, getThemePair, resolveCanvasThemeId, THEME_MOOD_GROUPS, THEME_PAIRS, originalThemePair, resolveThemeSide, themeSidePalette } from './theme-pairs';

describe('experimental theme catalog', () => {
  it('covers every original exactly once with seven ordered moods and 22 explicit stand-ins', () => {
    expect(THEME_MOOD_GROUPS).toEqual(['Classics', 'Garden', 'Firelight', 'Sky', 'Water', 'Workspace', 'Neon']);
    expect(THEME_PAIRS).toHaveLength(39);
    const sides = THEME_PAIRS.flatMap((pair) => [pair.light, pair.dark]);
    expect(sides.filter((side) => side.standIn)).toHaveLength(22);
    expect(sides.filter((side) => !side.standIn).map((side) => side.id).sort()).toEqual([...BUILTIN_THEME_IDS].sort());
  });

  it('can overlay a side without changing its original registry palette or another side using it', () => {
    const seattle = BUILTIN_THEMES.seattle;
    const daffodil = resolveThemeSide('daffodil', 'dark')!;
    const goldenHour = resolveThemeSide('golden-hour', 'dark')!;
    expect(themeSidePalette(daffodil, seattle)).toBe(seattle);
    const overridden = themeSidePalette({ ...daffodil, colorOverrides: { accent: seattle.colors.text } }, seattle);
    expect(overridden.colors).not.toBe(seattle.colors);
    expect(overridden.colors).toEqual({ ...seattle.colors, accent: seattle.colors.text });
    expect(seattle.colors.accent).not.toBe(seattle.colors.text);
    expect(themeSidePalette(goldenHour, seattle)).toBe(seattle);
  });

  it('resolves prior pack IDs before matching and preserves distinct shared stand-ins', () => {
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
