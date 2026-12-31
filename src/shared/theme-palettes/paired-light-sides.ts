import { completeTheme, mixColors } from '../theme-colors';
import type { BuiltinTheme, BuiltinThemeId, ThemeGradients } from '../types';

interface LightPalette {
  base: string;
  mantle: string;
  crust: string;
  /** Resting, raised and selected fills, lightest first. */
  surfaces: readonly [string, string, string];
  text: string;
  muted: string;
  accent: string;
  emphasis: string;
  accent2: string;
  red: string;
  green: string;
  yellow: string;
  blue: string;
  magenta: string;
  cyan: string;
  fonts?: BuiltinTheme['fonts'];
  gradients?: ThemeGradients;
}

/** A light side. `id` is the existing compatibility ID that older clients render. */
function lightSide(id: BuiltinThemeId, name: string, palette: LightPalette) {
  const { base, mantle, crust, surfaces, text, muted, accent, accent2, emphasis, red, green, yellow, blue, magenta, cyan, fonts, gradients } = palette;
  const [surface0, surface1, surface2] = surfaces;
  // On a pale terminal the bright codes go deeper, not lighter.
  const bright = (color: string) => mixColors(color, text, 0.18);
  return {
    id,
    standIn: false,
    palette: completeTheme({
      id,
      name,
      type: 'light',
      fonts,
      gradients,
      colors: {
        base, mantle, crust, surface0, surface1, surface2, text,
        subtext0: muted,
        subtext1: mixColors(muted, text, 0.38),
        overlay: muted,
        overlay0: muted,
        overlay1: muted,
        accent,
        accent2,
        link: blue,
        emphasis,
        warning: yellow,
        error: red,
        info: blue,
        success: green,
      },
      hljs: {
        keyword: magenta,
        string: green,
        number: yellow,
        comment: muted,
        function: blue,
        variable: text,
        type: cyan,
        regexp: bright(magenta),
        tag: accent,
        attribute: cyan,
        symbol: emphasis,
        meta: muted,
        addition: green,
        deletion: red,
        property: bright(blue),
        punctuation: muted,
      },
      terminal: {
        background: base,
        foreground: text,
        cursor: accent,
        cursorAccent: base,
        selectionBackground: surface1,
        selectionForeground: text,
        black: text,
        red,
        green,
        yellow,
        blue,
        magenta,
        cyan,
        white: muted,
        brightBlack: mixColors(muted, text, 0.38),
        brightRed: bright(red),
        brightGreen: bright(green),
        brightYellow: bright(yellow),
        brightBlue: bright(blue),
        brightMagenta: bright(magenta),
        brightCyan: bright(cyan),
        brightWhite: muted,
      },
    }),
  } as const;
}

/**
 * The background of a neon side: two neons across the sidebar, pale chat and
 * code, and a second neon at the far end of the top bar and panel rail. The
 * fixed stops follow the default sidebar width.
 */
function neonBackground(edge: string, inner: string, base: string, end: string): string {
  return `linear-gradient(90deg, ${edge} 0, ${inner} 240px, ${base} 310px, ${base} 96%, ${end} 100%)`;
}

/*
 * A true neon is too light to read as words on a light theme, so the neon
 * sides use them for the sidebar, bars, selected items and borders. Each
 * accent is a bright shade of its hue that still reads on all of those. With
 * gradients off, the solid `mantle` colors the sidebar and bars.
 */

/** Hot magenta and cyan. Both Cyberpunk pairs use this one side. */
const cyberpunk = lightSide('tropical', 'Cyberpunk Light', {
  base: '#fbf6ff',
  mantle: '#f9ceff',
  crust: '#f6ecff',
  surfaces: ['#94f1ff', '#80e8fa', '#ffcdf3'],
  text: '#1f0b3d',
  muted: '#6b509a',
  accent: '#970058',
  emphasis: '#b20083',
  accent2: '#006874',
  red: '#ae001d',
  green: '#006508',
  yellow: '#735a00',
  blue: '#005fa4',
  magenta: '#9800cf',
  cyan: '#006874',
  fonts: { mono: "'Fira Code', 'Cascadia Code', 'JetBrains Mono', monospace" },
  gradients: {
    background: neonBackground('#ffc9f3', '#ddd3ff', '#fbf6ff', '#94f1ff'),
    accent: 'linear-gradient(135deg, #ff2090, #00d8ff)',
  },
});

/** Light palettes keyed by pair. */
export const PAIRED_LIGHT_SIDES = {
  // Amber and blue on pale slate.
  seattle: lightSide('golden-hour', 'Seattle Light', {
    base: '#f5f8fc',
    mantle: '#eaeff6',
    crust: '#f0f4f9',
    surfaces: ['#e6ecf4', '#dde5ef', '#d3ddea'],
    text: '#1c2735',
    muted: '#4d5a6b',
    accent: '#854f0b',
    emphasis: '#704305',
    accent2: '#0f5f81',
    red: '#a92228',
    green: '#0c6937',
    yellow: '#7d4a09',
    blue: '#0f5f81',
    magenta: '#74358c',
    cyan: '#0a6468',
    gradients: {
      background: 'linear-gradient(180deg, #f5f8fc, #edf1f8 60%, #f2f5fa)',
      accent: 'linear-gradient(135deg, #854f0b, #a35c08)',
    },
  }),
  // Electric blue on cyan, with neon green for what's selected.
  electric: lightSide('mountain-view', 'Electric Light', {
    base: '#f3fcff',
    mantle: '#acf0ff',
    crust: '#e9f9ff',
    surfaces: ['#a2fbc9', '#8ff3bb', '#83ebf7'],
    text: '#03203f',
    muted: '#346295',
    accent: '#0045cf',
    emphasis: '#0346ff',
    accent2: '#006c32',
    red: '#b5002d',
    green: '#006c32',
    yellow: '#775b00',
    blue: '#005eb1',
    magenta: '#8e12e1',
    cyan: '#006a6e',
    gradients: {
      background: neonBackground('#9deeff', '#b8e6ff', '#f3fcff', '#a2fbc9'),
      accent: 'linear-gradient(135deg, #00b0ff, #00e068)',
    },
  }),
  // Hot red-pink on rose, with neon mint for what's selected.
  'neon-tokyo': lightSide('coral-reef', 'Neon Tokyo Light', {
    base: '#fff7f9',
    mantle: '#ffced8',
    crust: '#fff0f4',
    surfaces: ['#a9f8da', '#96efcd', '#f6d3ff'],
    text: '#3a0a22',
    muted: '#874968',
    accent: '#9c0031',
    emphasis: '#ba0044',
    accent2: '#00623e',
    red: '#ac0600',
    green: '#00623e',
    yellow: '#7b5600',
    blue: '#0060a1',
    magenta: '#9a0fbd',
    cyan: '#00686b',
    gradients: {
      background: neonBackground('#ffc9d6', '#f1d0ff', '#fff7f9', '#a9f8da'),
      accent: 'linear-gradient(135deg, #e83838, #c060e0)',
    },
  }),
  cyberpunk,
  'neon-cyberpunk': cyberpunk,
};
