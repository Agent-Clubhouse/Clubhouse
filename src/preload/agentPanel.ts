import { ipcRenderer } from 'electron';
import { IPC } from '../shared/ipc-channels';
import type { PaneState, PaneCommand } from '../shared/agent-panel-mcp';
export const agentPanel = { agentPanel: {
 sync: (agentId: string, state: PaneState): Promise<PaneState | null> => ipcRenderer.invoke(IPC.AGENT_PANEL.SYNC, agentId, state),
 publish: (agentId: string, state: PaneState): Promise<void> => ipcRenderer.invoke(IPC.AGENT_PANEL.PUBLISH, agentId, state),
 onCommand: (callback: (command: PaneCommand) => void): (() => void) => {
 const listener = (_event: Electron.IpcRendererEvent, command: PaneCommand) => callback(command);
 ipcRenderer.on(IPC.AGENT_PANEL.COMMAND, listener);
 return () => { ipcRenderer.removeListener(IPC.AGENT_PANEL.COMMAND, listener); };
 },
} };
