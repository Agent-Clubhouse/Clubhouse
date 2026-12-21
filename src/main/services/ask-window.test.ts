import { EventEmitter } from 'events';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { WebContents } from 'electron';
vi.mock('electron', async () => {
  const { EventEmitter } = await import('events');
  return { ipcMain: new EventEmitter() };
});
vi.mock('../ipc/host-sender', () => ({ withHostListener: vi.fn() }));
import { ipcMain } from 'electron';
import { withHostListener } from '../ipc/host-sender';
import { askWindow } from './ask-window';

beforeEach(() => {
  vi.useFakeTimers();
  vi.mocked(withHostListener).mockImplementation(listener => listener);
});
afterEach(() => { vi.useRealTimers(); ipcMain.removeAllListeners(); });

it.each(['reply', 'timeout', 'already-destroyed', 'destroyed', 'send-throws'] as const)(
  'cleans every request resource on %s', async path => {
    const contents = Object.assign(new EventEmitter(), { isDestroyed: () => path === 'already-destroyed' });
    const send = vi.fn();
    if (path === 'send-throws') send.mockImplementation(() => { throw new Error('closed'); });
    const pending = askWindow<string>(contents as unknown as WebContents, {
      requestId: 'fixture', timeoutMs: 1500, unavailable: () => 'fallback', send,
      reply: {
        channel: () => 'fixture:reply',
        receive: (_event, args, id) => args[0] === id ? { value: String(args[1]) } : undefined,
      },
    });
    ipcMain.emit('fixture:reply', {}, 'wrong', 'ignored');
    if (path === 'reply') ipcMain.emit('fixture:reply', {}, 'fixture', 'answer');
    if (path === 'timeout') await vi.advanceTimersByTimeAsync(1500);
    if (path === 'destroyed') contents.emit('destroyed');
    await expect(pending).resolves.toBe(path === 'reply' ? 'answer' : 'fallback');
    expect(ipcMain.listenerCount('fixture:reply')).toBe(0);
    expect(contents.listenerCount('destroyed')).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
    if (path === 'already-destroyed') expect(send).not.toHaveBeenCalled();
  },
);
