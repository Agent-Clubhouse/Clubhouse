import { BrowserWindow, type IpcMainInvokeEvent } from 'electron';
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
import { stringArg, type ArgValidator } from './validation';
import { handleWithEvent } from './handle';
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
  const optionalFields = ['selectedPath', 'root', 'projectId', 'agentId'];
  if (Object.keys(target).some((key) => key !== 'path' && !optionalFields.includes(key)))
    throw new Error('Invalid HTML target.');
  stringArg({ maxLength: 4096 })(target.path, 'path');
  for (const key of optionalFields) stringArg({ maxLength: 4096, optional: true })(target[key], key);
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
  handleWithEvent(IPC.HTML_PREVIEW.OPEN, [input], (event, snapshot) => openHtmlPreview(owner(event), snapshot));
  handleWithEvent(IPC.HTML_PREVIEW.STATUS, [id], (event, key) => htmlPreviewState(owner(event), key));
  handleWithEvent(IPC.HTML_PREVIEW.ALLOW_REMOTE, [id, remember], (event, key, scope) => allowHtmlPreviewRemote(owner(event), key, scope));
  handleWithEvent(IPC.HTML_PREVIEW.CLOSE, [id], (event, key) => closeHtmlPreview(owner(event), key));
  handleWithEvent(IPC.HTML_PREVIEW.FULL_VIEW, [input], (event, snapshot) => {
    owner(event);
    return openHtmlFullView(snapshot.source);
  });
  handleWithEvent(IPC.HTML_PREVIEW.PERMISSIONS, [], (event) => {
    owner(event);
    return listHtmlPreviewPermissions();
  });
  handleWithEvent(IPC.HTML_PREVIEW.REVOKE, [id], (event, key) => {
    owner(event);
    return revokeHtmlPreviewPermission(key);
  });
}
