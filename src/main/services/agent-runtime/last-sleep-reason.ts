import type { AgentSleepInfo } from '../../../shared/types';

/**
 * Why each agent last went to sleep in this app session, in memory only: set
 * where the reason is recorded (sleep-reason.ts) and read by Actions to tell
 * an automatic idle sleep from a Stop, a crash or an exit (#5506). No imports
 * with side effects, so any module can read it.
 */
const lastReasons = new Map<string, AgentSleepInfo['reason']>();

export function noteLastSleepReason(agentId: string, reason: AgentSleepInfo['reason']): void {
  lastReasons.set(agentId, reason);
}

/** Undefined if the agent hasn't gone to sleep since the app started. */
export function lastSleepReason(agentId: string): AgentSleepInfo['reason'] | undefined {
  return lastReasons.get(agentId);
}

/** For tests. */
export function clearLastSleepReasons(): void {
  lastReasons.clear();
}
