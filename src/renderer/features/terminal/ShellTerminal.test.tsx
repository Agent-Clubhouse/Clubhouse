import { render, act, fireEvent } from '@testing-library/react';
import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from 'vitest';
import { preloadXterm } from './useXtermHost';
import { useThemeStore } from '../../stores/themeStore';
import { useClipboardSettingsStore } from '../../stores/clipboardSettingsStore';

// Shared state holders for mock instances (using globalThis so hoisted vi.mock can set them)
const g = globalThis as any;
g.__testTerminal = null;
g.__testFitAddon = null;
g.__testAttachClipboard = vi.fn().mockReturnValue(vi.fn());

vi.mock('@xterm/xterm', () => {
  class Terminal {
    loadAddon = vi.fn();
    open = vi.fn();
    // Parses synchronously: call the completion callback right away.
    write = vi.fn((_data: string, callback?: () => void) => { callback?.(); });
    resize = vi.fn(function (this: { cols: number; rows: number }, cols: number, rows: number) {
      this.cols = cols;
      this.rows = rows;
    });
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
    attachCustomKeyEventHandler = vi.fn();
    options: Record<string, any> = {};
    cols = 80;
    rows = 24;
    constructor(opts?: any) {
      (globalThis as any).__testTerminal = this;
      if (opts?.theme) this.options.theme = opts.theme;
    }
  }
  return { Terminal };
});

vi.mock('@xterm/addon-fit', () => {
  class FitAddon {
    fit = vi.fn();
    constructor() {
      (globalThis as any).__testFitAddon = this;
    }
  }
  return { FitAddon };
});

vi.mock('./clipboard', () => ({
  attachClipboardHandlers: (...args: any[]) => (globalThis as any).__testAttachClipboard(...args),
}));

import { ShellTerminal } from './ShellTerminal';

let mockOnDataCallback: ((id: string, data: string) => void) | null = null;
let mockOnExitCallback: ((id: string, exitCode: number) => void) | null = null;
const mockRemoveDataListener = vi.fn();
const mockRemoveExitListener = vi.fn();
const mockDisconnect = vi.fn();

describe('ShellTerminal', () => {
  beforeAll(() => preloadXterm());
  // jsdom lays nothing out; give containers a size so mount fits run.
  // Tests that need a hidden container override these spies.
  let widthSpy: ReturnType<typeof vi.spyOn>;
  let heightSpy: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    widthSpy = vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(800);
    heightSpy = vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(600);
    // The app window has focus unless a test says otherwise.
    vi.spyOn(document, 'hasFocus').mockReturnValue(true);
  });
  afterEach(() => {
    widthSpy.mockRestore();
    heightSpy.mockRestore();
  });

  beforeEach(() => {
    g.__testTerminal = null;
    g.__testFitAddon = null;
    g.__testAttachClipboard.mockClear();
    g.__testAttachClipboard.mockReturnValue(vi.fn());
    mockOnDataCallback = null;
    mockOnExitCallback = null;
    mockRemoveDataListener.mockClear();
    mockRemoveExitListener.mockClear();
    mockDisconnect.mockClear();

    vi.stubGlobal('ResizeObserver', class {
      constructor(_cb: () => void) {}
      observe = vi.fn();
      disconnect = mockDisconnect;
      unobserve = vi.fn();
    });
    vi.stubGlobal('requestAnimationFrame', (cb: () => void) => { cb(); return 1; });
    vi.stubGlobal('cancelAnimationFrame', vi.fn());

    window.clubhouse.pty.write = vi.fn();
    window.clubhouse.pty.resize = vi.fn();
    window.clubhouse.pty.writeBinary = vi.fn();
    window.clubhouse.pty.getBuffer = vi.fn().mockResolvedValue('');
    window.clubhouse.pty.getBufferSnapshot = vi.fn().mockResolvedValue({ data: '', seq: 0 });
    window.clubhouse.pty.onData = vi.fn().mockImplementation((cb: any) => {
      mockOnDataCallback = cb;
      return mockRemoveDataListener;
    });
    window.clubhouse.pty.onExit = vi.fn().mockImplementation((cb: any) => {
      mockOnExitCallback = cb;
      return mockRemoveExitListener;
    });

    useThemeStore.setState({
      theme: { terminal: { background: '#000', foreground: '#fff' } } as any,
    });

    useClipboardSettingsStore.setState({
      clipboardCompat: false,
      loaded: false,
      loadSettings: vi.fn(),
      saveSettings: vi.fn(),
    });
  });

  function term() { return g.__testTerminal; }
  function fitAddon() { return g.__testFitAddon; }

  describe('initialization', () => {
    it('creates a Terminal instance with theme colors', () => {
      render(<ShellTerminal sessionId="shell-1" />);
      expect(term()).toBeDefined();
      expect(term().options.theme).toEqual({ background: '#000', foreground: '#fff' });
    });

    it('creates and loads FitAddon', () => {
      render(<ShellTerminal sessionId="shell-1" />);
      expect(fitAddon()).toBeDefined();
      expect(term().loadAddon).toHaveBeenCalled();
    });

    it('tells xterm the Windows pty backend when preload reports one', () => {
      window.clubhouse.windowsPty = { backend: 'conpty', buildNumber: 22631 };
      try {
        render(<ShellTerminal sessionId="shell-1" />);
        expect(term().options.windowsPty).toEqual({ backend: 'conpty', buildNumber: 22631 });
      } finally {
        window.clubhouse.windowsPty = undefined;
      }
    });

    it('leaves windowsPty unset off Windows', () => {
      render(<ShellTerminal sessionId="shell-1" />);
      expect(term().options).not.toHaveProperty('windowsPty');
    });

    it('drops the local Windows pty hint when the terminal switches to a remote IO', () => {
      window.clubhouse.windowsPty = { backend: 'conpty', buildNumber: 22631 };
      try {
        const { rerender } = render(<ShellTerminal sessionId="shell-1" />);
        expect(term().options.windowsPty).toEqual({ backend: 'conpty', buildNumber: 22631 });
        const remoteIO = { ...window.clubhouse.pty };
        rerender(<ShellTerminal sessionId="shell-1" io={remoteIO} />);
        expect(term().options.windowsPty).toEqual({});
      } finally {
        window.clubhouse.windowsPty = undefined;
      }
    });

    it('opens terminal on the container element', () => {
      render(<ShellTerminal sessionId="shell-1" />);
      expect(term().open).toHaveBeenCalled();
    });

    it('calls fit and resize on mount, after the buffer replay', async () => {
      render(<ShellTerminal sessionId="shell-1" />);
      expect(fitAddon().fit).not.toHaveBeenCalled();
      await act(async () => {});
      expect(fitAddon().fit).toHaveBeenCalled();
      expect(window.clubhouse.pty.resize).toHaveBeenCalledWith('shell-1', 80, 24);
    });

    it('does not fit or resize the PTY when mounted in a hidden container (#2323)', async () => {
      widthSpy.mockReturnValue(0);
      heightSpy.mockReturnValue(0);
      render(<ShellTerminal sessionId="shell-1" />);
      await act(async () => {});
      expect(fitAddon().fit).not.toHaveBeenCalled();
      expect(window.clubhouse.pty.resize).not.toHaveBeenCalled();
    });

    it('fits to the pane before writing a snapshot without sizes', async () => {
      (window.clubhouse.pty.getBufferSnapshot as any).mockResolvedValue({ data: 'old', seq: 3 });
      const calls: string[] = [];
      render(<ShellTerminal sessionId="shell-1" />);
      fitAddon().fit.mockImplementation(() => calls.push('fit'));
      term().write.mockImplementation((data: string, cb?: () => void) => { calls.push(`write ${data}`); cb?.(); });
      await act(async () => {});
      expect(calls.slice(0, 2)).toEqual(['fit', 'write old']);
    });

    it('replays the snapshot at its recorded PTY sizes', async () => {
      (window.clubhouse.pty.getBufferSnapshot as any).mockResolvedValue({
        data: 'abcdef',
        seq: 6,
        sizes: [{ offset: 0, cols: 100, rows: 30 }, { offset: 3, cols: 60, rows: 20 }],
      });
      render(<ShellTerminal sessionId="shell-1" />);
      await act(async () => {});
      expect(term().resize.mock.calls).toEqual([[100, 30], [60, 20]]);
      expect(term().write.mock.calls.map((c: unknown[]) => c[0])).toEqual(['abc', 'def']);
    });

    it('requests buffer content on mount', () => {
      render(<ShellTerminal sessionId="shell-1" />);
      expect(window.clubhouse.pty.getBufferSnapshot).toHaveBeenCalledWith('shell-1');
    });

    it('loads clipboard settings on mount', () => {
      const loadSettings = vi.fn();
      useClipboardSettingsStore.setState({ loadSettings });
      render(<ShellTerminal sessionId="shell-1" />);
      expect(loadSettings).toHaveBeenCalled();
    });
  });

  describe('PTY communication', () => {
    it('subscribes to PTY onData events', () => {
      render(<ShellTerminal sessionId="shell-1" />);
      expect(window.clubhouse.pty.onData).toHaveBeenCalled();
    });

    it('subscribes to PTY onExit events', () => {
      render(<ShellTerminal sessionId="shell-1" />);
      expect(window.clubhouse.pty.onExit).toHaveBeenCalled();
    });

    it('forwards terminal input to PTY write', () => {
      render(<ShellTerminal sessionId="shell-1" />);
      const onDataCb = term().onData.mock.calls[0][0];
      onDataCb('test input');
      expect(window.clubhouse.pty.write).toHaveBeenCalledWith('shell-1', 'test input');
    });

    it('writes PTY data to terminal for matching sessionId', async () => {
      render(<ShellTerminal sessionId="shell-1" />);
      // Flush the snapshot promise so the live-data gate opens
      await act(async () => {});
      expect(mockOnDataCallback).toBeDefined();
      act(() => { mockOnDataCallback!('shell-1', 'hello world'); });
      expect(term().write).toHaveBeenCalledWith('hello world');
    });

    it('ignores PTY data for other sessionIds', () => {
      render(<ShellTerminal sessionId="shell-1" />);
      term().write.mockClear();
      act(() => { mockOnDataCallback!('shell-2', 'other session data'); });
      expect(term().write).not.toHaveBeenCalledWith('other session data');
    });

    it('writes reset sequences on exit for matching session', () => {
      render(<ShellTerminal sessionId="shell-1" />);
      act(() => { mockOnExitCallback!('shell-1', 0); });
      expect(term().write).toHaveBeenCalledWith(expect.stringContaining('\x1b[?1049l'));
    });

    it('does not write reset sequences for other sessions', () => {
      render(<ShellTerminal sessionId="shell-1" />);
      term().write.mockClear();
      act(() => { mockOnExitCallback!('shell-2', 0); });
      expect(term().write).not.toHaveBeenCalled();
    });

    it('reset sequences include cursor show and attribute reset', () => {
      render(<ShellTerminal sessionId="shell-1" />);
      act(() => { mockOnExitCallback!('shell-1', 0); });
      const resetCall = term().write.mock.calls.find(
        (c: string[]) => c[0].includes('\x1b[?1049l')
      );
      expect(resetCall).toBeDefined();
      expect(resetCall![0]).toContain('\x1b[?25h'); // show cursor
      expect(resetCall![0]).toContain('\x1b[0m');   // reset attributes
    });
  });

  describe('cleanup on unmount', () => {
    it('removes PTY listeners on unmount', () => {
      const { unmount } = render(<ShellTerminal sessionId="shell-1" />);
      unmount();
      expect(mockRemoveDataListener).toHaveBeenCalled();
      expect(mockRemoveExitListener).toHaveBeenCalled();
    });

    it('disconnects ResizeObserver on unmount', () => {
      const { unmount } = render(<ShellTerminal sessionId="shell-1" />);
      unmount();
      expect(mockDisconnect).toHaveBeenCalled();
    });

    it('disposes terminal on unmount', () => {
      const { unmount } = render(<ShellTerminal sessionId="shell-1" />);
      unmount();
      expect(term().dispose).toHaveBeenCalled();
    });

    it('nulls out refs on unmount', () => {
      const { unmount } = render(<ShellTerminal sessionId="shell-1" />);
      const termBefore = term();
      expect(termBefore).toBeDefined();
      unmount();
      // Terminal was disposed — verifying via the dispose call
      expect(termBefore.dispose).toHaveBeenCalled();
    });
  });

  describe('theme updates', () => {
    it('updates terminal theme when theme store changes', () => {
      render(<ShellTerminal sessionId="shell-1" />);
      const newTheme = { background: '#111', foreground: '#eee' };
      act(() => {
        useThemeStore.setState({ theme: { terminal: newTheme } as any });
      });
      expect(term().options.theme).toEqual(newTheme);
    });
  });

  describe('focus behavior', () => {
    it('focuses terminal when focused prop is true', () => {
      render(<ShellTerminal sessionId="shell-1" focused={true} />);
      expect(term().focus).toHaveBeenCalled();
    });

    it('does not call extra focus when focused prop is false', () => {
      render(<ShellTerminal sessionId="shell-1" focused={false} />);
      // focus() is called once during mount (in requestAnimationFrame callback)
      // but not again from the focused effect
      const focusCalls = term().focus.mock.calls.length;
      expect(focusCalls).toBe(1); // only mount focus
    });

    it('re-focuses terminal on mousedown for focus recovery', () => {
      const { getByTestId } = render(<ShellTerminal sessionId="shell-1" focused={true} />);
      term().focus.mockClear();
      fireEvent.mouseDown(getByTestId('shell-terminal'));
      expect(term().focus).toHaveBeenCalled();
    });
  });

  describe('clipboard', () => {
    it('attaches clipboard handlers when clipboardCompat is true', () => {
      useClipboardSettingsStore.setState({ clipboardCompat: true });
      render(<ShellTerminal sessionId="shell-1" />);
      expect(g.__testAttachClipboard).toHaveBeenCalled();
    });

    it('does not attach clipboard handlers when clipboardCompat is false', () => {
      useClipboardSettingsStore.setState({ clipboardCompat: false });
      render(<ShellTerminal sessionId="shell-1" />);
      expect(g.__testAttachClipboard).not.toHaveBeenCalled();
    });
  });

  describe('Shift+Enter / Ctrl+Enter newline insertion', () => {
    function getKeyHandler() {
      return term().attachCustomKeyEventHandler.mock.calls[0][0] as (ev: Partial<KeyboardEvent>) => boolean;
    }

    it('registers a custom key event handler on mount', () => {
      render(<ShellTerminal sessionId="shell-1" />);
      expect(term().attachCustomKeyEventHandler).toHaveBeenCalledTimes(1);
      expect(typeof getKeyHandler()).toBe('function');
    });

    it('writes newline to PTY on Shift+Enter and returns false', () => {
      render(<ShellTerminal sessionId="shell-1" />);
      const handler = getKeyHandler();
      const result = handler({ type: 'keydown', key: 'Enter', shiftKey: true, ctrlKey: false });
      expect(result).toBe(false);
      expect(window.clubhouse.pty.write).toHaveBeenCalledWith('shell-1', '\n');
    });

    it('writes newline to PTY on Ctrl+Enter and returns false', () => {
      render(<ShellTerminal sessionId="shell-1" />);
      const handler = getKeyHandler();
      const result = handler({ type: 'keydown', key: 'Enter', shiftKey: false, ctrlKey: true });
      expect(result).toBe(false);
      expect(window.clubhouse.pty.write).toHaveBeenCalledWith('shell-1', '\n');
    });

    it('returns true for plain Enter (no modifier)', () => {
      render(<ShellTerminal sessionId="shell-1" />);
      const handler = getKeyHandler();
      const result = handler({ type: 'keydown', key: 'Enter', shiftKey: false, ctrlKey: false });
      expect(result).toBe(true);
    });

    it('returns true for non-Enter keys with Shift', () => {
      render(<ShellTerminal sessionId="shell-1" />);
      const handler = getKeyHandler();
      const result = handler({ type: 'keydown', key: 'a', shiftKey: true, ctrlKey: false });
      expect(result).toBe(true);
    });

    it('ignores keyup events for Shift+Enter', () => {
      render(<ShellTerminal sessionId="shell-1" />);
      const handler = getKeyHandler();
      (window.clubhouse.pty.write as ReturnType<typeof vi.fn>).mockClear();
      const result = handler({ type: 'keyup', key: 'Enter', shiftKey: true, ctrlKey: false });
      expect(result).toBe(true);
      expect(window.clubhouse.pty.write).not.toHaveBeenCalledWith('shell-1', '\n');
    });
  });

  describe('IO stability', () => {
    it('does not recreate terminal when io prop changes', () => {
      const io1 = {
        write: vi.fn(),
        resize: vi.fn(),
        getBuffer: vi.fn().mockResolvedValue(''),
        onData: vi.fn().mockReturnValue(vi.fn()),
        onExit: vi.fn().mockReturnValue(vi.fn()),
      };
      const io2 = {
        write: vi.fn(),
        resize: vi.fn(),
        getBuffer: vi.fn().mockResolvedValue(''),
        onData: vi.fn().mockReturnValue(vi.fn()),
        onExit: vi.fn().mockReturnValue(vi.fn()),
      };

      const { rerender } = render(<ShellTerminal sessionId="shell-1" io={io1} />);
      const firstTerm = term();
      expect(firstTerm).toBeDefined();
      firstTerm.dispose.mockClear();

      // Changing io should NOT recreate the terminal
      rerender(<ShellTerminal sessionId="shell-1" io={io2} />);
      expect(firstTerm.dispose).not.toHaveBeenCalled();
    });

    it('re-subscribes IO listeners when io prop changes', () => {
      const unsub1 = vi.fn();
      const io1 = {
        write: vi.fn(),
        resize: vi.fn(),
        getBuffer: vi.fn().mockResolvedValue(''),
        onData: vi.fn().mockReturnValue(unsub1),
        onExit: vi.fn().mockReturnValue(vi.fn()),
      };
      const io2 = {
        write: vi.fn(),
        resize: vi.fn(),
        getBuffer: vi.fn().mockResolvedValue(''),
        onData: vi.fn().mockReturnValue(vi.fn()),
        onExit: vi.fn().mockReturnValue(vi.fn()),
      };

      const { rerender } = render(<ShellTerminal sessionId="shell-1" io={io1} />);
      expect(io1.onData).toHaveBeenCalled();

      rerender(<ShellTerminal sessionId="shell-1" io={io2} />);
      // Old listener cleaned up, new one registered
      expect(unsub1).toHaveBeenCalled();
      expect(io2.onData).toHaveBeenCalled();
    });

    it('uses the latest io ref for write operations after io change', () => {
      const io1 = {
        write: vi.fn(),
        resize: vi.fn(),
        getBuffer: vi.fn().mockResolvedValue(''),
        onData: vi.fn().mockReturnValue(vi.fn()),
        onExit: vi.fn().mockReturnValue(vi.fn()),
      };
      const io2 = {
        write: vi.fn(),
        resize: vi.fn(),
        getBuffer: vi.fn().mockResolvedValue(''),
        onData: vi.fn().mockReturnValue(vi.fn()),
        onExit: vi.fn().mockReturnValue(vi.fn()),
      };

      const { rerender } = render(<ShellTerminal sessionId="shell-1" io={io1} />);
      rerender(<ShellTerminal sessionId="shell-1" io={io2} />);

      // Simulate user typing — should route through io2
      const onDataCb = term().onData.mock.calls[0][0];
      onDataCb('test input');
      expect(io2.write).toHaveBeenCalledWith('shell-1', 'test input');
      expect(io1.write).not.toHaveBeenCalled();
    });
  });

  describe('windowsPty for a remote io (#2352)', () => {
    const remoteIO = () => ({
      write: vi.fn(),
      resize: vi.fn(),
      getBuffer: vi.fn().mockResolvedValue(''),
      onData: vi.fn().mockReturnValue(vi.fn()),
      onExit: vi.fn().mockReturnValue(vi.fn()),
    });

    it("applies a Windows satellite's backend", () => {
      render(<ShellTerminal sessionId="shell-1" io={remoteIO()} remoteWindowsPty={{ backend: 'conpty', buildNumber: 22631 }} />);
      expect(term().options.windowsPty).toEqual({ backend: 'conpty', buildNumber: 22631 });
    });

    it('picks up a backend reported after mount, on the same io', () => {
      const io = remoteIO();
      const { rerender } = render(<ShellTerminal sessionId="shell-1" io={io} />);
      expect(term().options.windowsPty?.backend).toBeUndefined();
      rerender(<ShellTerminal sessionId="shell-1" io={io} remoteWindowsPty={{ backend: 'conpty' }} />);
      expect(term().options.windowsPty).toEqual({ backend: 'conpty' });
    });

    it('clears the hint when the satellite has none', () => {
      const io = remoteIO();
      const { rerender } = render(<ShellTerminal sessionId="shell-1" io={io} remoteWindowsPty={{ backend: 'conpty' }} />);
      rerender(<ShellTerminal sessionId="shell-1" io={io} />);
      expect(term().options.windowsPty).toEqual({});
    });
  });

  describe('container rendering', () => {
    it('renders a container div with padding', () => {
      const { getByTestId } = render(<ShellTerminal sessionId="shell-1" />);
      expect(getByTestId('shell-terminal').style.padding).toBe('8px');
    });
  });

  describe('buffer replay', () => {
    it('writes buffered output on mount when buffer is non-empty', async () => {
      (window.clubhouse.pty.getBufferSnapshot as ReturnType<typeof vi.fn>).mockResolvedValue({ data: 'previous output', seq: 15 });
      render(<ShellTerminal sessionId="shell-1" />);
      // Wait for the async getBuffer promise to resolve
      await vi.waitFor(() => {
        expect(term().write).toHaveBeenCalledWith('previous output', expect.any(Function));
      });
    });

    it('does not write when buffer is empty', async () => {
      (window.clubhouse.pty.getBufferSnapshot as ReturnType<typeof vi.fn>).mockResolvedValue({ data: '', seq: 0 });
      render(<ShellTerminal sessionId="shell-1" />);
      // Wait a tick for the promise
      await act(async () => { for (let i = 0; i < 12; i++) await Promise.resolve(); });
      // write should not have been called with empty string
      const writeCalls = term().write.mock.calls.filter((c: string[]) => c[0] === '');
      expect(writeCalls).toHaveLength(0);
    });
  });

  describe('snapshot / live stitching', () => {
    it('queues live data until the snapshot is written, then writes it after', async () => {
      let resolveSnapshot!: (v: { data: string; seq: number }) => void;
      (window.clubhouse.pty.getBufferSnapshot as ReturnType<typeof vi.fn>).mockReturnValue(
        new Promise((r) => { resolveSnapshot = r; }),
      );
      render(<ShellTerminal sessionId="shell-1" />);
      term().write.mockClear();

      act(() => { mockOnDataCallback!('shell-1', 'live', 9); });
      expect(term().write).not.toHaveBeenCalled();

      await act(async () => { resolveSnapshot({ data: 'snapshot', seq: 5 }); });
      const writeCalls = term().write.mock.calls.map((c: unknown[]) => c[0]);
      expect(writeCalls).toEqual(['snapshot', 'live']);
    });

    it('drops live data already contained in the snapshot', async () => {
      let resolveSnapshot!: (v: { data: string; seq: number }) => void;
      (window.clubhouse.pty.getBufferSnapshot as ReturnType<typeof vi.fn>).mockReturnValue(
        new Promise((r) => { resolveSnapshot = r; }),
      );
      render(<ShellTerminal sessionId="shell-1" />);
      term().write.mockClear();

      act(() => { mockOnDataCallback!('shell-1', 'prompt$ ', 8); });
      await act(async () => { resolveSnapshot({ data: 'prompt$ ', seq: 8 }); });
      // Delayed broadcast of a chunk the snapshot already had
      act(() => { mockOnDataCallback!('shell-1', '$ ', 8); });

      const writeCalls = term().write.mock.calls.map((c: unknown[]) => c[0]);
      expect(writeCalls).toEqual(['prompt$ ']);
    });

    it('falls back to getBuffer for IO layers without getBufferSnapshot', async () => {
      const io = {
        write: vi.fn(),
        resize: vi.fn(),
        getBuffer: vi.fn().mockResolvedValue('remote buffer'),
        onData: vi.fn().mockReturnValue(vi.fn()),
        onExit: vi.fn().mockReturnValue(vi.fn()),
      };
      render(<ShellTerminal sessionId="shell-1" io={io} />);
      await act(async () => {});
      expect(io.getBuffer).toHaveBeenCalledWith('shell-1');
      expect(term().write).toHaveBeenCalledWith('remote buffer', expect.any(Function));
    });
  });

  describe('PTY size', () => {
    it('writes earlier output, then adopts the size another view gave the PTY (#2322)', async () => {
      vi.spyOn(document, 'hasFocus').mockReturnValue(false);
      let onResized!: (id: string, cols: number, rows: number) => void;
      const io = { ...window.clubhouse.pty, onResized: (cb: typeof onResized) => { onResized = cb; return vi.fn(); } };
      io.getBufferSnapshot = vi.fn().mockResolvedValue({ data: '', seq: 0, sizes: [{ offset: 0, cols: 120, rows: 30 }] });
      render(<ShellTerminal sessionId="shell-1" io={io} />);
      await act(async () => {});
      const calls: string[] = [];
      term().write.mockImplementation((data: string, cb?: () => void) => { calls.push(`write ${data}`); cb?.(); });
      term().resize.mockImplementation((c: number, r: number) => calls.push(`resize ${c}x${r}`));
      act(() => {
        mockOnDataCallback!('shell-1', 'old-size output');
        onResized('shell-1', 100, 25);
        onResized('shell-2', 10, 5);
      });
      expect(calls).toEqual(['write old-size output', 'write ', 'resize 100x25']);
    });
  });

  describe('binary input', () => {
    it('forwards onBinary output byte-for-byte via writeBinary', () => {
      render(<ShellTerminal sessionId="shell-1" />);
      const onBinaryCb = term().onBinary.mock.calls[0][0];
      const report = '\x1b[M' + String.fromCharCode(32, 32 + 200, 32 + 5);
      onBinaryCb(report);
      expect(window.clubhouse.pty.writeBinary).toHaveBeenCalledWith('shell-1', report);
      expect(window.clubhouse.pty.write).not.toHaveBeenCalled();
    });

    it('falls back to write for ASCII-only binary when the IO has no writeBinary', () => {
      const io = {
        write: vi.fn(),
        resize: vi.fn(),
        getBuffer: vi.fn().mockResolvedValue(''),
        onData: vi.fn().mockReturnValue(vi.fn()),
        onExit: vi.fn().mockReturnValue(vi.fn()),
      };
      render(<ShellTerminal sessionId="shell-1" io={io} />);
      const onBinaryCb = term().onBinary.mock.calls[0][0];
      onBinaryCb('\x1b[M !!');
      expect(io.write).toHaveBeenCalledWith('shell-1', '\x1b[M !!');
      io.write.mockClear();
      onBinaryCb('\x1b[M ' + String.fromCharCode(0xe8) + '!');
      expect(io.write).not.toHaveBeenCalled();
    });
  });

  describe('fit sizing', () => {
    it('mounts xterm in an unpadded host inside the padded container', () => {
      const { getByTestId } = render(<ShellTerminal sessionId="shell-1" />);
      const container = getByTestId('shell-terminal');
      const host = term().open.mock.calls[0][0] as HTMLElement;
      expect(host).not.toBe(container);
      expect(host.parentElement).toBe(container);
      expect(host.style.padding).toBe('');
    });
  });

  describe('write batching', () => {
    // Use a deferred rAF mock so we can control when flushes happen
    let rafQueue: Array<{ id: number; cb: () => void }> = [];
    let nextRafId: number;

    function flushRAF() {
      const current = [...rafQueue];
      rafQueue = [];
      current.forEach(({ cb }) => cb());
    }

    beforeEach(() => {
      rafQueue = [];
      nextRafId = 1;
      // Override the sync rAF mock with a deferred one for batching tests
      vi.stubGlobal('requestAnimationFrame', (cb: () => void) => {
        const id = nextRafId++;
        rafQueue.push({ id, cb });
        return id;
      });
      vi.stubGlobal('cancelAnimationFrame', (id: number) => {
        rafQueue = rafQueue.filter((entry) => entry.id !== id);
      });
    });

    it('batches multiple data chunks into a single term.write call', async () => {
      render(<ShellTerminal sessionId="shell-1" />);
      // Flush mount rAF (fit/resize/focus/buffer) and the snapshot promise
      flushRAF();
      await act(async () => {});
      term().write.mockClear();

      // Simulate 5 rapid data chunks arriving before next frame
      act(() => {
        mockOnDataCallback!('shell-1', 'chunk1');
        mockOnDataCallback!('shell-1', 'chunk2');
        mockOnDataCallback!('shell-1', 'chunk3');
        mockOnDataCallback!('shell-1', 'chunk4');
        mockOnDataCallback!('shell-1', 'chunk5');
      });

      // No writes yet — still waiting for rAF
      expect(term().write).not.toHaveBeenCalled();

      // Now flush the animation frame
      act(() => { flushRAF(); });

      // All 5 chunks delivered in a single write
      expect(term().write).toHaveBeenCalledTimes(1);
      expect(term().write).toHaveBeenCalledWith('chunk1chunk2chunk3chunk4chunk5');
    });

    it('allows subsequent batches after a flush', async () => {
      render(<ShellTerminal sessionId="shell-1" />);
      flushRAF();
      await act(async () => {});
      term().write.mockClear();

      // First batch
      act(() => {
        mockOnDataCallback!('shell-1', 'a');
        mockOnDataCallback!('shell-1', 'b');
      });
      act(() => { flushRAF(); });
      expect(term().write).toHaveBeenCalledWith('ab');

      term().write.mockClear();

      // Second batch
      act(() => {
        mockOnDataCallback!('shell-1', 'c');
        mockOnDataCallback!('shell-1', 'd');
      });
      act(() => { flushRAF(); });
      expect(term().write).toHaveBeenCalledWith('cd');
    });

    it('cancels pending flush on unmount', async () => {
      const { unmount } = render(<ShellTerminal sessionId="shell-1" />);
      flushRAF();
      await act(async () => {});
      term().write.mockClear();

      // Queue data but don't flush
      act(() => { mockOnDataCallback!('shell-1', 'pending'); });
      expect(rafQueue.length).toBeGreaterThan(0);

      // Unmount should cancel the pending rAF
      unmount();

      // Flushing after unmount should not write
      flushRAF();
      expect(term().write).not.toHaveBeenCalled();
    });

    it('does not schedule rAF for non-matching session IDs', () => {
      render(<ShellTerminal sessionId="shell-1" />);
      flushRAF();
      const queueLengthAfterMount = rafQueue.length;

      act(() => { mockOnDataCallback!('shell-2', 'other data'); });

      // No new rAF scheduled
      expect(rafQueue.length).toBe(queueLengthAfterMount);
    });
  });
  describe('file drops (#4081)', () => {
    const fileDrop = () => ({ dataTransfer: { types: ['Files'], files: [new File(['inert'], 'selected file.txt')] } });
    it('refuses remote drops with feedback and sends no input to either terminal', () => {
      window.clubhouse.getPathForFile = vi.fn(() => '/controller/private/selected file.txt');
      const io = { ...window.clubhouse.pty, write: vi.fn() };
      const view = render(<ShellTerminal sessionId="remote-shell" io={io} />);
      fireEvent.drop(view.getByTestId('shell-terminal'), fileDrop());
      expect(view.getByRole('status')).toHaveTextContent('File drop is not supported on remote agents');
      expect(io.write).not.toHaveBeenCalled();
      expect(window.clubhouse.pty.write).not.toHaveBeenCalled();
    });
    it('preserves the existing local quoted path insertion without a submit', () => {
      window.clubhouse.getPathForFile = vi.fn(() => '/controller/private/selected file.txt');
      const view = render(<ShellTerminal sessionId="local-shell" />);
      fireEvent.drop(view.getByTestId('shell-terminal'), fileDrop());
      expect(window.clubhouse.pty.write).toHaveBeenCalledExactlyOnceWith('local-shell', "'/controller/private/selected file.txt'");
      expect(view.queryByRole('status')).toBeNull();
    });
    it('uses the current IO after a local-to-remote switch with the same session ID', () => {
      window.clubhouse.getPathForFile = vi.fn(() => '/controller/private/file.txt');
      const view = render(<ShellTerminal sessionId="same-shell" />);
      const io = { ...window.clubhouse.pty, write: vi.fn() };
      view.rerender(<ShellTerminal sessionId="same-shell" io={io} />);
      fireEvent.drop(view.getByTestId('shell-terminal'), fileDrop());
      expect(io.write).not.toHaveBeenCalled(); expect(window.clubhouse.pty.write).not.toHaveBeenCalled();
      expect(view.getByRole('status')).toBeInTheDocument();
    });
  });

  describe('remote size limits (#5603)', () => {
    it.each([
      ['a remote shell requests and shows the capped size', true, [1000, 250]],
      ['a local shell fits as before', false, [1400, 300]],
    ] as const)('%s', async (_label, remote, [cols, rows]) => {
      const resize = vi.fn();
      window.clubhouse.pty.resize = remote ? vi.fn() : resize;
      const io = remote ? { ...window.clubhouse.pty, resize } : undefined;
      render(<ShellTerminal sessionId="sized-shell" io={io} />);
      fitAddon().fit.mockImplementation(() => { term().cols = 1400; term().rows = 300; });
      await act(async () => {});
      expect(resize).toHaveBeenLastCalledWith('sized-shell', cols, rows);
      expect([term().cols, term().rows]).toEqual([cols, rows]);
    });
  });
});
