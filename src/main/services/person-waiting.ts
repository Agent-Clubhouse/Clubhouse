/**
 * How many things outside a chat are waiting on a person right now: grant
 * requests (held-message approvals among them) and permission approvals
 * mirrored for a phone or another computer. Counts only, split by whether
 * the given agents asked. Nothing here can read, answer or change a request;
 * experimental voice uses it to say "this needs you in Clubhouse" instead of
 * anything else.
 */
import { listGrantRequests } from './grant-requests';
import { listPending } from './annex-permission-queue';

export interface PersonWaitingCount {
  /** Asked by one of the given agents. */
  mine: number;
  /** Asked by any other agent. */
  others: number;
}

export function personWaitingCount(agentIds: readonly string[]): PersonWaitingCount {
  const mine = new Set(agentIds);
  const count: PersonWaitingCount = { mine: 0, others: 0 };
  for (const { agentId } of [...listGrantRequests(), ...listPending()]) {
    if (mine.has(agentId)) count.mine++;
    else count.others++;
  }
  return count;
}
