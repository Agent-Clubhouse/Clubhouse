import { ipcRenderer } from 'electron';
import type { ChatFilePreview } from '../shared/chat';
import type { FileAccessOptions, FileTreeOptions } from '../shared/types';
import { IPC } from '../shared/ipc-channels';

export const file = {
  file: {
  readTree: (dirPath: string, options?: FileTreeOptions) => ipcRenderer.invoke(IPC.FILE.READ_TREE, dirPath, options),
  preview: (filePath: string): Promise<{ path: string; preview: ChatFilePreview }> => ipcRenderer.invoke(IPC.FILE.PREVIEW, filePath),
  read: (filePath: string, options?: FileAccessOptions) => options === undefined
    ? ipcRenderer.invoke(IPC.FILE.READ, filePath) : ipcRenderer.invoke(IPC.FILE.READ, filePath, options),
  readBinary: (filePath: string) => ipcRenderer.invoke(IPC.FILE.READ_BINARY, filePath),
  write: (filePath: string, content: string, options?: FileAccessOptions) => options === undefined
    ? ipcRenderer.invoke(IPC.FILE.WRITE, filePath, content) : ipcRenderer.invoke(IPC.FILE.WRITE, filePath, content, options),
  showInFolder: (filePath: string) =>
    ipcRenderer.invoke(IPC.FILE.SHOW_IN_FOLDER, filePath),
  openInEditor: (filePath: string) =>
    ipcRenderer.invoke(IPC.FILE.OPEN_IN_EDITOR, filePath),
  mkdir: (dirPath: string) =>
    ipcRenderer.invoke(IPC.FILE.MKDIR, dirPath),
  delete: (filePath: string) =>
    ipcRenderer.invoke(IPC.FILE.DELETE, filePath),
  /** Moves a local file or folder to the system Trash; rejects where there is none. */
  trash: (filePath: string): Promise<void> =>
    ipcRenderer.invoke(IPC.FILE.TRASH, filePath),
  rename: (oldPath: string, newPath: string) =>
    ipcRenderer.invoke(IPC.FILE.RENAME, oldPath, newPath),
  copy: (src: string, dest: string) =>
    ipcRenderer.invoke(IPC.FILE.COPY, src, dest),
  stat: (filePath: string, options?: FileAccessOptions) => options === undefined
    ? ipcRenderer.invoke(IPC.FILE.STAT, filePath) : ipcRenderer.invoke(IPC.FILE.STAT, filePath, options),
  watchStart: (watchId: string, glob: string) =>
    ipcRenderer.invoke(IPC.FILE.WATCH_START, watchId, glob),
  watchStop: (watchId: string) =>
    ipcRenderer.invoke(IPC.FILE.WATCH_STOP, watchId),
  onWatchEvent: (callback: (...args: unknown[]) => void) =>
    ipcRenderer.on(IPC.FILE.WATCH_EVENT, callback),
  offWatchEvent: (callback: (...args: unknown[]) => void) =>
    ipcRenderer.removeListener(IPC.FILE.WATCH_EVENT, callback),
  search: (rootPath: string, query: string, options?: {
    caseSensitive?: boolean;
    wholeWord?: boolean;
    regex?: boolean;
    includeGlobs?: string[];
    excludeGlobs?: string[];
    maxResults?: number;
    contextLines?: number;
  }) => ipcRenderer.invoke(IPC.FILE.SEARCH, rootPath, query, options),
  },
};
