/**
 * The xterm host lifecycle shared by the terminal views (#5459): the theme and
 * font the terminal is drawn with, its creation and disposal, and live updates
 * to both.  What the terminal is used for (PTY I/O, replay, clipboard, file
 * drop, diagnostics) is not here: see `usePtyTerminal`.
 *
 * These are two hooks because effects run in declaration order: a view calls
 * `useXtermHost` before the effects that need the terminal, and
 * `useXtermAppearance` after them.
 */
import { useEffect, useMemo, useRef, type DependencyList, type RefObject } from 'react';
import { Terminal, type ITerminalOptions } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import { useThemeStore } from '../../stores/themeStore';
import { getTheme } from '../../themes';

/** Font of a new terminal; the experimental mono font is applied over it. */
export const DEFAULT_TERMINAL_FONT_FAMILY = '"SF Mono", "Cascadia Code", "Fira Code", Menlo, monospace';

export interface XtermHostOptions {
  /** Zone theme ID: use this theme's terminal colors instead of the global ones. */
  zoneThemeId?: string;
  /** Options added to the shared ones, read when a terminal is created. */
  terminalOptions?: () => ITerminalOptions;
  /**
   * Wires up a newly opened terminal and returns its teardown, which runs
   * before the terminal is disposed.
   */
  onAttach: (term: Terminal, fitAddon: FitAddon) => () => void;
}

export interface XtermHost {
  /** The view's padded container. */
  containerRef: RefObject<HTMLDivElement | null>;
  /**
   * Unpadded child of the container that xterm mounts into.  FitAddon measures
   * the xterm element's parent, so mounting into the padded container would
   * count the padding as terminal space and clip the last row.
   */
  xtermHostRef: RefObject<HTMLDivElement | null>;
  terminalRef: RefObject<Terminal | null>;
  fitAddonRef: RefObject<FitAddon | null>;
  theme: NonNullable<ITerminalOptions['theme']>;
  /** Set only while the experimental mono font applies. */
  monoFont: string | undefined;
}

/**
 * Creates one terminal per `identity`.  Only a change there replaces it, since a
 * new terminal flashes and loses its scrollback: theme, font, options and
 * `onAttach` are read from the render that creates it and are not dependencies.
 */
export function useXtermHost(
  { zoneThemeId, terminalOptions, onAttach }: XtermHostOptions,
  identity: DependencyList,
): XtermHost {
  const containerRef = useRef<HTMLDivElement>(null);
  const xtermHostRef = useRef<HTMLDivElement>(null);
  const terminalRef = useRef<Terminal | null>(null);
  const fitAddonRef = useRef<FitAddon | null>(null);

  const globalTerminalColors = useThemeStore((s) => s.theme.terminal);
  const hasGradientBg = useThemeStore((s) => s.experimentalGradients && !!s.theme.gradients?.background);
  const terminalColors = useMemo(() => {
    if (zoneThemeId) {
      const zoneTheme = getTheme(zoneThemeId);
      if (zoneTheme) return zoneTheme.terminal;
    }
    return globalTerminalColors;
  }, [zoneThemeId, globalTerminalColors]);
  // A zone theme keeps its own background over a gradient.
  const theme = useMemo(
    () => hasGradientBg && !zoneThemeId ? { ...terminalColors, background: 'transparent' } : terminalColors,
    [terminalColors, hasGradientBg, zoneThemeId],
  );
  const monoFont = useThemeStore(
    (s) => s.experimentalGradients ? (s.theme.fonts?.mono ?? s.theme.fontOverride) : undefined,
  );

  useEffect(() => {
    if (!containerRef.current || !xtermHostRef.current) return;

    const term = new Terminal({
      theme,
      fontFamily: DEFAULT_TERMINAL_FONT_FAMILY,
      fontSize: 13,
      lineHeight: 1.3,
      cursorBlink: true,
      cursorStyle: 'bar',
      allowProposedApi: true,
      allowTransparency: true,
      ...terminalOptions?.(),
    });

    const fitAddon = new FitAddon();
    term.loadAddon(fitAddon);
    term.open(xtermHostRef.current);
    terminalRef.current = term;
    fitAddonRef.current = fitAddon;

    const detach = onAttach(term, fitAddon);

    return () => {
      detach();
      term.dispose();
      terminalRef.current = null;
      fitAddonRef.current = null;
    };
  }, identity);

  return { containerRef, xtermHostRef, terminalRef, fitAddonRef, theme, monoFont };
}

export interface XtermAppearanceOptions {
  /** Runs after a theme or font was applied to the live terminal. */
  onApplied?: (term: Terminal) => void;
  /** A change applies the font again, for a terminal that was recreated. */
  reapplyFontKey?: unknown;
}

/** Applies theme and font changes to the live terminal without recreating it. */
export function useXtermAppearance(
  { terminalRef, theme, monoFont }: XtermHost,
  { onApplied, reapplyFontKey }: XtermAppearanceOptions = {},
): void {
  useEffect(() => {
    const term = terminalRef.current;
    if (!term) return;
    term.options.theme = theme;
    onApplied?.(term);
  }, [theme]);

  useEffect(() => {
    const term = terminalRef.current;
    if (!term || !monoFont) return;
    term.options.fontFamily = monoFont;
    onApplied?.(term);
  }, [monoFont, reapplyFontKey]);
}
