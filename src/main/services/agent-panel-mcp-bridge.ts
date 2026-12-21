import { agentRegistry } from './agent-registry';
import { emptyPane, openPane, type PaneState, type PaneOpen, type PaneCommand } from '../../shared/agent-panel-mcp';
const states = new Map<string, PaneState>();
const listeners = new Set<(command: PaneCommand) => void>();
agentRegistry.onAuthChange(agentId => { states.delete(agentId); });
export function publishPaneState(agentId: string, state: PaneState): void {
 if (!agentRegistry.get(agentId)) throw new Error('Unknown panel owner');
 states.set(agentId, JSON.parse(JSON.stringify(state)) as PaneState);
}
export function paneState(agentId: string): PaneState {
 if (!agentRegistry.get(agentId)) throw new Error('Unknown authenticated panel owner');
 return JSON.parse(JSON.stringify(states.get(agentId) ?? emptyPane())) as PaneState;
}
export function commandPane(agentId: string, request: PaneOpen | null): PaneState {
 const current = paneState(agentId);
 const state = request ? openPane(current, request) : { ...current, open: false };
 states.set(agentId, state);
 for (const listener of listeners) listener({ agentId, state });
 return state;
}
export function onPaneCommand(listener: (command: PaneCommand) => void): () => void {
 listeners.add(listener);
 return () => { listeners.delete(listener); };
}
