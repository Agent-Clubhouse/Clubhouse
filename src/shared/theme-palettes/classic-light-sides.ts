import { completeTheme, type ThemeSource } from '../theme-colors';
import type { BuiltinThemeId } from '../types';

function lightSide(id: BuiltinThemeId, source: Omit<ThemeSource, 'id' | 'type'>) {
  return { id, standIn: false, palette: completeTheme({ ...source, id, type: 'light' }) } as const;
}

/** Light palettes keyed by pair. Their IDs are the existing compatibility IDs. */
export const CLASSIC_LIGHT_SIDES = {
  /**
   * MIT/X11, as declared by the pinned upstream README.
   * https://github.com/morhetz/gruvbox/blob/ef8864bb42bf244f0295d1c5a403b27e3d139695/colors/gruvbox.vim
   * https://github.com/morhetz/gruvbox/blob/ef8864bb42bf244f0295d1c5a403b27e3d139695/README.md#license
   * Darkened for AA on Clubhouse backdrops (upstream → UI, syntax or ANSI):
   * #665c54 → #5a514a.
   * #076678 → #065a6a.
   * #b57614 → #724a0d, #8d5c10, #966211.
   * #79740e → #58540a, #6e690d, #75700e.
   * #427b58 → #315b41, #3d7151, #417957.
   * #af3a03 → #943103.
   * #7c6f64 → #5a5149, #786b60.
   * #928374 → #706559.
   * #98971a → #727113.
   * #d79921 → #8f6616.
   * #458588 → #3d7679.
   * #b16286 → #9e5777.
   * #689d6a → #4f7751.
   */
  gruvbox: lightSide('harvest', {
    name: 'Gruvbox Light',
    colors: {
      base: '#fbf1c7',
      mantle: '#f2e5bc',
      crust: '#f9f5d7',
      surface0: '#f2e5bc',
      surface1: '#ebdbb2',
      surface2: '#d5c4a1',
      text: '#3c3836',
      subtext0: '#5a514a',
      subtext1: '#504945',
      accent: '#065a6a',
      link: '#065a6a',
      warning: '#724a0d',
      error: '#9d0006',
      info: '#065a6a',
      success: '#58540a',
      accent2: '#315b41',
      emphasis: '#943103',
      overlay: '#5a5149',
      overlay0: '#5a5149',
      overlay1: '#5a514a',
    },
    hljs: {
      keyword: '#9d0006',
      string: '#6e690d',
      number: '#8f3f71',
      comment: '#706559',
      function: '#3d7151',
      type: '#8d5c10',
      variable: '#076678',
      regexp: '#af3a03',
      tag: '#9d0006',
      attribute: '#6e690d',
      symbol: '#8f3f71',
      meta: '#af3a03',
      addition: '#6e690d',
      deletion: '#9d0006',
      property: '#076678',
      punctuation: '#665c54',
    },
    terminal: {
      background: '#fbf1c7',
      foreground: '#3c3836',
      cursor: '#065a6a',
      cursorAccent: '#fbf1c7',
      selectionBackground: '#ebdbb2',
      selectionForeground: '#3c3836',
      black: '#282828',
      red: '#9d0006',
      green: '#75700e',
      yellow: '#966211',
      blue: '#076678',
      magenta: '#8f3f71',
      cyan: '#417957',
      white: '#665c54',
      brightBlack: '#504945',
      brightRed: '#cc241d',
      brightGreen: '#727113',
      brightYellow: '#8f6616',
      brightBlue: '#3d7679',
      brightMagenta: '#9e5777',
      brightCyan: '#4f7751',
      brightWhite: '#786b60',
    },
  }),
  /**
   * MIT. The pinned README defines the light palette and the ANSI color roles.
   * https://github.com/altercation/solarized/blob/62f656a02f93c5190a8753159e34b385588d5ff3/README.md#the-values
   * https://github.com/altercation/solarized/blob/62f656a02f93c5190a8753159e34b385588d5ff3/LICENSE
   * Clubhouse surfaces beyond Base2/Base3 use additional warm neutrals.
   * ANSI white codes use neutral inks for the light terminal.
   * Darkened for AA on Clubhouse backdrops (upstream → UI, syntax or ANSI):
   * #657b83 → #4f6067, #586b72, #5f747c.
   * #586e75 → #4e6168, #576c73.
   * #268bd2 → #1b6294, #1e6da5, #2076b3.
   * #b58900 → #765900, #836300, #8f6c00.
   * #dc322f → #b22826, #c52d2a, #d5302e.
   * #859900 → #576400, #606f00, #687800.
   * #2aa198 → #1b6862, #1e746e, #217e77.
   * #6c71c4 → #545899, #5d61a9, #656ab8.
   * #839496 → #556062, #667375.
   * #d33682 → #bb3073, #ca347c.
   * #93a1a1 → #616a6a, #697373.
   * #cb4b16 → #b54314, #c44815.
   */
  solarized: lightSide('pacific', {
    name: 'Solarized Light',
    colors: {
      base: '#fdf6e3',
      mantle: '#eee8d5',
      crust: '#fdf6e3',
      surface0: '#eee8d5',
      surface1: '#e6e0ce',
      surface2: '#ddd7c5',
      text: '#4f6067',
      subtext0: '#4e6168',
      subtext1: '#073642',
      accent: '#1b6294',
      link: '#1b6294',
      warning: '#765900',
      error: '#b22826',
      info: '#1b6294',
      success: '#576400',
      accent2: '#1b6862',
      emphasis: '#545899',
      overlay: '#556062',
      overlay0: '#556062',
      overlay1: '#4e6168',
    },
    hljs: {
      keyword: '#606f00',
      string: '#1e746e',
      number: '#bb3073',
      comment: '#616a6a',
      function: '#1e6da5',
      type: '#836300',
      variable: '#586b72',
      regexp: '#c52d2a',
      tag: '#1e6da5',
      attribute: '#836300',
      symbol: '#5d61a9',
      meta: '#b54314',
      addition: '#606f00',
      deletion: '#c52d2a',
      property: '#1e746e',
      punctuation: '#576c73',
    },
    terminal: {
      background: '#fdf6e3',
      foreground: '#4f6067',
      cursor: '#1b6294',
      cursorAccent: '#fdf6e3',
      selectionBackground: '#eee8d5',
      selectionForeground: '#4f6067',
      black: '#073642',
      red: '#d5302e',
      green: '#687800',
      yellow: '#8f6c00',
      blue: '#2076b3',
      magenta: '#ca347c',
      cyan: '#217e77',
      white: '#586e75',
      brightBlack: '#002b36',
      brightRed: '#c44815',
      brightGreen: '#586e75',
      brightYellow: '#5f747c',
      brightBlue: '#667375',
      brightMagenta: '#656ab8',
      brightCyan: '#697373',
      brightWhite: '#5f747c',
    },
  }),
  /**
   * MIT. The pinned Alucard palette supplies the foreground, background and hues.
   * https://github.com/dracula/dracula-theme/blob/f7dd2bb6a8a35637a398e8a8a3a0bab5174aa18d/README.md#alucard
   * https://github.com/dracula/dracula-theme/blob/f7dd2bb6a8a35637a398e8a8a3a0bab5174aa18d/LICENSE
   * Clubhouse uses warm neutral UI surfaces and the upstream lavender terminal selection.
   * Darkened for AA on Clubhouse backdrops (upstream → UI, syntax or ANSI):
   * #6c664b → #666047.
   * #644ac9 → #6349c7.
   * #036a96 → #036691.
   * #846e15 → #715e12, #796513.
   * #cb3a2a → #b03224, #bb3527.
   * #14710a → #146f0a.
   */
  dracula: lightSide('sweet-pea', {
    name: 'Alucard',
    colors: {
      base: '#fffbeb',
      mantle: '#f5f0dc',
      crust: '#fffbeb',
      surface0: '#ebe5cf',
      surface1: '#e8e1cb',
      surface2: '#dfdbc5',
      text: '#1f1f1f',
      subtext0: '#666047',
      subtext1: '#514c38',
      accent: '#6349c7',
      link: '#036691',
      warning: '#715e12',
      error: '#b03224',
      info: '#036691',
      success: '#146f0a',
      accent2: '#a3144d',
      emphasis: '#6349c7',
      overlay: '#666047',
      overlay0: '#666047',
      overlay1: '#666047',
    },
    hljs: {
      keyword: '#a3144d',
      string: '#796513',
      number: '#644ac9',
      comment: '#6c664b',
      function: '#14710a',
      type: '#036a96',
      variable: '#1f1f1f',
      regexp: '#bb3527',
      tag: '#a3144d',
      attribute: '#14710a',
      symbol: '#a3144d',
      meta: '#a34d14',
      addition: '#14710a',
      deletion: '#bb3527',
      property: '#036a96',
      punctuation: '#6c664b',
    },
    terminal: {
      background: '#fffbeb',
      foreground: '#1f1f1f',
      cursor: '#6349c7',
      cursorAccent: '#fffbeb',
      selectionBackground: '#cfcfde',
      selectionForeground: '#1f1f1f',
      black: '#1f1f1f',
      red: '#cb3a2a',
      green: '#14710a',
      yellow: '#846e15',
      blue: '#644ac9',
      magenta: '#a3144d',
      cyan: '#036a96',
      white: '#6c664b',
      brightBlack: '#514c38',
      brightRed: '#cb3a2a',
      brightGreen: '#14710a',
      brightYellow: '#a34d14',
      brightBlue: '#644ac9',
      brightMagenta: '#a3144d',
      brightCyan: '#036a96',
      brightWhite: '#6c664b',
    },
  }),
  /**
   * MIT. Uses the pinned Tokyo Night Light editor and ANSI palette from Enkia.
   * https://github.com/enkia/tokyo-night-vscode-theme/blob/7c0f11eaef322f293621ca7befe462214b7ea468/themes/tokyo-night-light-color-theme.json
   * https://github.com/enkia/tokyo-night-vscode-theme/blob/7c0f11eaef322f293621ca7befe462214b7ea468/LICENSE.txt
   * Uses upstream magenta and cyan for Clubhouse accents to distinguish it from Horizon.
   * Darkened for AA on Clubhouse backdrops (upstream → UI, syntax or ANSI):
   * #7b43ba → #713dab, #7942b6.
   * #2959aa → #2856a4.
   * #8f5e15 → #794f12, #825513, #8a5b14.
   * #3d59a1 → #3a559a.
   * #33635c → #326059.
   * #006c86 → #006077, #006780.
   * #707280 → #565762, #5c5e69, #626470.
   */
  tokyoNight: lightSide('bluebell', {
    name: 'Tokyo Night Day',
    colors: {
      base: '#e6e7ed',
      mantle: '#d6d8df',
      crust: '#e1e2e8',
      surface0: '#e1e2e8',
      surface1: '#d6d8df',
      surface2: '#cdced1',
      text: '#343b59',
      subtext0: '#4a5272',
      subtext1: '#363c4d',
      accent: '#713dab',
      link: '#2856a4',
      warning: '#794f12',
      error: '#942f2f',
      info: '#3a559a',
      success: '#326059',
      accent2: '#006077',
      emphasis: '#5a3e8e',
      overlay: '#565762',
      overlay0: '#565762',
      overlay1: '#4a5272',
    },
    hljs: {
      keyword: '#5a3e8e',
      string: '#33635c',
      number: '#8a5b14',
      comment: '#626470',
      function: '#2959aa',
      type: '#006c86',
      variable: '#343b58',
      regexp: '#8c4351',
      tag: '#942f2f',
      attribute: '#33635c',
      symbol: '#7b43ba',
      meta: '#3d59a1',
      addition: '#166775',
      deletion: '#914c54',
      property: '#006c86',
      punctuation: '#4a5272',
    },
    terminal: {
      background: '#d6d8df',
      foreground: '#343b58',
      cursor: '#5c5e69',
      cursorAccent: '#d6d8df',
      selectionBackground: '#acb0bf40',
      selectionForeground: '#343b58',
      black: '#343b58',
      red: '#8c4351',
      green: '#33635c',
      yellow: '#825513',
      blue: '#2959aa',
      magenta: '#7942b6',
      cyan: '#006780',
      white: '#5c5e69',
      brightBlack: '#343b58',
      brightRed: '#8c4351',
      brightGreen: '#33635c',
      brightYellow: '#825513',
      brightBlue: '#2959aa',
      brightMagenta: '#7942b6',
      brightCyan: '#006780',
      brightWhite: '#5c5e69',
    },
  }),
  /**
   * Project license. This is a Clubhouse palette based on the original Terminal theme.
   * Source: ./terminal.ts and the repository LICENSE.
   * Uses deep phosphor greens and a pale green backdrop, with red, blue and ochre for status.
   * Darkened for AA on Clubhouse backdrops (upstream → UI, syntax or ANSI):
   * #576555 → #556253.
   * #00ff00 → #006e00, #007c00, #008500.
   * #ffff00 → #616100, #767600.
   * #ff3333 → #b52424, #cb2929, #da2c2c.
   * #00aaff → #006395, #0079b5.
   * #00ffff → #006969, #008080.
   * #0e7218 → #0d6e17.
   * #4d6e4d → #476647.
   * #00ff66 → #007b31.
   * #00cc00 → #007c00.
   * #00ffaa → #007a51.
   * #00ffcc → #007961.
   * #00ff99 → #007a49.
   * #00dd00 → #007c00.
   * #00ff88 → #007a41.
   * #ff00ff → #cb00cb.
   * #ff6666 → #bf4c4c.
   * #33ff33 → #1a841a.
   * #ffff66 → #76762f.
   * #66ccff → #3c7997.
   * #ff66ff → #b147b1.
   * #66ffff → #327d7d.
   */
  terminal: lightSide('spring-meadow', {
    name: 'Terminal Light',
    fontOverride: "'SF Mono', 'Fira Code', 'Cascadia Code', Menlo, monospace",
    colors: {
      base: '#f5faf5',
      mantle: '#ecf2eb',
      crust: '#f8fcf8',
      surface0: '#e4eee3',
      surface1: '#dee8dd',
      surface2: '#d0dbce',
      text: '#1e2a1d',
      subtext0: '#556253',
      subtext1: '#30492e',
      accent: '#006e00',
      link: '#006e00',
      warning: '#616100',
      error: '#b52424',
      info: '#006395',
      success: '#006e00',
      accent2: '#006969',
      emphasis: '#0d6e17',
      overlay: '#476647',
      overlay0: '#476647',
      overlay1: '#3c543c',
    },
    hljs: {
      keyword: '#007b31',
      string: '#007c00',
      number: '#007a51',
      comment: '#576555',
      function: '#007b31',
      type: '#007961',
      variable: '#30492e',
      regexp: '#007a49',
      tag: '#007c00',
      attribute: '#007961',
      symbol: '#007c00',
      meta: '#007259',
      addition: '#007c00',
      deletion: '#cb2929',
      property: '#007a41',
      punctuation: '#576555',
    },
    terminal: {
      background: '#f5faf5',
      foreground: '#1e2a1d',
      cursor: '#006e00',
      cursorAccent: '#f5faf5',
      selectionBackground: '#dee8dd',
      selectionForeground: '#1e2a1d',
      black: '#1e2a1d',
      red: '#da2c2c',
      green: '#008500',
      yellow: '#767600',
      blue: '#0079b5',
      magenta: '#cb00cb',
      cyan: '#008080',
      white: '#576555',
      brightBlack: '#30492e',
      brightRed: '#bf4c4c',
      brightGreen: '#1a841a',
      brightYellow: '#76762f',
      brightBlue: '#3c7997',
      brightMagenta: '#b147b1',
      brightCyan: '#327d7d',
      brightWhite: '#4d6e4d',
    },
  }),
};
