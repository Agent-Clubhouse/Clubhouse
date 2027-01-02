import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import type { CanvasPopoutReveal } from '../../shared/canvas-index-types';

// Define webpack globals before import
(globalThis as any).MAIN_WINDOW_WEBPACK_ENTRY = 'http://localhost:3000';
(globalThis as any).MAIN_WINDOW_PRELOAD_WEBPACK_ENTRY = '/path/to/preload.js';

// Mock electron modules before importing handler
vi.mock('electron', async () => {
  const { EventEmitter } = await import('events');
  const mockWindows: any[] = [];
  let nextId = 1;
  // onListeners tracks handlers registered via ipcMain.on (LB-IPC-001 uses on, not once)
  const onListeners = new Map<string, ((...args: any[]) => void)[]>();
  const onceListeners = new Map<string, ((...args: any[]) => void)[]>();

  class MockBrowserWindow {
    id: number;
    destroyed = false;
    loadURLCalled = '';
    shown = false;
    closed = false;
    focused = false;
    minimized = false;
    options: any;
    _readyCallback: (() => void) | null = null;
    private listeners = new Map<string, Set<(...args: any[]) => void>>();
    webContents = Object.assign(new EventEmitter(), {
      send: vi.fn(),
      mainFrame: { url: 'http://localhost:3000' },
      isDestroyed: () => this.destroyed,
      getType: () => 'window',
    });

    constructor(options: any) {
      this.id = nextId++;
      this.options = options;
      mockWindows.push(this);
    }

    loadURL(url: string) { this.loadURLCalled = url; }
    show() { this.shown = true; }
    isDestroyed() { return this.destroyed; }
    close() { this.closed = true; }
    focus() { this.focused = true; }
    isMinimized() { return this.minimized; }
    restore() { this.minimized = false; }
    once(event: string, cb: () => void) {
      if (event === 'ready-to-show') this._readyCallback = cb;
    }
    on(event: string, cb: (...args: any[]) => void) {
      if (!this.listeners.has(event)) this.listeners.set(event, new Set());
      this.listeners.get(event)!.add(cb);
    }
    removeListener(event: string, cb: (...args: any[]) => void) { this.listeners.get(event)?.delete(cb); }
    emit(event: string) { for (const cb of this.listeners.get(event) ?? []) cb(); }

    static getAllWindows() { return mockWindows.filter(w => !w.destroyed); }
    static fromWebContents(contents: unknown) {
      const found = mockWindows.find(w => w.webContents === contents && !w.destroyed);
      if (found) return found;
      return (contents as { __mockHostWin?: boolean } | null)?.__mockHostWin ? { isDestroyed: () => false } : null;
    }
    static _reset() { mockWindows.length = 0; nextId = 1; }
  }

  return {
    BrowserWindow: MockBrowserWindow,
    ipcMain: {
      handle: vi.fn(),
      on: vi.fn((channel: string, cb: (...args: any[]) => void) => {
        const list = onListeners.get(channel) || [];
        list.push(cb);
        onListeners.set(channel, list);
      }),
      once: vi.fn((channel: string, cb: (...args: any[]) => void) => {
        const list = onceListeners.get(channel) || [];
        list.push(cb);
        onceListeners.set(channel, list);
      }),
      emit: vi.fn((channel: string, ...args: any[]) => {
        // Fire and clear once-listeners
        const onceList = onceListeners.get(channel) || [];
        for (const cb of onceList) cb(...args);
        onceListeners.delete(channel);
        // Fire (but keep) on-listeners
        const onList = onListeners.get(channel) || [];
        for (const cb of onList) cb(...args);
      }),
      removeAllListeners: vi.fn((channel: string) => {
        onceListeners.delete(channel);
        onListeners.delete(channel);
      }),
      removeListener: vi.fn((channel: string, handler: (...args: any[]) => void) => {
        for (const listeners of [onListeners, onceListeners]) {
          const list = listeners.get(channel);
          if (list) {
            const idx = list.indexOf(handler);
            if (idx !== -1) {
              list.splice(idx, 1);
              if (list.length === 0) listeners.delete(channel);
              break;
            }
          }
        }
      }),
      _resetOnceListeners: () => {
        onceListeners.clear();
        onListeners.clear();
      },
    },
  };
});

vi.mock('../services/theme-service', () => ({
  getSettings: () => ({ themeId: 'catppuccin-mocha' }),
}));

const startupTheme = vi.hoisted(() => vi.fn());
vi.mock('../services/theme-migration', () => ({ bootThemeArgs: () => ['--test-boot-theme'], resolveStartupTheme: startupTheme }));

vi.mock('../title-bar-colors', () => ({
  getThemeColorsForTitleBar: () => ({ bg: '#000', mantle: '#111', text: '#fff' }),
}));

vi.mock('../services/log-service', () => ({
  appLog: vi.fn(),
}));

vi.mock('../window-security-guards', () => ({
  applyWindowSecurityGuards: vi.fn(),
}));

import { BrowserWindow, ipcMain } from 'electron';
import { getThemeColors, registerWindowHandlers, _resetForTesting } from './window-handlers';
import { HOST_SENDER_REFUSED_ERROR } from './validation';
import { createMockHostEvent, installTestHostEntryUrl } from './__test-utils__/mock-host-event';
import { IPC } from '../../shared/ipc-channels';

it('uses the shared startup palette for native window background and title bar', () => {
  startupTheme.mockReturnValueOnce({ colors: { base: '#aabbcc', mantle: '#224466', text: '#ffffff' } });
  expect(getThemeColors()).toEqual({ bg: '#aabbcc', mantle: '#224466', text: '#ffffff' });
  expect(getThemeColors()).toEqual({ bg: '#000', mantle: '#111', text: '#fff' });
});

function normalizeWindowEvent(rawEvent: unknown): unknown {
  if (!rawEvent || typeof rawEvent !== 'object') {
    const ev = createMockHostEvent({ url: 'http://localhost:3000' });
    (ev.sender as unknown as Record<string, unknown>).__mockHostWin = true;
    return ev;
  }
  const ev = rawEvent as Record<string, unknown>;
  if (!ev.sender) {
    const hostEv = createMockHostEvent({ url: 'http://localhost:3000' });
    (hostEv.sender as unknown as Record<string, unknown>).__mockHostWin = true;
    return hostEv;
  }
  if (!('senderFrame' in ev) && (ev.sender as { mainFrame?: unknown }).mainFrame) {
    return { ...ev, senderFrame: (ev.sender as { mainFrame: unknown }).mainFrame };
  }
  return rawEvent;
}

function wrapWindowHandler<T extends (...args: any[]) => any>(fn: T): T {
  return ((event: unknown, ...args: unknown[]) => fn(normalizeWindowEvent(event), ...args)) as T;
}

/** Helper: find an ipcMain.on() handler by channel name. */
function findOnHandler(channel: string): ((...args: any[]) => void) | undefined {
  const onCalls = (ipcMain.on as any).mock.calls;
  const raw = onCalls.find((call: any[]) => call[0] === channel)?.[1];
  return raw ? wrapWindowHandler(raw) : undefined;
}

describe('window-handlers', () => {
  let handlers: Map<string, (...args: any[]) => any>;

  beforeEach(() => {
    installTestHostEntryUrl('http://localhost:3000');
    (BrowserWindow as any)._reset();
    (ipcMain as any)._resetOnceListeners();
    _resetForTesting();
    vi.clearAllMocks();
    handlers = new Map();
    (ipcMain.handle as any).mockImplementation((channel: string, handler: any) => {
      handlers.set(channel, wrapWindowHandler(handler));
    });
    registerWindowHandlers();
  });
  afterEach(() => { vi.useRealTimers(); });

  it('registers all window IPC handlers', () => {
    expect(handlers.has(IPC.WINDOW.CREATE_POPOUT)).toBe(true);
    expect(handlers.has(IPC.WINDOW.CLOSE_POPOUT)).toBe(true);
    expect(handlers.has(IPC.WINDOW.LIST_POPOUTS)).toBe(true);
    expect(handlers.has(IPC.WINDOW.FOCUS_MAIN)).toBe(true);
    expect(handlers.has(IPC.WINDOW.GET_AGENT_STATE)).toBe(true);
  });

  it('CREATE_POPOUT creates a new window and returns its ID', async () => {
    const handler = handlers.get(IPC.WINDOW.CREATE_POPOUT)!;
    const windowId = await handler({}, { type: 'agent', agentId: 'a1', projectId: 'p1' });
    expect(typeof windowId).toBe('number');
  });

  it('LIST_POPOUTS returns created windows', async () => {
    const createHandler = handlers.get(IPC.WINDOW.CREATE_POPOUT)!;
    await createHandler({}, { type: 'agent', agentId: 'a1' });

    const listHandler = handlers.get(IPC.WINDOW.LIST_POPOUTS)!;
    const list = await listHandler({});
    expect(list.length).toBe(1);
    expect(list[0].params.type).toBe('agent');
  });

  it('CLOSE_POPOUT closes a window', async () => {
    const createHandler = handlers.get(IPC.WINDOW.CREATE_POPOUT)!;
    const windowId = await createHandler({}, { type: 'canvas' });

    const closeHandler = handlers.get(IPC.WINDOW.CLOSE_POPOUT)!;
    await closeHandler({}, windowId);

    const windows = BrowserWindow.getAllWindows();
    const win = windows.find((w: any) => w.id === windowId);
    expect(win?.closed).toBe(true);
  });

  it('FOCUS_MAIN focuses the main window (non-popout)', async () => {
    const mainWin = new (BrowserWindow as any)({});
    const createHandler = handlers.get(IPC.WINDOW.CREATE_POPOUT)!;
    await createHandler({}, { type: 'agent', agentId: 'a1' });

    const focusHandler = handlers.get(IPC.WINDOW.FOCUS_MAIN)!;
    await focusHandler({});

    expect(mainWin.focused).toBe(true);
  });

  it('FOCUS_MAIN sends navigate-to-agent when agentId is provided', async () => {
    const mainWin = new (BrowserWindow as any)({});

    const focusHandler = handlers.get(IPC.WINDOW.FOCUS_MAIN)!;
    await focusHandler({}, 'agent-123');

    expect(mainWin.focused).toBe(true);
    expect(mainWin.webContents.send).toHaveBeenCalledWith(
      IPC.WINDOW.NAVIGATE_TO_AGENT,
      'agent-123',
    );
  });

  it('FOCUS_MAIN passes a page target along for the main window to open (#3235)', async () => {
    const mainWin = new (BrowserWindow as any)({});
    const focusHandler = handlers.get(IPC.WINDOW.FOCUS_MAIN)!;
    await focusHandler({}, 'disp', 'dispatcher-settings');
    expect(mainWin.webContents.send).toHaveBeenCalledWith(IPC.WINDOW.NAVIGATE_TO_AGENT, 'disp', 'dispatcher-settings');
  });

  it('FOCUS_MAIN rejects Connections navigation when only a popout remains (#3213)', async () => {
    await handlers.get(IPC.WINDOW.CREATE_POPOUT)!({}, { type: 'canvas' });
    expect(() => handlers.get(IPC.WINDOW.FOCUS_MAIN)!({}, 'agent-123', 'connections'))
      .toThrow('The main window is not open.');
  });

  it('CREATE_POPOUT brings an agent\'s open popout forward instead of opening another (#3235)', async () => {
    const createHandler = handlers.get(IPC.WINDOW.CREATE_POPOUT)!;
    const first = await createHandler({}, { type: 'agent', agentId: 'disp', projectId: '__dispatcher__' });
    const popout = BrowserWindow.getAllWindows().find((w: any) => w.id === first) as any;
    expect(popout.options.webPreferences.additionalArguments).toContain('--test-boot-theme');
    popout.minimized = true;
    const again = await createHandler({}, { type: 'agent', agentId: 'disp', projectId: '__dispatcher__' });
    expect(again).toBe(first);
    expect(popout.minimized).toBe(false);
    expect(popout.focused).toBe(true);
    const list = await handlers.get(IPC.WINDOW.LIST_POPOUTS)!({});
    expect(list).toHaveLength(1);
    // Another agent still gets its own window.
    expect(await createHandler({}, { type: 'agent', agentId: 'a2' })).not.toBe(first);
  });

  it('CREATE_POPOUT opens a new window once the earlier one is gone', async () => {
    const createHandler = handlers.get(IPC.WINDOW.CREATE_POPOUT)!;
    const first = await createHandler({}, { type: 'agent', agentId: 'disp' });
    (BrowserWindow.getAllWindows().find((w: any) => w.id === first) as any).destroyed = true;
    expect(await createHandler({}, { type: 'agent', agentId: 'disp' })).not.toBe(first);
  });

  // ── Agent state: relay (cold cache) ─────────────────────────────────

  it('GET_AGENT_STATE relays via REQUEST_AGENT_STATE when cache is cold', async () => {
    const mainWin = new (BrowserWindow as any)({});
    const handler = handlers.get(IPC.WINDOW.GET_AGENT_STATE)!;

    const statePromise = handler({});

    expect(mainWin.webContents.send).toHaveBeenCalledWith(
      IPC.WINDOW.REQUEST_AGENT_STATE,
      expect.any(String),
    );

    // Simulate the main renderer responding
    const requestId = mainWin.webContents.send.mock.calls[0][1];
    const mockState = {
      agents: { 'a1': { id: 'a1', name: 'test' } },
      agentDetailedStatus: {},
      agentIcons: {},
    };

    const responseHandler = findOnHandler(IPC.WINDOW.AGENT_STATE_RESPONSE);
    expect(responseHandler).toBeDefined();
    responseHandler!({}, requestId, mockState);

    const result = await statePromise;
    expect(result).toEqual(mockState);
  });

  it('GET_AGENT_STATE returns empty state when no main window exists', async () => {
    const handler = handlers.get(IPC.WINDOW.GET_AGENT_STATE)!;
    const result = await handler({});
    expect(result).toEqual({ agents: {}, agentDetailedStatus: {}, agentIcons: {} });
  });

  it('GET_AGENT_STATE times out after 1.5s (reduced from 5s)', async () => {
    vi.useFakeTimers();
    new (BrowserWindow as any)({});
    const handler = handlers.get(IPC.WINDOW.GET_AGENT_STATE)!;

    const statePromise = handler({});

    // 1.5s timeout (reduced from 5s)
    vi.advanceTimersByTime(1500);

    const result = await statePromise;
    expect(result).toEqual({ agents: {}, agentDetailedStatus: {}, agentIcons: {} });

    vi.useRealTimers();
  });

  // ── Agent state: caching ────────────────────────────────────────────

  it('GET_AGENT_STATE serves from cache after AGENT_STATE_CHANGED broadcast', async () => {
    const mainWin = new (BrowserWindow as any)({});
    const cachedState = {
      agents: { a1: { id: 'a1', name: 'cached' } },
      agentDetailedStatus: { a1: { status: 'idle' } },
      agentIcons: { a1: 'icon.png' },
    };

    // Simulate main renderer broadcasting agent state
    const broadcastHandler = findOnHandler(IPC.WINDOW.AGENT_STATE_CHANGED);
    expect(broadcastHandler).toBeDefined();
    broadcastHandler!({}, cachedState);

    // Now GET_AGENT_STATE should return cached state instantly (no relay)
    const handler = handlers.get(IPC.WINDOW.GET_AGENT_STATE)!;
    const result = await handler({});
    expect(result).toEqual(cachedState);

    // Should NOT have sent REQUEST_AGENT_STATE (served from cache)
    expect(mainWin.webContents.send).not.toHaveBeenCalledWith(
      IPC.WINDOW.REQUEST_AGENT_STATE,
      expect.any(String),
    );
  });

  // ── Agent state: batching ──────────────────────────────────────────

  it('GET_AGENT_STATE batches concurrent requests into a single relay', async () => {
    const mainWin = new (BrowserWindow as any)({});
    const handler = handlers.get(IPC.WINDOW.GET_AGENT_STATE)!;

    // Fire two concurrent requests
    const promise1 = handler({});
    const promise2 = handler({});

    // Only ONE relay should have been sent
    const relayCalls = mainWin.webContents.send.mock.calls.filter(
      (call: any[]) => call[0] === IPC.WINDOW.REQUEST_AGENT_STATE,
    );
    expect(relayCalls.length).toBe(1);

    // Respond to the single relay
    const requestId = relayCalls[0][1];
    const mockState = { agents: { a1: { id: 'a1' } }, agentDetailedStatus: {}, agentIcons: {} };
    const responseHandler = findOnHandler(IPC.WINDOW.AGENT_STATE_RESPONSE);
    responseHandler!({}, requestId, mockState);

    // Both promises should resolve with the same state
    const [result1, result2] = await Promise.all([promise1, promise2]);
    expect(result1).toEqual(mockState);
    expect(result2).toEqual(mockState);
  });

  // ── Agent state: broadcast forwarding ───────────────────────────────

  it('AGENT_STATE_CHANGED is forwarded to all popout windows', async () => {
    // Create two popouts
    const createHandler = handlers.get(IPC.WINDOW.CREATE_POPOUT)!;
    await createHandler({}, { type: 'agent', agentId: 'a1' });
    await createHandler({}, { type: 'agent', agentId: 'a2' });

    const popoutWindows = BrowserWindow.getAllWindows();
    expect(popoutWindows.length).toBe(2);

    const broadcastState = {
      agents: { a1: { id: 'a1', status: 'running' } },
      agentDetailedStatus: {},
      agentIcons: {},
    };

    // Simulate main renderer broadcasting
    const broadcastHandler = findOnHandler(IPC.WINDOW.AGENT_STATE_CHANGED);
    broadcastHandler!({}, broadcastState);

    // Both popouts should receive the broadcast
    for (const win of popoutWindows) {
      expect((win as any).webContents.send).toHaveBeenCalledWith(
        IPC.WINDOW.AGENT_STATE_CHANGED,
        broadcastState,
      );
    }
  });

  it('keeps the last canvas for a late pop-out without encoding or relaying it to an empty window list', async () => {
    const update = findOnHandler(IPC.WINDOW.CANVAS_STATE_CHANGED)!;
    const read = handlers.get(IPC.WINDOW.GET_CANVAS_STATE)!;
    const encode = vi.fn();
    const state = { canvasId: 'board', views: [], viewport: { panX: 99, panY: 0, zoom: 1 }, toJSON: encode };
    update({}, state);
    expect(encode).not.toHaveBeenCalled();
    await handlers.get(IPC.WINDOW.CREATE_POPOUT)!({}, { type: 'canvas', canvasId: 'board' });
    expect(await read({}, 'board', 'global')).toBe(state);
    const next = { canvasId: 'board', views: [], viewport: { panX: 101, panY: 0, zoom: 1 } };
    update({}, next);
    expect(BrowserWindow.getAllWindows()[0].webContents.send).toHaveBeenCalledWith(IPC.WINDOW.CANVAS_STATE_CHANGED, next);
    expect(await read({}, 'board', 'global')).toBe(next);
  });

  it('LIST_POPOUTS cleans up destroyed windows', async () => {
    const createHandler = handlers.get(IPC.WINDOW.CREATE_POPOUT)!;
    await createHandler({}, { type: 'agent', agentId: 'a1' });
    await createHandler({}, { type: 'agent', agentId: 'a2' });

    // Mark the first window as destroyed
    const allWindows = BrowserWindow.getAllWindows();
    // The first popout is the one we want to destroy
    // getAllWindows returns non-destroyed windows, but we need the actual instance
    // Let's destroy the underlying window object
    const firstWin = allWindows[0] as any;
    firstWin.destroyed = true;

    const listHandler = handlers.get(IPC.WINDOW.LIST_POPOUTS)!;
    const list = await listHandler({});

    // Only one window should be listed (the non-destroyed one)
    expect(list.length).toBe(1);

    // Call list again — the stale entry should have been cleaned up in the first call
    const list2 = await listHandler({});
    expect(list2.length).toBe(1);
  });

  it.each(['agent', 'canvas'] as const)('%s relay cleans up on timeout, destruction and send failure', async kind => {
    vi.useFakeTimers();
    for (const exit of ['timeout', 'destroyed', 'already-destroyed', 'send-throws']) {
      _resetForTesting();
      const mainWin = new BrowserWindow({});
      if (exit === 'already-destroyed') vi.spyOn(mainWin.webContents, 'isDestroyed').mockReturnValue(true);
      if (exit === 'send-throws') vi.mocked(mainWin.webContents.send).mockImplementationOnce(() => { throw new Error('closed'); });
      const channel = kind === 'agent' ? IPC.WINDOW.GET_AGENT_STATE : IPC.WINDOW.GET_CANVAS_STATE;
      const pending = handlers.get(channel)!({}, 'canvas-fixture', 'app');
      if (exit === 'destroyed') mainWin.webContents.emit('destroyed');
      if (exit === 'timeout') await vi.advanceTimersByTimeAsync(1500);
      await expect(pending).resolves.toEqual(kind === 'agent' ? { agents: {}, agentDetailedStatus: {}, agentIcons: {} } : null);
      expect(mainWin.webContents.listenerCount('destroyed')).toBe(0);
      (mainWin as unknown as { destroyed: boolean }).destroyed = true;
    }
  });

  it('canvas relay preserves payload and ignores another request before replying', async () => {
    const mainWin = new (BrowserWindow as typeof BrowserWindow)({});
    const send = vi.mocked(mainWin.webContents.send);
    const pending = handlers.get(IPC.WINDOW.GET_CANVAS_STATE)!({}, 'canvas-fixture', 'project', 'project-fixture');
    const call = send.mock.calls.find(args => args[0] === IPC.WINDOW.REQUEST_CANVAS_STATE)!;
    expect(call.slice(2)).toEqual(['canvas-fixture', 'project', 'project-fixture']);
    const response = findOnHandler(IPC.WINDOW.CANVAS_STATE_RESPONSE)!;
    response({}, 'wrong-id', { canvasId: 'wrong' });
    const state = { canvasId: 'canvas-fixture' };
    response({}, call[1], state);
    await expect(pending).resolves.toEqual(state);
    expect(ipcMain.removeListener).toHaveBeenCalledWith(`${IPC.WINDOW.CANVAS_STATE_RESPONSE}:${call[1]}`, expect.any(Function));
    expect(mainWin.webContents.listenerCount('destroyed')).toBe(0);
  });

  it('GET_AGENT_STATE calls removeListener exactly once when relay response arrives before timeout', async () => {
    // Ensure cold cache so relay is triggered
    const mainWin = new (BrowserWindow as any)({});
    const handler = handlers.get(IPC.WINDOW.GET_AGENT_STATE)!;

    const statePromise = handler({});

    // Verify relay was triggered (cold cache)
    const relayCalls = mainWin.webContents.send.mock.calls.filter(
      (call: any[]) => call[0] === IPC.WINDOW.REQUEST_AGENT_STATE,
    );
    expect(relayCalls.length).toBe(1);

    const requestId = relayCalls[0][1];
    const mockState = { agents: { a1: { id: 'a1' } }, agentDetailedStatus: {}, agentIcons: {} };

    const responseHandler = findOnHandler(IPC.WINDOW.AGENT_STATE_RESPONSE);
    responseHandler!({}, requestId, mockState);

    const result = await statePromise;
    expect(result).toEqual(mockState);

    // LB-IPC-001: removeListener is called in the success handler to remove the
    // ipcMain.on listener by reference (prevents leak if response arrives before timeout).
    const channel = `${IPC.WINDOW.AGENT_STATE_RESPONSE}:${requestId}`;
    const removeListenerCalls = (ipcMain.removeListener as any).mock.calls.filter(
      (call: any[]) => call[0] === channel,
    );
    expect(removeListenerCalls.length).toBe(1);
    expect(typeof removeListenerCalls[0][1]).toBe('function');
  });

  it('rejects non-object params for CREATE_POPOUT', () => {
    const handler = handlers.get(IPC.WINDOW.CREATE_POPOUT)!;
    expect(() => handler({}, 'not-object')).toThrow('must be an object');
  });

  it('rejects invalid type for CREATE_POPOUT', () => {
    const handler = handlers.get(IPC.WINDOW.CREATE_POPOUT)!;
    expect(() => handler({}, { type: 'invalid' })).toThrow("must be 'agent' or 'canvas'");
  });

  it('rejects the removed hub popout type', () => {
    const handler = handlers.get(IPC.WINDOW.CREATE_POPOUT)!;
    expect(() => handler({}, { type: 'hub', hubId: 'hub-1' })).toThrow("must be 'agent' or 'canvas'");
  });

  it('rejects non-number windowId for CLOSE_POPOUT', () => {
    const handler = handlers.get(IPC.WINDOW.CLOSE_POPOUT)!;
    expect(() => handler({}, 'not-a-number')).toThrow('must be a number');
  });

  it('registers FOCUS_POPOUT handler', () => {
    expect(handlers.has(IPC.WINDOW.FOCUS_POPOUT)).toBe(true);
  });

  it('FOCUS_POPOUT focuses the specified popout window', async () => {
    // Create a main window so popouts are distinguishable
    new (BrowserWindow as any)({});
    const createHandler = handlers.get(IPC.WINDOW.CREATE_POPOUT)!;
    const windowId = await createHandler({}, { type: 'agent', agentId: 'a1' });

    const allWindows = BrowserWindow.getAllWindows();
    const popoutWin = allWindows.find((w: any) => w.id === windowId) as any;
    expect(popoutWin).toBeDefined();

    const focusHandler = handlers.get(IPC.WINDOW.FOCUS_POPOUT)!;
    await focusHandler({}, windowId);

    expect(popoutWin.focused).toBe(true);
  });

  it('FOCUS_POPOUT restores minimized popout window', async () => {
    new (BrowserWindow as any)({});
    const createHandler = handlers.get(IPC.WINDOW.CREATE_POPOUT)!;
    const windowId = await createHandler({}, { type: 'canvas', canvasId: 'c1' });

    const allWindows = BrowserWindow.getAllWindows();
    const popoutWin = allWindows.find((w: any) => w.id === windowId) as any;
    popoutWin.minimized = true;

    const focusHandler = handlers.get(IPC.WINDOW.FOCUS_POPOUT)!;
    await focusHandler({}, windowId);

    expect(popoutWin.minimized).toBe(false);
    expect(popoutWin.focused).toBe(true);
  });

  it('FOCUS_POPOUT is a no-op for unknown windowId', async () => {
    const focusHandler = handlers.get(IPC.WINDOW.FOCUS_POPOUT)!;
    // Should not throw
    await focusHandler({}, 999);
  });

  async function existingCanvasDestination() {
    const mainWindow = new (BrowserWindow as any)({});
    const windowId = await handlers.get(IPC.WINDOW.CREATE_POPOUT)!({}, { type: 'canvas', canvasId: 'board', projectId: 'p1' });
    const destination = BrowserWindow.getAllWindows().find((win) => win.id === windowId)!;
    const request: CanvasPopoutReveal = {
      requestId: 'reveal-1', windowId, canvasId: 'board', projectId: 'p1', viewId: 'node',
      targetKind: 'group-project', targetId: 'actual-gp',
      groupProjects: [],
      snapshot: {
        canvasId: 'board', name: 'Same name', views: [{
          id: 'node', type: 'plugin', pluginWidgetType: 'plugin:group-project:group-project',
          metadata: { groupProjectId: 'actual-gp' }, position: { x: 5000, y: 6000 }, size: { width: 400, height: 300 },
        }],
        viewport: { panX: 0, panY: 0, zoom: 1 }, nextZIndex: 1, zoomedViewId: null,
      },
    };
    return { mainWindow, destination, request };
  }

  it('reveals only the exact existing Canvas destination and focuses it only after its own valid acknowledgement', async () => {
    const { mainWindow, destination, request } = await existingCanvasDestination();
    const count = BrowserWindow.getAllWindows().length;
    const reveal = handlers.get(IPC.WINDOW.REVEAL_CANVAS_POPOUT)!({ sender: mainWindow.webContents }, request);
    expect(destination.webContents.send).toHaveBeenCalledWith(IPC.WINDOW.REQUEST_CANVAS_POPOUT_REVEAL, request);
    expect((destination as any).focused).toBe(false);
    const result = { requestId: request.requestId, viewport: { panX: -4800, panY: -5850, zoom: 1 } };
    findOnHandler(IPC.WINDOW.CANVAS_POPOUT_REVEALED)!({ sender: mainWindow.webContents }, result);
    expect((destination as any).focused).toBe(false);
    findOnHandler(IPC.WINDOW.CANVAS_POPOUT_REVEALED)!({ sender: destination.webContents }, result);
    await expect(reveal).resolves.toEqual(result);
    expect((destination as any).focused).toBe(true);
    expect(BrowserWindow.getAllWindows()).toHaveLength(count);
    expect((destination as any).closed).toBe(false);
  });

  it('rejects non-application callers, Home/project identity collisions and missing Canvas windows explicitly', async () => {
    const { mainWindow, request } = await existingCanvasDestination();
    const invoke = handlers.get(IPC.WINDOW.REVEAL_CANVAS_POPOUT)!;
    expect(() => invoke({ sender: {} }, request)).toThrow(HOST_SENDER_REFUSED_ERROR);
    expect(() => invoke({ sender: mainWindow.webContents }, { ...request, projectId: undefined })).toThrow('no longer available');
    expect(() => invoke({ sender: mainWindow.webContents }, { ...request, windowId: 999 })).toThrow('no longer available');
  });

  it('cancels, supersedes and times out unacknowledged Canvas reveals without late window focus', async () => {
    vi.useFakeTimers();
    const { mainWindow, destination, request } = await existingCanvasDestination();
    const invoke = handlers.get(IPC.WINDOW.REVEAL_CANVAS_POPOUT)!;
    const first = invoke({ sender: mainWindow.webContents }, request);
    const second = invoke({ sender: mainWindow.webContents }, { ...request, requestId: 'reveal-2' });
    await expect(first).resolves.toMatchObject({ error: 'Canvas navigation was superseded.' });
    findOnHandler(IPC.WINDOW.CANCEL_CANVAS_POPOUT_REVEAL)!({ sender: mainWindow.webContents }, 'reveal-2');
    await expect(second).resolves.toMatchObject({ error: 'Canvas navigation was canceled.' });
    findOnHandler(IPC.WINDOW.CANVAS_POPOUT_REVEALED)!({ sender: destination.webContents }, { requestId: 'reveal-2', viewport: { panX: 0, panY: 0, zoom: 1 } });
    expect((destination as any).focused).toBe(false);
    const timed = invoke({ sender: mainWindow.webContents }, { ...request, requestId: 'reveal-3' });
    await vi.advanceTimersByTimeAsync(1500);
    await expect(timed).resolves.toMatchObject({ error: expect.stringContaining('in time') });
    const closed = invoke({ sender: mainWindow.webContents }, { ...request, requestId: 'reveal-4' });
    (destination as any).destroyed = true;
    (destination as any).emit('closed');
    await expect(closed).resolves.toMatchObject({ error: expect.stringContaining('closed') });
  });

  it('CREATE_POPOUT broadcasts POPOUTS_CHANGED to main window', async () => {
    const mainWin = new (BrowserWindow as any)({});
    const createHandler = handlers.get(IPC.WINDOW.CREATE_POPOUT)!;
    await createHandler({}, { type: 'agent', agentId: 'a1' });

    expect(mainWin.webContents.send).toHaveBeenCalledWith(
      IPC.WINDOW.POPOUTS_CHANGED,
    );
  });

  it('LB-IPC-001: relayAgentState calls removeListener on timeout (not once-wrapper)', async () => {
    vi.useFakeTimers();
    const mainWin = new (BrowserWindow as any)({});
    const handler = handlers.get(IPC.WINDOW.GET_AGENT_STATE)!;

    const statePromise = handler({});

    // Capture requestId from the relay call
    const relayCalls = mainWin.webContents.send.mock.calls.filter(
      (call: any[]) => call[0] === IPC.WINDOW.REQUEST_AGENT_STATE,
    );
    expect(relayCalls.length).toBe(1);
    const requestId = relayCalls[0][1];
    const expectedChannel = `${IPC.WINDOW.AGENT_STATE_RESPONSE}:${requestId}`;

    // Advance past timeout — this should fire the timeout callback
    vi.advanceTimersByTime(1500);
    await statePromise;

    // ipcMain.removeListener must have been called on the per-request channel
    const removeListenerCalls = (ipcMain.removeListener as any).mock.calls.filter(
      (call: any[]) => call[0] === expectedChannel,
    );
    expect(removeListenerCalls.length).toBe(1);
    // Second arg must be the handler function reference (not a once-wrapper)
    expect(typeof removeListenerCalls[0][1]).toBe('function');

    vi.useRealTimers();
  });

  it('LB-IPC-001: relayAgentState registers handler with ipcMain.on (not ipcMain.once)', () => {
    new (BrowserWindow as any)({});
    const handler = handlers.get(IPC.WINDOW.GET_AGENT_STATE)!;

    // Kick off relay (cold cache, no response sent)
    handler({});

    // The relay must use ipcMain.on for the per-request response channel
    // so removeListener can reliably remove it by reference.
    const onCalls = (ipcMain.on as any).mock.calls;
    const perRequestOnCall = onCalls.find(
      (call: any[]) => typeof call[0] === 'string' && call[0].startsWith(IPC.WINDOW.AGENT_STATE_RESPONSE + ':'),
    );
    expect(perRequestOnCall).toBeDefined();

    // ipcMain.once must NOT have been used for this channel
    const onceCalls = (ipcMain.once as any).mock.calls;
    const perRequestOnceCall = onceCalls.find(
      (call: any[]) => typeof call[0] === 'string' && call[0].startsWith(IPC.WINDOW.AGENT_STATE_RESPONSE + ':'),
    );
    expect(perRequestOnceCall).toBeUndefined();
  });

  it('GET_CANVAS_STATE relay uses keyed ipcMain.on (not ipcMain.once) and removes the exact listener on timeout (#4991)', async () => {
    vi.useFakeTimers();
    const mainWin = new BrowserWindow({});
    const handler = handlers.get(IPC.WINDOW.GET_CANVAS_STATE)!;

    const statePromise = handler({}, 'canvas-timeout', 'app');

    const relayCalls = vi.mocked(mainWin.webContents.send).mock.calls.filter(
      (call) => call[0] === IPC.WINDOW.REQUEST_CANVAS_STATE,
    );
    expect(relayCalls.length).toBe(1);
    const requestId = relayCalls[0][1] as string;
    const expectedChannel = `${IPC.WINDOW.CANVAS_STATE_RESPONSE}:${requestId}`;

    // Must register with ipcMain.on, never ipcMain.once.
    const onCall = vi.mocked(ipcMain.on).mock.calls.find((call) => call[0] === expectedChannel);
    expect(onCall).toBeDefined();
    const registeredListener = onCall![1];
    const onceCall = vi.mocked(ipcMain.once).mock.calls.find((call) => call[0] === expectedChannel);
    expect(onceCall).toBeUndefined();

    vi.advanceTimersByTime(1500);
    await expect(statePromise).resolves.toBeNull();

    // Must remove the exact registered listener reference on timeout.
    const removeListenerCalls = vi.mocked(ipcMain.removeListener).mock.calls.filter(
      (call) => call[0] === expectedChannel,
    );
    expect(removeListenerCalls.length).toBe(1);
    expect(removeListenerCalls[0][1]).toBe(registeredListener);
  });

  describe('LB-IPC-005: circular relay guard prevents stall', () => {
    it('returns cached state immediately when relayInProgress is set (no pending relay)', async () => {
      // Seed the agent state cache via broadcast
      const cachedState = {
        agents: { 'a1': { status: 'idle' } },
        agentDetailedStatus: {},
        agentIcons: {},
      };
      const broadcastHandler = findOnHandler(IPC.WINDOW.AGENT_STATE_CHANGED);
      expect(broadcastHandler).toBeDefined();
      broadcastHandler!({}, cachedState);

      // Create a main window so the GET_AGENT_STATE can serve from cache
      const mainWin = new (BrowserWindow as any)({});
      void mainWin;

      const handler = handlers.get(IPC.WINDOW.GET_AGENT_STATE)!;

      // Cache is populated — handler serves from cache immediately (no relay needed)
      const result = await handler({});
      expect(result).toEqual(cachedState);

      // No relay was needed since cache was warm
      const relayCalls = mainWin.webContents.send.mock.calls.filter(
        (call: any[]) => call[0] === IPC.WINDOW.REQUEST_AGENT_STATE,
      );
      expect(relayCalls.length).toBe(0);
    });

    it('_resetForTesting clears relayInProgress so a fresh relay can start', () => {
      _resetForTesting();
      // Reinitialize handlers after reset (reset clears module state)
      handlers = new Map();
      (ipcMain.handle as any).mockImplementation((channel: string, h: any) => handlers.set(channel, wrapWindowHandler(h)));
      registerWindowHandlers();

      const mainWin = new (BrowserWindow as any)({});
      void mainWin;

      const handler = handlers.get(IPC.WINDOW.GET_AGENT_STATE)!;
      void handler({});

      const relayCalls = mainWin.webContents.send.mock.calls.filter(
        (call: any[]) => call[0] === IPC.WINDOW.REQUEST_AGENT_STATE,
      );
      expect(relayCalls.length).toBe(1);
    });
  });
});
