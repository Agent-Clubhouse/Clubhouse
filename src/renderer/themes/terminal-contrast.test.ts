/**
 * Terminal text and faint app text stay readable in every built-in palette
 * (#6835): the themes themselves and the palettes a theme pair authors for one
 * of its sides. Terminals and the app's base go transparent over a theme's
 * background gradient, so its stops are checked too.
 *
 * The floor marks what is clearly hard to read, not an accessibility level: a
 * color under it was moved, in OKLCH lightness only, and the rest were left as
 * each theme had them.
 */
import { describe, expect, it } from 'vitest';
import { contrastRatio, gradientBackdrops } from '../../shared/theme-colors';
import { THEME_PAIRS, themeSidePalette } from '../../shared/theme-pairs';
import type { ThemeDefinition } from '../../shared/types';
import { BUILTIN_THEMES } from './index';

const PALETTES: [string, ThemeDefinition][] = [
  ...Object.entries(BUILTIN_THEMES),
  ...THEME_PAIRS.flatMap((pair) => (['light', 'dark'] as const)
    .filter((side) => pair[side].palette || pair[side].colorOverrides)
    .map((side): [string, ThemeDefinition] => [`${pair.id} ${side} side`, themeSidePalette(pair[side], BUILTIN_THEMES[pair[side].id])])),
];

/** The repo's lowest floor for colored text, used for syntax comments (#2753). */
const TEXT_FLOOR = 2.3;
const COLORS = [
  'cursor', 'black', 'red', 'green', 'yellow', 'blue', 'magenta', 'cyan', 'white',
  'brightBlack', 'brightRed', 'brightGreen', 'brightYellow', 'brightBlue', 'brightMagenta', 'brightCyan', 'brightWhite',
] as const;

/**
 * The one deliberate exception. Programs paint blocks with plain black, so on a
 * dark theme it stays close to the background, and black text there is dim.
 */
const DIM_BY_DESIGN_ON_DARK: readonly string[] = ['black'];

/**
 * Contrast of normal text on a black and on a white block, `[black, white]`, as
 * each palette had it before #6835. A new palette adds its own row.
 */
const BLOCKS_BEFORE: Record<string, readonly [number, number]> = {
  'catppuccin-mocha': [6.3, 1.22],
  'catppuccin-latte': [1.27, 3.69],
  'solarized-dark': [4.86, 2.18],
  'terminal': [12.68, 1.58],
  'nord': [7.44, 1.1],
  'dracula': [14.81, 1],
  'tokyo-night': [4.22, 1.3],
  'gruvbox-dark': [8.45, 1.25],
  'cyberpunk': [15.62, 1.73],
  'aurora': [12.86, 1.41],
  'canyon': [12.98, 1.43],
  'nightbloom': [13.53, 1.33],
  'orchid-dusk': [13.19, 1.28],
  'mulberry': [12.21, 1.31],
  'moonrise': [12.47, 1.31],
  'seaglass': [1.29, 10.24],
  'daybreak': [1.26, 9.55],
  'peony': [1.26, 10.67],
  'sweet-pea': [1.24, 9.93],
  'mist': [1.36, 10.02],
  'bluebell': [1.27, 10.25],
  'maple': [1, 11.7],
  'harvest': [1, 11.23],
  'pumpkin-spice': [1, 11],
  'amber-forest': [1, 10.69],
  'twilight-ember': [10.14, 1.71],
  'frost': [1, 12.01],
  'evergreen': [1, 11.07],
  'northern-lights': [11.54, 1.55],
  'snowfall': [1, 12.48],
  'polar-night': [8.98, 1.85],
  'cherry-blossom': [1, 11.85],
  'spring-meadow': [1, 11.27],
  'wisteria': [1, 12.04],
  'daffodil': [1, 11.21],
  'moonlit-garden': [10.16, 1.54],
  'sunset-beach': [1, 11.62],
  'ocean-breeze': [1, 12.01],
  'tropical': [1, 11.38],
  'golden-hour': [1, 11.4],
  'midnight-swim': [10.78, 1.68],
  'coral-reef': [1, 12.4],
  'tide-pool': [1, 11.84],
  'pacific': [1, 11.76],
  'deep-sea': [10.77, 1.76],
  'abyssal': [9.94, 2],
  'redmond': [12.08, 2.29],
  'mountain-view': [1, 11.63],
  'cupertino': [1, 16.72],
  'ai-lab': [1, 14.09],
  'seattle': [8.92, 1.65],
  'neon-cyberpunk': [13.4, 2.12],
  'synthwave': [11.3, 1.92],
  'neon-tokyo': [11.57, 2.23],
  'electric': [12.95, 2.05],
  'vaporwave': [1, 11.98],
  'gruvbox light side': [1.27, 1.78],
  'solarized light side': [1.98, 1.21],
  'dracula light side': [1, 2.85],
  'tokyo-night light side': [1, 1.7],
  'terminal light side': [1, 2.41],
  'spring-meadow dark side': [15.86, 1],
  'daffodil dark side': [16.81, 1],
  'mist dark side': [15.7, 1],
  'tropical dark side': [16.32, 1],
  'golden-hour dark side': [15.87, 1],
  'harvest dark side': [15.78, 1],
  'pumpkin-spice dark side': [15.58, 1],
  'amber-forest dark side': [16.17, 1],
  'sunset-beach dark side': [16.12, 1],
  'coral-reef dark side': [15.67, 1],
  'graphite light side': [1, 16.72],
  'seattle light side': [1, 2.14],
  'mountain-view dark side': [15.57, 1],
  'ai-lab dark side': [15.63, 1],
  'retrowave light side': [1, 11.98],
};

describe.each(PALETTES)('%s contrast', (name, theme) => {
  const { terminal, colors, type } = theme;
  const stops = gradientBackdrops(theme.gradients?.background, colors.base);
  const backgrounds = [terminal.background, ...stops];
  const lowest = (color: string, bgs: readonly string[]) => Math.min(...bgs.map((bg) => contrastRatio(color, bg)));

  it('reads terminal text colors on the terminal background', () => {
    expect(lowest(terminal.foreground, backgrounds), 'foreground').toBeGreaterThanOrEqual(4.5);
    for (const key of COLORS) {
      if (type === 'dark' && DIM_BY_DESIGN_ON_DARK.includes(key)) continue;
      expect(lowest(terminal[key], backgrounds), `${key} ${terminal[key]}`).toBeGreaterThanOrEqual(TEXT_FLOOR);
    }
  });

  it('keeps normal text readable on black and white blocks', () => {
    const [black, white] = BLOCKS_BEFORE[name];
    expect(contrastRatio(terminal.foreground, terminal.black), 'on black').toBeGreaterThanOrEqual(black);
    // A light theme's white had to move off the background to read as text, which
    // costs its blocks some contrast: they keep 3:1, or an even split of the
    // theme's own text contrast where that is too low for both.
    const floor = type === 'light'
      ? Math.min(white, 3, Math.sqrt(lowest(terminal.foreground, backgrounds)) - 0.1)
      : white;
    expect(contrastRatio(terminal.foreground, terminal.white), 'on white').toBeGreaterThanOrEqual(floor);
  });

  it('reads faint app text', () => {
    const bgs = [colors.base, colors.mantle, ...stops];
    expect(lowest(colors.subtext0, bgs), 'subtext0').toBeGreaterThanOrEqual(3);
    expect(lowest(colors.overlay1, bgs), 'overlay1').toBeGreaterThanOrEqual(2.5);
  });
});
