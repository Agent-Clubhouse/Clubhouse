/** Real bounded disposable retention, inert native picker/destination write only. */
import { EventEmitter } from 'node:events';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as os from 'node:os';
import { expect, it, vi } from 'vitest';
import { dialog, ipcMain, type IpcMainInvokeEvent } from 'electron';
import { DELETE_PATCH_LIMITS, DeletePatchArtifacts } from '../services/delete-patch-artifacts';
import { registerDeletePatchHandlers } from './delete-patch-handlers';
import { installTestHostEntryUrl, TEST_HOST_ENTRY_URL } from './__test-utils__/mock-host-event';
import { IPC } from '../../shared/ipc-channels';
const fixture = vi.hoisted(() => ({ store: undefined as DeletePatchArtifacts | undefined, root: '', window: { isDestroyed: () => false } }));
vi.mock('electron', () => ({ BrowserWindow: { fromWebContents: () => fixture.window, getFocusedWindow: () => fixture.window }, ipcMain: { handle: vi.fn() }, dialog: { showSaveDialog: vi.fn() } }));
vi.mock('../services/delete-patch-artifact-host', () => ({ hostDeletePatchArtifacts: () => fixture.store!, deletePatchArtifactRoot: () => fixture.root }));
vi.mock('node:fs/promises', async original => ({ ...await original<typeof import('node:fs/promises')>(), writeFile: vi.fn(async () => {}) }));
it.each(['cancel', 'expire', 'retire', 'save'] as const)('keeps storage recovery independent while a real retained artifact awaits mocked picker %s', async mode => {
  const temporary = await fs.mkdtemp(path.join(os.tmpdir(), 'patch-native-picker-fixture-'));
  fixture.root = path.join(temporary, 'artifacts'); let wall = Date.now(), elapsed = 0;
  const options = { root: fixture.root, now: () => wall, monotonicNow: () => elapsed,
    ...(process.platform === 'win32' && { inspectDirectory: async () => {}, syncDirectory: async () => {} }) };
  let store = new DeletePatchArtifacts(options);
  const bytes = Buffer.from('complete retained patch');
  const owner = { host: 'host', requester: 'requester', pairing: 'original-process' };
  try {
    const reference = await store.publish(owner, { operationEpoch: 'old', intentId: 'intent', reviewedDigest: 'a'.repeat(64), worktreeVersion: 'b'.repeat(64) }, bytes, () => {});
    await store.close(); store = new DeletePatchArtifacts(options); fixture.store = store;
    // Reopen from app data; no project, worktree, agent or former remote session is available.
    expect(await store.listForLocalHuman(() => {})).toEqual([{ artifact: reference }]);
    installTestHostEntryUrl();
    vi.mocked(ipcMain.handle).mockClear(); registerDeletePatchHandlers();
    const save = vi.mocked(ipcMain.handle).mock.calls.find(([name]) => name === IPC.AGENT.SAVE_RECOVERED_PATCH)![1];
    const frame = { url: TEST_HOST_ENTRY_URL }, sender = Object.assign(new EventEmitter(), { mainFrame: frame, isDestroyed: () => false, getType: () => 'window' });
    const event = { sender, senderFrame: frame } as unknown as IpcMainInvokeEvent;
    let pick!: (value: { canceled: boolean; filePath: string }) => void;
    vi.mocked(dialog.showSaveDialog).mockImplementationOnce(() => new Promise(resolve => { pick = resolve; }));
    vi.mocked(fs.writeFile).mockClear();
    const pending = save(event, reference); await vi.waitFor(() => expect(pick).toBeTypeOf('function'));
    if (mode === 'expire') { wall += DELETE_PATCH_LIMITS.ttlMs; elapsed += DELETE_PATCH_LIMITS.ttlMs; }
    if (mode === 'retire') sender.emit('destroyed');
    const destination = path.join(temporary, 'chosen-copy.patch');
    pick({ canceled: mode === 'cancel', filePath: destination });
    const result = await pending;
    expect(result).toMatchObject({ state: mode === 'cancel' ? 'cancelled' : mode === 'save' ? 'saved' : 'failed' });
    if (mode === 'save') expect(fs.writeFile).toHaveBeenCalledExactlyOnceWith(destination, bytes);
    else expect(fs.writeFile).not.toHaveBeenCalled();
    await expect(fs.stat(destination)).rejects.toMatchObject({ code: 'ENOENT' }); // Destination writes are all inert.
    if (mode === 'expire') expect(await store.listForLocalHuman(() => {})).toEqual([]);
    else {
      const retained = await store.readForLocalHuman(reference.id, 0, bytes.length, () => {});
      expect(retained.data).toEqual(bytes); expect(retained.artifact).toEqual(reference);
    }
    expect(await store.status({ ...owner, pairing: 'new-process' }, reference.id, () => {})).toEqual({ state: 'unknown' });
    expect(sender.listenerCount('destroyed')).toBe(0);
  } finally { await store.close(); fixture.store = undefined; await fs.rm(temporary, { recursive: true, force: true }); }
});
