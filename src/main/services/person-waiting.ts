/**
 * How many things outside a chat are waiting on a person right now: grant
 * requests (held-message approvals among them) and permission approvals
 * waiting for a phone or another computer. A count only. Nothing here can
 * read, answer or change a request; experimental voice uses it to say "this
 * needs you in Clubhouse" instead of anything else.
 */
import { listGrantRequests } from './grant-requests';
import { listPending } from './annex-permission-queue';

export function personWaitingCount(): number {
  return listGrantRequests().length + listPending().length;
}
