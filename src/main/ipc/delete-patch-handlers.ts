import { BrowserWindow, dialog, ipcMain, type IpcMainInvokeEvent } from 'electron';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { createHash } from 'node:crypto';
import { IPC } from '../../shared/ipc-channels';
import type { DeletePatchArtifactRef } from '../../shared/delete-patch-command';
import type { LocalDeletePatchSaveResult } from '../../shared/delete-patch-recovery';
import { DELETE_PATCH_LIMITS, PatchArtifactError } from '../services/delete-patch-artifacts';
import { deletePatchArtifactRoot, hostDeletePatchArtifacts } from '../services/delete-patch-artifact-host';
import { reserveDeletePatchSave } from '../services/delete-patch-save-budget';
import { withHostSender } from './validation';
const idPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const same = (a: DeletePatchArtifactRef, b: DeletePatchArtifactRef) => a.id === b.id && a.bytes === b.bytes && a.sha256 === b.sha256 && a.expiresAt === b.expiresAt;
function reference(raw: unknown): DeletePatchArtifactRef {
  const row = raw as DeletePatchArtifactRef;
  if (!row || typeof row !== 'object' || Array.isArray(row) || Object.keys(row).some(key => !['id', 'bytes', 'sha256', 'expiresAt'].includes(key))
    || !idPattern.test(row.id) || !Number.isSafeInteger(row.bytes) || row.bytes < 1 || row.bytes > DELETE_PATCH_LIMITS.artifactBytes
    || !/^[a-f0-9]{64}$/.test(row.sha256) || !Number.isSafeInteger(row.expiresAt)) throw new Error('invalid_recovered_patch');
  return { id: row.id, bytes: row.bytes, sha256: row.sha256, expiresAt: row.expiresAt };
}
class RecoveredPatchHumanWindowError extends Error {
  constructor() {
    super('recovered_patch_human_window_required');
    this.name = 'RecoveredPatchHumanWindowError';
  }
}
function capture(event: IpcMainInvokeEvent) {
  const frame = event.senderFrame, window = BrowserWindow.fromWebContents(event.sender);
  let retired = false;
  const current = () => {
    if (retired || event.sender.isDestroyed() || !window || window.isDestroyed() || BrowserWindow.fromWebContents(event.sender) !== window || !frame || frame !== event.sender.mainFrame) throw new RecoveredPatchHumanWindowError();
  };
  current();
  const retire = () => { retired = true; };
  const navigate = (_event: unknown, _url: string, _inPlace: boolean, mainFrame: boolean) => { if (mainFrame) retire(); };
  event.sender.once('destroyed', retire); event.sender.once('render-process-gone', retire); event.sender.on('did-start-navigation', navigate);
  return { window: window!, current, release: () => { event.sender.off('destroyed', retire); event.sender.off('render-process-gone', retire); event.sender.off('did-start-navigation', navigate); } };
}
function safeReason(error: unknown) {
  if (error instanceof PatchArtifactError) return error.code;
  return error instanceof RecoveredPatchHumanWindowError ? 'recovered_patch_human_window_required' : 'recovered_patch_unavailable';
}
async function outsideStore(destination: string) {
  let resolved: string;
  try { resolved = await fs.realpath(destination); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; resolved = path.join(await fs.realpath(path.dirname(destination)), path.basename(destination)); }
  const relative = path.relative(deletePatchArtifactRoot(), resolved);
  if (!relative || !relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative)) throw new Error('recovered_patch_destination_is_storage');
}
export function registerDeletePatchHandlers(): void {
  ipcMain.handle(IPC.AGENT.LIST_RECOVERED_PATCHES, withHostSender(async (event) => {
    const human = capture(event as IpcMainInvokeEvent);
    try { const result = await hostDeletePatchArtifacts().listForLocalHuman(human.current); human.current(); return result; }
    catch (error) { throw new Error(safeReason(error)); }
    finally { human.release(); }
  }, IPC.AGENT.LIST_RECOVERED_PATCHES));
  ipcMain.handle(IPC.AGENT.READ_RECOVERED_PATCH, withHostSender(async (event, id: string, offset: number, length: number) => {
    const human = capture(event as IpcMainInvokeEvent);
    try {
      if (typeof id !== 'string' || !idPattern.test(id)) throw new Error('invalid_recovered_patch');
      const part = await hostDeletePatchArtifacts().readForLocalHuman(id, offset, length, human.current); human.current();
      return { ...part, data: part.data.toString('base64') };
    } catch (error) { throw new Error(safeReason(error)); }
    finally { human.release(); }
  }, IPC.AGENT.READ_RECOVERED_PATCH));
  ipcMain.handle(IPC.AGENT.SAVE_RECOVERED_PATCH, withHostSender(async (event, raw: unknown): Promise<LocalDeletePatchSaveResult> => {
    const human = capture(event as IpcMainInvokeEvent); let releaseSave: (() => void) | undefined, dispatched = false;
    try {
      const expected = reference(raw), store = hostDeletePatchArtifacts();
      if (BrowserWindow.getFocusedWindow() !== human.window) return { state: 'failed', reason: 'recovered_patch_original_window_not_focused' };
      releaseSave = reserveDeletePatchSave(event.sender, expected.bytes);
      if (!releaseSave) return { state: 'failed', reason: 'recovered_patch_save_busy' };
      const entry = (await store.listForLocalHuman(human.current)).find(row => same(row.artifact, expected)); human.current();
      if (!entry) return { state: 'failed', reason: 'artifact_not_found_or_expired' };
      const extension = entry.output?.format === 'plain-patch' ? 'patch' : entry.output?.format === 'exact-restore' ? 'clubhouse-patch' : 'recovery';
      const picked = await dialog.showSaveDialog(human.window, { title: 'Save retained recovery file', defaultPath: `${expected.id}.${extension}`, filters: [{ name: 'Recovery file', extensions: [extension] }], properties: ['showOverwriteConfirmation'] });
      human.current();
      if (picked.canceled || !picked.filePath) return { state: 'cancelled' };
      const bytes = Buffer.alloc(expected.bytes); let offset = 0;
      const digest = createHash('sha256');
      while (offset < bytes.length) {
        const part = await store.readForLocalHuman(expected.id, offset, Math.min(DELETE_PATCH_LIMITS.chunkBytes, bytes.length - offset), human.current); human.current();
        if (!same(part.artifact, expected) || part.offset !== offset || part.data.length !== Math.min(DELETE_PATCH_LIMITS.chunkBytes, bytes.length - offset) || part.eof !== (offset + part.data.length === bytes.length)) throw new Error('recovered_patch_changed');
        part.data.copy(bytes, offset); digest.update(part.data); offset += part.data.length;
      }
      if (digest.digest('hex') !== expected.sha256) throw new Error('recovered_patch_changed');
      await outsideStore(picked.filePath);
      // Original human/TTL/host-resolved bytes after the LAST awaited lookup, immediately before the OS write.
      store.assertForLocalHuman(expected, human.current); human.current(); dispatched = true;
      await fs.writeFile(picked.filePath, bytes);
      human.current(); return { state: 'saved' };
    } catch (error) { return { state: dispatched ? 'unknown' : 'failed', reason: safeReason(error) }; }
    finally { releaseSave?.(); human.release(); }
  }, IPC.AGENT.SAVE_RECOVERED_PATCH));
}
