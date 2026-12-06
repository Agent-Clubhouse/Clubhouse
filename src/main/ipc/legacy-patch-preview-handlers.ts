/** Desktop-local legacy plain patch preview/Save. No remote or tool principal is manufactured. */
import { BrowserWindow, dialog, ipcMain, type IpcMainInvokeEvent } from 'electron';
import { IPC } from '../../shared/ipc-channels';
import { captureLegacySavePreviewSource, withLegacySavePreview } from '../services/agent-config';
import { LegacyPatchPreviews } from '../services/legacy-patch-preview';
import { legacyPlainPatchRefusal } from '../services/legacy-plain-patch';
import { captureDeletePatchControllerWindow } from './delete-patch-controller-window';
import { withHostValidatedArgs, stringArg } from './validation';
const previews = new LegacyPatchPreviews(async (project, agent, current, lifetime) => {
  const source = await captureLegacySavePreviewSource(project, agent, lifetime); current();
  return { source, ignored: source.ignored.summary,
    current: () => { current(); source.context.beforeSource(); source.source.current(); },
    dispose: () => source.context.retire() };
});
export function registerLegacyPatchPreviewHandlers() {
  ipcMain.handle(IPC.AGENT.PREVIEW_DELETE_PATCH_EXPORT, withHostValidatedArgs([stringArg(), stringArg()], async (event, project, agent) => {
    const window = captureDeletePatchControllerWindow(event);
    try { return await previews.preview(window, project, agent); }
    catch (error) { throw new Error(legacyPlainPatchRefusal(error).message); }
  }, IPC.AGENT.PREVIEW_DELETE_PATCH_EXPORT));
}
export async function saveLegacyPatchFromPreview<T>(event: IpcMainInvokeEvent, project: string, agent: string, reference: string, save: (path: string) => Promise<T>) {
  const original = captureDeletePatchControllerWindow(event);
  return previews.use(original, project, agent, reference, async (prepared, current) => {
    current(); const window = BrowserWindow.fromWebContents(event.sender); if (!window || !original.focused()) throw new Error('legacy_patch_original_window_required');
    const picked = await dialog.showSaveDialog(window, { title: 'Save patch file', defaultPath: `agent-${agent}.patch`, filters: [{ name: 'Patch files', extensions: ['patch'] }] });
    current(); prepared.current();
    if (picked.canceled || !picked.filePath) return undefined;
    return withLegacySavePreview(prepared.source, current, () => save(picked.filePath!), prepared.current);
  });
}
