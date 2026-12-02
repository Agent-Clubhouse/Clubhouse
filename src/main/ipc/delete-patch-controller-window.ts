/** Main-private original human window/picker. No handler/channel is registered here. */
import { BrowserWindow, dialog, type IpcMainInvokeEvent } from 'electron';
export function captureDeletePatchControllerWindow(event: IpcMainInvokeEvent) {
  const sender = event.sender, frame = event.senderFrame, window = BrowserWindow.fromWebContents(sender);
  let retired = false;
  const current = () => {
    if (retired || sender.isDestroyed() || !window || window.isDestroyed() || BrowserWindow.fromWebContents(sender) !== window
      || !frame || frame !== sender.mainFrame) { retired = true; throw new Error('delete_patch_original_human_window_retired'); }
  };
  current();
  const retire = () => { retired = true; };
  const navigate = (_event: unknown, _url: string, _inPlace: boolean, mainFrame: boolean) => { if (mainFrame) retire(); };
  sender.once('destroyed', retire); sender.once('render-process-gone', retire); sender.on('did-start-navigation', navigate);
  return { key: sender, frame: frame!, current,
    focused: () => { current(); return BrowserWindow.getFocusedWindow() === window; },
    async pick(suggestedName: string): Promise<string | undefined> {
      current();
      if (!/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}\.(?:patch|clubhouse-patch)$/.test(suggestedName)) throw new Error('delete_patch_invalid_save_name');
      const extension = suggestedName.endsWith('.clubhouse-patch') ? 'clubhouse-patch' : 'patch';
      const result = await dialog.showSaveDialog(window!, { title: 'Save retained recovery file', defaultPath: suggestedName,
        filters: [{ name: 'Recovery file', extensions: [extension] }], properties: ['showOverwriteConfirmation'] });
      current(); return result.canceled ? undefined : result.filePath;
    },
    release() { retired = true; sender.off('destroyed', retire); sender.off('render-process-gone', retire); sender.off('did-start-navigation', navigate); },
  };
}
