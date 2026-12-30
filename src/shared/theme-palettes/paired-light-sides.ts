import { completeTheme, mixColors } from '../theme-colors';
import type { BuiltinThemeId, ThemeGradients } from '../types';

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
  gradients?: ThemeGradients;
}

/** A light side. `id` is the existing compatibility ID that older clients render. */
function lightSide(id: BuiltinThemeId, name: string, palette: LightPalette) {
  const { base, mantle, crust, surfaces, text, muted, accent, accent2, emphasis, red, green, yellow, blue, magenta, cyan, gradients } = palette;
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
};
