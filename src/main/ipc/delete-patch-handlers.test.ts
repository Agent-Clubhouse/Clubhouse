/** Native picker/write are inert mocks; no real Save, agent or relationship effect. */
import { EventEmitter } from 'node:events';
import { createHash } from 'node:crypto';
import { beforeEach, expect, it, vi } from 'vitest';
import { BrowserWindow, dialog, ipcMain, type IpcMainInvokeEvent } from 'electron';
import * as fs from 'node:fs/promises';
import { IPC } from '../../shared/ipc-channels';
import { hostDeletePatchArtifacts } from '../services/delete-patch-artifact-host';
import { PatchArtifactError } from '../services/delete-patch-artifacts';
import { registerDeletePatchHandlers } from './delete-patch-handlers';
const mocks = vi.hoisted(() => ({ list: vi.fn(), read: vi.fn(), check: vi.fn(), window: { isDestroyed: vi.fn(() => false) } }));
vi.mock('electron', () => ({ BrowserWindow: { fromWebContents: vi.fn(() => mocks.window), getFocusedWindow: vi.fn(() => mocks.window) }, ipcMain: { handle: vi.fn() }, dialog: { showSaveDialog: vi.fn() } }));
vi.mock('node:fs/promises', () => ({ realpath: vi.fn(async path => path), writeFile: vi.fn(async () => {}) }));
vi.mock('../services/delete-patch-artifact-host', () => ({ hostDeletePatchArtifacts: vi.fn(() => ({ listForLocalHuman: mocks.list, readForLocalHuman: mocks.read, assertForLocalHuman: mocks.check })), deletePatchArtifactRoot: () => '/private-host-data/recovered-patches' }));
const bytes = Buffer.from('host-resolved bytes');
const artifact = { id: '11111111-1111-4111-8111-111111111111', bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex'), expiresAt: Date.now() + 86400000 };
const entry = { artifact, output: { format: 'plain-patch', target: { agentId: 'gone-agent', projectId: 'gone-project' } } };
function event() { const sender = Object.assign(new EventEmitter(), { mainFrame: {}, isDestroyed: vi.fn(() => false) }); return { sender, senderFrame: sender.mainFrame } as unknown as IpcMainInvokeEvent; }
function handle(channel: string) { return vi.mocked(ipcMain.handle).mock.calls.find(([name]) => name === channel)![1]; }
function deferred<T>() { let resolve!: (v: T) => void; return { promise: new Promise<T>(done => { resolve = done; }), resolve: (v: T) => resolve(v) }; }
beforeEach(() => {
  vi.clearAllMocks();
  mocks.window.isDestroyed.mockReturnValue(false); vi.mocked(BrowserWindow.fromWebContents).mockReturnValue(mocks.window as never); vi.mocked(BrowserWindow.getFocusedWindow).mockReturnValue(mocks.window as never);
  mocks.list.mockImplementation(async current => { current(); return [entry]; });
  mocks.read.mockImplementation(async (_id, offset, length, current) => { current(); const data = bytes.subarray(offset, offset + length); return { artifact, data, offset, eof: offset + data.length === bytes.length }; });
  mocks.check.mockImplementation((_reference, current) => current());
  vi.mocked(dialog.showSaveDialog).mockResolvedValue({ canceled: false, filePath: '/chosen-by-person/recovery.patch' });
  vi.mocked(fs.realpath).mockImplementation(async file => file as string);
  vi.mocked(fs.writeFile).mockResolvedValue(); registerDeletePatchHandlers();
});
it('registers only local read/read/explicit Save and returns no original owner or storage path', async () => {
  expect(vi.mocked(ipcMain.handle).mock.calls.map(([name]) => name)).toEqual([IPC.AGENT.LIST_RECOVERED_PATCHES, IPC.AGENT.READ_RECOVERED_PATCH, IPC.AGENT.SAVE_RECOVERED_PATCH]);
  const e = event(); expect(await handle(IPC.AGENT.LIST_RECOVERED_PATCHES)(e)).toEqual([entry]);
  expect(await handle(IPC.AGENT.READ_RECOVERED_PATCH)(e, artifact.id, 0, 256)).toEqual({ artifact, data: bytes.toString('base64'), offset: 0, eof: true });
  expect(dialog.showSaveDialog).not.toHaveBeenCalled(); expect(fs.writeFile).not.toHaveBeenCalled();
  expect(e.sender.listenerCount('did-start-navigation')).toBe(0);
});
it.each(['subframe', 'unowned', 'destroyed'] as const)('refuses %s before storage or picker', async mode => {
  const e = event(); if (mode === 'subframe') Object.assign(e, { senderFrame: {} }); if (mode === 'unowned') vi.mocked(BrowserWindow.fromWebContents).mockReturnValue(null); if (mode === 'destroyed') vi.mocked(e.sender.isDestroyed).mockReturnValue(true);
  for (const channel of [IPC.AGENT.LIST_RECOVERED_PATCHES, IPC.AGENT.READ_RECOVERED_PATCH, IPC.AGENT.SAVE_RECOVERED_PATCH]) await expect(handle(channel)(e, artifact)).rejects.toThrow('recovered_patch_human_window_required');
  expect(hostDeletePatchArtifacts).not.toHaveBeenCalled(); expect(dialog.showSaveDialog).not.toHaveBeenCalled(); expect(fs.writeFile).not.toHaveBeenCalled();
});
it('uses the original focused main window and host-resolved name/bytes, with a final no-await fence', async () => {
  const e = event(), order: string[] = [];
  mocks.check.mockImplementation((_reference, current) => { current(); order.push('final-check'); }); vi.mocked(fs.writeFile).mockImplementation(async () => { order.push('write'); });
  expect(await handle(IPC.AGENT.SAVE_RECOVERED_PATCH)(e, artifact)).toEqual({ state: 'saved' });
  expect(dialog.showSaveDialog).toHaveBeenCalledExactlyOnceWith(mocks.window, expect.objectContaining({ defaultPath: `${artifact.id}.patch` }));
  expect(fs.writeFile).toHaveBeenCalledExactlyOnceWith('/chosen-by-person/recovery.patch', bytes); expect(order).toEqual(['final-check', 'write']);
  expect(e.sender.listenerCount('destroyed')).toBe(0);
});
it('cancel leaves host retention untouched and dispatches no read or file write', async () => {
  vi.mocked(dialog.showSaveDialog).mockResolvedValueOnce({ canceled: true, filePath: '' });
  expect(await handle(IPC.AGENT.SAVE_RECOVERED_PATCH)(event(), artifact)).toEqual({ state: 'cancelled' });
  expect(mocks.read).not.toHaveBeenCalled(); expect(fs.writeFile).not.toHaveBeenCalled(); expect(await handle(IPC.AGENT.LIST_RECOVERED_PATCHES)(event())).toEqual([entry]);
});
it.each(['expiry', 'window', 'navigation'] as const)('refuses %s while the native picker awaits, without dispatching a write', async mode => {
  const e = event(), picked = deferred<{ canceled: boolean; filePath: string }>(); vi.mocked(dialog.showSaveDialog).mockReturnValueOnce(picked.promise);
  const pending = handle(IPC.AGENT.SAVE_RECOVERED_PATCH)(e, artifact); await vi.waitFor(() => expect(dialog.showSaveDialog).toHaveBeenCalledOnce());
  if (mode === 'window') e.sender.emit('destroyed');
  else if (mode === 'navigation') e.sender.emit('did-start-navigation', {}, 'app:new-main-document', false, true);
  else mocks.read.mockRejectedValueOnce(new PatchArtifactError('artifact_expired'));
  picked.resolve({ canceled: false, filePath: '/chosen-by-person/recovery.patch' });
  expect(await pending).toMatchObject({ state: 'failed' }); expect(fs.writeFile).not.toHaveBeenCalled();
});
it('withholds private read results after original window retirement during a read', async () => {
  const e = event(), part = deferred<unknown>(); mocks.read.mockReturnValueOnce(part.promise);
  const pending = handle(IPC.AGENT.READ_RECOVERED_PATCH)(e, artifact.id, 0, 1); e.sender.emit('destroyed');
  part.resolve({ artifact, data: bytes, offset: 0, eof: true }); await expect(pending).rejects.toThrow('recovered_patch_human_window_required');
});
it('serializes duplicate Save submissions while preserving the original operation', async () => {
  const e = event(), picked = deferred<{ canceled: boolean; filePath: string }>(); vi.mocked(dialog.showSaveDialog).mockReturnValueOnce(picked.promise);
  const pending = handle(IPC.AGENT.SAVE_RECOVERED_PATCH)(e, artifact); await vi.waitFor(() => expect(dialog.showSaveDialog).toHaveBeenCalledOnce());
  expect(await handle(IPC.AGENT.SAVE_RECOVERED_PATCH)(e, artifact)).toMatchObject({ state: 'failed', reason: 'recovered_patch_save_busy' });
  picked.resolve({ canceled: true, filePath: '' }); expect(await pending).toEqual({ state: 'cancelled' });
  expect(dialog.showSaveDialog).toHaveBeenCalledOnce(); expect(fs.writeFile).not.toHaveBeenCalled();
});
it.each(['digest', 'destination', 'final-expiry', 'last-lookup-retirement'] as const)('refuses %s at the final read/path/authority boundary before write', async mode => {
  const e = event();
  if (mode === 'digest') mocks.read.mockImplementationOnce(async () => ({ artifact, data: Buffer.alloc(bytes.length), offset: 0, eof: true }));
  if (mode === 'destination') vi.mocked(fs.realpath).mockResolvedValueOnce('/private-host-data/recovered-patches/retained-content');
  if (mode === 'final-expiry') mocks.check.mockImplementationOnce(() => { throw new PatchArtifactError('artifact_expired'); });
  if (mode === 'last-lookup-retirement') vi.mocked(fs.realpath).mockImplementationOnce(async file => { e.sender.emit('destroyed'); return file as string; });
  expect(await handle(IPC.AGENT.SAVE_RECOVERED_PATCH)(e, artifact)).toMatchObject({ state: 'failed' }); expect(fs.writeFile).not.toHaveBeenCalled();
});
it('keeps a dispatched failed write unknown without replay or artifact removal', async () => {
  vi.mocked(fs.writeFile).mockRejectedValueOnce(new Error('/private/destination may have changed'));
  expect(await handle(IPC.AGENT.SAVE_RECOVERED_PATCH)(event(), artifact)).toEqual({ state: 'unknown', reason: 'recovered_patch_unavailable' });
  expect(fs.writeFile).toHaveBeenCalledOnce(); expect(await handle(IPC.AGENT.LIST_RECOVERED_PATCHES)(event())).toEqual([entry]);
  expect(fs.writeFile).toHaveBeenCalledOnce();
});
