import { agentRegistry } from './agent-registry';
import { emptyPane, openPane, type PaneState, type PaneOpen, type PaneCommand } from '../../shared/agent-panel-mcp';
const states = new Map<string, PaneState>();
const pending = new Map<string, (PaneOpen | null)[]>();
const listeners = new Set<(command: PaneCommand) => void>();
agentRegistry.onAuthChange(agentId => { states.delete(agentId); pending.delete(agentId); });
const apply = (state: PaneState, request: PaneOpen | null): PaneState =>
 request ? openPane(state, request) : { ...state, open: false };
/** Replay requests on the latest human state, preserving its Follow preference. */
export function syncPaneState(agentId: string, current: PaneState): PaneState | null {
 if (!agentRegistry.get(agentId)) throw new Error('Unknown panel owner');
 const requests = pending.get(agentId);
 const state = (requests ?? []).reduce(apply, current);
 pending.delete(agentId);
 states.set(agentId, JSON.parse(JSON.stringify(state)) as PaneState);
 return requests?.length ? state : null;
}
export function publishPaneState(agentId: string, state: PaneState): void {
 if (!agentRegistry.get(agentId)) throw new Error('Unknown panel owner');
 const latest = (pending.get(agentId) ?? []).reduce(apply, state);
 states.set(agentId, JSON.parse(JSON.stringify(latest)) as PaneState);
}
export function paneState(agentId: string): PaneState {
 if (!agentRegistry.get(agentId)) throw new Error('Unknown authenticated panel owner');
 return JSON.parse(JSON.stringify(states.get(agentId) ?? emptyPane())) as PaneState;
}
export function commandPane(agentId: string, request: PaneOpen | null): PaneState {
 const current = paneState(agentId);
 const requests = pending.get(agentId) ?? [];
 if (requests.length >= 256) throw new Error('Panel command queue is full; select the agent panel before retrying');
 const state = apply(current, request);
 pending.set(agentId, [...requests, request]);
 states.set(agentId, state);
 for (const listener of listeners) listener({ agentId, state });
 return state;
}
export function onPaneCommand(listener: (command: PaneCommand) => void): () => void {
 listeners.add(listener);
 return () => { listeners.delete(listener); };
}
