import type { Terminal } from '@xterm/xterm';
import type { ThemeDefinition } from '../../../shared/types';

/**
 * xterm's `minimumContrastRatio` for a terminal drawn with a theme of this type.
 *
 * Programs use white both as text and as the text on their colored blocks, so no
 * single palette value reads in both places on a light theme (#6843). xterm
 * instead adjusts each cell against its own background and keeps whichever
 * color has more contrast (inverted cells need `keepInverseTextColor`). At 3, white stays over 2.3:1 on the gradient stops too,
 * which are a little darker than the terminal background it measures against.
 * Dark themes are drawn as their palettes say.
 */
export function terminalContrastRatio(type: ThemeDefinition['type'] | undefined): number {
  return type === 'light' ? 3 : 1;
}

interface Color {
  css: string;
  rgba: number;
}

type ApplyMinimumContrast = (
  element: HTMLElement,
  bg: Color,
  fg: Color,
  cell: { isInverse(): number; isBgDefault(): boolean },
  ...overrides: (Color | undefined)[]
) => boolean;

/** The private parts of xterm 6.0.0's DOM renderer used below. */
interface XtermInternals {
  _core?: { _renderService?: { _renderer?: { value?: { _rowFactory?: {
    _applyMinimumContrast?: ApplyMinimumContrast;
    _themeService?: { colors?: { background?: Color } };
  } } } } };
}

/**
 * Works around xterm 6.0.0 adjusting the wrong color in reverse video. An
 * inverted cell with a default color is drawn in the theme's background color,
 * but the DOM renderer measures and adjusts the theme's foreground there. On the
 * usual inverted block that is the foreground on itself, which it then washes
 * out to just 3:1. This passes the contrast step the color really drawn.
 *
 * No option covers this, so it wraps a private method of an opened terminal.
 * `terminal-contrast.test.ts` fails if an xterm upgrade moves it.
 */
export function keepInverseTextColor(terminal: Terminal): void {
  const rows = (terminal as unknown as XtermInternals)._core?._renderService?._renderer?.value?._rowFactory;
  const apply = rows?._applyMinimumContrast;
  const theme = rows?._themeService;
  // Leave a renderer whose internals moved as it is, rather than throw while it draws.
  if (typeof apply !== 'function' || !theme?.colors?.background) return;
  rows._applyMinimumContrast = (element, bg, fg, cell, ...overrides) => {
    let drawn = fg;
    // After the swap, a default background is what gives the text its default color.
    if (cell.isInverse() && cell.isBgDefault()) {
      // Opaque: over a gradient the theme's background has no alpha.
      const rgba = (theme.colors!.background!.rgba | 0xff) >>> 0;
      drawn = { rgba, css: `#${(rgba >>> 8).toString(16).padStart(6, '0')}` };
    }
    return apply.call(rows, element, bg, drawn, cell, ...overrides);
  };
}
