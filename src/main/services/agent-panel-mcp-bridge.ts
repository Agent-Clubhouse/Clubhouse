import { agentRegistry } from './agent-registry';
import { emptyPane, applyPaneRequest, normalizePaneState, type PaneState, type PaneOpen, type PaneCommand, type QueuedPaneCommand } from '../../shared/agent-panel-mcp';
import {
  closeArtifactPresentation,
  notifyAgentAuthChangeForPresentations,
  notifyPaneArtifactCommand,
} from './agent-artifact-presentations';
const states = new Map<string, PaneState>();
const pending = new Map<string, QueuedPaneCommand[]>();
let nextSeq = 0;
const listeners = new Set<(command: PaneCommand) => void>();
let started = false;
let stopAuth: (() => void) | undefined;
function startAgentPanelBridge(): void {
 if (started || typeof agentRegistry.onAuthChange !== 'function') return;
 stopAuth = agentRegistry.onAuthChange(agentId => { states.delete(agentId); pending.delete(agentId); notifyAgentAuthChangeForPresentations(agentId); });
 started = true;
}
export function resetAgentPanelBridgeForTesting(): void {
 stopAuth?.();
 stopAuth = undefined;
 started = false;
 states.clear();
 pending.clear();
 listeners.clear();
 nextSeq = 0;
}
/** Reads never consume commands: only a publication acknowledging application removes them. */
export function syncPaneState(agentId: string, current: PaneState): QueuedPaneCommand[] {
 publishPaneState(agentId, current);
 return JSON.parse(JSON.stringify(pending.get(agentId) ?? [])) as QueuedPaneCommand[];
}
export function publishPaneState(agentId: string, state: PaneState, ackedSeq = 0): void {
 startAgentPanelBridge();
 if (!agentRegistry.get(agentId)) throw new Error('Unknown panel owner');
 if (!Number.isSafeInteger(ackedSeq) || ackedSeq < 0 || ackedSeq > nextSeq) throw new Error('Invalid panel acknowledgement');
 const remaining = (pending.get(agentId) ?? []).filter(command => command.seq > ackedSeq);
 if (remaining.length) pending.set(agentId, remaining);
 else pending.delete(agentId);
 const normalized = normalizePaneState(state);
 const latest = remaining.reduce((current, command) => applyPaneRequest(current, command.request), normalized);
 states.set(agentId, JSON.parse(JSON.stringify(normalizePaneState(latest))) as PaneState);
}
export function paneState(agentId: string): PaneState {
 startAgentPanelBridge();
 if (!agentRegistry.get(agentId)) throw new Error('Unknown authenticated panel owner');
 return JSON.parse(JSON.stringify(states.get(agentId) ?? emptyPane())) as PaneState;
}
export function commandPane(agentId: string, request: PaneOpen | null): PaneState {
 const current = paneState(agentId);
 const requests = pending.get(agentId) ?? [];
 if (requests.length >= 256) throw new Error('Panel command queue is full; select the agent panel before retrying');
 if (nextSeq >= Number.MAX_SAFE_INTEGER) throw new Error('Panel command sequence exhausted');
 const state = applyPaneRequest(current, request);
 const command: QueuedPaneCommand = { seq: ++nextSeq, request };
 pending.set(agentId, [...requests, command]);
 states.set(agentId, state);
 for (const listener of listeners) listener({ agentId, state });
 if (request === null) closeArtifactPresentation(agentId);
 else if (request.surface === 'artifacts') notifyPaneArtifactCommand(agentId, request, state);
 return state;
}
export function onPaneCommand(listener: (command: PaneCommand) => void): () => void {
 startAgentPanelBridge();
 listeners.add(listener);
 return () => { listeners.delete(listener); };
}
