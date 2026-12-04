import { ipcRenderer } from 'electron';
import { IPC } from '../shared/ipc-channels';
import type { RunListQuery, GoobersConnectionState } from '../shared/goobers-types';

export const goobers = {
  goobers: {
    getState: (): Promise<GoobersConnectionState | unknown> =>
      ipcRenderer.invoke(IPC.GOOBERS.GET_STATE),
    validateRoot: (rootPath: string): Promise<unknown> =>
      ipcRenderer.invoke(IPC.GOOBERS.VALIDATE_ROOT, { path: rootPath }),
    connect: (): Promise<GoobersConnectionState | unknown> =>
      ipcRenderer.invoke(IPC.GOOBERS.CONNECT),
    disconnect: (): Promise<void> =>
      ipcRenderer.invoke(IPC.GOOBERS.DISCONNECT),
    listRuns: (query?: RunListQuery): Promise<unknown> =>
      ipcRenderer.invoke(IPC.GOOBERS.LIST_RUNS, query),
    daemonStart: (): Promise<unknown> =>
      ipcRenderer.invoke(IPC.GOOBERS.DAEMON_START),
    daemonStop: (): Promise<unknown> =>
      ipcRenderer.invoke(IPC.GOOBERS.DAEMON_STOP),
    onStateChanged: (callback: (state: GoobersConnectionState) => void) => {
      const listener = (_event: Electron.IpcRendererEvent, state: GoobersConnectionState) => callback(state);
      ipcRenderer.on(IPC.GOOBERS.STATE_CHANGED, listener);
      return () => { ipcRenderer.removeListener(IPC.GOOBERS.STATE_CHANGED, listener); };
    },
    onSettingsChanged: (callback: () => void) => {
      const listener = () => callback();
      ipcRenderer.on(IPC.GOOBERS.SETTINGS_CHANGED, listener);
      return () => { ipcRenderer.removeListener(IPC.GOOBERS.SETTINGS_CHANGED, listener); };
    },
    onDataInvalidated: (callback: (payload: unknown) => void) => {
      const listener = (_event: Electron.IpcRendererEvent, payload: unknown) => callback(payload);
      ipcRenderer.on(IPC.GOOBERS.DATA_INVALIDATED, listener);
      return () => { ipcRenderer.removeListener(IPC.GOOBERS.DATA_INVALIDATED, listener); };
    },
  },
};
