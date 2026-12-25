import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const { mockGetAllWindows } = vi.hoisted(() => ({
  mockGetAllWindows: vi.fn(),
}));

vi.mock('electron', () => ({
  BrowserWindow: {
    getAllWindows: mockGetAllWindows,
  },
}));

import {
  broadcastToAllWindows,
  clearAllPolicies,
  flushAllPending,
} from './ipc-broadcast';
import { registerDefaultBroadcastPolicies } from './ipc-broadcast-policies';

function createMockWindow() {
  return {
    isDestroyed: vi.fn(() => false),
    webContents: {
      send: vi.fn(),
    },
  };
}

describe('registerDefaultBroadcastPolicies', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    clearAllPolicies();
    flushAllPending();
    registerDefaultBroadcastPolicies();
  });

  afterEach(() => {
    clearAllPolicies();
    flushAllPending();
    vi.useRealTimers();
  });

  it('throttles pty:data with merge (concatenates chunks)', () => {
    const win = createMockWindow();
    mockGetAllWindows.mockReturnValue([win]);

    broadcastToAllWindows('pty:data', 'agent-1', 'hello ', 6);
    broadcastToAllWindows('pty:data', 'agent-1', 'world', 11);

    // Not sent yet
    expect(win.webContents.send).not.toHaveBeenCalled();

    vi.advanceTimersByTime(16);

    expect(win.webContents.send).toHaveBeenCalledTimes(1);
    // Merged chunk carries the seq at its end so the renderer can trim it
    // against a buffer snapshot taken inside the batching window.
    expect(win.webContents.send).toHaveBeenCalledWith('pty:data', 'agent-1', 'hello world', 11);
  });

  it('throttles agent:hook-event with merge (batches events into array)', () => {
    const win = createMockWindow();
    mockGetAllWindows.mockReturnValue([win]);

    const ev1 = { kind: 'pre_tool', toolName: 'Read', timestamp: 1 };
    const ev2 = { kind: 'post_tool', toolName: 'Read', timestamp: 2 };

    broadcastToAllWindows('agent:hook-event', 'agent-1', ev1);
    broadcastToAllWindows('agent:hook-event', 'agent-1', ev2);

    expect(win.webContents.send).not.toHaveBeenCalled();

    vi.advanceTimersByTime(50);

    // Single IPC message with batched array instead of 2 separate calls
    expect(win.webContents.send).toHaveBeenCalledTimes(1);
    expect(win.webContents.send).toHaveBeenCalledWith('agent:hook-event', 'agent-1', [ev1, ev2]);
  });

  it('sends a single hook event unwrapped when only one arrives in the window', () => {
    const win = createMockWindow();
    mockGetAllWindows.mockReturnValue([win]);

    const ev1 = { kind: 'pre_tool', toolName: 'Read', timestamp: 1 };

    broadcastToAllWindows('agent:hook-event', 'agent-1', ev1);

    vi.advanceTimersByTime(50);

    // Single event is sent as-is (no array wrapping) for backwards compatibility
    expect(win.webContents.send).toHaveBeenCalledTimes(1);
    expect(win.webContents.send).toHaveBeenCalledWith('agent:hook-event', 'agent-1', ev1);
  });

  it('throttles chat:event per agent into a single frame batch', () => {
    const win = createMockWindow();
    mockGetAllWindows.mockReturnValue([win]);

    const a1 = { agentId: 'agent-1', seq: 1, type: 'agent_message_chunk', data: { text: 'hi ' } };
    const a2 = { agentId: 'agent-1', seq: 2, type: 'agent_message_chunk', data: { text: 'there' } };
    const b1 = { agentId: 'agent-2', seq: 1, type: 'agent_message_chunk', data: { text: 'other' } };

    broadcastToAllWindows('chat:event', a1);
    broadcastToAllWindows('chat:event', a2);
    broadcastToAllWindows('chat:event', b1);

    expect(win.webContents.send).not.toHaveBeenCalled();

    vi.advanceTimersByTime(16);

    expect(win.webContents.send).toHaveBeenCalledTimes(2);
    expect(win.webContents.send).toHaveBeenCalledWith('chat:event', [a1, a2]);
    expect(win.webContents.send).toHaveBeenCalledWith('chat:event', b1);
  });

  it('does not throttle unregistered channels', () => {
    const win = createMockWindow();
    mockGetAllWindows.mockReturnValue([win]);

    broadcastToAllWindows('annex:status-changed', { connected: true });

    expect(win.webContents.send).toHaveBeenCalledTimes(1);
    expect(win.webContents.send).toHaveBeenCalledWith('annex:status-changed', { connected: true });
  });
});
