/** Original local human-frame controller. No generic proxy, local deletion fallback or renderer destination. */
import { ipcMain, type IpcMainInvokeEvent } from 'electron';
import { IPC } from '../../shared/ipc-channels';
import type { DeletePatchSupport } from '../../shared/delete-patch-controller';
import type { LocalDeletePatchSaveResult } from '../../shared/delete-patch-recovery';
import { captureDeletePatchControllerClient } from '../services/annex-client';
import { captureDeletePatchControllerWindow } from './delete-patch-controller-window';
import { deletePatchExecutorEnabled } from '../services/delete-patch-receipt';
import * as annexControl from '../services/annex-control';
import { DELETE_PATCH_EXECUTOR_FEATURE } from '../../shared/delete-patch-command';
import { DeletePatchControllerRegistry } from './delete-patch-controller-registry';
const registry = new DeletePatchControllerRegistry();
const supportWindows = new Set<object>();
async function safe<T>(run: () => Promise<T>): Promise<T> {
  try { return await run(); } catch { throw new Error('delete_patch_controller_unavailable'); } // telemetry-exempt: never forward a private route/native diagnostic to the renderer.
}
async function publish<T extends object>(event: IpcMainInvokeEvent, run: () => Promise<T>): Promise<T> {
  try { const result = await run(); registry.assertPublication(event, result); return result; }
  catch { throw new Error('delete_patch_controller_unavailable'); } // telemetry-exempt: final original window/pairing/receipt/TTL refusal; never a private result.
}
export function registerDeletePatchControllerHandlers(): void {
  ipcMain.handle(IPC.ANNEX_CLIENT.DELETE_PATCH_SUPPORT, (event, host: string): Promise<DeletePatchSupport> => safe(async () => {
    const human = captureDeletePatchControllerWindow(event); let reserved = false;
    try {
      if (typeof host !== 'string' || !host || host.length > 256) throw new Error('invalid_host');
      // A disabled/unnegotiated host needs no capability HTTP request when its dialog opens.
      if (!deletePatchExecutorEnabled()) return { supported: false, reason: 'update_selected_host' };
      if (supportWindows.has(human.key) || supportWindows.size >= 8) return { supported: false, reason: 'unavailable' };
      supportWindows.add(human.key); reserved = true;
      const { client, host: originalHost } = captureDeletePatchControllerClient(host, human.current);
      if (!annexControl.peerAgreedFeature(originalHost, DELETE_PATCH_EXECUTOR_FEATURE as Parameters<typeof annexControl.peerAgreedFeature>[1])) return { supported: false, reason: 'update_selected_host' };
      try { await client.support(); human.current(); client.assertCurrent(); return { supported: true }; }
      catch (error) { human.current(); return { supported: false, reason: error instanceof Error && error.message === 'delete_patch_update_selected_host' ? 'update_selected_host' : 'unavailable' }; }
    } finally { if (reserved) supportWindows.delete(human.key); human.release(); }
  }));
  ipcMain.handle(IPC.ANNEX_CLIENT.DELETE_PATCH_PREPARE, (event, host, selection, commandId) => publish(event, () => registry.prepare(event, host, selection, commandId)));
  ipcMain.handle(IPC.ANNEX_CLIENT.DELETE_PATCH_SUBMIT, (event, host, commandId) => publish(event, () => registry.submit(event, host, commandId)));
  ipcMain.handle(IPC.ANNEX_CLIENT.DELETE_PATCH_STATUS, (event, host, commandId) => publish(event, () => registry.status(event, host, commandId)));
  ipcMain.handle(IPC.ANNEX_CLIENT.DELETE_PATCH_READ, (event, host, commandId, reference, offset, length) => publish(event, () => registry.read(event, host, commandId, reference, offset, length)));
  ipcMain.handle(IPC.ANNEX_CLIENT.DELETE_PATCH_SAVE, async (event, host, commandId, reference): Promise<LocalDeletePatchSaveResult> => {
    let human: ReturnType<typeof captureDeletePatchControllerWindow> | undefined, observed: LocalDeletePatchSaveResult | undefined;
    try { human = captureDeletePatchControllerWindow(event); observed = await registry.save(event, host, commandId, reference); human.current(); return observed; }
    catch { return { state: observed?.state === 'saved' || observed?.state === 'unknown' ? 'unknown' : 'failed', reason: 'delete_patch_save_unavailable' }; } // telemetry-exempt: preserve dispatched uncertainty without native paths or bytes.
    finally { human?.release(); }
  });
}
