import { useState } from 'react';
import type { ProjectManagementOperation, ProjectManagementResult } from '../../../shared/remote-project-management';

export interface ProjectRequest { operation: ProjectManagementOperation; input: Record<string, unknown> }

/** One request at a time to a paired computer's project management, and what that computer said about it. */
export function useProjectRequest(machine: string, computer: string, startsBusy: boolean) {
  const [result, setResult] = useState<ProjectManagementResult | null>(null);
  const [busy, setBusy] = useState(startsBusy);
  const [operationId, setOperationId] = useState<string>(() => crypto.randomUUID());
  const [unconfirmed, setUnconfirmed] = useState(false);
  const [submitted, setSubmitted] = useState<ProjectRequest | null>(null);
  const pending = result?.status === 'needs_approval' || result?.status === 'queued';
  const completed = result?.status === 'completed' && submitted !== null;

  const startOver = () => { setResult(null); setSubmitted(null); setOperationId(crypto.randomUUID()); };

  /** Read from the host, for an effect: returns its cleanup, after which a late answer is dropped. */
  const read = (operation: ProjectManagementOperation, projectId: string | undefined, failed: string, onRead: (value: ProjectManagementResult) => void) => {
    let current = true;
    setBusy(true);
    window.clubhouse.annexClient.projectManagement(machine, operation, { projectId }).then(value => {
      if (!current) return;
      // A host answer to this read settles the earlier unconfirmed request; a failed read keeps the hold.
      if (value.status === 'completed' || value.status === 'refused') setUnconfirmed(false);
      setResult(value);
      onRead(value);
    }).catch(() => { if (current) setResult({ status: 'indeterminate', computer, message: failed }); }).finally(() => { if (current) setBusy(false); });
    return () => { current = false; };
  };

  /** Send what `build` makes, or the same request again while it waits for approval. */
  const send = async (build: (operationId: string) => ProjectRequest, noResult: string) => {
    if (unconfirmed) return;
    const retry = pending ? submitted : null;
    let request = retry ?? build(operationId);
    // One id names one request: never send different input under an id that was already sent.
    if (!retry && submitted?.input.operationId === operationId && JSON.stringify(submitted.input) !== JSON.stringify(request.input)) {
      const fresh = crypto.randomUUID(); setOperationId(fresh); request = build(fresh);
    }
    setSubmitted(request); setBusy(true);
    try {
      const value = await window.clubhouse.annexClient.projectManagement(machine, request.operation, request.input); setResult(value);
      if (value.status === 'indeterminate') setUnconfirmed(true);
      else if (value.status !== 'needs_approval' && value.status !== 'queued' && value.status !== 'completed') setOperationId(crypto.randomUUID());
    }
    catch {
      // telemetry-exempt: every operation shares this catch, which cannot tell whether the host applied the request; the dialog shows `noResult` and holds further sends.
      setUnconfirmed(true);
      setResult({ status: 'indeterminate', computer, message: noResult });
    }
    finally { setBusy(false); }
  };

  return { result, setResult, busy, unconfirmed, setUnconfirmed, submitted, pending, completed, operationId, startOver, read, send };
}
