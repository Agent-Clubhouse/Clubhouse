import { ipcRenderer } from 'electron';
import { IPC } from '../shared/ipc-channels';
import type { ScribeOverview } from '../shared/scribe';
import { subscription } from './subscription';

export const scribe = {
  scribe: {
    getOverview: (): Promise<ScribeOverview> => ipcRenderer.invoke(IPC.SCRIBE.GET_OVERVIEW),
    setEnabled: (enabled: boolean): Promise<void> => ipcRenderer.invoke(IPC.SCRIBE.SET_ENABLED, enabled),
    stop: (scribeId: string): Promise<void> => ipcRenderer.invoke(IPC.SCRIBE.STOP, scribeId),
    openNotes: (scribeId: string): Promise<void> => ipcRenderer.invoke(IPC.SCRIBE.OPEN_NOTES, scribeId),
    onChanged: subscription(IPC.SCRIBE.CHANGED),
  },
};
