/** Main-process observation only. Raw Annex payloads and approval inputs never escape here. */
import { appLog } from './log-service';

export type RemoteAgentFeedKind = 'hook:event' | 'agent:status' | 'agent:woken' | 'agent:completed' | 'permission:request' | 'snapshot' | 'connection';
export interface RemoteAgentFeedEvent {
  machineId: string;
  kind: RemoteAgentFeedKind;
  agentId: string | null;
}
const listeners = new Set<(event: RemoteAgentFeedEvent) => void>();
let reportedFailures = new WeakSet<(event: RemoteAgentFeedEvent) => void>();
export function subscribe(listener: (event: RemoteAgentFeedEvent) => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
export function publishRemoteAgentEvent(machineId: string, kind: RemoteAgentFeedKind, payload?: unknown): void {
  const row = payload && typeof payload === 'object' ? payload as Record<string, unknown> : null;
  const id = row?.agentId ?? row?.id;
  const event: RemoteAgentFeedEvent = Object.freeze({ machineId: machineId.toLowerCase(), kind, agentId: typeof id === 'string' ? id.slice(0, 200) : null });
  for (const listener of [...listeners]) {
    try { listener(event); } catch {
      // telemetry-exempt: subscriber error is logged once per listener and isolated so annex-client forwarding is never disrupted
      if (!reportedFailures.has(listener)) {
        reportedFailures.add(listener);
        appLog('core:annex-client', 'warn', 'Remote agent event subscriber failed');
      }
    }
  }
}
export function resetForTests(): void { listeners.clear(); reportedFailures = new WeakSet<(event: RemoteAgentFeedEvent) => void>(); }
