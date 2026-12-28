import { render, act, fireEvent, screen } from '@testing-library/react';
import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from 'vitest';
import { preloadXterm, _resetXtermLoaderForTesting } from '../terminal/useXtermHost';
import { webcrypto } from 'node:crypto';
import { useThemeStore } from '../../stores/themeStore';
import { useAgentStore } from '../../stores/agentStore';
import { useClipboardSettingsStore } from '../../stores/clipboardSettingsStore';

// Shared state holders for mock instances (using globalThis so hoisted vi.mock can set them)
const g = globalThis as any;
g.__testTerminal = null;
g.__testFitAddon = null;
g.__testAttachClipboard = vi.fn().mockReturnValue(vi.fn());

vi.mock('@xterm/xterm', () => {
  class Terminal {
    loadAddon = vi.fn();
    open = vi.fn().mockImplementation((container: HTMLElement) => {
      // Create a mock .xterm-viewport element like real xterm does
      const viewport = document.createElement('div');
      viewport.classList.add('xterm-viewport');
      // Default: large scrollback, at the bottom
      Object.defineProperty(viewport, 'scrollHeight', { value: 200, configurable: true, writable: true });
      Object.defineProperty(viewport, 'clientHeight', { value: 200, configurable: true, writable: true });
      viewport.scrollTop = 0;
      container.appendChild(viewport);

      // Real xterm also creates an .xterm-helper-textarea to capture keystrokes.
      // Focus-recovery tests attach a blur listener to this element.
      const textarea = document.createElement('textarea');
      textarea.classList.add('xterm-helper-textarea');
      container.appendChild(textarea);
    });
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
    options: Record<string, any> = {};
    cols = 80;
    rows = 24;
    constructor(opts?: any) {
      (globalThis as any).__testTerminal = this;
      (globalThis as any).__testTerminalOpts = opts;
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

vi.mock('../terminal/clipboard', () => ({
  attachClipboardHandlers: (...args: any[]) => (globalThis as any).__testAttachClipboard(...args),
}));

vi.mock('../../plugins/renderer-logger', () => ({
  rendererLog: vi.fn(),
}));

g.__annexMockState = {
  sendPtyInput: vi.fn(),
  sendPtyBinary: vi.fn(),
  sendClipboardImage: vi.fn(),
  requestPtyBufferSnapshot: vi.fn().mockResolvedValue({ data: '', seq: 0 }),
  satellites: [],
  sendPtyResize: vi.fn(),
};

vi.mock('../../stores/annexClientStore', () => {
  const g = globalThis as any;
  const useAnnexClientStore: any = (selector: any) => selector(g.__annexMockState);
  useAnnexClientStore.getState = () => g.__annexMockState;
  useAnnexClientStore.setState = vi.fn();
  useAnnexClientStore.subscribe = vi.fn(() => vi.fn());
  return {
    useAnnexClientStore,
    satellitePtyDataBus: { on: vi.fn(() => vi.fn()) },
  };
});

vi.mock('../../themes', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../themes')>();
  return {
    ...actual,
    getTheme: (id: string) => {
      if (id === 'catppuccin-latte') {
        return { terminal: { background: '#eff1f5', foreground: '#4c4f69' } };
      }
      return actual.getTheme(id);
    },
  };
});

vi.mock('../../stores/remoteProjectStore', () => ({
  isRemoteAgentId: (id: string) => id.startsWith('remote||'),
  parseNamespacedId: (id: string) => {
    if (!id.startsWith('remote||')) return null;
    const parts = id.split('||');
    return { satelliteId: parts[1], agentId: parts[2] };
  },
}));

// Pass-through, so a test can see what each terminal asks the fit hook for.
vi.mock('../terminal/useTerminalFit', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../terminal/useTerminalFit')>();
  return { ...actual, useTerminalFit: vi.fn(actual.useTerminalFit) };
});

import { AgentTerminal, FOCUS_ACTIVE_TERMINAL_EVENT } from './AgentTerminal';
import { useTerminalFit } from '../terminal/useTerminalFit';
import { ptyResize } from '../../services/project-proxy';
import { REMOTE_PTY_MAX_SIZE } from '../../../shared/terminal-geometry';

let mockOnDataCallback: ((id: string, data: string) => void) | null = null;
let mockOnExitCallback: ((id: string, exitCode: number) => void) | null = null;
let mockOnResizedCallback: ((id: string, cols: number, rows: number) => void) | null = null;
const mockRemoveDataListener = vi.fn();
const mockRemoveExitListener = vi.fn();
const mockDisconnect = vi.fn();

describe('AgentTerminal', () => {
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
    // A resuming agent hides the scroll button and registers another PTY
    // listener. Don't carry the resume overlay fixture into the next test.
    useAgentStore.setState({ agents: {}, clearResuming: useAgentStore.getInitialState().clearResuming });
    g.__testTerminal = null;
    g.__testFitAddon = null;
    g.__testAttachClipboard.mockClear();
    g.__testAttachClipboard.mockReturnValue(vi.fn());
    g.__annexMockState = {
      sendPtyInput: vi.fn(),
      sendPtyBinary: vi.fn(),
      sendClipboardImage: vi.fn(),
      requestPtyBufferSnapshot: vi.fn().mockResolvedValue({ data: '', seq: 0 }),
      satellites: [],
      sendPtyResize: vi.fn(),
    };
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
    vi.stubGlobal('requestAnimationFrame', (cb: () => void) => { cb(); return 0; });

    window.clubhouse.pty.write = vi.fn();
    window.clubhouse.pty.resize = vi.fn();
    window.clubhouse.pty.writeBinary = vi.fn();
    window.clubhouse.pty.getBufferSnapshot = vi.fn().mockResolvedValue({ data: '', seq: 0 });
    window.clubhouse.pty.onData = vi.fn().mockImplementation((cb: any) => {
      mockOnDataCallback = cb;
      return mockRemoveDataListener;
    });
    mockOnResizedCallback = null;
    (window.clubhouse.pty as any).onResized = vi.fn().mockImplementation((cb: any) => {
      mockOnResizedCallback = cb;
      return vi.fn();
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
      render(<AgentTerminal agentId="agent-1" />);
      expect(term()).toBeDefined();
      expect(term().options.theme).toEqual({ background: '#000', foreground: '#fff' });
    });

    it('creates and loads FitAddon', () => {
      render(<AgentTerminal agentId="agent-1" />);
      expect(fitAddon()).toBeDefined();
      expect(term().loadAddon).toHaveBeenCalled();
    });

    it('tells xterm the Windows pty backend for a local agent', () => {
      window.clubhouse.windowsPty = { backend: 'conpty', buildNumber: 22631 };
      try {
        render(<AgentTerminal agentId="agent-1" />);
        expect(g.__testTerminalOpts.windowsPty).toEqual({ backend: 'conpty', buildNumber: 22631 });
      } finally {
        window.clubhouse.windowsPty = undefined;
      }
    });

    it('caps the size only a remote agent\'s terminal requests (#4409)', () => {
      const fitOptions = () => vi.mocked(useTerminalFit).mock.lastCall!;
      const { unmount } = render(<AgentTerminal agentId="local-agent" />);
      // A local agent: the same resize callback and no limit, so it fits exactly as before.
      expect(fitOptions()[5]).toBe(ptyResize);
      expect(fitOptions()[6]?.maxSize).toBeUndefined();
      unmount();
      render(<AgentTerminal agentId="remote||sat-1||agent-1" />);
      expect(fitOptions()[0]).toBe('remote||sat-1||agent-1');
      expect(fitOptions()[5]).toBe(ptyResize);
      expect(fitOptions()[6]?.maxSize).toBe(REMOTE_PTY_MAX_SIZE);
    });

    it('leaves windowsPty unset for a remote agent, whose PTY is on the satellite', () => {
      window.clubhouse.windowsPty = { backend: 'conpty', buildNumber: 22631 };
      try {
        render(<AgentTerminal agentId="remote||sat-1||agent-1" />);
        expect(g.__testTerminalOpts).not.toHaveProperty('windowsPty');
      } finally {
        window.clubhouse.windowsPty = undefined;
      }
    });

    it('leaves windowsPty unset off Windows', () => {
      render(<AgentTerminal agentId="agent-1" />);
      expect(g.__testTerminalOpts).not.toHaveProperty('windowsPty');
    });

    it('opens terminal on the container element', () => {
      render(<AgentTerminal agentId="agent-1" />);
      expect(term().open).toHaveBeenCalled();
    });

    it('calls fit and resize on mount, after the buffer replay', async () => {
      render(<AgentTerminal agentId="agent-1" />);
      expect(fitAddon().fit).not.toHaveBeenCalled();
      await act(async () => {});
      expect(fitAddon().fit).toHaveBeenCalled();
      expect(window.clubhouse.pty.resize).toHaveBeenCalledWith('agent-1', 80, 24);
    });

    it('replays the snapshot at its recorded PTY sizes before sizing the PTY (#2321)', async () => {
      (window.clubhouse.pty.getBufferSnapshot as any).mockResolvedValue({
        data: 'wide-narrow',
        seq: 11,
        sizes: [{ offset: 0, cols: 100, rows: 30 }, { offset: 5, cols: 60, rows: 20 }],
      });
      const calls: string[] = [];
      render(<AgentTerminal agentId="agent-1" />);
      term().resize.mockImplementation(function (this: any, cols: number, rows: number) {
        this.cols = cols;
        this.rows = rows;
        calls.push(`term.resize ${cols}x${rows}`);
      });
      term().write.mockImplementation((data: string, cb?: () => void) => { calls.push(`write ${data}`); cb?.(); });
      fitAddon().fit.mockImplementation(() => calls.push('fit'));
      (window.clubhouse.pty.resize as any).mockImplementation((_id: string, c: number, r: number) => calls.push(`pty.resize ${c}x${r}`));

      await act(async () => {});
      expect(calls).toEqual([
        'term.resize 100x30',
        'write wide-',
        'term.resize 60x20',
        'write narrow',
        'fit',
        'pty.resize 60x20',
      ]);
    });

    it('does not fit or resize the PTY when mounted in a hidden container (#2323)', async () => {
      widthSpy.mockReturnValue(0);
      heightSpy.mockReturnValue(0);
      render(<AgentTerminal agentId="agent-1" />);
      await act(async () => {});
      expect(fitAddon().fit).not.toHaveBeenCalled();
      expect(window.clubhouse.pty.resize).not.toHaveBeenCalled();
    });

    it('follows a PTY resize after writing earlier output when it does not drive the size (#2322)', async () => {
      // A background window: its terminal never sends sizes, it adopts them.
      vi.spyOn(document, 'hasFocus').mockReturnValue(false);
      (window.clubhouse.pty.getBufferSnapshot as any).mockResolvedValue({
        data: '', seq: 0, sizes: [{ offset: 0, cols: 120, rows: 30 }],
      });
      render(<AgentTerminal agentId="agent-1" />);
      await act(async () => {});
      const calls: string[] = [];
      term().write.mockImplementation((data: string, cb?: () => void) => { calls.push(`write ${data}`); cb?.(); });
      term().resize.mockImplementation((c: number, r: number) => calls.push(`resize ${c}x${r}`));

      act(() => {
        mockOnDataCallback!('agent-1', 'old-size output');
        mockOnResizedCallback!('agent-1', 100, 25);
        mockOnResizedCallback!('other-agent', 10, 5);
      });
      expect(calls).toEqual(['write old-size output', 'write ', 'resize 100x25']);
    });

    it('holds live output while a PTY resize is applied, then writes it at the new size (#2359)', async () => {
      (window.clubhouse.pty.getBufferSnapshot as any).mockResolvedValue({
        data: '', seq: 0, sizes: [{ offset: 0, cols: 120, rows: 30 }],
      });
      render(<AgentTerminal agentId="agent-1" />);
      await act(async () => {});
      const calls: string[] = [];
      const parsed: Array<() => void> = [];
      // xterm parses asynchronously: callbacks run when the test says so.
      term().write.mockImplementation((data: string, cb?: () => void) => {
        calls.push(`write ${data}`);
        if (cb) parsed.push(cb);
      });
      term().resize.mockImplementation((c: number, r: number) => calls.push(`resize ${c}x${r}`));

      act(() => {
        mockOnResizedCallback!('agent-1', 100, 25);
        mockOnDataCallback!('agent-1', 'new-size output');
      });
      expect(calls).toEqual(['write ']);
      act(() => { parsed.shift()!(); });
      expect(calls).toEqual(['write ', 'resize 100x25', 'write new-size output']);
    });

    it('requests buffer content on mount', () => {
      render(<AgentTerminal agentId="agent-1" />);
      expect(window.clubhouse.pty.getBufferSnapshot).toHaveBeenCalledWith('agent-1');
    });

    it('loads clipboard settings on mount', () => {
      const loadSettings = vi.fn();
      useClipboardSettingsStore.setState({ loadSettings });
      render(<AgentTerminal agentId="agent-1" />);
      expect(loadSettings).toHaveBeenCalled();
    });
  });

  describe('PTY communication', () => {
    it('subscribes to PTY onData events', () => {
      render(<AgentTerminal agentId="agent-1" />);
      expect(window.clubhouse.pty.onData).toHaveBeenCalled();
    });

    it('subscribes to PTY onExit events', () => {
      render(<AgentTerminal agentId="agent-1" />);
      expect(window.clubhouse.pty.onExit).toHaveBeenCalled();
    });

    it('forwards terminal input to PTY write', () => {
      render(<AgentTerminal agentId="agent-1" />);
      const onDataCb = term().onData.mock.calls[0][0];
      onDataCb('test input');
      expect(window.clubhouse.pty.write).toHaveBeenCalledWith('agent-1', 'test input');
    });

    it('writes PTY data to terminal for matching agentId after buffer replay', async () => {
      render(<AgentTerminal agentId="agent-1" />);
      // Flush the getBuffer() microtask so bufferReplayed is set
      await act(async () => {});
      expect(mockOnDataCallback).toBeDefined();
      act(() => { mockOnDataCallback!('agent-1', 'hello world'); });
      expect(term().write).toHaveBeenCalledWith('hello world');
    });

    it('gates onData until buffer replay completes to prevent double-display', async () => {
      // Simulate the snapshot fetch resolving with a delay
      let resolveBuffer: (val: string) => void;
      (window.clubhouse.pty.getBufferSnapshot as any).mockReturnValue(
        new Promise((r) => { resolveBuffer = (data: string) => r({ data, seq: 0 }); })
      );

      render(<AgentTerminal agentId="agent-1" />);
      term().write.mockClear();

      // Send data via onData BEFORE buffer resolves — should be queued, not written yet
      act(() => { mockOnDataCallback!('agent-1', 'live data'); });
      expect(term().write).not.toHaveBeenCalledWith('live data');

      // Now resolve the buffer — queued data should be replayed after snapshot
      await act(async () => { resolveBuffer!('buffered output'); });
      expect(term().write).toHaveBeenCalledWith('buffered output', expect.any(Function));
      expect(term().write).toHaveBeenCalledWith('live data', expect.any(Function));

      // Data arriving AFTER buffer replay should pass through
      act(() => { mockOnDataCallback!('agent-1', 'new data'); });
      expect(term().write).toHaveBeenCalledWith('new data');
    });

    it('queues multiple live data chunks during buffer fetch and replays in order', async () => {
      let resolveBuffer: (val: string) => void;
      (window.clubhouse.pty.getBufferSnapshot as any).mockReturnValue(
        new Promise((r) => { resolveBuffer = (data: string) => r({ data, seq: 0 }); })
      );

      render(<AgentTerminal agentId="agent-1" />);
      term().write.mockClear();

      // Send multiple chunks before buffer resolves
      act(() => { mockOnDataCallback!('agent-1', 'chunk1'); });
      act(() => { mockOnDataCallback!('agent-1', 'chunk2'); });
      act(() => { mockOnDataCallback!('agent-1', 'chunk3'); });
      expect(term().write).not.toHaveBeenCalled();

      // Resolve buffer — snapshot, then all queued chunks in order (one batch)
      await act(async () => { resolveBuffer!('snapshot'); });
      const writeCalls = term().write.mock.calls.map((c: unknown[]) => c[0]);
      expect(writeCalls).toEqual(['snapshot', 'chunk1chunk2chunk3']);
    });

    it('drops live chunks already contained in the snapshot (seq <= snapshot seq)', async () => {
      let resolveSnapshot!: (v: { data: string; seq: number }) => void;
      (window.clubhouse.pty.getBufferSnapshot as any).mockReturnValue(
        new Promise((r) => { resolveSnapshot = r; }),
      );

      render(<AgentTerminal agentId="agent-1" />);
      term().write.mockClear();

      // Output 'abc' (seq 0→3) and 'def' (3→6) arrive while the snapshot is
      // in flight; the snapshot was taken after both and contains them.
      act(() => { mockOnDataCallback!('agent-1', 'abc', 3); });
      act(() => { mockOnDataCallback!('agent-1', 'def', 6); });

      await act(async () => { resolveSnapshot({ data: 'abcdef', seq: 6 }); });
      const writeCalls = term().write.mock.calls.map((c: unknown[]) => c[0]);
      expect(writeCalls).toEqual(['abcdef']);
    });

    it('drops a live chunk that arrives after the snapshot but is already in it', async () => {
      // Main batches PTY.DATA for ~16ms; the snapshot can be taken inside
      // that window, so the merged chunk is delivered after the reply.
      (window.clubhouse.pty.getBufferSnapshot as any).mockResolvedValue({ data: 'hello world', seq: 11 });
      render(<AgentTerminal agentId="agent-1" />);
      await act(async () => {});
      term().write.mockClear();

      act(() => { mockOnDataCallback!('agent-1', 'world', 11); });
      expect(term().write).not.toHaveBeenCalled();

      act(() => { mockOnDataCallback!('agent-1', '!', 12); });
      expect(term().write).toHaveBeenCalledWith('!');
    });

    it('writes only the unseen suffix of a chunk straddling the snapshot boundary', async () => {
      let resolveSnapshot!: (v: { data: string; seq: number }) => void;
      (window.clubhouse.pty.getBufferSnapshot as any).mockReturnValue(
        new Promise((r) => { resolveSnapshot = r; }),
      );

      render(<AgentTerminal agentId="agent-1" />);
      term().write.mockClear();

      // Merged chunk spans seq 4→10; the snapshot only includes up to 7.
      act(() => { mockOnDataCallback!('agent-1', 'efghij', 10); });
      await act(async () => { resolveSnapshot({ data: 'abcdefg', seq: 7 }); });

      const writeCalls = term().write.mock.calls.map((c: unknown[]) => c[0]);
      expect(writeCalls).toEqual(['abcdefg', 'hij']);
    });

    it('forwards xterm binary input (legacy mouse reports) via writeBinary', () => {
      render(<AgentTerminal agentId="agent-1" />);
      expect(term().onBinary).toHaveBeenCalled();
      const onBinaryCb = term().onBinary.mock.calls[0][0];
      // X10 mouse report at col 200: coordinate byte 32+200 = 0xE8 (> 0x7F)
      const report = '\x1b[M' + String.fromCharCode(32, 32 + 200, 32 + 5);
      onBinaryCb(report);
      expect(window.clubhouse.pty.writeBinary).toHaveBeenCalledWith('agent-1', report);
      expect(window.clubhouse.pty.write).not.toHaveBeenCalled();
    });

    it('forwards remote binary input over the byte-preserving channel, never as text', () => {
      render(<AgentTerminal agentId="remote||sat-1||agent-1" />);
      const onBinaryCb = term().onBinary.mock.calls[0][0];
      const report = '\x1b[M ' + String.fromCharCode(0xe8) + '!';
      onBinaryCb(report);
      expect(g.__annexMockState.sendPtyBinary).toHaveBeenCalledWith('sat-1', 'agent-1', report);
      expect(g.__annexMockState.sendPtyInput).not.toHaveBeenCalled();
      expect(window.clubhouse.pty.writeBinary).not.toHaveBeenCalled();
    });

    it('ignores PTY data for other agentIds', () => {
      render(<AgentTerminal agentId="agent-1" />);
      term().write.mockClear();
      act(() => { mockOnDataCallback!('agent-2', 'other agent data'); });
      expect(term().write).not.toHaveBeenCalledWith('other agent data');
    });

    it('writes reset sequences on exit for matching agent', () => {
      render(<AgentTerminal agentId="agent-1" />);
      act(() => { mockOnExitCallback!('agent-1', 0); });
      expect(term().write).toHaveBeenCalledWith(expect.stringContaining('\x1b[?1049l'));
    });
  });

  describe('cleanup on unmount', () => {
    it('removes PTY listeners on unmount', () => {
      const { unmount } = render(<AgentTerminal agentId="agent-1" />);
      unmount();
      expect(mockRemoveDataListener).toHaveBeenCalled();
      expect(mockRemoveExitListener).toHaveBeenCalled();
    });

    it('disconnects ResizeObserver on unmount', () => {
      const { unmount } = render(<AgentTerminal agentId="agent-1" />);
      unmount();
      expect(mockDisconnect).toHaveBeenCalled();
    });

    it('disposes terminal on unmount', () => {
      const { unmount } = render(<AgentTerminal agentId="agent-1" />);
      unmount();
      expect(term().dispose).toHaveBeenCalled();
    });
  });

  describe('theme updates', () => {
    it('updates terminal theme when theme store changes', () => {
      render(<AgentTerminal agentId="agent-1" />);
      const newTheme = { background: '#111', foreground: '#eee' };
      act(() => {
        useThemeStore.setState({ theme: { terminal: newTheme } as any });
      });
      expect(term().options.theme).toEqual(newTheme);
    });
  });

  describe('gradient transparency', () => {
    it('uses transparent background when gradient is active', () => {
      useThemeStore.setState({
        theme: {
          terminal: { background: '#000', foreground: '#fff' },
          gradients: { background: 'linear-gradient(#1e1e2e, #000)' },
        } as any,
        experimentalGradients: true,
      });
      render(<AgentTerminal agentId="agent-1" />);
      expect(term().options.theme).toEqual({ background: 'rgba(0, 0, 0, 0)', foreground: '#fff' });
    });

    it('uses normal background when gradient is not active', () => {
      useThemeStore.setState({
        theme: {
          terminal: { background: '#000', foreground: '#fff' },
          gradients: { background: 'linear-gradient(#1e1e2e, #000)' },
        } as any,
        experimentalGradients: false,
      });
      render(<AgentTerminal agentId="agent-1" />);
      expect(term().options.theme).toEqual({ background: '#000', foreground: '#fff' });
    });

    it('uses normal background when no gradient background is defined', () => {
      useThemeStore.setState({
        theme: {
          terminal: { background: '#000', foreground: '#fff' },
        } as any,
        experimentalGradients: true,
      });
      render(<AgentTerminal agentId="agent-1" />);
      expect(term().options.theme).toEqual({ background: '#000', foreground: '#fff' });
    });

    it('live-updates to transparent when gradient is toggled on', () => {
      render(<AgentTerminal agentId="agent-1" />);
      act(() => {
        useThemeStore.setState({
          theme: {
            terminal: { background: '#000', foreground: '#fff' },
            gradients: { background: 'linear-gradient(#1e1e2e, #000)' },
          } as any,
          experimentalGradients: true,
        });
      });
      expect(term().options.theme).toEqual({ background: 'rgba(0, 0, 0, 0)', foreground: '#fff' });
    });
  });

  describe('experimental mono font', () => {
    it('updates terminal fontFamily when experimental mono font is set', () => {
      render(<AgentTerminal agentId="agent-1" />);
      act(() => {
        useThemeStore.setState({
          theme: {
            terminal: { background: '#000', foreground: '#fff' },
            fonts: { mono: "'Fira Code', monospace" },
          } as any,
          experimentalGradients: true,
        });
      });
      expect(term().options.fontFamily).toBe("'Fira Code', monospace");
    });

    it('does not update fontFamily when experimentalGradients is off', () => {
      render(<AgentTerminal agentId="agent-1" />);
      act(() => {
        useThemeStore.setState({
          theme: {
            terminal: { background: '#000', foreground: '#fff' },
            fonts: { mono: "'Fira Code', monospace" },
          } as any,
          experimentalGradients: false,
        });
      });
      expect(term().options.fontFamily).toBeUndefined();
    });
  });

  describe('focus behavior', () => {
    it('focuses terminal when focused prop is true', () => {
      render(<AgentTerminal agentId="agent-1" focused={true} />);
      expect(term().focus).toHaveBeenCalled();
    });

    it('re-focuses terminal on mousedown for focus recovery', () => {
      render(<AgentTerminal agentId="agent-1" focused={true} />);
      term().focus.mockClear();
      fireEvent.mouseDown(screen.getByTestId('agent-terminal'));
      expect(term().focus).toHaveBeenCalled();
    });
  });

  describe('focus recovery', () => {
    // jsdom's document.hasFocus() returns false by default, which the
    // blur watchdog (correctly) reads as "window lost focus, don't
    // steal focus back".  Positive-path tests here need a focused
    // window; the one negative test that specifically exercises the
    // window-blur path overrides hasFocus locally.
    let originalHasFocus: typeof document.hasFocus;
    beforeEach(() => {
      originalHasFocus = document.hasFocus.bind(document);
      Object.defineProperty(document, 'hasFocus', {
        configurable: true, value: () => true,
      });
    });
    afterEach(() => {
      Object.defineProperty(document, 'hasFocus', {
        configurable: true, value: originalHasFocus,
      });
    });

    function helperTextarea(): HTMLTextAreaElement {
      const t = screen.getByTestId('agent-terminal')
        .querySelector('.xterm-helper-textarea') as HTMLTextAreaElement;
      expect(t).toBeTruthy();
      return t;
    }

    function fireBlur(target: HTMLElement, relatedTarget: EventTarget | null = null): void {
      // fireEvent.blur drops relatedTarget on some jsdom versions; dispatch
      // a real FocusEvent directly so the watchdog sees the init dict.
      target.dispatchEvent(new FocusEvent('blur', { bubbles: true, relatedTarget }));
    }

    it('re-focuses xterm when helper textarea blurs to null while focused', async () => {
      render(<AgentTerminal agentId="agent-1" focused={true} />);
      // Flush the initial focus on mount so we measure only blur-watchdog calls.
      await act(async () => {});
      term().focus.mockClear();

      // A blur to nothing (relatedTarget === null) is the classic wedge:
      // xterm lost focus during a reflow / theme swap / mouse-tracking race.
      fireBlur(helperTextarea(), null);

      // The refocus is deferred via queueMicrotask — flush microtasks.
      await act(async () => { await Promise.resolve(); });
      expect(term().focus).toHaveBeenCalled();
    });

    it('does not re-focus when the user blurs to a different element', async () => {
      render(<AgentTerminal agentId="agent-1" focused={true} />);
      await act(async () => {});
      term().focus.mockClear();

      // Simulate the user tabbing/clicking to a real element — respect that.
      const other = document.createElement('button');
      document.body.appendChild(other);
      fireBlur(helperTextarea(), other);

      await act(async () => { await Promise.resolve(); });
      expect(term().focus).not.toHaveBeenCalled();

      document.body.removeChild(other);
    });

    it('does not re-focus when this pane is not the focused one', async () => {
      // Several AgentTerminals mount at once (hub panes, popouts); only the
      // focused pane should recover its own xterm — otherwise we would steal
      // focus from whichever pane the user is actually using.
      render(<AgentTerminal agentId="agent-1" focused={false} />);
      await act(async () => {});
      term().focus.mockClear();

      fireBlur(helperTextarea(), null);

      await act(async () => { await Promise.resolve(); });
      expect(term().focus).not.toHaveBeenCalled();
    });

    it('does not re-focus when the window has lost OS focus', async () => {
      render(<AgentTerminal agentId="agent-1" focused={true} />);
      await act(async () => {});
      term().focus.mockClear();

      // Simulate cmd-tab / window-blur.  jsdom's hasFocus is non-configurable
      // via vi.spyOn in some versions; override with defineProperty instead.
      const originalHasFocus = document.hasFocus.bind(document);
      Object.defineProperty(document, 'hasFocus', {
        configurable: true, value: () => false,
      });
      try {
        fireBlur(helperTextarea(), null);
        await act(async () => { await Promise.resolve(); });
        expect(term().focus).not.toHaveBeenCalled();
      } finally {
        Object.defineProperty(document, 'hasFocus', {
          configurable: true, value: originalHasFocus,
        });
      }
    });

    it('re-focuses on FOCUS_ACTIVE_TERMINAL_EVENT when focused', async () => {
      render(<AgentTerminal agentId="agent-1" focused={true} />);
      await act(async () => {});
      term().focus.mockClear();

      act(() => {
        window.dispatchEvent(new CustomEvent(FOCUS_ACTIVE_TERMINAL_EVENT));
      });
      expect(term().focus).toHaveBeenCalled();
    });

    it('does not re-focus on FOCUS_ACTIVE_TERMINAL_EVENT when unfocused', async () => {
      // The shortcut is global; multiple AgentTerminals may be mounted — only
      // the focused one should respond to the escape hatch.
      render(<AgentTerminal agentId="agent-1" focused={false} />);
      await act(async () => {});
      term().focus.mockClear();

      act(() => {
        window.dispatchEvent(new CustomEvent(FOCUS_ACTIVE_TERMINAL_EVENT));
      });
      expect(term().focus).not.toHaveBeenCalled();
    });

    it('re-focuses after a theme swap when focused', async () => {
      render(<AgentTerminal agentId="agent-1" focused={true} />);
      await act(async () => {});
      term().focus.mockClear();

      act(() => {
        useThemeStore.setState({
          theme: { terminal: { background: '#111', foreground: '#eee' } } as any,
        });
      });
      expect(term().focus).toHaveBeenCalled();
    });

    it('does not re-focus after a theme swap when unfocused', async () => {
      // Background panes also receive theme updates; they must not steal focus.
      render(<AgentTerminal agentId="agent-1" focused={false} />);
      await act(async () => {});
      term().focus.mockClear();

      act(() => {
        useThemeStore.setState({
          theme: { terminal: { background: '#111', foreground: '#eee' } } as any,
        });
      });
      expect(term().focus).not.toHaveBeenCalled();
    });

    it('re-focuses after experimental mono font swap when focused', async () => {
      render(<AgentTerminal agentId="agent-1" focused={true} />);
      await act(async () => {});
      term().focus.mockClear();

      act(() => {
        useThemeStore.setState({
          theme: {
            terminal: { background: '#000', foreground: '#fff' },
            fonts: { mono: "'Fira Code', monospace" },
          } as any,
          experimentalGradients: true,
        });
      });
      expect(term().focus).toHaveBeenCalled();
    });

    it('re-focuses after buffer replay completes when focused', async () => {
      (window.clubhouse.pty.getBufferSnapshot as any).mockResolvedValue({ data: 'replayed output', seq: 15 });
      render(<AgentTerminal agentId="agent-1" focused={true} />);
      term().focus.mockClear();

      // Flush the getBuffer promise chain that runs replay then refocus.
      await act(async () => {});
      expect(term().focus).toHaveBeenCalled();
    });
  });

  describe('clipboard', () => {
    it('attaches clipboard handlers when clipboardCompat is true', () => {
      useClipboardSettingsStore.setState({ clipboardCompat: true });
      render(<AgentTerminal agentId="agent-1" />);
      expect(g.__testAttachClipboard).toHaveBeenCalled();
    });

    it('drops a paste that ends after the view moved to another remote agent', async () => {
      useClipboardSettingsStore.setState({ clipboardCompat: true });
      const view = render(<AgentTerminal agentId="remote||sat-1||agent-1" />);
      const pasteIntoFirst = g.__testAttachClipboard.mock.calls[0][2];
      pasteIntoFirst('early');
      expect(g.__annexMockState.sendPtyInput.mock.calls).toEqual([['sat-1', 'agent-1', 'early']]);
      view.rerender(<AgentTerminal agentId="remote||sat-1||agent-2" />);
      pasteIntoFirst('late');
      expect(g.__annexMockState.sendPtyInput).toHaveBeenCalledTimes(1);
      await act(async () => {});
    });

    it('does not attach clipboard handlers when clipboardCompat is false', () => {
      useClipboardSettingsStore.setState({ clipboardCompat: false });
      render(<AgentTerminal agentId="agent-1" />);
      expect(g.__testAttachClipboard).not.toHaveBeenCalled();
    });
  });

  describe('container rendering', () => {
    it('renders a container div with padding', () => {
      const { container } = render(<AgentTerminal agentId="agent-1" />);
      const terminalDiv = container.querySelector('[data-testid="agent-terminal"]') as HTMLElement;
      expect(terminalDiv.style.padding).toBe('8px');
    });
  });

  describe('windowsPty for remote terminals (#2352)', () => {
    const satellite = (ptyHost?: unknown) => ({ id: 'sat-1', snapshot: ptyHost ? { ptyHost } : {} });

    it('passes a Windows satellite\'s pty backend to xterm', async () => {
      g.__annexMockState.satellites = [satellite({ platform: 'win32', ptyBackend: 'conpty', windowsBuild: 22631 })];
      await act(async () => { render(<AgentTerminal agentId="remote||sat-1||agent-1" />); });
      expect(g.__testTerminal.options.windowsPty).toEqual({ backend: 'conpty', buildNumber: 22631 });
    });

    it('gives no hint for a non-Windows satellite', async () => {
      g.__annexMockState.satellites = [satellite({ platform: 'darwin', ptyBackend: null })];
      await act(async () => { render(<AgentTerminal agentId="remote||sat-1||agent-1" />); });
      expect(g.__testTerminal.options.windowsPty?.backend).toBeUndefined();
    });

    it('gives no hint for an older satellite that does not report ptyHost', async () => {
      g.__annexMockState.satellites = [satellite()];
      await act(async () => { render(<AgentTerminal agentId="remote||sat-1||agent-1" />); });
      expect(g.__testTerminal.options.windowsPty?.backend).toBeUndefined();
    });

    it('does not apply a satellite\'s backend to a local terminal', async () => {
      g.__annexMockState.satellites = [satellite({ platform: 'win32', ptyBackend: 'conpty' })];
      await act(async () => { render(<AgentTerminal agentId="agent-1" />); });
      expect(g.__testTerminal.options.windowsPty).toBeUndefined();
    });
  });

  describe('remote file drop banner', () => {
    function remoteDropFixture() {
      // An available selected host is distinct from whether its original stream supports file drops.
      g.__annexMockState.satellites = [{ id: 'sat-1', fingerprint: 'drop-host', state: 'connected', connectionGeneration: 1 }];
      const intent = { version: 1 as const, intent: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' };
      const admission = { version: 1 as const, operation: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', admission: 'a'.repeat(64) };
      const port = {
        terminalDropCapture: vi.fn(async () => intent), terminalDropBegin: vi.fn(async () => admission), terminalDropChunk: vi.fn(async () => {}),
        terminalDropCommit: vi.fn(async () => ({ version: 1 as const, operation: admission.operation, state: 'inserted' as const, files: 1 })), terminalDropStatus: vi.fn(),
      };
      Object.assign(window.clubhouse.annexClient, port);
      window.clubhouse.getPathForFile = vi.fn(() => '/controller/private/test.txt');
      const file = new File(['dummy'], 'test.txt', { type: 'text/plain' });
      const read = vi.fn(async () => new Uint8Array([100, 117, 109, 109, 121]).buffer);
      Object.defineProperty(file, 'arrayBuffer', { value: read });
      const files = Object.assign([file], { item: (i: number) => [file][i] });
      return { ...port, intent, admission, read, dataTransfer: { types: ['Files'], files, dropEffect: '' } };
    }
    it('shows truthful unavailable feedback for a remote stream without file-drop support, without reading/transmitting controller paths', async () => {
      const fixture = remoteDropFixture(); fixture.terminalDropCapture.mockRejectedValueOnce(new Error('annex_stream_scope_unavailable'));
      await act(async () => { render(<AgentTerminal agentId="remote||sat-1||agent-1" />); });
      const wrapper = screen.getByTestId('agent-terminal').parentElement!;
      await act(async () => { fireEvent.dragOver(wrapper, { dataTransfer: fixture.dataTransfer }); fireEvent.drop(wrapper, { dataTransfer: fixture.dataTransfer }); });
      expect(screen.getByRole('status')).toHaveTextContent('File drop is not supported or not currently available on this host.');
      expect(fixture.terminalDropCapture).toHaveBeenCalledExactlyOnceWith('drop-host', 'agent-1');
      expect(fixture.read).not.toHaveBeenCalled(); expect(fixture.terminalDropBegin).not.toHaveBeenCalled(); expect(fixture.terminalDropCommit).not.toHaveBeenCalled();
      expect(window.clubhouse.getPathForFile).not.toHaveBeenCalled(); expect(window.clubhouse.pty.write).not.toHaveBeenCalled(); expect(g.__annexMockState.sendPtyInput).not.toHaveBeenCalled();
    });
    it('uploads bytes once through a ready remote stream and reports insertion without transmitting a controller path or submitting input', async () => {
      const fixture = remoteDropFixture(), originalCrypto = globalThis.crypto; vi.stubGlobal('crypto', webcrypto);
      try {
        await act(async () => { render(<AgentTerminal agentId="remote||sat-1||agent-1" />); });
        const wrapper = screen.getByTestId('agent-terminal').parentElement!;
        await act(async () => { fireEvent.dragOver(wrapper, { dataTransfer: fixture.dataTransfer }); fireEvent.drop(wrapper, { dataTransfer: fixture.dataTransfer }); });
        await act(async () => { await vi.waitFor(() => expect(fixture.terminalDropCommit).toHaveBeenCalledTimes(1)); });
        expect(screen.getByRole('status')).toHaveTextContent('Files inserted. Paths remain available for 30 minutes.');
        expect(fixture.terminalDropCapture).toHaveBeenCalledExactlyOnceWith('drop-host', 'agent-1');
        expect(fixture.terminalDropBegin).toHaveBeenCalledExactlyOnceWith('drop-host', 'agent-1', fixture.intent, { version: 1, files: [{ name: 'test.txt', bytes: 5, digest: expect.stringMatching(/^[a-f0-9]{64}$/) }] });
        expect(fixture.terminalDropChunk).toHaveBeenCalledExactlyOnceWith('drop-host', fixture.admission, 0, 0, 'ZHVtbXk=');
        expect(fixture.terminalDropCommit).toHaveBeenCalledExactlyOnceWith('drop-host', fixture.admission); expect(fixture.terminalDropStatus).not.toHaveBeenCalled();
        expect(window.clubhouse.getPathForFile).not.toHaveBeenCalled(); expect(JSON.stringify(fixture.terminalDropBegin.mock.calls)).not.toContain('/controller/');
        expect(window.clubhouse.pty.write).not.toHaveBeenCalled(); expect(g.__annexMockState.sendPtyInput).not.toHaveBeenCalled();
      } finally { vi.stubGlobal('crypto', originalCrypto); }
    });

  });

  describe('scroll-to-bottom button', () => {
    /** Set the mock buffer's scroll state and fire xterm's onScroll. */
    function scrollTo(viewportY: number, baseY: number) {
      term().buffer.active.viewportY = viewportY;
      term().buffer.active.baseY = baseY;
      const onScrollCb = term().onScroll.mock.calls[0][0];
      act(() => { onScrollCb(viewportY); });
    }

    it('subscribes to xterm onScroll rather than the DOM viewport', () => {
      render(<AgentTerminal agentId="agent-1" />);
      expect(term().onScroll).toHaveBeenCalled();
    });

    it('does not show scroll-to-bottom button when at bottom', () => {
      render(<AgentTerminal agentId="agent-1" />);
      scrollTo(100, 100);
      expect(screen.queryByTestId('scroll-to-bottom')).toBeNull();
    });

    it('shows scroll-to-bottom button when scrolled up', () => {
      render(<AgentTerminal agentId="agent-1" />);
      scrollTo(40, 100);
      expect(screen.getByTestId('scroll-to-bottom')).toBeInTheDocument();
    });

    it('hides scroll-to-bottom button when user scrolls to bottom', () => {
      render(<AgentTerminal agentId="agent-1" />);
      scrollTo(40, 100);
      expect(screen.getByTestId('scroll-to-bottom')).toBeInTheDocument();

      scrollTo(100, 100);
      expect(screen.queryByTestId('scroll-to-bottom')).toBeNull();
    });

    it('clicking scroll-to-bottom calls term.scrollToBottom()', () => {
      render(<AgentTerminal agentId="agent-1" />);
      scrollTo(40, 100);

      fireEvent.click(screen.getByTestId('scroll-to-bottom'));

      expect(term().scrollToBottom).toHaveBeenCalled();
      expect(screen.queryByTestId('scroll-to-bottom')).toBeNull();
    });

    it('re-evaluates on buffer change (alternate screen has no scrollback)', () => {
      render(<AgentTerminal agentId="agent-1" />);
      scrollTo(40, 100);
      expect(screen.getByTestId('scroll-to-bottom')).toBeInTheDocument();

      term().buffer.active.viewportY = 0;
      term().buffer.active.baseY = 0;
      const onBufferChangeCb = term().buffer.onBufferChange.mock.calls.at(-1)[0];
      act(() => { onBufferChangeCb(); });
      expect(screen.queryByTestId('scroll-to-bottom')).toBeNull();
    });

    it('does not show scroll-to-bottom button during resume', () => {
      useAgentStore.setState({
        agents: {
          'agent-1': {
            id: 'agent-1', projectId: 'proj-1', name: 'test',
            kind: 'durable', status: 'running', color: 'indigo',
            resuming: true,
          },
        },
        clearResuming: vi.fn(),
      });

      render(<AgentTerminal agentId="agent-1" />);
      scrollTo(40, 100);

      // Button hidden during resume even when scrolled up
      expect(screen.queryByTestId('scroll-to-bottom')).toBeNull();
      // But the resume overlay should be visible
      expect(screen.getByTestId('resume-overlay')).toBeInTheDocument();
    });
  });

  describe('fit sizing', () => {
    it('mounts xterm in an unpadded host inside the padded container', () => {
      render(<AgentTerminal agentId="agent-1" />);
      const container = screen.getByTestId('agent-terminal');
      const host = term().open.mock.calls[0][0] as HTMLElement;
      // FitAddon measures the xterm element's parent; that parent must not
      // carry the padding or the padding is counted as terminal rows.
      expect(host).not.toBe(container);
      expect(host.parentElement).toBe(container);
      expect(host.style.padding).toBe('');
      expect(container.style.padding).toBe('8px');
    });
  });

  describe('resume overlay', () => {
    function setResuming(resuming: boolean) {
      useAgentStore.setState({
        agents: {
          'agent-1': {
            id: 'agent-1',
            projectId: 'proj-1',
            name: 'test',
            kind: 'durable',
            status: 'running',
            color: 'indigo',
            resuming: resuming || undefined,
          },
        },
        clearResuming: vi.fn(),
      });
    }

    it('shows resume overlay when agent.resuming is true', () => {
      setResuming(true);
      render(<AgentTerminal agentId="agent-1" />);
      expect(screen.getByTestId('resume-overlay')).toBeInTheDocument();
      expect(screen.getByText('Resuming session...')).toBeInTheDocument();
    });

    it('does not show resume overlay when agent.resuming is falsy', () => {
      setResuming(false);
      render(<AgentTerminal agentId="agent-1" />);
      expect(screen.queryByTestId('resume-overlay')).toBeNull();
    });

    it('clears resuming after PTY data settles', () => {
      vi.useFakeTimers();
      const clearResuming = vi.fn();
      useAgentStore.setState({
        agents: {
          'agent-1': {
            id: 'agent-1', projectId: 'proj-1', name: 'test',
            kind: 'durable', status: 'running', color: 'indigo',
            resuming: true,
          },
        },
        clearResuming,
      });

      // onData is called multiple times (main effect + resume effect)
      // Capture all callbacks
      const dataCallbacks: Array<(id: string, data: string) => void> = [];
      (window.clubhouse.pty.onData as any).mockImplementation((cb: any) => {
        dataCallbacks.push(cb);
        return vi.fn();
      });

      render(<AgentTerminal agentId="agent-1" />);

      // Simulate PTY data burst then silence
      act(() => {
        for (const cb of dataCallbacks) {
          cb('agent-1', 'replay data');
        }
      });

      // Not cleared yet — settle timer hasn't fired
      expect(clearResuming).not.toHaveBeenCalled();

      // Advance past the settle timeout (1500ms)
      act(() => { vi.advanceTimersByTime(1500); });
      expect(clearResuming).toHaveBeenCalledWith('agent-1');

      vi.useRealTimers();
    });

    it('clears resuming via fallback timer if no data arrives', () => {
      vi.useFakeTimers();
      const clearResuming = vi.fn();
      useAgentStore.setState({
        agents: {
          'agent-1': {
            id: 'agent-1', projectId: 'proj-1', name: 'test',
            kind: 'durable', status: 'running', color: 'indigo',
            resuming: true,
          },
        },
        clearResuming,
      });

      render(<AgentTerminal agentId="agent-1" />);

      // No PTY data at all — fallback timer at 10s
      act(() => { vi.advanceTimersByTime(10_000); });
      expect(clearResuming).toHaveBeenCalledWith('agent-1');

      vi.useRealTimers();
    });

    it('triggers a re-fit after resume finishes', async () => {
      useAgentStore.setState({
        agents: {
          'agent-1': {
            id: 'agent-1', projectId: 'proj-1', name: 'test',
            kind: 'durable', status: 'running', color: 'indigo',
            resuming: true,
          },
        },
        clearResuming: vi.fn(),
      });

      const dataCallbacks: Array<(id: string, data: string) => void> = [];
      (window.clubhouse.pty.onData as any).mockImplementation((cb: any) => {
        dataCallbacks.push(cb);
        return vi.fn();
      });

      render(<AgentTerminal agentId="agent-1" />);
      // Let the mount replay finish before faking timers.
      await act(async () => {});
      // Fake only timeouts: the stubbed requestAnimationFrame must stay synchronous.
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });

      // Clear fit calls from initialization
      fitAddon().fit.mockClear();
      (window.clubhouse.pty.resize as any).mockClear();

      // Trigger data then let it settle
      act(() => {
        for (const cb of dataCallbacks) cb('agent-1', 'data');
      });
      act(() => { vi.advanceTimersByTime(1500); });

      // Re-fit should have been called after resume finished
      expect(fitAddon().fit).toHaveBeenCalled();
      expect(window.clubhouse.pty.resize).toHaveBeenCalledWith('agent-1', 80, 24);

      vi.useRealTimers();
    });
  });

  describe('zone theme override', () => {
    it('uses zone theme terminal colors when zoneThemeId is provided', () => {
      render(<AgentTerminal agentId="agent-1" zoneThemeId="catppuccin-latte" />);
      expect(term().options.theme).toEqual({ background: '#eff1f5', foreground: '#4c4f69' });
    });

    it('falls back to global theme when zoneThemeId is unknown', () => {
      render(<AgentTerminal agentId="agent-1" zoneThemeId="nonexistent-theme" />);
      expect(term().options.theme).toEqual({ background: '#000', foreground: '#fff' });
    });

    it('live-updates terminal colors when zoneThemeId changes', () => {
      const { rerender } = render(<AgentTerminal agentId="agent-1" />);
      expect(term().options.theme).toEqual({ background: '#000', foreground: '#fff' });

      rerender(<AgentTerminal agentId="agent-1" zoneThemeId="catppuccin-latte" />);
      expect(term().options.theme).toEqual({ background: '#eff1f5', foreground: '#4c4f69' });
    });

    it('does not use transparent background for zone-themed terminal even with gradient', () => {
      useThemeStore.setState({
        theme: {
          terminal: { background: '#000', foreground: '#fff' },
          gradients: { background: 'linear-gradient(#1e1e2e, #000)' },
        } as any,
        experimentalGradients: true,
      });
      render(<AgentTerminal agentId="agent-1" zoneThemeId="catppuccin-latte" />);
      // Zone theme should use its own background, not transparent
      expect(term().options.theme).toEqual({ background: '#eff1f5', foreground: '#4c4f69' });
    });
  });

  // Write batching tests are in AgentTerminal.batching.test.tsx
  // (isolated to avoid rAF mock lifecycle conflicts with resume overlay tests)

  describe('lazy xterm async first mount', () => {
    it('attaches scroll-to-bottom tracking after the xterm chunk finishes loading', async () => {
      _resetXtermLoaderForTesting();
      g.__testTerminal = null;
      try {
        render(<AgentTerminal agentId="agent-lazy-scroll" />);
        expect(term()).toBeNull();

        await act(async () => { await preloadXterm(); });

        expect(term()).not.toBeNull();
        expect(term().onScroll).toHaveBeenCalledTimes(1);
        expect(term().buffer.onBufferChange).toHaveBeenCalled();
      } finally {
        await preloadXterm();
      }
    });
  });
});
