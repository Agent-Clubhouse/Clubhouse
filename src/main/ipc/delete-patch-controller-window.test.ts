/** Electron APIs are inert: no native window or Save dialog is created. */
import { EventEmitter } from 'node:events';
import { beforeEach, expect, it, vi } from 'vitest';
import { BrowserWindow, dialog, type IpcMainInvokeEvent } from 'electron';
import { captureDeletePatchControllerWindow } from './delete-patch-controller-window';
const fixture = vi.hoisted(() => ({ window: { isDestroyed: vi.fn(() => false) } }));
vi.mock('electron', () => ({ BrowserWindow: { fromWebContents: vi.fn(), getFocusedWindow: vi.fn() }, dialog: { showSaveDialog: vi.fn() } }));
function event() { const sender = Object.assign(new EventEmitter(), { mainFrame: {}, isDestroyed: vi.fn(() => false) }); return { sender, senderFrame: sender.mainFrame } as unknown as IpcMainInvokeEvent; }
const name = '11111111-1111-4111-8111-111111111111.patch';
beforeEach(() => {
  vi.clearAllMocks(); fixture.window.isDestroyed.mockReturnValue(false);
  vi.mocked(BrowserWindow.fromWebContents).mockReturnValue(fixture.window as never); vi.mocked(BrowserWindow.getFocusedWindow).mockReturnValue(fixture.window as never);
  vi.mocked(dialog.showSaveDialog).mockResolvedValue({ canceled: true, filePath: '' });
});
it.each(['subframe', 'unowned', 'destroyed', 'destroyed-window'] as const)('rejects %s before attaching any capability', kind => {
  const e = event(); if (kind === 'subframe') Object.assign(e, { senderFrame: {} });
  if (kind === 'unowned') vi.mocked(BrowserWindow.fromWebContents).mockReturnValue(null);
  if (kind === 'destroyed') vi.mocked(e.sender.isDestroyed).mockReturnValue(true); if (kind === 'destroyed-window') fixture.window.isDestroyed.mockReturnValue(true);
  expect(() => captureDeletePatchControllerWindow(e)).toThrow('original_human_window'); expect(e.sender.listenerCount('did-start-navigation')).toBe(0); expect(dialog.showSaveDialog).not.toHaveBeenCalled();
});
it('holds the exact original sender/frame/window and cancellation returns no destination', async () => {
  const e = event(), human = captureDeletePatchControllerWindow(e);
  expect(human.key).toBe(e.sender); expect(human.frame).toBe(e.senderFrame); expect(human.focused()).toBe(true);
  expect(await human.pick(name)).toBeUndefined(); expect(dialog.showSaveDialog).toHaveBeenCalledExactlyOnceWith(fixture.window, expect.objectContaining({ defaultPath: name, properties: ['showOverwriteConfirmation'] }));
  human.release(); human.release(); expect(e.sender.eventNames()).toEqual([]); expect(human.current).toThrow('retired');
});
it.each(['destroyed', 'render-process-gone', 'navigation', 'reparent', 'new-frame'] as const)('rejects late picker output after %s and cannot revive on A-B-A', async kind => {
  const e = event(), human = captureDeletePatchControllerWindow(e); let finish!: (v: { canceled: boolean; filePath: string }) => void;
  vi.mocked(dialog.showSaveDialog).mockImplementationOnce(() => new Promise(done => { finish = done; })); const pending = human.pick(name);
  if (kind === 'navigation') e.sender.emit('did-start-navigation', {}, 'app:other', false, true);
  else if (kind === 'reparent') vi.mocked(BrowserWindow.fromWebContents).mockReturnValueOnce({} as never);
  else if (kind === 'new-frame') Object.assign(e.sender, { mainFrame: {} }); else e.sender.emit(kind);
  expect(human.current).toThrow('retired');
  // Even a transient parent/frame mismatch retires this witness permanently after it is observed.
  Object.assign(e.sender, { mainFrame: e.senderFrame }); vi.mocked(BrowserWindow.fromWebContents).mockReturnValue(fixture.window as never);
  finish({ canceled: false, filePath: '/person/choice.patch' });
  await expect(pending).rejects.toThrow('retired'); human.release(); expect(e.sender.eventNames()).toEqual([]);
});
it('keeps subframe navigation separate and rejects arbitrary renderer filenames', async () => {
  const e = event(), human = captureDeletePatchControllerWindow(e); e.sender.emit('did-start-navigation', {}, 'app:child', false, false); human.current();
  await expect(human.pick('../../renderer-supplied.patch')).rejects.toThrow('invalid_save_name'); expect(dialog.showSaveDialog).not.toHaveBeenCalled(); human.release();
});
