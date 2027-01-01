import { createElement } from 'react';
import { render, act } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { ITerminalOptions } from '@xterm/xterm';
import {
  useXtermHost,
  useXtermAppearance,
  DEFAULT_TERMINAL_FONT_FAMILY,
  preloadXterm,
  _resetXtermLoaderForTesting,
  type XtermHost,
} from './useXtermHost';
import { useThemeStore } from '../../stores/themeStore';
import { getTheme } from '../../themes';
import { PAIRED_DARK_PALETTES } from '../../../shared/theme-palettes/paired-dark-palettes';
import { contrastRatio } from '../../../shared/theme-colors';

interface FakeTerminal {
  initialOptions: ITerminalOptions;
  options: ITerminalOptions;
  openedOn: HTMLElement | null;
  disposed: boolean;
}

const state = vi.hoisted(() => ({ terminals: [] as unknown[], log: [] as string[] }));

vi.mock('@xterm/xterm', () => {
  class Terminal {
    initialOptions: ITerminalOptions;
    options: ITerminalOptions;
    openedOn: HTMLElement | null = null;
    disposed = false;
    constructor(options: ITerminalOptions) {
      this.initialOptions = options;
      this.options = { ...options };
      state.terminals.push(this);
    }
    loadAddon() { state.log.push('loadAddon'); }
    open(el: HTMLElement) { this.openedOn = el; state.log.push('open'); }
    dispose() { this.disposed = true; state.log.push('dispose'); }
  }
  return { Terminal };
});

const keepInverseTextColor = vi.hoisted(() => vi.fn());
vi.mock('./terminal-contrast', async (importOriginal) => ({
  ...await importOriginal<typeof import('./terminal-contrast')>(),
  keepInverseTextColor,
}));

vi.mock('@xterm/addon-fit', () => ({ FitAddon: class {} }));

const terminals = () => state.terminals as FakeTerminal[];
const COLORS = { background: '#000', foreground: '#fff' };
const GRADIENT = { background: 'linear-gradient(#000, #111)' };

function setTheme(extra: Record<string, unknown> = {}, experimentalGradients = false) {
  useThemeStore.setState({
    theme: { terminal: COLORS, ...extra } as unknown as ReturnType<typeof useThemeStore.getState>['theme'],
    experimentalGradients,
  });
}

interface ViewProps {
  id?: string;
  zoneThemeId?: string;
  terminalOptions?: () => ITerminalOptions;
  onApplied?: () => void;
  reapplyFontKey?: unknown;
  /** A new value on each rerender, like a view's `io` prop. */
  io?: object;
}

let host: XtermHost;

function View({ id = 'a', zoneThemeId, terminalOptions, onApplied, reapplyFontKey, io }: ViewProps) {
  host = useXtermHost({
    zoneThemeId,
    terminalOptions,
    onAttach: () => {
      state.log.push(`attach ${id}${io ? ' with io' : ''}`);
      return () => { state.log.push(`detach ${id}`); };
    },
  }, [id]);
  useXtermAppearance(host, { onApplied, reapplyFontKey });
  return createElement(
    'div',
    { ref: host.containerRef, 'data-testid': 'container' },
    createElement('div', { ref: host.xtermHostRef, 'data-testid': 'xterm-host' }),
  );
}

describe('useXtermHost', () => {
  beforeEach(async () => {
    state.terminals.length = 0;
    state.log.length = 0;
    setTheme();
    await preloadXterm();
  });

  it('creates a terminal with the shared options and opens it on the unpadded host', () => {
    const { getByTestId } = render(createElement(View));
    expect(terminals()).toHaveLength(1);
    const term = terminals()[0];
    expect(term.initialOptions).toEqual({
      theme: COLORS,
      minimumContrastRatio: 1,
      fontFamily: DEFAULT_TERMINAL_FONT_FAMILY,
      fontSize: 13,
      lineHeight: 1.3,
      cursorBlink: true,
      cursorStyle: 'bar',
      allowProposedApi: true,
      allowTransparency: true,
    });
    expect(term.openedOn).toBe(getByTestId('xterm-host'));
    expect(host.terminalRef.current).toBe(term);
    expect(host.fitAddonRef.current).not.toBeNull();
    expect(state.log).toEqual(['loadAddon', 'open', 'attach a']);
  });

  it('switches Canvas palettes that share a fallback without reopening the terminal', () => {
    const previous = useThemeStore.getState().paired;
    useThemeStore.setState({ paired: { appearance: 'dark', side: 'dark' } });
    const view = render(createElement(View, { zoneThemeId: 'golden-hour' }));
    try {
      const term = terminals()[0];
      expect(term.initialOptions.theme).toBe(PAIRED_DARK_PALETTES['golden-hour'].terminal);
      view.rerender(createElement(View, { zoneThemeId: 'daffodil' }));
      expect(term.options.theme).toBe(PAIRED_DARK_PALETTES.daffodil.terminal);
      view.rerender(createElement(View, { zoneThemeId: 'seattle' }));
      expect(term.options.theme).toBe(getTheme('seattle')!.terminal);
      view.rerender(createElement(View, { zoneThemeId: 'golden-hour' }));
      expect(term.options.theme?.green).toBe(PAIRED_DARK_PALETTES['golden-hour'].terminal.green);
      act(() => useThemeStore.setState({ paired: undefined }));
      expect(term.options.theme).toBe(getTheme('golden-hour')!.terminal);
      expect(terminals()).toEqual([term]);
      expect(term.disposed).toBe(false);
    } finally {
      view.unmount();
      useThemeStore.setState({ paired: previous });
    }
  });

  it('adds the view\'s own options', () => {
    const terminalOptions = (): ITerminalOptions => ({
      scrollback: 10_000,
      windowsPty: { backend: 'conpty', buildNumber: 22631 },
    });
    render(createElement(View, { terminalOptions }));
    expect(terminals()[0].initialOptions).toMatchObject({
      scrollback: 10_000,
      windowsPty: { backend: 'conpty', buildNumber: 22631 },
    });
  });

  it('keeps the same terminal across theme, font, io and option changes', () => {
    const { rerender } = render(createElement(View));
    const term = terminals()[0];

    act(() => { setTheme({ terminal: { background: '#222', foreground: '#eee' } }); });
    act(() => { setTheme({ fonts: { mono: 'Test Mono' }, gradients: GRADIENT }, true); });
    rerender(createElement(View, { io: {} }));
    rerender(createElement(View, {
      io: {},
      zoneThemeId: 'catppuccin-latte',
      terminalOptions: () => ({ scrollback: 1 }),
      reapplyFontKey: true,
    }));

    expect(terminals()).toEqual([term]);
    expect(term.disposed).toBe(false);
    expect(host.terminalRef.current).toBe(term);
    expect(state.log).toEqual(['loadAddon', 'open', 'attach a']);
  });

  it('replaces the terminal when its identity changes, detaching before disposal', () => {
    const { rerender } = render(createElement(View, { id: 'a' }));
    rerender(createElement(View, { id: 'b' }));
    expect(terminals()).toHaveLength(2);
    expect(terminals()[0].disposed).toBe(true);
    expect(host.terminalRef.current).toBe(terminals()[1]);
    expect(state.log).toEqual([
      'loadAddon', 'open', 'attach a',
      'detach a', 'dispose',
      'loadAddon', 'open', 'attach b',
    ]);
  });

  it('detaches, disposes and clears the refs on unmount', () => {
    const { unmount } = render(createElement(View));
    const { terminalRef, fitAddonRef } = host;
    unmount();
    expect(state.log.slice(-2)).toEqual(['detach a', 'dispose']);
    expect(terminalRef.current).toBeNull();
    expect(fitAddonRef.current).toBeNull();
  });

  it('uses a transparent background over a gradient, and updates the live terminal', () => {
    render(createElement(View));
    act(() => { setTheme({ gradients: GRADIENT }, true); });
    expect(terminals()[0].options.theme).toEqual({ ...COLORS, background: '#00000000' });
  });

  it.each(['bluebell', 'aurora'])('clears %s\'s background but keeps its color for inverse text, on the same terminal', async (id) => {
    // xterm's own parser and `opaque`, which it inks inverse default text with. What it can't parse it paints black.
    type Parsed = { css: string; rgba: number };
    const xterm = await vi.importActual<{ css: { toColor(color: string): Parsed }; color: { opaque(color: Parsed): Parsed } }>('@xterm/xterm/src/common/Color');
    const colors = getTheme(id)!.terminal;
    const gradients = (on: boolean) => act(() => {
      useThemeStore.setState({
        theme: { terminal: colors, gradients: GRADIENT } as unknown as ReturnType<typeof useThemeStore.getState>['theme'],
        experimentalGradients: on,
      });
    });
    gradients(false);
    const { rerender } = render(createElement(View));
    const background = () => terminals()[0].options.theme!.background!;
    const expectSolid = () => expect(background()).toBe(colors.background);
    const expectClear = () => {
      const parsed = xterm.css.toColor(background());
      expect(parsed.rgba & 0xff).toBe(0);
      const ink = xterm.color.opaque(parsed).css;
      expect(ink).toBe(colors.background);
      // Inverse text is this ink on the foreground color.
      expect(contrastRatio(ink, colors.foreground)).toBeGreaterThanOrEqual(4.5);
      expect(terminals()[0].options.theme).toEqual({ ...colors, background: `${colors.background}00` });
    };
    expectSolid();
    gradients(true);
    expectClear();

    // A zone theme stays solid over the gradient, and leaving the zone clears it again.
    rerender(createElement(View, { zoneThemeId: id }));
    expectSolid();
    rerender(createElement(View));
    expectClear();

    gradients(false);
    expectSolid();
    expect(terminals()).toHaveLength(1);
    expect(terminals()[0].disposed).toBe(false);
  });

  it.each([['#000', '#00000000'], ['#abcd', '#aabbcc00'], ['#28284866', '#28284800']])('clears a %s background as %s', (background, cleared) => {
    useThemeStore.setState({
      theme: { terminal: { ...COLORS, background }, gradients: GRADIENT } as unknown as ReturnType<typeof useThemeStore.getState>['theme'],
      experimentalGradients: true,
    });
    render(createElement(View));
    expect(terminals()[0].options.theme?.background).toBe(cleared);
  });

  it('uses the zone theme\'s colors, keeping its background over a gradient', () => {
    setTheme({ gradients: GRADIENT }, true);
    render(createElement(View, { zoneThemeId: 'catppuccin-latte' }));
    expect(terminals()[0].options.theme).toEqual(getTheme('catppuccin-latte')?.terminal);
  });

  it('applies the experimental mono font over the default, only when it is on', () => {
    setTheme({ fonts: { mono: 'Test Mono' } }, false);
    render(createElement(View));
    expect(terminals()[0].options.fontFamily).toBe(DEFAULT_TERMINAL_FONT_FAMILY);

    act(() => { setTheme({ fonts: { mono: 'Test Mono' } }, true); });
    expect(terminals()[0].initialOptions.fontFamily).toBe(DEFAULT_TERMINAL_FONT_FAMILY);
    expect(terminals()[0].options.fontFamily).toBe('Test Mono');

    act(() => { setTheme({ fonts: { mono: 'Test Mono' } }, false); });
    expect(terminals()[0].options.fontFamily).toBe(DEFAULT_TERMINAL_FONT_FAMILY);
  });

  it('restores the caller font on the same terminal when the theme only sets a UI font or gradients turn off', () => {
    setTheme({ fonts: { mono: 'Theme Mono' } }, true);
    const { getByTestId } = render(createElement(View, { terminalOptions: () => ({ fontFamily: 'Caller Mono' }) }));
    const term = terminals()[0];
    expect(term.options.fontFamily).toBe('Theme Mono');

    act(() => { setTheme({ fonts: { ui: 'serif' } }, true); });
    expect(term.options.fontFamily).toBe('Caller Mono');

    act(() => { setTheme({ fontOverride: 'Legacy Mono' }, true); });
    expect(term.options.fontFamily).toBe('Legacy Mono');
    act(() => { setTheme({ fontOverride: 'Legacy Mono' }, false); });
    expect(term.options.fontFamily).toBe('Caller Mono');

    expect(terminals()).toEqual([term]);
    expect(host.terminalRef.current).toBe(term);
    expect(term.openedOn).toBe(getByTestId('xterm-host'));
    expect(state.log).toEqual(['loadAddon', 'open', 'attach a']);
  });

  it('reports each theme and font application, and reapplies the font on a new key', () => {
    const onApplied = vi.fn();
    const { rerender } = render(createElement(View, { onApplied, reapplyFontKey: 1 }));
    // Mount applies the theme; there is no experimental font.
    expect(onApplied).toHaveBeenCalledTimes(1);

    act(() => { setTheme({ fonts: { mono: 'Test Mono' } }, true); });
    expect(onApplied).toHaveBeenLastCalledWith(terminals()[0]);
    const applied = onApplied.mock.calls.length;
    terminals()[0].options.fontFamily = 'stale';

    rerender(createElement(View, { onApplied, reapplyFontKey: 2 }));
    expect(terminals()[0].options.fontFamily).toBe('Test Mono');
    expect(onApplied).toHaveBeenCalledTimes(applied + 1);
  });

  it('tracks the paired system side for a Polar Night zone on the same terminal', () => {
    const frost = getTheme('frost')!.terminal;
    const polarNight = getTheme('polar-night')!.terminal;
    const paired = { pairId: 'frost', appearance: 'system', side: 'light' } as const;
    const previousPaired = useThemeStore.getState().paired;
    setTheme({ gradients: GRADIENT }, true);
    useThemeStore.setState({ paired });

    try {
      const { getByTestId } = render(createElement(View, { zoneThemeId: 'polar-night' }));
      const term = terminals()[0];
      expect(term.initialOptions.theme).toEqual(frost);
      expect(term.options.theme).toEqual(frost);

      act(() => { useThemeStore.setState({ paired: { ...paired, side: 'dark' } }); });
      expect(term.options.theme).toEqual(polarNight);

      act(() => { useThemeStore.setState({ paired }); });
      expect(term.options.theme).toEqual(frost);

      act(() => { useThemeStore.setState({ paired: undefined }); });
      expect(term.options.theme).toEqual(polarNight);
      expect(terminals()).toEqual([term]);
      expect(host.terminalRef.current).toBe(term);
      expect(term.openedOn).toBe(getByTestId('xterm-host'));
      expect(term.openedOn?.isConnected).toBe(true);
      expect(state.log).toEqual(['loadAddon', 'open', 'attach a']);
    } finally {
      act(() => { useThemeStore.setState({ paired: previousPaired }); });
    }
  });

  it('Given a light theme, when the theme or zone changes, then the live terminal follows its type (#6843)', () => {
    setTheme({ type: 'light' });
    const { rerender } = render(createElement(View));
    const term = terminals()[0];
    expect(term.initialOptions.minimumContrastRatio).toBe(3);

    act(() => { setTheme({ type: 'dark' }); });
    expect(term.options.minimumContrastRatio).toBe(1);

    // A zone's own theme type wins over the app's, in both directions.
    rerender(createElement(View, { zoneThemeId: 'catppuccin-latte' }));
    expect(term.options.minimumContrastRatio).toBe(3);
    act(() => { setTheme({ type: 'light' }); });
    rerender(createElement(View, { zoneThemeId: 'dracula' }));
    expect(term.options.minimumContrastRatio).toBe(1);
    rerender(createElement(View));
    expect(term.options.minimumContrastRatio).toBe(3);

    expect(terminals()).toEqual([term]);
  });

  it('Given a new terminal, when it has opened, then reverse video is kept readable on it (#6843)', () => {
    keepInverseTextColor.mockReset();
    // The renderer it wraps exists only once the terminal is open.
    keepInverseTextColor.mockImplementation((term: FakeTerminal) => { expect(term.openedOn).not.toBeNull(); });
    render(createElement(View));
    expect(keepInverseTextColor).toHaveBeenCalledTimes(1);
    expect(keepInverseTextColor).toHaveBeenCalledWith(terminals()[0]);
  });

  describe('lazy xterm loading', () => {
    it('loads xterm asynchronously on first mount and applies theme + monoFont via hostVersion', async () => {
      _resetXtermLoaderForTesting();
      setTheme({ fonts: { mono: 'Lazy Mono' } }, true);
      const onApplied = vi.fn();

      const { getByTestId } = render(createElement(View, { onApplied }));
      expect(terminals()).toHaveLength(0);

      await act(async () => { await preloadXterm(); });

      expect(terminals()).toHaveLength(1);
      expect(terminals()[0].openedOn).toBe(getByTestId('xterm-host'));
      expect(terminals()[0].options.fontFamily).toBe('Lazy Mono');
      expect(host.hostVersion).toBe(1);
      expect(onApplied).toHaveBeenCalledWith(terminals()[0]);
      expect(state.log).toEqual(['loadAddon', 'open', 'attach a']);
    });

    it('skips creating a terminal if unmounted before the xterm chunk finishes loading', async () => {
      _resetXtermLoaderForTesting();

      const { unmount } = render(createElement(View));
      expect(terminals()).toHaveLength(0);
      unmount();

      await act(async () => { await preloadXterm(); });
      expect(terminals()).toHaveLength(0);
      expect(state.log).toEqual([]);
    });

    it('disposes the terminal and clears refs if onAttach throws during async mount', async () => {
      _resetXtermLoaderForTesting();
      function ThrowingView() {
        host = useXtermHost({
          onAttach: () => { throw new Error('attach boom'); },
        }, ['err']);
        return createElement(
          'div',
          { ref: host.containerRef },
          createElement('div', { ref: host.xtermHostRef }),
        );
      }

      render(createElement(ThrowingView));
      await act(async () => { await preloadXterm(); });

      expect(terminals()).toHaveLength(1);
      expect(terminals()[0].disposed).toBe(true);
      expect(host.terminalRef.current).toBeNull();
      expect(host.fitAddonRef.current).toBeNull();
    });
  });
});
