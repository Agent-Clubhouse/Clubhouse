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

/** Hot pink and cyan on pale violet. Both Cyberpunk pairs use this one side. */
const cyberpunk = lightSide('tropical', 'Cyberpunk Light', {
  base: '#f8f5ff',
  mantle: '#efeafc',
  crust: '#f3effe',
  surfaces: ['#ebe5fa', '#e3dcf5', '#dad1f0'],
  text: '#231d3d',
  muted: '#565070',
  accent: '#ad1464',
  emphasis: '#8c1c78',
  accent2: '#0b6670',
  red: '#a8183c',
  green: '#106a00',
  yellow: '#6b5a00',
  blue: '#0a5f86',
  magenta: '#8a2a9e',
  cyan: '#0b6670',
  fonts: { mono: "'Fira Code', 'Cascadia Code', 'JetBrains Mono', monospace" },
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
  // Bright blue and green in daylight.
  electric: lightSide('mountain-view', 'Electric Light', {
    base: '#f2fbff',
    mantle: '#e6f4fc',
    crust: '#ecf8fe',
    surfaces: ['#e1f1fa', '#d7ebf7', '#cbe4f3'],
    text: '#102538',
    muted: '#43596d',
    accent: '#005f94',
    emphasis: '#004f86',
    accent2: '#006b2e',
    red: '#ad1838',
    green: '#006b2e',
    yellow: '#655800',
    blue: '#005f94',
    magenta: '#6c32ad',
    cyan: '#00655c',
    gradients: {
      background: 'linear-gradient(135deg, #f2fbff, #eaf6ff 50%, #effcf6)',
      accent: 'linear-gradient(135deg, #005f94, #00752f)',
    },
  }),
  // Red and mint on warm paper-white.
  'neon-tokyo': lightSide('coral-reef', 'Neon Tokyo Light', {
    base: '#fdf7f8',
    mantle: '#f7ecef',
    crust: '#faf2f4',
    surfaces: ['#f4e7eb', '#eedfe4', '#e8d5dc'],
    text: '#2d2028',
    muted: '#66525c',
    accent: '#a92324',
    emphasis: '#911b2c',
    accent2: '#096749',
    red: '#a92324',
    green: '#096749',
    yellow: '#6f5504',
    blue: '#135e86',
    magenta: '#80308f',
    cyan: '#096462',
    gradients: { accent: 'linear-gradient(135deg, #a92324, #80308f)' },
  }),
  cyberpunk,
  'neon-cyberpunk': cyberpunk,
};
