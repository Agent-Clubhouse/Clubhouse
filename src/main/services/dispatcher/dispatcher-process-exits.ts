import type { ChatEvent } from '../../../shared/chat';

export interface DispatcherProcessLoss { sessionId: string; confirmed: boolean }
const losses = new Map<string, DispatcherProcessLoss>();

/** A runtime-owned yes/no fact for one launch, recorded from its terminal event. */
export function noteDispatcherProcessExit(event: ChatEvent): void {
  if (event.type === 'session_started') losses.delete(event.agentId);
  if (event.type !== 'session_ended') return;
  if (event.data.reason === 'stopped' || event.data.reason === 'idle_timeout') losses.delete(event.agentId);
  else losses.set(event.agentId, { sessionId: event.sessionId, confirmed: event.data.processExitConfirmed === true });
}
export function getDispatcherProcessLoss(agentId: string): DispatcherProcessLoss | undefined { return losses.get(agentId); }
export function clearDispatcherProcessLoss(agentId: string): void { losses.delete(agentId); }
export function _resetDispatcherProcessExitsForTesting(): void { losses.clear(); }
