import { BrowserWindow, ipcMain, type IpcMainInvokeEvent } from 'electron';
import { IPC } from '../../shared/ipc-channels';
import { getAnnexStatus } from '../services/annex-status';
import { requestAnnexPeerStatus } from '../services/annex-client';
import { withHostSender } from './validation';

/** Two read-only M1/M2 readers. Pairing/PIN status is never a diagnostic fallback. */
export function registerAnnexStatusHandlers(): void {
  const capture = (event: IpcMainInvokeEvent) => {
    const frame = event.senderFrame;
    const current = () => {
      if (event.sender.isDestroyed() || !BrowserWindow.fromWebContents(event.sender) || !frame || frame !== event.sender.mainFrame) {
        throw new Error('annex_status_human_window_required');
      }
    };
    current(); return current;
  };
  const debugFlag = (raw: unknown): boolean => {
    if (raw === undefined) return false;
    if (typeof raw !== 'boolean') throw new Error('invalid_annex_status_debug');
    return raw;
  };
  ipcMain.handle(IPC.ANNEX.READ_DIAGNOSTIC_STATUS, withHostSender((event, rawDebug: unknown) => {
    const current = capture(event as IpcMainInvokeEvent), debug = debugFlag(rawDebug);
    const result = getAnnexStatus({ debug });
    current(); return result;
  }, IPC.ANNEX.READ_DIAGNOSTIC_STATUS));
  ipcMain.handle(IPC.ANNEX.READ_PEER_DIAGNOSTIC_STATUS, withHostSender(async (event, fingerprint: unknown, rawDebug: unknown) => {
    const current = capture(event as IpcMainInvokeEvent), debug = debugFlag(rawDebug);
    if (typeof fingerprint !== 'string' || !fingerprint || fingerprint.length > 256) throw new Error('invalid_annex_status_peer');
    // The existing reader owns pinned direct/reverse routing, auth, byte/deadline limits and the host debug gate.
    const result = await requestAnnexPeerStatus(fingerprint, debug);
    current(); return result;
  }, IPC.ANNEX.READ_PEER_DIAGNOSTIC_STATUS));
}
