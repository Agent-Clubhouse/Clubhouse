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
import { useEffect, useMemo, useRef, useState, type DependencyList, type RefObject } from 'react';
import type { Terminal, ITerminalOptions } from '@xterm/xterm';
import type { FitAddon } from '@xterm/addon-fit';
import { useThemeStore } from '../../stores/themeStore';
import { useZoneTheme } from '../../themes/use-zone-theme';
import { rendererLog } from '../../plugins/renderer-logger';
import { keepInverseTextColor, terminalContrastRatio } from './terminal-contrast';

/** Font of a new terminal; the experimental mono font is applied over it. */
export const DEFAULT_TERMINAL_FONT_FAMILY = '"SF Mono", "Cascadia Code", "Fira Code", Menlo, monospace';

/**
 * The background at zero alpha, so a gradient shows through. xterm 6 can't parse
 * 'transparent' (it paints black), and it uses these RGB channels for inverse
 * text and selection. `color` is a theme's hex color.
 */
function clearBackground(color: string): string {
  const full = color.length < 7 ? color.replace(/[\da-f]/gi, '$&$&') : color;
  return `${full.slice(0, 7)}00`;
}

interface XtermModules {
  Terminal: typeof Terminal;
  FitAddon: typeof FitAddon;
}

let cachedXterm: XtermModules | null = null;
let inFlightXterm: Promise<XtermModules> | null = null;

function resolveExport<T>(mod: Record<string, unknown>, key: string): T {
  const direct = mod[key];
  if (direct) return direct as T;
  const fallback = (mod.default as Record<string, unknown> | undefined)?.[key];
  if (fallback) return fallback as T;
  throw new Error(`Missing export ${key} from xterm module`);
}

function loadXterm(): Promise<XtermModules> {
  if (cachedXterm) return Promise.resolve(cachedXterm);
  if (!inFlightXterm) {
    const pending = Promise.all([
      import(/* webpackChunkName: "xterm" */ '@xterm/xterm'),
      import(/* webpackChunkName: "xterm" */ '@xterm/addon-fit'),
    ]).then(([xtermMod, fitMod]) => {
      const mods: XtermModules = {
        Terminal: resolveExport<typeof Terminal>(xtermMod as unknown as Record<string, unknown>, 'Terminal'),
        FitAddon: resolveExport<typeof FitAddon>(fitMod as unknown as Record<string, unknown>, 'FitAddon'),
      };
      cachedXterm = mods;
      return mods;
    }).finally(() => {
      if (inFlightXterm === pending) inFlightXterm = null;
    });
    inFlightXterm = pending;
  }
  return inFlightXterm;
}

/** Preload the renderer xterm chunk so subsequent terminal mounts attach synchronously. */
export async function preloadXterm(): Promise<void> {
  await loadXterm();
}

/** @internal — reset cached xterm modules between unit tests. */
export function _resetXtermLoaderForTesting(): void {
  cachedXterm = null;
  inFlightXterm = null;
}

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
  initialFontFamilyRef: RefObject<string>;
  theme: NonNullable<ITerminalOptions['theme']>;
  /** Raised on light themes so white text reads: see `terminalContrastRatio`. */
  minimumContrastRatio: number;
  /** Set only while the experimental mono font applies. */
  monoFont: string | undefined;
  /** Increments when an asynchronously loaded terminal finishes attaching. */
  hostVersion: number;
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
  const initialFontFamilyRef = useRef(DEFAULT_TERMINAL_FONT_FAMILY);
  const [hostVersion, setHostVersion] = useState(0);

  const zoneTheme = useZoneTheme(zoneThemeId);
  const globalTerminalColors = useThemeStore((s) => s.theme.terminal);
  const hasGradientBg = useThemeStore((s) => s.experimentalGradients && !!s.theme.gradients?.background);
  const terminalColors = zoneTheme?.terminal ?? globalTerminalColors;
  // A zone theme keeps its own background over a gradient.
  const theme = useMemo(
    () => hasGradientBg && !zoneThemeId ? { ...terminalColors, background: clearBackground(terminalColors.background) } : terminalColors,
    [terminalColors, hasGradientBg, zoneThemeId],
  );
  const globalThemeType = useThemeStore((s) => s.theme.type);
  const minimumContrastRatio = terminalContrastRatio(zoneTheme?.type ?? globalThemeType);
  const monoFont = useThemeStore(
    (s) => s.experimentalGradients ? (s.theme.fonts?.mono ?? s.theme.fontOverride) : undefined,
  );

  // Refs keep async first-mount attachment aligned with the latest render values.
  const themeRef = useRef(theme);
  themeRef.current = theme;
  const minimumContrastRatioRef = useRef(minimumContrastRatio);
  minimumContrastRatioRef.current = minimumContrastRatio;
  const terminalOptionsRef = useRef(terminalOptions);
  terminalOptionsRef.current = terminalOptions;
  const onAttachRef = useRef(onAttach);
  onAttachRef.current = onAttach;

  useEffect(() => {
    if (!containerRef.current || !xtermHostRef.current) return;

    let disposed = false;
    let term: Terminal | null = null;
    let detach: (() => void) | null = null;

    const mount = (mods: XtermModules, notifyAsync: boolean) => {
      if (disposed || !containerRef.current || !xtermHostRef.current) return;

      const created = new mods.Terminal({
        theme: themeRef.current,
        minimumContrastRatio: minimumContrastRatioRef.current,
        fontFamily: DEFAULT_TERMINAL_FONT_FAMILY,
        fontSize: 13,
        lineHeight: 1.3,
        cursorBlink: true,
        cursorStyle: 'bar',
        allowProposedApi: true,
        allowTransparency: true,
        ...terminalOptionsRef.current?.(),
      });

      const fitAddon = new mods.FitAddon();
      initialFontFamilyRef.current = created.options.fontFamily ?? DEFAULT_TERMINAL_FONT_FAMILY;
      try {
        created.loadAddon(fitAddon);
        created.open(xtermHostRef.current);
        keepInverseTextColor(created);
        terminalRef.current = created;
        fitAddonRef.current = fitAddon;
        detach = onAttachRef.current(created, fitAddon);
      } catch (err) {
        created.dispose();
        terminalRef.current = null;
        fitAddonRef.current = null;
        throw err;
      }
      term = created;
      if (notifyAsync) setHostVersion((v) => v + 1);
    };

    if (cachedXterm) {
      mount(cachedXterm, false);
    } else {
      void loadXterm()
        .then((mods) => mount(mods, true))
        .catch((err) => {
          if (disposed) return;
          rendererLog('ui:terminal:render', 'error', 'Failed to load xterm chunk', {
            meta: { error: err instanceof Error ? err.message : String(err) },
          });
        });
    }

    return () => {
      disposed = true;
      detach?.();
      term?.dispose();
      terminalRef.current = null;
      fitAddonRef.current = null;
    };
  }, identity);

  return { containerRef, xtermHostRef, terminalRef, fitAddonRef, initialFontFamilyRef, theme, minimumContrastRatio, monoFont, hostVersion };
}

export interface XtermAppearanceOptions {
  /** Runs after a theme or font was applied to the live terminal. */
  onApplied?: (term: Terminal) => void;
  /** A change applies the font again, for a terminal that was recreated. */
  reapplyFontKey?: unknown;
}

/** Applies theme and font changes to the live terminal without recreating it. */
export function useXtermAppearance(
  { terminalRef, initialFontFamilyRef, theme, minimumContrastRatio, monoFont, hostVersion }: XtermHost,
  { onApplied, reapplyFontKey }: XtermAppearanceOptions = {},
): void {
  const themedTerminalRef = useRef<Terminal | null>(null);

  useEffect(() => {
    const term = terminalRef.current;
    if (!term) return;
    term.options.theme = theme;
    term.options.minimumContrastRatio = minimumContrastRatio;
    onApplied?.(term);
  }, [theme, minimumContrastRatio, hostVersion]);

  useEffect(() => {
    const term = terminalRef.current;
    const wasThemed = themedTerminalRef.current === term;
    themedTerminalRef.current = monoFont ? term : null;
    if (!term || (!monoFont && !wasThemed)) return;
    term.options.fontFamily = monoFont || initialFontFamilyRef.current;
    onApplied?.(term);
  }, [monoFont, reapplyFontKey, hostVersion]);
}
