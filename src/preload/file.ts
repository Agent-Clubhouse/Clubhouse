import { ipcRenderer } from 'electron';
import type { ChatFilePreview } from '../shared/chat';
import type { FileAccessOptions, FileSearchOptions, FileTreeOptions } from '../shared/types';
import { IPC } from '../shared/ipc-channels';
import { request } from './request';

export const file = {
  file: {
  readTree: request<[dirPath: string, options?: FileTreeOptions]>(IPC.FILE.READ_TREE, 2),
  preview: request<[filePath: string], { path: string; preview: ChatFilePreview }>(IPC.FILE.PREVIEW, 1),
  read: (filePath: string, options?: FileAccessOptions) => options === undefined
    ? ipcRenderer.invoke(IPC.FILE.READ, filePath) : ipcRenderer.invoke(IPC.FILE.READ, filePath, options),
  readBinary: request<[filePath: string]>(IPC.FILE.READ_BINARY, 1),
  write: (filePath: string, content: string, options?: FileAccessOptions) => options === undefined
    ? ipcRenderer.invoke(IPC.FILE.WRITE, filePath, content) : ipcRenderer.invoke(IPC.FILE.WRITE, filePath, content, options),
  showInFolder: request<[filePath: string]>(IPC.FILE.SHOW_IN_FOLDER, 1),
  openInEditor: request<[filePath: string]>(IPC.FILE.OPEN_IN_EDITOR, 1),
  mkdir: request<[dirPath: string]>(IPC.FILE.MKDIR, 1),
  delete: request<[filePath: string]>(IPC.FILE.DELETE, 1),
  rename: request<[oldPath: string, newPath: string]>(IPC.FILE.RENAME, 2),
  copy: request<[src: string, dest: string]>(IPC.FILE.COPY, 2),
  stat: (filePath: string, options?: FileAccessOptions) => options === undefined
    ? ipcRenderer.invoke(IPC.FILE.STAT, filePath) : ipcRenderer.invoke(IPC.FILE.STAT, filePath, options),
  watchStart: request<[watchId: string, glob: string]>(IPC.FILE.WATCH_START, 2),
  watchStop: request<[watchId: string]>(IPC.FILE.WATCH_STOP, 1),
  onWatchEvent: (callback: (...args: unknown[]) => void) =>
    ipcRenderer.on(IPC.FILE.WATCH_EVENT, callback),
  offWatchEvent: (callback: (...args: unknown[]) => void) =>
    ipcRenderer.removeListener(IPC.FILE.WATCH_EVENT, callback),
  search: request<[rootPath: string, query: string, options?: FileSearchOptions]>(IPC.FILE.SEARCH, 3),
  },
};
