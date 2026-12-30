/**
 * Every built-in palette keeps its terminal colors and faint secondary text
 * readable (#6835): the themes themselves and the palettes a theme pair
 * authors for one of its sides. Terminals and the app's base go transparent
 * over a theme's background gradient, so its stops are checked too.
 *
 * A color that missed a floor was moved in OKLCH lightness only.
 */
import { describe, expect, it } from 'vitest';
import { contrastRatio, gradientBackdrops } from '../../shared/theme-colors';
import { THEME_PAIRS, themeSidePalette } from '../../shared/theme-pairs';
import type { TerminalColors, ThemeDefinition } from '../../shared/types';
import { BUILTIN_THEMES } from './index';

const PALETTES: [string, ThemeDefinition][] = [
  ...Object.entries(BUILTIN_THEMES),
  ...THEME_PAIRS.flatMap((pair) => (['light', 'dark'] as const)
    .filter((side) => pair[side].palette || pair[side].colorOverrides)
    .map((side): [string, ThemeDefinition] => [`${pair.id} ${side} side`, themeSidePalette(pair[side], BUILTIN_THEMES[pair[side].id])])),
];

/** ANSI colors and the cursor: the normal-and-bright floor the theme packs already had (#2753). */
const COLOR_FLOOR = 3;
const COLORS = [
  'cursor', 'red', 'green', 'yellow', 'blue', 'magenta', 'cyan',
  'brightRed', 'brightGreen', 'brightYellow', 'brightBlue', 'brightMagenta', 'brightCyan',
] as const;

/**
 * The four neutrals. `brightBlack` is the gray that programs print secondary
 * text in, so it sits above the neutral nearest the background: `black` on a
 * dark theme, the two whites on a light one.
 */
const NEUTRAL_FLOORS: Record<'dark' | 'light', Partial<Record<keyof TerminalColors, number>>> = {
  dark: { black: 3, brightBlack: 4, white: 3, brightWhite: 3 },
  light: { black: 4.5, brightBlack: 4, white: 3.6, brightWhite: 3 },
};

/** Secondary and faint UI text, in the order it recedes. */
const FAINT_TEXT_FLOORS = { subtext0: 4.5, overlay1: 3.5, overlay0: 3 } as const;

describe.each(PALETTES)('%s contrast', (_name, theme) => {
  const stops = gradientBackdrops(theme.gradients?.background, theme.colors.base);
  const expectReadable = (color: string, floor: number, backgrounds: readonly string[], label: string) => {
    for (const bg of backgrounds) expect(contrastRatio(color, bg), `${label} ${color} on ${bg}`).toBeGreaterThanOrEqual(floor);
  };

  it('reads every terminal color on the terminal background', () => {
    const { terminal, type } = theme;
    const backgrounds = [terminal.background, ...stops];
    expectReadable(terminal.foreground, 4.5, backgrounds, 'foreground');
    for (const key of COLORS) expectReadable(terminal[key], COLOR_FLOOR, backgrounds, key);
    for (const [key, floor] of Object.entries(NEUTRAL_FLOORS[type])) {
      expectReadable(terminal[key as keyof TerminalColors], floor, backgrounds, key);
    }
    // The character under a block cursor.
    expectReadable(terminal.cursorAccent, COLOR_FLOOR, [terminal.cursor], 'cursorAccent');
  });

  it('reads faint secondary text', () => {
    const backgrounds = [theme.colors.base, theme.colors.mantle, ...stops];
    for (const [key, floor] of Object.entries(FAINT_TEXT_FLOORS)) {
      expectReadable(theme.colors[key as keyof typeof FAINT_TEXT_FLOORS], floor, backgrounds, key);
    }
  });
});
