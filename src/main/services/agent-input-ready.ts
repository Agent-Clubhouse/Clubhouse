/** Main-owned signal after an ordinary spawn has finished; never starts an agent. */
import { appLog } from './log-service';
import { listenerSet } from '../util/listener-set';
const listeners = listenerSet<[agentId: string]>(() => { appLog('core:annex', 'warn', 'An input readiness observer failed.'); });
export const onAgentInputReady = listeners.on;
export function publishAgentInputReady(agentId: string): void {
  listeners.emitToCurrent(agentId);
}
