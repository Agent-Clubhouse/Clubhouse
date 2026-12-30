import { completeTheme, mixColors } from '../theme-colors';
import type { BuiltinTheme, ThemeGradients } from '../types';

interface DarkPalette {
  base: string;
  surface: string;
  text: string;
  muted: string;
  overlay0?: string;
  overlay1?: string;
  accent: string;
  emphasis: string;
  /** ANSI black: dimmer than `muted`, but still text that reads on `base`. */
  black: string;
  red: string;
  green: string;
  yellow: string;
  blue: string;
  magenta: string;
  cyan: string;
  /** The second UI accent, where it isn't the terminal cyan. */
  accent2?: string;
  fonts?: BuiltinTheme['fonts'];
  gradients?: ThemeGradients;
}

function darkPalette(id: string, name: string, palette: DarkPalette): BuiltinTheme {
  const { base, surface, text, muted, accent, emphasis, black, red, green, yellow, blue, magenta, cyan, fonts, gradients } = palette;
  const crust = mixColors(base, '#000000', 0.38);
  const bright = (color: string) => mixColors(color, text, 0.25);
  return completeTheme({
    id,
    name,
    type: 'dark',
    fonts,
    gradients,
    colors: {
      base,
      mantle: mixColors(base, crust, 0.55),
      crust,
      surface0: surface,
      surface1: mixColors(surface, text, 0.045),
      surface2: mixColors(surface, text, 0.095),
      text,
      subtext0: muted,
      subtext1: mixColors(muted, text, 0.38),
      overlay0: palette.overlay0 ?? mixColors(surface, muted, 0.43),
      overlay1: palette.overlay1 ?? mixColors(surface, muted, 0.78),
      accent,
      accent2: palette.accent2 ?? cyan,
      link: bright(blue),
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
      cursorAccent: crust,
      selectionBackground: mixColors(surface, cyan, 0.22),
      selectionForeground: text,
      black,
      red,
      green,
      yellow,
      blue,
      magenta,
      cyan,
      white: text,
      brightBlack: muted,
      brightRed: bright(red),
      brightGreen: bright(green),
      brightYellow: bright(yellow),
      brightBlue: bright(blue),
      brightMagenta: bright(magenta),
      brightCyan: bright(cyan),
      brightWhite: mixColors(text, '#ffffff', 0.55),
    },
  });
}

export const PAIRED_DARK_PALETTES = {
  // Grass green and cornflower on cool, leafy surfaces.
  'spring-meadow': darkPalette('spring-meadow-dark', 'Spring Meadow', {
    base: '#142716', surface: '#213a26', text: '#e7f3df', muted: '#a9bda4',
    accent: '#9bdf88', emphasis: '#c1efa1',
    black: '#627164',
    red: '#ffa294', green: '#b4d988', yellow: '#f1cf86',
    blue: '#a0c7ff', magenta: '#dcb6e2', cyan: '#95d9ce',
  }),
  // Lemon petals against lightly warmed charcoal.
  daffodil: darkPalette('daffodil-dark', 'Daffodil', {
    base: '#242322', surface: '#3c3a38', text: '#fff7d3', muted: '#d1cabc',
    overlay0: '#c5bfb3', overlay1: '#cbc4b8',
    accent: '#f9ed76', emphasis: '#fff4a5',
    black: '#6e6e6c',
    red: '#ffab99', green: '#bbda90', yellow: '#f3cd73',
    blue: '#b6c7fc', magenta: '#e4bde6', cyan: '#a8d4bb',
  }),
  // The light side’s sage and lavender, carried through the background and accent.
  mist: darkPalette('mist-dark', 'Mist', {
    base: '#211e2d', surface: '#322d40', text: '#efebf7', muted: '#b5afc4',
    overlay0: '#777286',
    accent: '#a8d9c2', emphasis: '#c5e8d7',
    black: '#74737e',
    red: '#ffa6b6', green: '#a6d8b2', yellow: '#e9ce99',
    blue: '#a9c6e9', magenta: '#d3b4eb', cyan: '#c0b0f5',
    gradients: {
      background: 'linear-gradient(160deg, #162b27 0%, #202b2f 40%, #28233a 74%, #2e253b 100%)',
      accent: 'linear-gradient(120deg, #a8d9c2, #c0b0f5)',
    },
  }),
  // Hibiscus and turquoise on saturated blue-green foliage.
  tropical: darkPalette('tropical-dark', 'Tropical', {
    base: '#06232a', surface: '#113743', text: '#e0f5f3', muted: '#9fbdc2',
    accent: '#ff9fc8', emphasis: '#ffc5e1',
    black: '#5a6f74',
    red: '#ffa69c', green: '#8dde9c', yellow: '#ffcf80',
    blue: '#a4c5ff', magenta: '#f2a4ed', cyan: '#68e5e0',
    fonts: { ui: "'Trebuchet MS', 'Lucida Grande', 'Lucida Sans', sans-serif" },
  }),
  // A clear blue evening behind the last gold sunlight.
  'golden-hour': darkPalette('golden-hour-dark', 'Golden Hour', {
    base: '#172039', surface: '#283655', text: '#f2edf0', muted: '#b6bed3',
    accent: '#ffc058', emphasis: '#ffdb93',
    black: '#636c7f',
    red: '#ffa39b', green: '#aed897', yellow: '#f5ce80',
    blue: '#9fc6ff', magenta: '#e0b6f5', cyan: '#8fdfed',
  }),
  // Pale wheat and dusty blue on deep, low-saturation umber.
  harvest: darkPalette('harvest-dark', 'Harvest', {
    base: '#211a15', surface: '#372d23', text: '#f4e9da', muted: '#c1ae9a',
    accent: '#dfc49b', emphasis: '#f1dbb7',
    black: '#6c6763',
    red: '#eca696', green: '#b6ce92', yellow: '#e5ba78',
    blue: '#a3bdd2', magenta: '#d6aeca', cyan: '#a1c9bf',
    fonts: { ui: "'Palatino Linotype', Palatino, 'Book Antiqua', Georgia, serif" },
  }),
  // Bright pumpkin and cinnamon over deep burnt orange.
  'pumpkin-spice': darkPalette('pumpkin-spice-dark', 'Pumpkin Spice', {
    base: '#352113', surface: '#4c2b15', text: '#ffebe2', muted: '#dbc0ab',
    overlay0: '#cbaf9b', overlay1: '#d3b7a3',
    accent: '#ff975b', emphasis: '#ffbd90',
    black: '#7d6d63',
    red: '#ffa4a7', green: '#b5d097', yellow: '#f5c57c',
    blue: '#adbef4', magenta: '#edabcf', cyan: '#add8cf',
  }),
  // Resin amber with fern highlights on almost black pine.
  'amber-forest': darkPalette('amber-forest-dark', 'Amber Forest', {
    base: '#101e16', surface: '#1c3024', text: '#f2eed8', muted: '#adbca5',
    accent: '#e6a049', emphasis: '#ffc778',
    black: '#5f6a63',
    red: '#f4a18b', green: '#a5d380', yellow: '#efcc79',
    blue: '#a8c1e3', magenta: '#d9b5d3', cyan: '#add8a1',
  }),
  // Peach at the horizon and the purple-blue of the sea after sundown.
  'sunset-beach': darkPalette('sunset-beach-dark', 'Sunset Beach', {
    base: '#2a1639', surface: '#3b274c', text: '#faebf3', muted: '#c7afd0',
    overlay0: '#836d91',
    accent: '#ffb7a0', emphasis: '#ffd4be',
    black: '#7e6f8a',
    red: '#ffa1ad', green: '#a6d9ba', yellow: '#ffd094',
    blue: '#aec4ff', magenta: '#f6a8dc', cyan: '#a6d8f1',
    gradients: {
      background: 'linear-gradient(180deg, #391d41, #302043 40%, #202846)',
      accent: 'linear-gradient(135deg, #ffb7a0, #ec9bd3)',
    },
  }),
  // Coral against deep teal water.
  'coral-reef': darkPalette('coral-reef-dark', 'Coral Reef Dark', {
    base: '#031c22', surface: '#0e2e35', text: '#dbebef', muted: '#9bb5bc',
    overlay0: '#4e6b72',
    accent: '#fd9889', emphasis: '#ffc0b5',
    black: '#56696e',
    red: '#ff8fa0', green: '#6bcf9d', yellow: '#e0b866',
    blue: '#82bdf0', magenta: '#d8a9e0', cyan: '#64c7df',
  }),
  // The light side's blue and green on navy.
  'mountain-view': darkPalette('mountain-view-dark', 'Mountain View Dark', {
    base: '#101827', surface: '#1e293c', text: '#e1e8f4', muted: '#a3aec3',
    overlay0: '#5b667a',
    accent: '#8bb9fe', accent2: '#6bd27e', emphasis: '#bdd6ff',
    black: '#5f6671',
    red: '#fd9789', green: '#6ed180', yellow: '#e0ad62',
    blue: '#8bb9fe', magenta: '#cda9f7', cyan: '#70d0dd',
    gradients: { accent: 'linear-gradient(135deg, #8bb9fe, #a8c7fa)' },
  }),
  // Clay and blue on warm-neutral charcoal.
  'ai-lab': darkPalette('ai-lab-dark', 'AI Lab Dark', {
    base: '#181816', surface: '#292925', text: '#e8e8e6', muted: '#adada8',
    overlay0: '#666661',
    accent: '#fb9a7c', accent2: '#89bafd', emphasis: '#ffc2ad',
    black: '#666664',
    red: '#fd949e', green: '#95c792', yellow: '#e2ad5d',
    blue: '#89bafd', magenta: '#ceabdc', cyan: '#7fc9bd',
  }),
};
