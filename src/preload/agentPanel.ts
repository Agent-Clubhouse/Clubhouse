import { ipcRenderer } from 'electron';
import { IPC } from '../shared/ipc-channels';
import { subscription } from './subscription';
import type { PaneState, PaneCommand, QueuedPaneCommand } from '../shared/agent-panel-mcp';
export const agentPanel = { agentPanel: {
 sync: (agentId: string, state: PaneState): Promise<QueuedPaneCommand[]> => ipcRenderer.invoke(IPC.AGENT_PANEL.SYNC, agentId, state),
 publish: (agentId: string, state: PaneState, ackedSeq = 0): Promise<void> => ipcRenderer.invoke(IPC.AGENT_PANEL.PUBLISH, agentId, state, ackedSeq),
 onCommand: subscription<[command: PaneCommand]>(IPC.AGENT_PANEL.COMMAND),
} };
