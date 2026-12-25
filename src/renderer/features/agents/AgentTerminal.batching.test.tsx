/**
 * Write-batching tests for AgentTerminal.
 *
 * Isolated in a separate file to avoid rAF mock lifecycle conflicts with
 * other AgentTerminal tests (specifically the resume overlay tests that use
 * vi.useFakeTimers, which corrupts vi.stubGlobal rAF state via restoreMocks).
 */
import { render, act } from '@testing-library/react';
import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from 'vitest';
import { preloadXterm } from '../terminal/useXtermHost';
import { Terminal as HeadlessTerminal } from '@xterm/headless';
import { useThemeStore } from '../../stores/themeStore';
import { useAgentStore } from '../../stores/agentStore';
import { useClipboardSettingsStore } from '../../stores/clipboardSettingsStore';

// Shared state holders for mock instances
const g = globalThis as any;
g.__testTerminal = null;
g.__testFitAddon = null;
g.__testAttachClipboard = vi.fn().mockReturnValue(vi.fn());
g.__satelliteBusListener = null;
g.__satelliteBusUnsubscribe = vi.fn();

vi.mock('@xterm/xterm', () => {
  class Terminal {
    loadAddon = vi.fn();
    open = vi.fn().mockImplementation((container: HTMLElement) => {
      const viewport = document.createElement('div');
      viewport.classList.add('xterm-viewport');
      Object.defineProperty(viewport, 'scrollHeight', { value: 200, configurable: true, writable: true });
      Object.defineProperty(viewport, 'clientHeight', { value: 200, configurable: true, writable: true });
      viewport.scrollTop = 0;
      container.appendChild(viewport);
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
    satellitePtyDataBus: {
      on: (cb: (satId: string, agentId: string, data: string) => void) => {
        g.__satelliteBusListener = cb;
        return g.__satelliteBusUnsubscribe;
      },
    },
  };
});

vi.mock('../../themes', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../themes')>();
  return { ...actual };
});

vi.mock('../../stores/remoteProjectStore', () => ({
  isRemoteAgentId: (id: string) => id.startsWith('remote||'),
  parseNamespacedId: (id: string) => {
    if (!id.startsWith('remote||')) return null;
    const parts = id.split('||');
    return { satelliteId: parts[1], agentId: parts[2] };
  },
}));

import { AgentTerminal } from './AgentTerminal';
import { rendererLog } from '../../plugins/renderer-logger';
import { _resetRenderDiagnosticsForTests } from '../terminal/render-diagnostics';

let mockOnDataCallback: ((id: string, data: string) => void) | null = null;
const mockRemoveDataListener = vi.fn();
const mockRemoveExitListener = vi.fn();
const mockDisconnect = vi.fn();

describe('AgentTerminal write batching', () => {
  beforeAll(() => preloadXterm());
  let rafQueue: Array<() => void>;

  // jsdom lays nothing out; give containers a size so mount fits run.
  // Tests that need a hidden container override these spies.
  let widthSpy: ReturnType<typeof vi.spyOn>;
  let heightSpy: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    _resetRenderDiagnosticsForTests();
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
    g.__annexMockState = {
      sendPtyInput: vi.fn(),
      sendClipboardImage: vi.fn(),
      requestPtyBufferSnapshot: vi.fn().mockResolvedValue({ data: '', seq: 0 }),
      satellites: [],
      sendPtyResize: vi.fn(),
    };
    mockOnDataCallback = null;
    mockRemoveDataListener.mockClear();
    mockRemoveExitListener.mockClear();
    mockDisconnect.mockClear();
    g.__satelliteBusListener = null;
    g.__satelliteBusUnsubscribe.mockClear();

    // Deferred rAF — queue callbacks instead of firing immediately
    rafQueue = [];
    vi.stubGlobal('requestAnimationFrame', (cb: () => void) => {
      rafQueue.push(cb);
      return rafQueue.length;
    });
    vi.stubGlobal('cancelAnimationFrame', (id: number) => {
      if (id > 0 && id <= rafQueue.length) rafQueue[id - 1] = () => {};
    });
    vi.stubGlobal('ResizeObserver', class {
      constructor(_cb: () => void) {}
      observe = vi.fn();
      disconnect = mockDisconnect;
      unobserve = vi.fn();
    });

    window.clubhouse.pty.write = vi.fn();
    window.clubhouse.pty.resize = vi.fn();
    window.clubhouse.pty.getBufferSnapshot = vi.fn().mockResolvedValue({ data: '', seq: 0 });
    window.clubhouse.pty.onData = vi.fn().mockImplementation((cb: any) => {
      mockOnDataCallback = cb;
      return mockRemoveDataListener;
    });
    window.clubhouse.pty.onExit = vi.fn().mockImplementation((_cb: any) => {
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

    useAgentStore.setState({
      agents: {
        'agent-1': {
          id: 'agent-1',
          projectId: 'proj-1',
          name: 'test',
          kind: 'durable',
          status: 'running',
          color: 'indigo',
        },
        'remote||sat-1||agent-1': {
          id: 'remote||sat-1||agent-1',
          projectId: 'proj-1',
          name: 'remote-test',
          kind: 'durable',
          status: 'running',
          color: 'indigo',
        },
      },
    });
  });

  function term() { return g.__testTerminal; }

  function flushRAF() {
    while (rafQueue.length) rafQueue.shift()!();
  }

  async function mountAndInit() {
    render(<AgentTerminal agentId="agent-1" />);
    // Flush mount rAF → getBufferSnapshot().then() → bufferReplayed = true
    await act(async () => { flushRAF(); });
    term().write.mockClear();
    rafQueue.length = 0;
  }

  it('batches multiple data chunks into a single term.write call', async () => {
    await mountAndInit();

    // Simulate 5 rapid data chunks — rAF won't fire until we flush
    act(() => {
      mockOnDataCallback!('agent-1', 'chunk1');
      mockOnDataCallback!('agent-1', 'chunk2');
      mockOnDataCallback!('agent-1', 'chunk3');
      mockOnDataCallback!('agent-1', 'chunk4');
      mockOnDataCallback!('agent-1', 'chunk5');
    });

    // No writes yet — batched, waiting for rAF
    expect(term().write).not.toHaveBeenCalled();

    // Flush the batched write
    act(() => { flushRAF(); });

    expect(term().write).toHaveBeenCalledTimes(1);
    expect(term().write).toHaveBeenCalledWith('chunk1chunk2chunk3chunk4chunk5');
  });

  it('allows subsequent batches after a flush', async () => {
    await mountAndInit();

    // First batch
    act(() => {
      mockOnDataCallback!('agent-1', 'a');
      mockOnDataCallback!('agent-1', 'b');
    });
    act(() => { flushRAF(); });
    expect(term().write).toHaveBeenCalledWith('ab');

    term().write.mockClear();
    rafQueue.length = 0;

    // Second batch
    act(() => {
      mockOnDataCallback!('agent-1', 'c');
      mockOnDataCallback!('agent-1', 'd');
    });
    act(() => { flushRAF(); });
    expect(term().write).toHaveBeenCalledWith('cd');
  });

  it('cancels pending flush on unmount', async () => {
    const { unmount } = render(<AgentTerminal agentId="agent-1" />);
    await act(async () => { flushRAF(); });
    term().write.mockClear();
    rafQueue.length = 0;

    act(() => { mockOnDataCallback!('agent-1', 'pending'); });
    expect(rafQueue.length).toBeGreaterThan(0);

    unmount();

    // Flush after unmount — cancelled callbacks should be no-ops
    flushRAF();
    expect(term().write).not.toHaveBeenCalled();
  });

  it('does not batch data for non-matching agent IDs', async () => {
    await mountAndInit();
    const countAfterMount = rafQueue.length;

    act(() => { mockOnDataCallback!('agent-2', 'other data'); });

    // No new rAF scheduled for non-matching agent
    expect(rafQueue.length).toBe(countAfterMount);
  });

  describe('satellite/remote PTY path', () => {
    it('replays a populated terminal on reconnect without duplicating its visible lines', async () => {
      const request = g.__annexMockState.requestPtyBufferSnapshot;
      request.mockResolvedValue({ data: 'first line\r\nsecond line', seq: 23 });
      g.__annexMockState.satellites = [{ id: 'sat-1', state: 'connected' }];
      const { rerender } = render(<AgentTerminal agentId="remote||sat-1||agent-1" />);
      await act(async () => { flushRAF(); });
      const original = term();

      const visibleLines = async () => {
        const headless = new HeadlessTerminal({ cols: 80, rows: 24, allowProposedApi: true });
        try {
          for (const [data] of term().write.mock.calls) {
            await new Promise<void>((resolve) => headless.write(data, resolve));
          }
          const lines: string[] = [];
          for (let i = 0; i < headless.buffer.active.length; i++) {
            const text = headless.buffer.active.getLine(i)?.translateToString(true);
            if (text) lines.push(text);
          }
          return lines;
        } finally {
          headless.dispose();
        }
      };
      expect(await visibleLines()).toEqual(['first line', 'second line']);

      g.__annexMockState.satellites = [{ id: 'sat-1', state: 'disconnected' }];
      rerender(<AgentTerminal agentId="remote||sat-1||agent-1" />);
      await act(async () => { flushRAF(); });
      g.__annexMockState.satellites = [{ id: 'sat-1', state: 'connected' }];
      rerender(<AgentTerminal agentId="remote||sat-1||agent-1" />);
      await act(async () => { flushRAF(); });
      act(() => {
        g.__satelliteBusListener!('sat-1', 'agent-1', 'second line', 23);
        flushRAF();
      });

      expect(original.dispose).toHaveBeenCalledOnce();
      expect(term()).not.toBe(original);
      expect(await visibleLines()).toEqual(['first line', 'second line']);
    });

    it('replays an idle remote agent when its satellite reconnects without navigating away', async () => {
      g.__annexMockState.satellites = [{ id: 'sat-1', state: 'disconnected' }];
      const request = g.__annexMockState.requestPtyBufferSnapshot;
      request.mockResolvedValueOnce({ data: '', seq: 0 });
      const { rerender } = render(<AgentTerminal agentId="remote||sat-1||agent-1" />);
      await act(async () => { flushRAF(); });
      expect(term().write).not.toHaveBeenCalled();

      request.mockResolvedValue({ data: 'remote screen after wake', seq: 40 });
      g.__annexMockState.satellites = [{ id: 'sat-1', state: 'connected' }];
      rerender(<AgentTerminal agentId="remote||sat-1||agent-1" />);
      await act(async () => { flushRAF(); });

      expect(term().write).toHaveBeenCalledWith('remote screen after wake', expect.any(Function));
      expect(request).toHaveBeenCalledTimes(2);
    });

    async function mountRemoteAndInit() {
      g.__annexMockState.requestPtyBufferSnapshot = vi.fn().mockResolvedValue({ data: '', seq: 0 });
      render(<AgentTerminal agentId="remote||sat-1||agent-1" />);
      // Flush mount rAF → requestPtyBufferSnapshot().then() → bufferReplayed = true
      await act(async () => { flushRAF(); });
      term().write.mockClear();
      rafQueue.length = 0;
    }

    it('batches multiple chunks from satellite into a single term.write call', async () => {
      await mountRemoteAndInit();

      act(() => {
        g.__satelliteBusListener!('sat-1', 'agent-1', 'r1');
        g.__satelliteBusListener!('sat-1', 'agent-1', 'r2');
        g.__satelliteBusListener!('sat-1', 'agent-1', 'r3');
      });

      // No writes yet — batched, waiting for rAF
      expect(term().write).not.toHaveBeenCalled();

      act(() => { flushRAF(); });

      expect(term().write).toHaveBeenCalledTimes(1);
      expect(term().write).toHaveBeenCalledWith('r1r2r3');
    });

    it('filters non-matching satellite IDs', async () => {
      await mountRemoteAndInit();
      const countAfterMount = rafQueue.length;

      act(() => {
        g.__satelliteBusListener!('sat-OTHER', 'agent-1', 'foreign');
      });

      // No new rAF scheduled — filter should reject the wrong satId
      expect(rafQueue.length).toBe(countAfterMount);
      expect(term().write).not.toHaveBeenCalled();
    });

    it('filters non-matching agent IDs on the satellite path', async () => {
      await mountRemoteAndInit();
      const countAfterMount = rafQueue.length;

      act(() => {
        g.__satelliteBusListener!('sat-1', 'agent-OTHER', 'foreign');
      });

      // Right satellite, wrong agent — must not batch
      expect(rafQueue.length).toBe(countAfterMount);
      expect(term().write).not.toHaveBeenCalled();
    });
  });

  describe('pre-replay buffering gate', () => {
    /**
     * The component buffers live PTY data in `pendingData[]` until the initial
     * scrollback fetch resolves. Without these tests, a regression that flips
     * the `bufferReplayed` gate would silently lose initial output or interleave
     * it with live streaming. We exercise the deferred-replay path by holding
     * the buffer-fetch promise unresolved while we fire live data.
     */

    it('local: queues live data during buffer fetch, drains in order after replay', async () => {
      let resolveBuffer!: (s: string) => void;
      window.clubhouse.pty.getBufferSnapshot = vi.fn().mockImplementation(
        () => new Promise((r) => { resolveBuffer = (s: string) => r({ data: s, seq: 0 }); }),
      );

      render(<AgentTerminal agentId="agent-1" />);
      // Fire mount rAF — this calls getBufferSnapshot() but the promise stays pending
      await act(async () => { flushRAF(); });

      // Live data arrives before replay completes — must be queued, not written
      act(() => {
        mockOnDataCallback!('agent-1', 'live-1');
        mockOnDataCallback!('agent-1', 'live-2');
      });

      expect(term().write).not.toHaveBeenCalled();
      expect(rafQueue.length).toBe(0); // No rAF scheduled — gate is closed

      // Resolve the buffer fetch — drain should happen in order:
      // buffered output first, then each pending chunk as a separate write
      await act(async () => { resolveBuffer('BUF'); });

      expect(term().write).toHaveBeenNthCalledWith(1, 'BUF', expect.any(Function));
      expect(term().write).toHaveBeenNthCalledWith(2, 'live-1live-2', expect.any(Function));
    });

    it('satellite: queues live data during buffer fetch, drains in order after replay', async () => {
      let resolveBuffer!: (s: string) => void;
      g.__annexMockState.requestPtyBufferSnapshot = vi.fn().mockImplementation(
        () => new Promise((r) => { resolveBuffer = (s: string) => r({ data: s, seq: 0 }); }),
      );

      render(<AgentTerminal agentId="remote||sat-1||agent-1" />);
      await act(async () => { flushRAF(); });

      // Live data arrives via the satellite bus before replay
      act(() => {
        g.__satelliteBusListener!('sat-1', 'agent-1', 'live-r1');
        g.__satelliteBusListener!('sat-1', 'agent-1', 'live-r2');
      });

      expect(term().write).not.toHaveBeenCalled();
      expect(rafQueue.length).toBe(0);

      await act(async () => { resolveBuffer('REMOTE-BUF'); });

      expect(term().write).toHaveBeenNthCalledWith(1, 'REMOTE-BUF', expect.any(Function));
      expect(term().write).toHaveBeenNthCalledWith(2, 'live-r1live-r2', expect.any(Function));
    });

    it('satellite: draws chunks queued during the fetch once when the snapshot already has them (#2324)', async () => {
      let resolveBuffer!: (snap: { data: string; seq: number }) => void;
      g.__annexMockState.requestPtyBufferSnapshot = vi.fn().mockImplementation(
        () => new Promise((r) => { resolveBuffer = r; }),
      );

      render(<AgentTerminal agentId="remote||sat-1||agent-1" />);
      await act(async () => { flushRAF(); });

      // Controller seqs: "AA" ends at 12, "BB" at 14, "CC" at 16.
      act(() => {
        g.__satelliteBusListener!('sat-1', 'agent-1', 'AA', 12);
        g.__satelliteBusListener!('sat-1', 'agent-1', 'BB', 14);
        g.__satelliteBusListener!('sat-1', 'agent-1', 'CC', 16);
      });

      // The snapshot was taken after "AA" and the first half of "BB".
      await act(async () => { resolveBuffer({ data: 'history-AA-B', seq: 13 }); });

      expect(term().write.mock.calls.map((c: unknown[]) => c[0])).toEqual(['history-AA-B', 'BCC']);
    });

    it('satellite: drops live chunks the snapshot already had after replay', async () => {
      g.__annexMockState.requestPtyBufferSnapshot = vi.fn().mockResolvedValue({ data: 'snap', seq: 20 });
      render(<AgentTerminal agentId="remote||sat-1||agent-1" />);
      await act(async () => { flushRAF(); });
      term().write.mockClear();

      // Still in flight in the store's 100 ms batch when the snapshot was taken.
      act(() => {
        g.__satelliteBusListener!('sat-1', 'agent-1', 'old', 20);
        g.__satelliteBusListener!('sat-1', 'agent-1', 'new', 23);
      });
      act(() => { flushRAF(); });

      expect(term().write).toHaveBeenCalledTimes(1);
      expect(term().write).toHaveBeenCalledWith('new');
    });

    const replayLine = () => vi.mocked(rendererLog).mock.calls.find((c) => c[0] === 'ui:terminal:render' && c[2] === 'Terminal buffer replay');

    it('local: logs a render-diagnostics replay summary after the queued chunks', async () => {
      let resolveSnapshot!: (v: { data: string; seq: number }) => void;
      window.clubhouse.pty.getBufferSnapshot = vi.fn().mockImplementation(
        () => new Promise((r) => { resolveSnapshot = r; }),
      );
      render(<AgentTerminal agentId="agent-1" />);
      await act(async () => { flushRAF(); });

      // Queued during the fetch: one chunk straddles the snapshot end (seq 100).
      act(() => { mockOnDataCallback!('agent-1', 'abcdefghij', 105); });
      await act(async () => { resolveSnapshot({ data: 'SNAP', seq: 100 }); });

      expect(replayLine()?.[3]?.meta).toMatchObject({
        sessionId: 'agent-1', source: 'local', snapshotLength: 4, snapshotSeq: 100,
        pendingChunks: 1, overlaps: 1, overlapChars: 5, duplicates: 0,
      });
      expect(JSON.stringify(replayLine())).not.toContain('SNAP');
    });

    it('satellite: classifies queued chunks against the remote snapshot seq', async () => {
      let resolveBuffer!: (snap: { data: string; seq: number }) => void;
      g.__annexMockState.requestPtyBufferSnapshot = vi.fn().mockImplementation(
        () => new Promise((r) => { resolveBuffer = r; }),
      );
      render(<AgentTerminal agentId="remote||sat-1||agent-1" />);
      await act(async () => { flushRAF(); });
      act(() => {
        g.__satelliteBusListener!('sat-1', 'agent-1', 'AA', 12);
        g.__satelliteBusListener!('sat-1', 'agent-1', 'BB', 14);
      });
      await act(async () => { resolveBuffer({ data: 'history-AA-B', seq: 13 }); });

      expect(replayLine()?.[1]).toBe('info');
      expect(replayLine()?.[3]?.meta).toMatchObject({
        source: 'remote', remote: true, snapshotSeq: 13, pendingChunks: 2, covered: 1, overlaps: 1, overlapChars: 1, unsequenced: 0,
      });
    });

    it('resumes batched writes after replay completes', async () => {
      let resolveBuffer!: (s: string) => void;
      window.clubhouse.pty.getBufferSnapshot = vi.fn().mockImplementation(
        () => new Promise((r) => { resolveBuffer = (s: string) => r({ data: s, seq: 0 }); }),
      );

      render(<AgentTerminal agentId="agent-1" />);
      await act(async () => { flushRAF(); });

      // Resolve replay with no buffered content, no pre-replay chunks
      await act(async () => { resolveBuffer(''); });
      term().write.mockClear();
      rafQueue.length = 0;

      // After the gate opens, new chunks must batch via rAF (not write directly)
      act(() => {
        mockOnDataCallback!('agent-1', 'post-1');
        mockOnDataCallback!('agent-1', 'post-2');
      });

      expect(term().write).not.toHaveBeenCalled();

      act(() => { flushRAF(); });

      expect(term().write).toHaveBeenCalledTimes(1);
      expect(term().write).toHaveBeenCalledWith('post-1post-2');
    });
  });
});
