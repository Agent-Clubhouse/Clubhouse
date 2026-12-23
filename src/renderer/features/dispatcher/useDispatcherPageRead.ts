import type { ControllerReadResult } from '../../../shared/controller-chat';
import type { SelectedDispatcherDetails } from '../../../shared/selected-dispatcher-details';
import { useReadFor } from '../../hooks/useRead';

type Result = ControllerReadResult<SelectedDispatcherDetails> | { status: 'loading' };
type Query = Parameters<typeof window.clubhouse.annexClient.dispatcherDetails>[1];

/** Read one selected page of a paired computer's Dispatcher. An answer for an older `key` is never shown. */
export function useDispatcherPageRead(machine: string, roleAgentId: string, query: Query, key: string): Result {
  return useReadFor<Result>(
    !!query, [key], () => window.clubhouse.annexClient.dispatcherDetails(machine, query, roleAgentId),
    // Display status only; no raw host errors or fallback read.
    { status: 'error' }, { again: [machine, roleAgentId, query] },
  ) ?? { status: 'loading' };
}
