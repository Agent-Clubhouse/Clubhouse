import { isTrackedDispatcherChat } from '../dispatcher-gate';
import { registerGlobalTool } from '../tool-registry';
import { paneState, commandPane } from '../../agent-panel-mcp-bridge';
import { validatePaneOpen } from '../../../../shared/agent-panel-mcp';
export function registerPaneTools(): void {
 for (const name of ['pane_state', 'pane_open', 'pane_close']) registerGlobalTool(name, {
 description: name + ': ' + (name === 'pane_state' ? 'Read state, tabs, Follow and selection of' : name === 'pane_open' ? 'Open a surface in' : 'Close') + " only the calling agent's own panel. No grant required. Other agents cannot be targeted.",
 inputSchema: { type: 'object', additionalProperties: false, properties: name === 'pane_open' ? {
 surface: { type: 'string', enum: ['files', 'changes', 'terminal', 'browser', 'artifacts'] },
 path: { type: 'string' }, startLine: { type: 'integer', minimum: 1 }, endLine: { type: 'integer', minimum: 1 },
 artifactId: { type: 'string', minLength: 1, maxLength: 256 }, version: { type: 'integer', minimum: 1 },
 scope: { type: 'string', enum: ['uncommitted', 'branch', 'turn'] }, url: { type: 'string' },
 } : {}, ...(name === 'pane_open' ? { required: ['surface'] } : {}) },
 }, async (agentId, args) => {
 try {
 if (name !== 'pane_open' && Object.keys(args).length) throw new Error('Only the calling agent’s own panel is allowed; targeting arguments refused');
 if (name === 'pane_open' && isTrackedDispatcherChat(agentId) && !['browser', 'artifacts'].includes(String(args.surface))) throw new Error('Dispatcher Chat supports only Browser and Artifacts');
 const state = name === 'pane_state' ? paneState(agentId) : commandPane(agentId, name === 'pane_open' ? validatePaneOpen(args) : null);
 return { content: [{ type: 'text', text: JSON.stringify(state) }] };
 } catch (error) {
 // telemetry-exempt: structured refusal returned directly to authenticated caller.
 return { isError: true, content: [{ type: 'text', text: JSON.stringify({ code: 'PANE_REQUEST_REFUSED', message: error instanceof Error ? error.message : String(error) }) }] };
 }
 }, { grant: [], group: 'agentPanel' });
}
