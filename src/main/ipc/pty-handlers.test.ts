import { describe, it, expect, beforeEach, vi } from 'vitest';

vi.mock('electron', () => ({
  BrowserWindow: { fromWebContents: vi.fn(() => ({ isDestroyed: () => false })) },
  ipcMain: { handle: vi.fn(), on: vi.fn() },
}));

vi.mock('../services/pty-manager', () => ({
  spawnShell: vi.fn(),
  write: vi.fn(),
  resize: vi.fn(),
  gracefulKill: vi.fn(),
  getBuffer: vi.fn(async () => 'terminal output'),
  getBufferSnapshot: vi.fn(() => ({ data: 'terminal output', seq: 15 })),
  writeBinary: vi.fn(),
}));

vi.mock('../services/log-service', () => ({
  appLog: vi.fn(),
}));

import { ipcMain } from 'electron';
import { IPC } from '../../shared/ipc-channels';
import { registerPtyHandlers } from './pty-handlers';
import { createMockHostEvent, installTestHostEntryUrl, wrapTestHostHandler } from './__test-utils__/mock-host-event';
import { appLog } from '../services/log-service';
import * as ptyManager from '../services/pty-manager';

describe('pty-handlers', () => {
  let handleHandlers: Map<string, (...args: any[]) => any>;
  let onHandlers: Map<string, (...args: any[]) => any>;

  beforeEach(() => {
    vi.clearAllMocks();
    installTestHostEntryUrl();
    handleHandlers = new Map();
    onHandlers = new Map();
    vi.mocked(ipcMain.handle).mockImplementation((channel: string, handler: any) => {
      handleHandlers.set(channel, wrapTestHostHandler(handler));
    });
    vi.mocked(ipcMain.on).mockImplementation(((channel: string, handler: any) => {
      onHandlers.set(channel, wrapTestHostHandler(handler));
    }) as any);
    registerPtyHandlers();
  });

  it('registers handle-based PTY handlers', () => {
    expect(handleHandlers.has(IPC.PTY.SPAWN_SHELL)).toBe(true);
    expect(handleHandlers.has(IPC.PTY.KILL)).toBe(true);
    expect(handleHandlers.has(IPC.PTY.GET_BUFFER)).toBe(true);
    expect(handleHandlers.has(IPC.PTY.GET_BUFFER_SNAPSHOT)).toBe(true);
  });

  it('registers on-based PTY handlers for fire-and-forget operations', () => {
    expect(onHandlers.has(IPC.PTY.WRITE)).toBe(true);
    expect(onHandlers.has(IPC.PTY.WRITE_BINARY)).toBe(true);
    expect(onHandlers.has(IPC.PTY.RESIZE)).toBe(true);
  });

  it('SPAWN_SHELL delegates to ptyManager.spawnShell', async () => {
    const handler = handleHandlers.get(IPC.PTY.SPAWN_SHELL)!;
    await handler({}, 'agent-1', '/project');
    expect(ptyManager.spawnShell).toHaveBeenCalledWith('agent-1', '/project', { onReplace: expect.any(Function) });
  });

  it('SPAWN_SHELL over a remote controller\'s shell ends that controller\'s claim when it replaces it, so typing reaches the new one', async () => {
    const { registerControllerShells } = await import('../services/pty-shell-sessions');
    const claims = new Set(['utility_durable_x']);
    const end = vi.fn((id: string) => { claims.delete(id); });
    registerControllerShells({ has: (id) => claims.has(id), end });
    try {
      await handleHandlers.get(IPC.PTY.SPAWN_SHELL)!({}, 'utility_durable_x', '/project');
      // Nothing is ended until the old session is actually replaced.
      expect(end).not.toHaveBeenCalled();
      vi.mocked(ptyManager.spawnShell).mock.calls[0][2]!.onReplace!();
      expect(end).toHaveBeenCalledWith('utility_durable_x', 1);
      onHandlers.get(IPC.PTY.WRITE)!({}, 'utility_durable_x', 'ls\n');
      expect(ptyManager.write).toHaveBeenCalledWith('utility_durable_x', 'ls\n');
    } finally { registerControllerShells({ has: () => false, end: () => {} }); }
  });

  it('WRITE delegates to ptyManager.write', () => {
    const handler = onHandlers.get(IPC.PTY.WRITE)!;
    handler({}, 'agent-1', 'ls\n');
    expect(ptyManager.write).toHaveBeenCalledWith('agent-1', 'ls\n');
  });

  it('WRITE and WRITE_BINARY never reach a remote controller\'s shell, whatever id it holds', async () => {
    const { registerControllerShells } = await import('../services/pty-shell-sessions');
    registerControllerShells({ has: (id) => id === 'durable_squatted', end: () => {} });
    try {
      onHandlers.get(IPC.PTY.WRITE)!({}, 'durable_squatted', 'a secret\r');
      onHandlers.get(IPC.PTY.WRITE_BINARY)!({}, 'durable_squatted', '\x1b[M !!');
      expect(ptyManager.write).not.toHaveBeenCalled();
      expect(ptyManager.writeBinary).not.toHaveBeenCalled();
      // Everything else this window types into still goes through.
      onHandlers.get(IPC.PTY.WRITE)!({}, 'agent-1', 'ls\n');
      expect(ptyManager.write).toHaveBeenCalledWith('agent-1', 'ls\n');
    } finally { registerControllerShells({ has: () => false, end: () => {} }); }
  });

  it('WRITE_BINARY delegates to ptyManager.writeBinary', () => {
    const handler = onHandlers.get(IPC.PTY.WRITE_BINARY)!;
    handler({}, 'agent-1', '\x1b[M !!');
    expect(ptyManager.writeBinary).toHaveBeenCalledWith('agent-1', '\x1b[M !!');
  });

  it('GET_BUFFER_SNAPSHOT delegates to ptyManager.getBufferSnapshot', async () => {
    const handler = handleHandlers.get(IPC.PTY.GET_BUFFER_SNAPSHOT)!;
    const result = await handler({}, 'agent-1');
    expect(ptyManager.getBufferSnapshot).toHaveBeenCalledWith('agent-1');
    expect(result).toEqual({ data: 'terminal output', seq: 15 });
  });

  it('RESIZE delegates to ptyManager.resize', () => {
    const handler = onHandlers.get(IPC.PTY.RESIZE)!;
    handler({}, 'agent-1', 120, 40);
    expect(ptyManager.resize).toHaveBeenCalledWith('agent-1', 120, 40);
  });

  it('KILL delegates to ptyManager.gracefulKill', async () => {
    const handler = handleHandlers.get(IPC.PTY.KILL)!;
    await handler({}, 'agent-1');
    expect(ptyManager.gracefulKill).toHaveBeenCalledWith('agent-1');
  });

  it('GET_BUFFER delegates to ptyManager.getBuffer', async () => {
    const handler = handleHandlers.get(IPC.PTY.GET_BUFFER)!;
    const result = await handler({}, 'agent-1');
    expect(ptyManager.getBuffer).toHaveBeenCalledWith('agent-1');
    expect(result).toBe('terminal output');
  });

  it('rejects invalid spawn arguments before delegating', async () => {
    const handler = handleHandlers.get(IPC.PTY.SPAWN_SHELL)!;
    expect(() => handler({}, 'agent-1', null)).toThrow('arg2 must be a string');
    expect(ptyManager.spawnShell).not.toHaveBeenCalled();
  });

  it('rejects PTY write data exceeding max length', () => {
    const handler = onHandlers.get(IPC.PTY.WRITE)!;
    const oversized = 'x'.repeat(64 * 1024 + 1);
    expect(() => handler({}, 'agent-1', oversized)).toThrow('must be at most');
    expect(ptyManager.write).not.toHaveBeenCalled();
  });

  it('accepts PTY write data within max length', () => {
    const handler = onHandlers.get(IPC.PTY.WRITE)!;
    const data = 'x'.repeat(64 * 1024);
    handler({}, 'agent-1', data);
    expect(ptyManager.write).toHaveBeenCalledWith('agent-1', data);
  });

  it('accepts empty PTY write data', () => {
    const handler = onHandlers.get(IPC.PTY.WRITE)!;
    handler({}, 'agent-1', '');
    expect(ptyManager.write).toHaveBeenCalledWith('agent-1', '');
  });

  it('refuses non-host senders on ipcMain.on channels without throwing and logs meta.channel', () => {
    const subframe = createMockHostEvent({ subframeUrl: 'clubhouse-plugin-sandbox://probe-plugin-a/runtime.html' });
    const webview = createMockHostEvent({ type: 'webview', url: 'https://example.com/' });
    const destroyed = createMockHostEvent({ destroyed: true });
    const nullFrame = createMockHostEvent({ nullSenderFrame: true });

    const cases: Array<[string, unknown[], ReturnType<typeof vi.fn>]> = [
      [IPC.PTY.WRITE, ['agent-1', 'echo hi\n'], vi.mocked(ptyManager.write)],
      [IPC.PTY.WRITE_BINARY, ['agent-1', '\x1b[M !!'], vi.mocked(ptyManager.writeBinary)],
      [IPC.PTY.RESIZE, ['agent-1', 120, 40], vi.mocked(ptyManager.resize)],
    ];

    for (const [channel, args, serviceFn] of cases) {
      const listener = onHandlers.get(channel)!;
      for (const [event, expectedReason] of [
        [subframe, 'subframe_sender'],
        [webview, 'non_window_sender'],
        [destroyed, 'destroyed_or_missing_sender'],
        [nullFrame, 'null_sender_frame'],
      ] as const) {
        vi.mocked(appLog).mockClear();
        expect(() => listener(event, ...args)).not.toThrow();
        expect(serviceFn).not.toHaveBeenCalled();
        expect(appLog).toHaveBeenCalledWith(
          'core:security',
          'warn',
          'Blocked IPC request from non-host sender',
          expect.objectContaining({ meta: { channel, reason: expectedReason } }),
        );
      }
    }
  });
});
