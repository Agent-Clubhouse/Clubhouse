import type { AgentSleepInfo } from '../../../shared/types';

/**
 * Why each agent last went to sleep in this app session, in memory only: set
 * where the reason is recorded (sleep-reason.ts), cleared when it wakes
 * (agent-launch-checks.ts), and read by Actions to tell
 * an automatic idle sleep from a Stop, a crash or an exit (#5506). No imports
 * with side effects, so any module can read it.
 */
const lastReasons = new Map<string, AgentSleepInfo['reason']>();

export function noteLastSleepReason(agentId: string, reason: AgentSleepInfo['reason']): void {
  lastReasons.set(agentId, reason);
}

/**
 * The agent is up again (a wake or any spawn): its last sleep is over. Without
 * this, a later stop that records no reason (a kill at quit, a chat stop with
 * no sleep info) would still read as the earlier idle sleep.
 */
export function forgetLastSleepReason(agentId: string): void {
  lastReasons.delete(agentId);
}

/** Undefined if the agent hasn't gone to sleep since the app started, or has woken since. */
export function lastSleepReason(agentId: string): AgentSleepInfo['reason'] | undefined {
  return lastReasons.get(agentId);
}

/** For tests. */
export function clearLastSleepReasons(): void {
  lastReasons.clear();
}
