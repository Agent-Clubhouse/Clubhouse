import { act, type RenderResult } from '@testing-library/react';
import type { ITerminalOptions } from '@xterm/xterm';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ThemeDefinition } from '../../../../shared/types';
import { useClipboardSettingsStore } from '../../../stores/clipboardSettingsStore';
import { useThemeStore } from '../../../stores/themeStore';
import { preloadXterm } from '../useXtermHost';

// The views load xterm lazily. Keep each test's instances here so the tests can
// see the next mount without putting the terminal or its options on globalThis.
type View = 'agent' | 'batching' | 'shell';
let current: { view: View; terminal: Terminal | null; addon: FitAddon | null };
export const term = () => current.terminal;
export const fitAddon = () => current.addon;
export const attachClipboard = vi.fn<typeof import('../clipboard').attachClipboardHandlers>();

class Terminal {
  loadAddon = vi.fn();
  open = vi.fn((container: HTMLElement) => {
    if (current.view === 'shell') return;
    const viewport = document.createElement('div');
    viewport.classList.add('xterm-viewport');
    Object.defineProperty(viewport, 'scrollHeight', { value: 200, configurable: true, writable: true });
    Object.defineProperty(viewport, 'clientHeight', { value: 200, configurable: true, writable: true });
    viewport.scrollTop = 0;
    container.appendChild(viewport);
    if (current.view === 'agent') {
      const textarea = document.createElement('textarea');
      textarea.classList.add('xterm-helper-textarea');
      container.appendChild(textarea);
    }
  });
  write = vi.fn((_data: string, callback?: () => void) => { callback?.(); });
  resize = vi.fn(function (this: Terminal, cols: number, rows: number) { this.cols = cols; this.rows = rows; });
  focus = vi.fn();
  dispose = vi.fn();
  onData = vi.fn().mockReturnValue({ dispose: vi.fn() });
  onBinary = vi.fn().mockReturnValue({ dispose: vi.fn() });
  onScroll = vi.fn().mockReturnValue({ dispose: vi.fn() });
  scrollToBottom = vi.fn();
  buffer = {
    active: { viewportY: 0, baseY: 0 },
    onBufferChange: vi.fn().mockReturnValue({ dispose: vi.fn() }),
  };
  attachCustomKeyEventHandler = current.view === 'shell' ? vi.fn() : undefined;
  options: ITerminalOptions = {};
  cols = 80;
  rows = 24;

  constructor(readonly initial: ITerminalOptions) {
    current.terminal = this;
    if (initial?.theme) this.options.theme = initial.theme;
  }
}

class FitAddon {
  fit = vi.fn();
  constructor() { current.addon = this; }
}

vi.mock('@xterm/xterm', () => ({ Terminal }));
vi.mock('@xterm/addon-fit', () => ({ FitAddon }));
vi.mock('../clipboard', () => ({
  attachClipboardHandlers: (...args: Parameters<typeof attachClipboard>) => attachClipboard(...args),
}));

type Pty = Window['clubhouse']['pty'];
export let mockOnDataCallback: Parameters<Pty['onData']>[0] | null;
export let mockOnExitCallback: Parameters<Pty['onExit']>[0] | null;
const mockRemoveDataListener = vi.fn();
const mockRemoveExitListener = vi.fn();
const mockDisconnect = vi.fn();
let widthSpy: ReturnType<typeof vi.spyOn>;
let heightSpy: ReturnType<typeof vi.spyOn>;

export function installTerminalFixture(view: View) {
  beforeAll(() => preloadXterm());
  beforeEach(() => {
    current = { view, terminal: null, addon: null };
    attachClipboard.mockClear().mockReturnValue(vi.fn());
    mockOnDataCallback = null;
    mockOnExitCallback = null;
    mockRemoveDataListener.mockClear();
    mockRemoveExitListener.mockClear();
    mockDisconnect.mockClear();

    // jsdom has no layout. Hidden mounts override these sizes.
    widthSpy = vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(800);
    heightSpy = vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(600);
    vi.spyOn(document, 'hasFocus').mockReturnValue(true);
    vi.stubGlobal('ResizeObserver', class {
      observe = vi.fn();
      disconnect = mockDisconnect;
      unobserve = vi.fn();
    });

    const io = window.clubhouse.pty;
    io.write = vi.fn();
    io.resize = vi.fn();
    io.getBufferSnapshot = vi.fn().mockResolvedValue({ data: '', seq: 0 });
    io.onData = vi.fn<Pty['onData']>((cb) => { mockOnDataCallback = cb; return mockRemoveDataListener; });
    io.onExit = vi.fn<Pty['onExit']>((cb) => { mockOnExitCallback = cb; return mockRemoveExitListener; });

    useThemeStore.setState({ theme: { terminal: { background: '#000', foreground: '#fff' } } as ThemeDefinition });
    useClipboardSettingsStore.setState({
      clipboardCompat: false, loaded: false, loadSettings: vi.fn(), saveSettings: vi.fn(),
    });
  });
  afterEach(() => {
    widthSpy.mockRestore();
    heightSpy.mockRestore();
  });
}

export function terminalCases(id: string, mount: (focused?: boolean) => RenderResult) {
  describe('initialization', () => {
    it('creates a Terminal instance with theme colors', () => {
      mount();
      expect(term()).toBeDefined();
      expect(term().options.theme).toEqual({ background: '#000', foreground: '#fff' });
    });

    it('creates and loads FitAddon', () => {
      mount();
      expect(fitAddon()).toBeDefined();
      expect(term().loadAddon).toHaveBeenCalled();
    });

    it('opens terminal on the container element', () => {
      mount();
      expect(term().open).toHaveBeenCalled();
    });

    it('calls fit and resize on mount, after the buffer replay', async () => {
      mount();
      expect(fitAddon().fit).not.toHaveBeenCalled();
      await act(async () => {});
      expect(fitAddon().fit).toHaveBeenCalled();
      expect(window.clubhouse.pty.resize).toHaveBeenCalledWith(id, 80, 24);
    });

    it('does not fit or resize the PTY when mounted in a hidden container (#2323)', async () => {
      widthSpy.mockReturnValue(0);
      heightSpy.mockReturnValue(0);
      mount();
      await act(async () => {});
      expect(fitAddon().fit).not.toHaveBeenCalled();
      expect(window.clubhouse.pty.resize).not.toHaveBeenCalled();
    });

    it('requests buffer content on mount', () => {
      mount();
      expect(window.clubhouse.pty.getBufferSnapshot).toHaveBeenCalledWith(id);
    });

    it('loads clipboard settings on mount', () => {
      const loadSettings = vi.fn();
      useClipboardSettingsStore.setState({ loadSettings });
      mount();
      expect(loadSettings).toHaveBeenCalled();
    });
  });

  describe('PTY communication', () => {
    it('subscribes to PTY onData events', () => {
      mount();
      expect(window.clubhouse.pty.onData).toHaveBeenCalled();
    });

    it('subscribes to PTY onExit events', () => {
      mount();
      expect(window.clubhouse.pty.onExit).toHaveBeenCalled();
    });

    it('forwards terminal input to PTY write', () => {
      mount();
      const onDataCb = term().onData.mock.calls[0][0];
      onDataCb('test input');
      expect(window.clubhouse.pty.write).toHaveBeenCalledWith(id, 'test input');
    });
  });

  describe('cleanup on unmount', () => {
    it('removes PTY listeners on unmount', () => {
      const { unmount } = mount();
      unmount();
      expect(mockRemoveDataListener).toHaveBeenCalled();
      expect(mockRemoveExitListener).toHaveBeenCalled();
    });

    it('disconnects ResizeObserver on unmount', () => {
      const { unmount } = mount();
      unmount();
      expect(mockDisconnect).toHaveBeenCalled();
    });

    it('disposes terminal on unmount', () => {
      const { unmount } = mount();
      unmount();
      expect(term().dispose).toHaveBeenCalled();
    });
  });

  describe('theme updates', () => {
    it('updates terminal theme when theme store changes', () => {
      mount();
      const newTheme = { background: '#111', foreground: '#eee' };
      act(() => {
        useThemeStore.setState({ theme: { terminal: newTheme } as ThemeDefinition });
      });
      expect(term().options.theme).toEqual(newTheme);
    });
  });

  describe('focus behavior', () => {
    it('focuses terminal when focused prop is true', () => {
      mount(true);
      expect(term().focus).toHaveBeenCalled();
    });
  });

  describe('clipboard', () => {
    it('attaches clipboard handlers when clipboardCompat is true', () => {
      useClipboardSettingsStore.setState({ clipboardCompat: true });
      mount();
      expect(attachClipboard).toHaveBeenCalled();
    });

    it('does not attach clipboard handlers when clipboardCompat is false', () => {
      useClipboardSettingsStore.setState({ clipboardCompat: false });
      mount();
      expect(attachClipboard).not.toHaveBeenCalled();
    });
  });
}
