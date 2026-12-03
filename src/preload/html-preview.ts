import { ipcRenderer } from 'electron';
import { IPC } from '../shared/ipc-channels';
import type { HtmlPreviewApi } from '../shared/html-preview';
const C = IPC.HTML_PREVIEW;
export const htmlPreview: HtmlPreviewApi = {
  open: (input) => ipcRenderer.invoke(C.OPEN, input),
  status: (id) => ipcRenderer.invoke(C.STATUS, id),
  allowRemote: (id, remember) => ipcRenderer.invoke(C.ALLOW_REMOTE, id, remember),
  close: (id) => ipcRenderer.invoke(C.CLOSE, id),
  fullView: (input) => ipcRenderer.invoke(C.FULL_VIEW, input),
  permissions: () => ipcRenderer.invoke(C.PERMISSIONS),
  revoke: (id) => ipcRenderer.invoke(C.REVOKE, id),
};
