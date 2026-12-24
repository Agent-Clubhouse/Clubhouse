/** Desktop-local legacy plain patch preview/Save. No remote or tool principal is manufactured. */
import { BrowserWindow, dialog, ipcMain, type IpcMainInvokeEvent } from 'electron';
import { IPC } from '../../shared/ipc-channels';
import { captureSavePatchPreview, withSavePatchPreview } from '../services/agent-config';
import { LegacyPatchPreviews } from '../services/legacy-patch-preview';
import { savePatchRefusal } from '../services/save-patch-before-delete';
import { captureDeletePatchControllerWindow } from './delete-patch-controller-window';
import { withHostValidatedArgs, stringArg } from './validation';
const previews = new LegacyPatchPreviews(async (project, agent, current, lifetime) => {
  const source = await captureSavePatchPreview(project, agent, lifetime); current();
  return { source, ignored: source.ignored.summary, current: () => { current(); source.check(); }, dispose: source.retire };
});
export function registerLegacyPatchPreviewHandlers() {
  ipcMain.handle(IPC.AGENT.PREVIEW_DELETE_PATCH_EXPORT, withHostValidatedArgs([stringArg(), stringArg()], async (event, project, agent) => {
    const window = captureDeletePatchControllerWindow(event);
    try { return await previews.preview(window, project, agent); }
    catch (error) { throw new Error(savePatchRefusal(error).message); }
  }, IPC.AGENT.PREVIEW_DELETE_PATCH_EXPORT));
}
/** With the local date and time, so that a second try doesn't offer to replace the first patch. */
function suggestedName(agent: string): string {
  const now = new Date();
  const local = new Date(now.getTime() - now.getTimezoneOffset() * 60_000);
  return `agent-${agent}-${local.toISOString().slice(0, 19).replace(/[T:]/g, '-')}.patch`;
}
export async function saveLegacyPatchFromPreview<T>(event: IpcMainInvokeEvent, project: string, agent: string, reference: string, save: (path: string) => Promise<T>) {
  const original = captureDeletePatchControllerWindow(event);
  return previews.use(original, project, agent, reference, async (prepared, current) => {
    current(); const window = BrowserWindow.fromWebContents(event.sender); if (!window || !original.focused()) throw new Error('legacy_patch_original_window_required');
    const picked = await dialog.showSaveDialog(window, { title: 'Save patch file', defaultPath: suggestedName(agent), filters: [{ name: 'Patch files', extensions: ['patch'] }] });
    current(); prepared.current();
    if (picked.canceled || !picked.filePath) return undefined;
    return withSavePatchPreview(prepared.source, current, () => save(picked.filePath!), prepared.current);
  });
}
