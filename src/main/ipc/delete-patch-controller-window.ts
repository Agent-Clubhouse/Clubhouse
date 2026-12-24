/** Main-private original human window. No handler/channel is registered here. */
import { BrowserWindow, type IpcMainInvokeEvent } from 'electron';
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
    release() { retired = true; sender.off('destroyed', retire); sender.off('render-process-gone', retire); sender.off('did-start-navigation', navigate); },
  };
}
