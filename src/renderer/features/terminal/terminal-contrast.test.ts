/**
 * White terminal text on light themes (#6843), read back from what the real
 * xterm DOM renderer draws.
 *
 * - Given any built-in light palette, when a program writes plain or bright
 *   white text on the terminal background, then it is drawn at 2.3:1 or better
 *   on that background and on every stop of the theme's gradient.
 * - Given any built-in light palette, when a program writes white or bright
 *   white text on any of the 16 colored blocks, then it is drawn at 3:1 or
 *   better and never with less contrast than the palette's own white.
 * - Given any built-in light palette, when text is reverse video (SGR 7), with
 *   default colors or one of the 16 colors, then it is never drawn with less
 *   contrast than the palette's own inversion, and keeps the palette colors
 *   where those already reach 3:1.
 * - Given any built-in dark palette, when the same text is written, then every
 *   cell is drawn in the palette's own colors.
 */
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { Terminal, type ITheme } from '@xterm/xterm';
import { contrastRatio, gradientBackdrops } from '../../../shared/theme-colors';
import { THEME_PAIRS, themeSidePalette } from '../../../shared/theme-pairs';
import type { ThemeDefinition } from '../../../shared/types';
import { BUILTIN_THEMES } from '../../themes';
import { keepInverseTextColor, terminalContrastRatio } from './terminal-contrast';

const PALETTES: [string, ThemeDefinition][] = [
  ...Object.entries(BUILTIN_THEMES),
  ...THEME_PAIRS.flatMap((pair) => (['light', 'dark'] as const)
    .filter((side) => pair[side].palette || pair[side].colorOverrides)
    .map((side): [string, ThemeDefinition] => [`${pair.id} ${side} side`, themeSidePalette(pair[side], BUILTIN_THEMES[pair[side].id])])),
];
const LETTERS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefgh';
const ofType = (type: ThemeDefinition['type']) => PALETTES.filter(([, theme]) => theme.type === type);

/** The palette names of ANSI colors 0-15, in order. */
const ANSI = [
  'black', 'red', 'green', 'yellow', 'blue', 'magenta', 'cyan', 'white',
  'brightBlack', 'brightRed', 'brightGreen', 'brightYellow', 'brightBlue', 'brightMagenta', 'brightCyan', 'brightWhite',
] as const;

/** One letter per cell: white (37) and bright white (97), on the default background and on each block. */
const CELLS = [37, 97].flatMap((fg) => [undefined, ...ANSI.keys()].map((block) => ({
  ink: fg === 37 ? 'white' as const : 'brightWhite' as const,
  block: block === undefined ? undefined : ANSI[block],
  sgr: `\x1b[0;${fg}${block === undefined ? '' : `;48;5;${block}`}m`,
}))).map((cell, i) => ({ ...cell, letter: LETTERS[i] }));

interface Drawn {
  ink: typeof CELLS[number]['ink'];
  block: typeof CELLS[number]['block'];
  /** The color the renderer put on the cell instead of the palette's, if any. */
  adjusted: string | undefined;
}

function toHex(css: string): string {
  const rgb = /^rgb\((\d+), (\d+), (\d+)\)$/.exec(css);
  return rgb ? `#${rgb.slice(1).map((v) => Number(v).toString(16).padStart(2, '0')).join('')}` : css;
}

let terminal: Terminal | undefined;

/** Writes one letter per SGR sequence and returns the color the renderer put on each, if not the palette's. */
async function render(theme: ITheme, minimumContrastRatio: number, sgrs: string[]): Promise<(string | undefined)[]> {
  const host = document.body.appendChild(document.createElement('div'));
  terminal = new Terminal({ theme, minimumContrastRatio, allowTransparency: true, cols: sgrs.length + 1, rows: 2 });
  terminal.open(host);
  keepInverseTextColor(terminal);
  const letters = LETTERS.slice(0, sgrs.length);
  await new Promise<void>((resolve) => terminal!.write(sgrs.map((sgr, i) => sgr + letters[i]).join(''), resolve));
  const spans = () => [...host.querySelectorAll<HTMLSpanElement>('.xterm-rows > div:first-child > span')];
  await expect.poll(() => spans().map((s) => s.textContent).join('')).toContain(letters);
  return [...letters].map((letter) => {
    const { color } = spans().find((s) => s.textContent!.includes(letter))!.style;
    return color ? toHex(color) : undefined;
  });
}

async function draw(theme: ITheme, minimumContrastRatio: number): Promise<Drawn[]> {
  const adjusted = await render(theme, minimumContrastRatio, CELLS.map((c) => c.sgr));
  return CELLS.map(({ ink, block }, i) => ({ ink, block, adjusted: adjusted[i] }));
}

/**
 * Reverse video: both colors default, then each of the 16 as the text color and
 * as the background color. `text` on `on` is what the palette alone would draw.
 */
const INVERTED: { sgr: string; text: (c: ITheme) => string; on: (c: ITheme) => string; label: string }[] = [
  { label: 'default colors', sgr: '\x1b[0;7m', text: (c) => c.background!, on: (c) => c.foreground! },
  ...ANSI.map((name, i) => ({ label: `${name} text`, sgr: `\x1b[0;7;38;5;${i}m`, text: (c: ITheme) => c.background!, on: (c: ITheme) => c[name]! })),
  ...ANSI.map((name, i) => ({ label: `${name} background`, sgr: `\x1b[0;7;48;5;${i}m`, text: (c: ITheme) => c[name]!, on: (c: ITheme) => c.foreground! })),
];

beforeAll(() => {
  window.matchMedia ??= (() => ({ matches: false, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} })) as never;
});

afterEach(() => {
  terminal?.dispose();
  terminal = undefined;
  document.body.replaceChildren();
});

it('covers both kinds of palette', () => {
  expect(ofType('light').length).toBeGreaterThan(30);
  expect(ofType('dark').length).toBeGreaterThan(30);
});

describe.each(ofType('light'))('Given the light palette %s', (_name, theme) => {
  const { terminal: colors, type, gradients } = theme;
  const stops = gradientBackdrops(gradients?.background, theme.colors.base);

  it('when white text is written, then it reads on the background and on colored blocks', async () => {
    // Over a gradient the app clears the background's alpha and keeps its color.
    const drawn = await draw({ ...colors, background: stops.length ? `${colors.background}00` : colors.background }, terminalContrastRatio(type));
    for (const { ink, block, adjusted } of drawn) {
      const shown = adjusted ?? colors[ink];
      if (block === undefined) {
        for (const bg of [colors.background, ...stops]) {
          expect(contrastRatio(shown, bg), `${ink} ${shown} on ${bg}`).toBeGreaterThanOrEqual(2.3);
        }
      } else {
        const now = contrastRatio(shown, colors[block]);
        expect(now, `${ink} ${shown} on ${block}`).toBeGreaterThanOrEqual(Math.max(3, contrastRatio(colors[ink], colors[block])));
      }
    }
  });
});

describe.each(ofType('light'))('Given the light palette %s in reverse video', (_name, theme) => {
  const { terminal: colors, type, gradients } = theme;
  const stops = gradientBackdrops(gradients?.background, theme.colors.base);

  it('when text is inverted, then it loses no contrast', async () => {
    const adjusted = await render({ ...colors, background: stops.length ? `${colors.background}00` : colors.background }, terminalContrastRatio(type), INVERTED.map((c) => c.sgr));
    INVERTED.forEach(({ label, text, on }, i) => {
      const own = contrastRatio(text(colors), on(colors));
      if (own >= 3) expect(adjusted[i], label).toBeUndefined();
      else expect(contrastRatio(adjusted[i] ?? text(colors), on(colors)), label).toBeGreaterThanOrEqual(own);
    });
  });
});

describe('Given an xterm whose renderer internals have moved', () => {
  const background = { css: '#ffffff', rgba: 0xffffffff };
  const method = () => false;
  it.each([
    ['no contrast method', { _themeService: { colors: { background } } }],
    ['no theme service', { _applyMinimumContrast: method }],
    ['no theme colors', { _applyMinimumContrast: method, _themeService: {} }],
  ])('when there is %s, then the renderer is left as it was', (_case, rows) => {
    const before = { ...rows };
    keepInverseTextColor({ _core: { _renderService: { _renderer: { value: { _rowFactory: rows } } } } } as unknown as Terminal);
    expect(rows).toEqual(before);
  });
});

describe.each(ofType('dark'))('Given the dark palette %s', (_name, theme) => {
  it('when the same text is written, then every cell keeps the palette colors', async () => {
    const drawn = await draw(theme.terminal, terminalContrastRatio(theme.type));
    expect(drawn.filter((cell) => cell.adjusted)).toEqual([]);
  });
});
