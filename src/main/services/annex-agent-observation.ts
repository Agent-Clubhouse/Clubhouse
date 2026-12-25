/** What a connection that may observe an agent is told of it: the approvals and questions it waits on, and which read they came from. */
import { WebSocket } from 'ws';
import { isDisposedAgent } from '../../shared/agent-helpers';
import type { AgentRuntime, ChatEvent, ChatSessionState } from '../../shared/chat';
import { type PendingFold, pendingOf, readRuntimeSessionFold } from '../../shared/chat/session-folds';
import * as agentConfig from './agent-config';
import { agentRegistry } from './agent-registry';
import { getAgentRuntime } from './agent-runtime';
import { summarizePendingPermissions, summarizePendingQuestions } from './agent-runtime/pending-interaction-summary';
import { canObserveAgentState, hasObservationAudience, type LiveAudience } from './annex-live-frames';
import { trackedQuickAgents } from './annex-quick-agents';
import { captureSocket, mobileCommands, serverGeneration, tlsServer, wss } from './annex-sockets';
import { heldAgentIdentityKey } from './held-agent-identity';
import { appLog } from './log-service';
import * as projectStore from './project-store';
import * as ptyManager from './pty-manager';
import { parseRemoteAgentState, type RemoteAgentState } from './remote-agent-event-feed';

/** Observation summaries never enter the shared replay or another socket's snapshot. */
export const observationProjectPaths = new Map<string, string>();
export const observationRevisions = new Map<string, number>();
export let observationEpoch = 0;
export function noteObservationPushed(): void { observationEpoch++; }
export const ptyObservationListeners = new Map<string, () => void>();

// One outstanding transcript read per runtime, including a timed-out disk read.
// A stuck summary cannot block snapshots or accumulate additional reads.
interface ObservationRead { read: Promise<PendingFold | null> }
const observationReads = new WeakMap<AgentRuntime, ObservationRead>();
function readObservationRequests(runtime: AgentRuntime, current: () => boolean): Promise<PendingFold | null> {
  const previous = observationReads.get(runtime);
  if (previous) {
    // Never reuse a read captured for another audience or pending-card revision.
    // A new capture reads afresh after the earlier disk operation completes.
    return previous.read.then((): Promise<PendingFold | null> | null => !current() || observationReads.get(runtime) === previous
      ? null : readObservationRequests(runtime, current));
  }
  const source = readRuntimeSessionFold(runtime).then((fold): PendingFold => fold.pending, (): null => {
    appLog('core:annex', 'warn', 'Remote observation transcript unavailable');
    return null;
  });
  const read = new Promise<PendingFold | null>(resolve => {
    const timer = setTimeout(() => { resolve(null); }, 5000);
    timer.unref?.();
    void source.then((requests): void => { clearTimeout(timer); observationReads.delete(runtime); resolve(requests); });
  });
  observationReads.set(runtime, { read });
  return read;
}

export function observationDurablePath(agentId: string): string | undefined {
  if (trackedQuickAgents.has(agentId)) return undefined;
  const path = agentRegistry.get(agentId)?.projectPath ?? observationProjectPaths.get(agentId);
  const durable = path && agentConfig.peekCachedDurableConfig(path, agentId);
  return durable && !isDisposedAgent(durable) && !durable.controllerHelper ? path : undefined;
}

export type CapturedObservation = { audience: LiveAudience; state: RemoteAgentState; current: () => boolean };
export async function captureAgentObservation(agentId: string, supplied?: LiveAudience, turn?: ChatSessionState): Promise<CapturedObservation | null> {
  const server = wss, generation = serverGeneration, epoch = mobileCommands.epoch;
  if (!server || !tlsServer || !hasObservationAudience(supplied) || trackedQuickAgents.has(agentId)) return null;
  const registration = agentRegistry.get(agentId), runtime = getAgentRuntime(agentId);
  const projectPath = registration?.projectPath ?? observationProjectPaths.get(agentId);
  if (!projectPath) return null;
  const durable = agentConfig.peekCachedDurableConfig(projectPath, agentId);
  const projects = projectStore.projectRegistryMutationState();
  if (projects.pending || !durable || isDisposedAgent(durable) || durable.controllerHelper) return null;
  const identity = heldAgentIdentityKey(durable), nonce = registration?.nonce, kind = registration?.runtime;
  const session = runtime?.getSessionId?.(), native = runtime?.getNativeSessionId?.(), display = runtime?.getDisplayRunId?.();
  const terminalProcess = runtime?.kind === 'pty' ? ptyManager.processIdentity(agentId) : undefined;
  const running = !!registration;
  const runtimeCurrent = running && kind === 'chat' ? runtime?.captureObservationWitness?.() : undefined;
  if (running && kind === 'chat' && !runtimeCurrent?.()) return null;
  if (running && (!nonce || runtime?.kind === 'chat' && !runtime.isRunning())) return null;
  const revision = observationRevisions.get(agentId);
  const current = (): boolean => {
    const now = projectStore.projectRegistryMutationState();
    const config = agentConfig.peekCachedDurableConfig(projectPath, agentId);
    return wss === server && !!tlsServer && serverGeneration === generation && mobileCommands.epoch === epoch
      && !now.pending && now.generation === projects.generation && !!config && !isDisposedAgent(config)
      && !config.controllerHelper && heldAgentIdentityKey(config) === identity
      && agentRegistry.get(agentId) === registration && registration?.nonce === nonce && registration?.runtime === kind
      && (!registration || registration.projectPath === projectPath)
      && observationRevisions.get(agentId) === revision && (!running || kind !== 'chat' || runtimeCurrent?.() === true)
      && (runtime?.kind !== 'pty' || ptyManager.processIdentity(agentId) === terminalProcess)
      && (runtime?.kind !== 'chat' || getAgentRuntime(agentId) === runtime && runtime.getSessionId?.() === session
        && runtime.getNativeSessionId?.() === native && runtime.getDisplayRunId?.() === display && (!running || runtime.isRunning() && !['sleeping', 'error'].includes(runtime.getState())));
  };
  const audience = new Map<WebSocket, () => boolean>();
  for (const ws of server.clients) {
    const socket = canObserveAgentState(ws) && (!supplied || supplied.has(ws)) ? captureSocket(server, ws) : undefined;
    if (!socket) continue;
    const allowed = (): boolean => current() && socket.same() && canObserveAgentState(ws) && (!supplied || supplied.get(ws)?.() === true);
    if (allowed()) audience.set(ws, allowed);
  }
  if (!audience.size) return null;
  const state = turn ?? runtime?.getTurnState?.() ?? runtime?.getState() ?? 'unknown';
  let pendingQuestions: RemoteAgentState['pendingQuestions'] = [], pendingPermissions: RemoteAgentState['pendingPermissions'] = [];
  if (running && runtime?.kind === 'chat' && (state === 'waiting_input' || state === 'waiting_permission')) {
    try {
      const requests = await readObservationRequests(runtime, current);
      if (!requests) return null;
      if (!current() || ![...audience.values()].some(allowed => allowed())) return null;
      const own = (event: ChatEvent) => event.agentId === agentId && event.sessionId === session;
      const pending = pendingOf(requests);
      pendingQuestions = summarizePendingQuestions(pending.pendingQuestions.filter(own));
      pendingPermissions = summarizePendingPermissions(pending.pendingPermissions.filter(own));
    } catch {
      // telemetry-exempt: no transcript/error content is exported; missing completeness retains polling.
      appLog('core:annex', 'warn', 'Remote observation summary unavailable');
      return null;
    }
  }
  const summary = parseRemoteAgentState({ running, runtime: registration?.runtime ?? null,
    turnState: !running ? 'idle' : state === 'sleeping' ? 'unknown' : state, pendingQuestions, pendingPermissions,
    ...(!running ? { sleepReason: durable.lastSleep?.reason ?? null, exitCode: durable.lastSleep?.exitCode ?? null } : {}) });
  return summary && current() ? { audience, state: summary, current } : null;
}
