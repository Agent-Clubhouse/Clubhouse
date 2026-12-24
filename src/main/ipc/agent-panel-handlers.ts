import { IPC } from '../../shared/ipc-channels';
import type { PaneState } from '../../shared/agent-panel-mcp';
import { handle } from './handle';
import { stringArg, objectArg, numberArg } from './validation';
import { publishPaneState, syncPaneState, onPaneCommand } from '../services/agent-panel-mcp-bridge';
import { broadcastToAllWindows } from '../util/ipc-broadcast';
export function registerAgentPanelHandlers(): void {
 const stateArg = objectArg<PaneState>({ validate: state => {
 if (typeof state.open !== 'boolean' || typeof state.follow !== 'boolean' || typeof state.surface !== 'string'
 || !state.innerTabs || !state.changed || !(state.selection === null || typeof state.selection === 'object')
 || JSON.stringify(state).length > 262144) throw new Error('Invalid panel state');
 } });
 handle(IPC.AGENT_PANEL.SYNC, [stringArg({ maxLength: 128 }), stateArg], syncPaneState);
 handle(IPC.AGENT_PANEL.PUBLISH, [stringArg({ maxLength: 128 }), stateArg, numberArg({ integer: true, min: 0, optional: true })], publishPaneState);
 onPaneCommand(command => broadcastToAllWindows(IPC.AGENT_PANEL.COMMAND, command));
}
