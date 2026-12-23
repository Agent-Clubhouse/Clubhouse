import { useEffect, useState } from 'react';
import type { ControllerReadResult } from '../../../shared/controller-chat';
import type { SelectedDispatcherDetails } from '../../../shared/selected-dispatcher-details';

type Result = ControllerReadResult<SelectedDispatcherDetails> | { status: 'loading' };
type Query = Parameters<typeof window.clubhouse.annexClient.dispatcherDetails>[1];

/** Read one selected page of a paired computer's Dispatcher. An answer for an older `key` is never shown. */
export function useDispatcherPageRead(machine: string, roleAgentId: string, query: Query, key: string): Result {
  const [read, setRead] = useState<{ key: string; result: Result } | null>(null);
  useEffect(() => {
    if (!query) return;
    let active = true;
    Promise.resolve().then(() => window.clubhouse.annexClient.dispatcherDetails(machine, query, roleAgentId)).then(
      (result) => { if (active) setRead({ key, result }); },
      // telemetry-exempt: display status only; no raw host errors or fallback read.
      () => { if (active) setRead({ key, result: { status: 'error' } }); },
    );
    return () => { active = false; };
  }, [machine, roleAgentId, query, key]);
  return read?.key === key ? read.result : { status: 'loading' };
}
