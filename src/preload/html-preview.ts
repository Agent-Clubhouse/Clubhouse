import { ipcRenderer } from 'electron';
import { IPC } from '../shared/ipc-channels';
import type { HtmlPreviewApi } from '../shared/html-preview';
export const htmlPreview: HtmlPreviewApi = {
  open: (input) => ipcRenderer.invoke(IPC.HTML_PREVIEW.OPEN, input),
  status: (id) => ipcRenderer.invoke(IPC.HTML_PREVIEW.STATUS, id),
  allowRemote: (id, remember) => ipcRenderer.invoke(IPC.HTML_PREVIEW.ALLOW_REMOTE, id, remember),
  close: (id) => ipcRenderer.invoke(IPC.HTML_PREVIEW.CLOSE, id),
  fullView: (input) => ipcRenderer.invoke(IPC.HTML_PREVIEW.FULL_VIEW, input),
  permissions: () => ipcRenderer.invoke(IPC.HTML_PREVIEW.PERMISSIONS),
  revoke: (id) => ipcRenderer.invoke(IPC.HTML_PREVIEW.REVOKE, id),
};
