import { randomUUID } from 'crypto';
import { BrowserWindow } from 'electron';
import { IPC } from '../../shared/ipc-channels';
import { askWindow } from './ask-window';

/** Ask every window to finish its pending canvas saves before an impact check. */
export async function flushOpenCanvases(timeoutMs = 2000): Promise<{ complete: boolean }> {
  const windows = BrowserWindow.getAllWindows().filter((window) => !window.isDestroyed() && !window.webContents.isDestroyed());
  const requestId = randomUUID();
  const results = await Promise.all(windows.map(window => askWindow<boolean>(window.webContents, {
    requestId,
    timeoutMs,
    unavailable: () => false,
    send: id => window.webContents.send(IPC.CANVAS_CMD.FLUSH_REQUEST, id),
    reply: {
      channel: () => IPC.CANVAS_CMD.FLUSH_RESULT,
      receive: (event, args, id) => {
        if (args[0] !== id || event.sender.id !== window.webContents.id) return;
        return { value: args[1] === true };
      },
    },
  })));
  return { complete: results.every(Boolean) };
}
