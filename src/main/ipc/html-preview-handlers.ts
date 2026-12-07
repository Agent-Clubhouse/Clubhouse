import { BrowserWindow, ipcMain, type IpcMainInvokeEvent } from 'electron';
import { IPC } from '../../shared/ipc-channels';
import { HTML_PREVIEW_LIMITS, type HtmlPreviewOpen } from '../../shared/html-preview';
import {
  allowHtmlPreviewRemote,
  closeHtmlPreview,
  htmlPreviewState,
  openHtmlPreview,
} from '../services/html-preview-host';
import { openHtmlFullView, sweepHtmlFullViews } from '../services/html-preview-full-view';
import { listHtmlPreviewPermissions, revokeHtmlPreviewPermission } from '../services/html-preview-permissions';
import { stringArg, withHostValidatedArgs, type ArgValidator } from './validation';
function owner(event: IpcMainInvokeEvent) {
  if (
    !BrowserWindow.fromWebContents(event.sender) ||
    !event.senderFrame ||
    event.senderFrame !== event.sender.mainFrame
  ) {
    throw new Error('HTML previews require the Clubhouse app window.');
  }
  return event.sender;
}
const input: ArgValidator<HtmlPreviewOpen> = (value) => {
  if (!value || typeof value !== 'object') throw new Error('Invalid HTML snapshot.');
  const record = value as Record<string, unknown>;
  if (
    Object.keys(record).some((key) => !['source', 'target'].includes(key)) ||
    typeof record.source !== 'string' ||
    Buffer.byteLength(record.source, 'utf8') > HTML_PREVIEW_LIMITS.sourceBytes ||
    !record.target ||
    typeof record.target !== 'object'
  )
    throw new Error('Invalid HTML snapshot.');
  const target = record.target as Record<string, unknown>;
  if (Object.keys(target).some((key) => !['path', 'root', 'projectId', 'agentId'].includes(key)))
    throw new Error('Invalid HTML target.');
  stringArg({ maxLength: 4096 })(target.path, 'path');
  for (const key of ['root', 'projectId', 'agentId']) stringArg({ maxLength: 4096, optional: true })(target[key], key);
  return value as HtmlPreviewOpen;
};
const id = stringArg({ maxLength: 64 });
const remember: ArgValidator<'file' | 'project' | undefined> = (value) => {
  if (value !== undefined && value !== 'file' && value !== 'project') throw new Error('Invalid HTML permission scope.');
  return value as 'file' | 'project' | undefined;
};
export function registerHtmlPreviewHandlers(): void {
  void sweepHtmlFullViews().catch(() => {}); // telemetry-exempt: only owned expired copies are considered; unsafe or locked files are retained.
  // Human app-window bridge only. There is no Annex, tool, plugin or Browser grant route.
  ipcMain.handle(
    IPC.HTML_PREVIEW.OPEN,
    withHostValidatedArgs([input], (event, snapshot) => openHtmlPreview(owner(event as IpcMainInvokeEvent), snapshot), IPC.HTML_PREVIEW.OPEN),
  );
  ipcMain.handle(
    IPC.HTML_PREVIEW.STATUS,
    withHostValidatedArgs([id], (event, key) => htmlPreviewState(owner(event as IpcMainInvokeEvent), key), IPC.HTML_PREVIEW.STATUS),
  );
  ipcMain.handle(
    IPC.HTML_PREVIEW.ALLOW_REMOTE,
    withHostValidatedArgs([id, remember], (event, key, scope) =>
      allowHtmlPreviewRemote(owner(event as IpcMainInvokeEvent), key, scope),
      IPC.HTML_PREVIEW.ALLOW_REMOTE,
    ),
  );
  ipcMain.handle(
    IPC.HTML_PREVIEW.CLOSE,
    withHostValidatedArgs([id], (event, key) => closeHtmlPreview(owner(event as IpcMainInvokeEvent), key), IPC.HTML_PREVIEW.CLOSE),
  );
  ipcMain.handle(
    IPC.HTML_PREVIEW.FULL_VIEW,
    withHostValidatedArgs([input], (event, snapshot) => {
      owner(event as IpcMainInvokeEvent);
      return openHtmlFullView(snapshot.source);
    }, IPC.HTML_PREVIEW.FULL_VIEW),
  );
  ipcMain.handle(
    IPC.HTML_PREVIEW.PERMISSIONS,
    withHostValidatedArgs([], (event) => {
      owner(event as IpcMainInvokeEvent);
      return listHtmlPreviewPermissions();
    }, IPC.HTML_PREVIEW.PERMISSIONS),
  );
  ipcMain.handle(
    IPC.HTML_PREVIEW.REVOKE,
    withHostValidatedArgs([id], (event, key) => {
      owner(event as IpcMainInvokeEvent);
      return revokeHtmlPreviewPermission(key);
    }, IPC.HTML_PREVIEW.REVOKE),
  );
}
