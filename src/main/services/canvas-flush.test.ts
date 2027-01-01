import { EventEmitter } from 'events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { IPC } from '../../shared/ipc-channels';

const state = vi.hoisted(() => ({ windows: [] as Array<{ isDestroyed: () => boolean; webContents: EventEmitter & { id: number; isDestroyed: () => boolean; send: ReturnType<typeof vi.fn> } }> }));
vi.mock('electron', async () => {
  const { EventEmitter } = await import('events');
  return {
    BrowserWindow: {
      getAllWindows: () => state.windows,
      fromWebContents: (sender: { id?: number }) => state.windows.find((w) => w.webContents.id === sender.id) ?? ({ isDestroyed: () => false }),
    },
    ipcMain: new EventEmitter(),
  };
});
import { ipcMain } from 'electron';
import { flushOpenCanvases } from './canvas-flush';
import { createMockHostEvent, installTestHostEntryUrl } from '../ipc/__test-utils__/mock-host-event';

function windowWithId(id: number) {
  return { isDestroyed: () => false, webContents: Object.assign(new EventEmitter(), { id, isDestroyed: (): boolean => false, send: vi.fn() }) };
}

beforeEach(() => { installTestHostEntryUrl(); });
afterEach(() => { state.windows = []; vi.useRealTimers(); (ipcMain as unknown as EventEmitter).removeAllListeners(IPC.CANVAS_CMD.FLUSH_RESULT); });

describe('flushOpenCanvases', () => {
  it('waits for each window and ignores unrelated acknowledgements', async () => {
    const one = windowWithId(1);
    const two = windowWithId(2);
    state.windows = [one, two];
    const result = flushOpenCanvases();
    const id = one.webContents.send.mock.calls[0][1];
    // The request goes out on the flush channel and main itself listens for the flush reply.
    expect(one.webContents.send).toHaveBeenCalledWith(IPC.CANVAS_CMD.FLUSH_REQUEST, id);
    expect(two.webContents.send).toHaveBeenCalledWith(IPC.CANVAS_CMD.FLUSH_REQUEST, id);
    expect(ipcMain.listenerCount(IPC.CANVAS_CMD.FLUSH_RESULT)).toBe(2);
    (ipcMain as unknown as EventEmitter).emit(IPC.CANVAS_CMD.FLUSH_RESULT, createMockHostEvent({ id: 3 }), id, true);
    (ipcMain as unknown as EventEmitter).emit(IPC.CANVAS_CMD.FLUSH_RESULT, createMockHostEvent({ id: 1 }), id, true);
    (ipcMain as unknown as EventEmitter).emit(IPC.CANVAS_CMD.FLUSH_RESULT, createMockHostEvent({ id: 2 }), id, true);
    await expect(result).resolves.toEqual({ complete: true });
    expect(ipcMain.listenerCount(IPC.CANVAS_CMD.FLUSH_RESULT)).toBe(0);
    for (const window of state.windows) expect(window.webContents.listenerCount('destroyed')).toBe(0);
  });

  it('reports an incomplete inventory if a window fails to answer', async () => {
    vi.useFakeTimers();
    state.windows = [windowWithId(1)];
    const result = flushOpenCanvases();
    await vi.advanceTimersByTimeAsync(2000);
    await expect(result).resolves.toEqual({ complete: false });
  });
});

it('ignores mismatched ids and releases listeners after timeout or destruction', async () => {
  vi.useFakeTimers();
  for (const closes of [false, true]) {
    const window = windowWithId(1); state.windows = [window];
    const pending = flushOpenCanvases();
    ipcMain.emit(IPC.CANVAS_CMD.FLUSH_RESULT, createMockHostEvent({ id: 1 }), 'wrong', true);
    if (closes) window.webContents.emit('destroyed');
    else await vi.advanceTimersByTimeAsync(2000);
    await expect(pending).resolves.toEqual({ complete: false });
    expect(ipcMain.listenerCount(IPC.CANVAS_CMD.FLUSH_RESULT)).toBe(0);
    expect(window.webContents.listenerCount('destroyed')).toBe(0);
  }
});

it('skips already destroyed windows and handles send failure without listeners', async () => {
  const closed = windowWithId(1); closed.webContents.isDestroyed = () => true;
  state.windows = [closed];
  await expect(flushOpenCanvases()).resolves.toEqual({ complete: true });
  expect(closed.webContents.send).not.toHaveBeenCalled();
  const failing = windowWithId(2); state.windows = [failing];
  failing.webContents.send.mockImplementation(() => { throw new Error('closed'); });
  await expect(flushOpenCanvases()).resolves.toEqual({ complete: false });
  expect(ipcMain.listenerCount(IPC.CANVAS_CMD.FLUSH_RESULT)).toBe(0);
  expect(failing.webContents.listenerCount('destroyed')).toBe(0);
});
