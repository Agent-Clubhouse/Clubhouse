import { BrowserWindow, ipcMain, type IpcMainInvokeEvent } from 'electron';
import { IPC } from '../../shared/ipc-channels';
import { parseHandoffPolicyChange, parseHandoffPolicyIntent, policyProjectId } from '../../shared/remote-handoff-policy';
import { requestHandoffPolicy, requestHandoffPolicyOutcome, submitHandoffPolicy } from '../services/annex-client';
import { withHostSender } from './validation';

/** Human main-frame entry only. A retired frame never becomes current again. */
export function registerHandoffPolicyHandlers(): void {
  async function human<T>(event: IpcMainInvokeEvent, rawHost: unknown, run: (host: string, current: () => void) => Promise<T>): Promise<T> {
    const frame = event.senderFrame;
    let retired = false;
    const retire = () => { retired = true; };
    const navigate = (_event: unknown, _url: string, inPlace: boolean, main: boolean) => { if (main && !inPlace) retire(); };
    const current = () => {
      if (retired || event.sender.isDestroyed() || !BrowserWindow.fromWebContents(event.sender)
        || !frame || frame !== event.sender.mainFrame) throw new Error('handoff_policy_human_window_required');
    };
    current();
    if (typeof rawHost !== 'string' || !rawHost || rawHost.length > 256) throw new Error('invalid_handoff_policy_host');
    event.sender.on('destroyed', retire);
    event.sender.on('render-process-gone', retire);
    event.sender.on('did-start-navigation', navigate);
    try { const result = await run(rawHost, current); current(); return result; }
    finally {
      event.sender.off('destroyed', retire); event.sender.off('render-process-gone', retire); event.sender.off('did-start-navigation', navigate);
    }
  }
  ipcMain.handle(IPC.ANNEX_CLIENT.HANDOFF_POLICY_READ, withHostSender((event, host: unknown, projectId: unknown) =>
    human(event as IpcMainInvokeEvent, host, (target, current) => requestHandoffPolicy(target, policyProjectId(projectId), current)), IPC.ANNEX_CLIENT.HANDOFF_POLICY_READ));
  ipcMain.handle(IPC.ANNEX_CLIENT.HANDOFF_POLICY_SUBMIT, withHostSender((event, host: unknown, intent: unknown, change: unknown) =>
    human(event as IpcMainInvokeEvent, host, (target, current) => submitHandoffPolicy(target, parseHandoffPolicyIntent(intent), parseHandoffPolicyChange(change), current)), IPC.ANNEX_CLIENT.HANDOFF_POLICY_SUBMIT));
  ipcMain.handle(IPC.ANNEX_CLIENT.HANDOFF_POLICY_STATUS, withHostSender((event, host: unknown, intent: unknown) =>
    human(event as IpcMainInvokeEvent, host, (target, current) => requestHandoffPolicyOutcome(target, parseHandoffPolicyIntent(intent), current)), IPC.ANNEX_CLIENT.HANDOFF_POLICY_STATUS));
}
