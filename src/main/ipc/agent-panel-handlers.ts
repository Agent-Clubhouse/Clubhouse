import { ipcMain } from 'electron';
import { IPC } from '../../shared/ipc-channels';
import type { PaneState } from '../../shared/agent-panel-mcp';
import { withHostValidatedArgs, stringArg, objectArg } from './validation';
import { publishPaneState, onPaneCommand } from '../services/agent-panel-mcp-bridge';
import { broadcastToAllWindows } from '../util/ipc-broadcast';
export function registerAgentPanelHandlers(): void {
 ipcMain.handle(IPC.AGENT_PANEL.PUBLISH, withHostValidatedArgs([
 stringArg({ maxLength: 128 }), objectArg<PaneState>({ validate: state => {
 if (typeof state.open !== 'boolean' || typeof state.follow !== 'boolean' || typeof state.surface !== 'string'
 || !state.innerTabs || !state.changed || !(state.selection === null || typeof state.selection === 'object')
 || JSON.stringify(state).length > 262144) throw new Error('Invalid panel state');
 } }),
 ], (_event, agentId, state) => publishPaneState(agentId, state), IPC.AGENT_PANEL.PUBLISH));
 onPaneCommand(command => broadcastToAllWindows(IPC.AGENT_PANEL.COMMAND, command));
}
