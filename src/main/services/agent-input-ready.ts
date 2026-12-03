/** Main-owned signal after an ordinary spawn has finished; never starts an agent. */
import { appLog } from './log-service';
const listeners = new Set<(agentId: string) => void>();
export function onAgentInputReady(listener: (agentId: string) => void): () => void {
  listeners.add(listener); return () => { listeners.delete(listener); };
}
export function publishAgentInputReady(agentId: string): void {
  for (const listener of [...listeners]) {
    try { listener(agentId); }
    catch { /* telemetry-exempt: log observer failure without failing already accepted local input. */ appLog('core:annex', 'warn', 'An input readiness observer failed.'); }
  }
}
