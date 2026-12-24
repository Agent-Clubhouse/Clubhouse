/** Why the group project host refused, for its callers to tell apart. Import these from `group-project-host.ts`. */
import { GROUP_WRITE_UNKNOWN_MESSAGE } from '../../shared/group-project-types';

export type GroupProjectHostErrorCode =
  | 'not_found' | 'changed' | 'invalid' | 'network_unavailable' | 'out_of_scope'
  /** #3363: only the host can do this; a copy whose host left; the host refused; too much waiting. */
  | 'not_host' | 'read_only' | 'refused' | 'queue_full' | 'outcome_unknown';

export class GroupProjectHostError extends Error {
  /** For a change sent from a copy: its id in the change list. */
  operationId?: string;
  constructor(readonly code: GroupProjectHostErrorCode, message: string) {
    super(message);
    this.name = 'GroupProjectHostError';
  }
}

/** A change that may or may not have been made; it is not sent again. */
export const outcomeUnknown = (reason = GROUP_WRITE_UNKNOWN_MESSAGE) => new GroupProjectHostError('outcome_unknown', reason);
