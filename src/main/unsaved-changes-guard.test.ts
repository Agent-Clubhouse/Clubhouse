import { EventEmitter } from 'node:events';
import type { BrowserWindow } from 'electron';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  showMessageBox: vi.fn(),
  showMessageBoxSync: vi.fn(),
  clearWindowClosing: vi.fn(),
}));
vi.mock('electron', () => ({
  dialog: { showMessageBox: h.showMessageBox, showMessageBoxSync: h.showMessageBoxSync },
}));
vi.mock('./renderer-recovery', () => ({ clearWindowClosing: h.clearWindowClosing }));
vi.mock('./services/log-service', () => ({ appLog: vi.fn() }));

import { confirmQuitWithUnsavedChanges, installUnsavedChangesGuard } from './unsaved-changes-guard';

const CANCEL = 0;
const DISCARD = 1;

function fakeWindow(query: () => Promise<unknown>, destroyed = false) {
  const webContents = Object.assign(new EventEmitter(), { id: 7, executeJavaScript: vi.fn(query) });
  const win = { webContents, isDestroyed: () => destroyed } as unknown as BrowserWindow;
  installUnsavedChangesGuard(win);
  /** Whether the held unload was let through. */
  const unload = (): boolean => {
    const preventDefault = vi.fn();
    webContents.emit('will-prevent-unload', { preventDefault });
    return preventDefault.mock.calls.length > 0;
  };
  return { win, unload, executeJavaScript: webContents.executeJavaScript };
}

describe('unsaved changes guard', () => {
  beforeEach(() => {
    h.showMessageBox.mockReset();
    h.showMessageBoxSync.mockReset().mockReturnValue(CANCEL);
    h.clearWindowClosing.mockReset();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('quits a clean window without asking, and does not ask when it closes', async () => {
    const { win, unload } = fakeWindow(async () => false);
    await expect(confirmQuitWithUnsavedChanges(win)).resolves.toBe(true);
    expect(unload()).toBe(true);
    expect(h.showMessageBox).not.toHaveBeenCalled();
    expect(h.showMessageBoxSync).not.toHaveBeenCalled();
  });

  it('asks once when the person discards at quit', async () => {
    h.showMessageBox.mockResolvedValue({ response: DISCARD });
    const { win, unload } = fakeWindow(async () => true);
    await expect(confirmQuitWithUnsavedChanges(win)).resolves.toBe(true);
    expect(unload()).toBe(true);
    expect(h.showMessageBox).toHaveBeenCalledOnce();
    expect(h.showMessageBoxSync).not.toHaveBeenCalled();
  });

  it('stays open on Cancel, and still asks at a later close', async () => {
    h.showMessageBox.mockResolvedValue({ response: CANCEL });
    const { win, unload } = fakeWindow(async () => true);
    await expect(confirmQuitWithUnsavedChanges(win)).resolves.toBe(false);
    expect(unload()).toBe(false);
    expect(h.showMessageBoxSync).toHaveBeenCalledOnce();
  });

  it('quits when the query is rejected, and does not ask when the window closes', async () => {
    const { win, unload } = fakeWindow(() => Promise.reject(new Error('renderer gone')));
    await expect(confirmQuitWithUnsavedChanges(win)).resolves.toBe(true);
    expect(unload()).toBe(true);
    expect(h.showMessageBoxSync).not.toHaveBeenCalled();
  });

  it('quits when the query times out, and does not ask when the window closes', async () => {
    vi.useFakeTimers();
    const { win, unload } = fakeWindow(() => new Promise<unknown>(() => {}));
    const answer = confirmQuitWithUnsavedChanges(win);
    await vi.advanceTimersByTimeAsync(2_000);
    await expect(answer).resolves.toBe(true);
    expect(unload()).toBe(true);
    expect(h.showMessageBoxSync).not.toHaveBeenCalled();
  });

  it('quits without asking a destroyed window', async () => {
    const { win, executeJavaScript } = fakeWindow(async () => true, true);
    await expect(confirmQuitWithUnsavedChanges(win)).resolves.toBe(true);
    expect(executeJavaScript).not.toHaveBeenCalled();
  });

  it('tells renderer recovery the window stays when a close is cancelled', () => {
    const { unload } = fakeWindow(async () => true);
    expect(unload()).toBe(false);
    expect(h.clearWindowClosing).toHaveBeenCalledWith(7);
    h.showMessageBoxSync.mockReturnValue(DISCARD);
    h.clearWindowClosing.mockClear();
    expect(unload()).toBe(true);
    expect(h.clearWindowClosing).not.toHaveBeenCalled();
  });
});
