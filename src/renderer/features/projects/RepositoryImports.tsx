import { useEffect, useRef, useState } from 'react';
import type { ImportStatus, ImportRetirementReview } from '../../../shared/project-import';
import { Button } from '../../components/Button';
import { Modal } from '../../components/Modal';
import { useProjectStore } from '../../stores/projectStore';
import { openDispatcher } from '../dispatcher/dispatcherNav';
import { useDispatcherStore } from '../dispatcher/dispatcherStore';
import { useDisplayedHost } from '../../chrome/useDisplayedHost';
import { useAnnexClientStore } from '../../stores/annexClientStore';
import { namespacedProjectId } from '../../stores/remoteProjectStore';
import type { ProjectManagementResult } from '../../../shared/remote-project-management';
import { rendererLog } from '../../plugins/renderer-logger';

const ACTIVE = new Set(['reserved', 'initializing', 'fetching', 'checking_out', 'cloned', 'registering']);
const ACTIVE_POLL_MS = 1_000;
const IDLE_OPEN_POLL_MS = 15_000;
const IDLE_CLOSED_POLL_MS = 60_000;

export function RepositoryImports() {
  const machine = useDisplayedHost();
  const currentMachine = useRef(machine);
  currentMachine.current = machine;
  const computer = useAnnexClientStore(s => s.satellites.find(host => host.id === machine)?.alias) ?? machine;
  const [pendingCancels, setPendingCancels] = useState<Record<string, Record<string, unknown>>>({});
  const [actionNotice, setActionNotice] = useState<string | null>(null);
  const [receipts, setReceipts] = useState<ImportStatus[]>([]);
  const [open, setOpen] = useState(false);
  const openRef = useRef(open);
  openRef.current = open;
  const hasActiveRef = useRef(false);
  const refreshRef = useRef<(() => void) | null>(null);
  const [readError, setReadError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [retirementReview, setRetirementReview] = useState<ImportRetirementReview | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const dispatcher = useDispatcherStore((s) => !!s.project);
  useEffect(() => {
    let disposed = false;
    let inFlight = false;
    let queued = false;
    hasActiveRef.current = false;
    setRetirementReview(null); setReceipts([]); setPendingCancels({}); setActionNotice(null); setActionError(null); setBusy(null);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const schedule = (delayMs: number) => {
      clearTimeout(timer);
      if (!disposed) timer = setTimeout(() => void load(), delayMs);
    };
    const load = async () => {
      if (disposed) return;
      if (inFlight) { queued = true; return; }
      clearTimeout(timer);
      inFlight = true;
      let hasActive = false;
      try {
        const remote = machine ? await window.clubhouse.annexClient.projectManagement(machine, 'imports', {}) : null;
        const result = remote ? remote.status === 'completed' ? { ok: true as const, value: remote.imports ?? [] } : { ok: false as const, message: remote.message ?? `Import status is unavailable on ${computer}.` } : await window.clubhouse.project.listImports();
        if (!disposed) {
          if (result.ok === true) {
            setReceipts(result.value);
            setReadError(null);
            hasActive = result.value.some((r) => !r.retirement && ACTIVE.has(r.phase));
          } else {
            setReadError(result.message);
          }
        }
      } catch {
        // telemetry-exempt: raw IPC diagnostics stay private; visible failure is actionable.
        rendererLog('core:project', 'warn', 'Repository import status could not be read');
        if (!disposed) setReadError('Import status is unavailable. Check the recorded destination before retrying.');
      } finally {
        inFlight = false;
        if (!disposed) {
          hasActiveRef.current = hasActive;
          if (queued) { queued = false; void load(); }
          else schedule(hasActive ? ACTIVE_POLL_MS : (openRef.current ? IDLE_OPEN_POLL_MS : IDLE_CLOSED_POLL_MS));
        }
      }
    };
    refreshRef.current = () => { void load(); };
    void load();
    return () => { disposed = true; clearTimeout(timer); refreshRef.current = null; };
  }, [machine, computer]);

  const cancel = async (receipt: ImportStatus) => {
    setBusy(receipt.id);
    setActionError(null); setActionNotice(null);
    try {
      if (machine) {
        const input = pendingCancels[receipt.id] ?? { importId: receipt.id, destination: receipt.plan.destination, operationId: crypto.randomUUID() };
        const result: ProjectManagementResult = await window.clubhouse.annexClient.projectManagement(machine, 'cancel-import', input);
        if (currentMachine.current !== machine) return;
        if (result.status === 'needs_approval' || result.status === 'queued') setPendingCancels(current => ({ ...current, [receipt.id]: input }));
        else setPendingCancels(current => { const next = { ...current }; delete next[receipt.id]; return next; });
        if (result.status === 'completed') setActionNotice(result.message ?? `Cancellation request received on ${result.computer}. Read progress for its final outcome.`);
        else setActionError(result.message ?? `Cancellation was not completed on ${computer}.`);
        return;
      }
      const result = await window.clubhouse.project.cancelImport(receipt.id, receipt.plan.destination);
      if (currentMachine.current === machine && result.ok === false) setActionError(result.message);
    } catch {
      // telemetry-exempt: report the visible cancellation error without raw diagnostics.
      rendererLog('core:project', 'warn', 'Repository import cancellation could not be sent');
      if (currentMachine.current === machine) setActionError('Cancellation could not be sent. Check status; no files were deleted.');
    } finally { if (currentMachine.current === machine) setBusy(null); }
  };
  const retirement = async (receipt?: ImportStatus) => {
    setBusy(receipt?.id ?? retirementReview?.importId ?? 'retirement');
    setActionError(null); setActionNotice(null);
    try {
      if (receipt) {
        const result = await window.clubhouse.project.reviewImportRetirement(receipt.plan.agentId, receipt.id, receipt.plan.destination);
        if (currentMachine.current !== machine) return;
        if (result.ok === true) setRetirementReview(result.value);
        else setActionError(result.message);
      } else if (retirementReview) {
        const result = await window.clubhouse.project.retireImport(retirementReview.id);
        if (currentMachine.current !== machine) return;
        setRetirementReview(null);
        if (result.ok === true) {
          setReceipts(current => current.map(r => r.id === result.value.id ? result.value : r));
          setActionNotice('Import claim retired. Original history is retained. Reuse or register the independent checkout separately.');
        } else setActionError(result.message);
      }
    } catch {
      // telemetry-exempt: visible recovery advice keeps raw IPC diagnostics private.
      if (currentMachine.current === machine) setActionError('Retirement could not complete. Review its recorded outcome before reconciling again.');
    } finally { if (currentMachine.current === machine) setBusy(null); }
  };
  const error = actionError ?? readError;
  if (!machine && !receipts.length && !error) return null;
  const running = receipts.filter((r) => !r.retirement && ACTIVE.has(r.phase)).length;
  return <>
    {/* Reserve space below the pane: floating here covers chat send buttons. */}
    <div className="flex-shrink-0 self-end px-3 py-2" data-testid="repository-imports-bar">
      <Button onClick={() => { openRef.current = true; setOpen(true); if (!hasActiveRef.current) refreshRef.current?.(); }} data-testid="repository-imports-open">
        Repository imports{computer ? ` on ${computer}` : ''}{running ? ` (${running} running)` : ''}
      </Button>
    </div>
    <Modal open={open} onClose={() => setOpen(false)} title={computer ? `Repository imports on ${computer}` : 'Repository imports'} width="w-[600px]" testId="repository-imports">
      <div className="flex flex-col gap-4 text-sm">
        {error && <p role="alert">{error}</p>}
        {actionNotice && <p role="status">{actionNotice}</p>}
        {machine && !receipts.length && !readError && <p>No imports recorded on {computer}.</p>}
        {retirementReview && !machine && <div className="flex flex-col gap-2 border p-3" data-testid="import-retirement-review">
          <strong>Retire this failed pre-clone import claim?</strong>
          <p>Caller: {retirementReview.agentId}; import: {retirementReview.importId}</p>
          <p>{retirementReview.destination}</p>
          <p>Original outcome: {retirementReview.outcome.phase}; stage: {retirementReview.outcome.failedAt}; reason: {retirementReview.outcome.reason}</p>
          <p>{retirementReview.project ? `Independent registered project: ${retirementReview.project.id}` : 'No registered project. Registration remains a separate action.'}</p>
          <p>Confirm that any checkout here was acquired independently. Release only this stale import claim and retain its history. Files, Git, settings, permissions, agents and connections are preserved. This grants no registration, creation, connection or wake approval.</p>
          <div className="flex gap-2">
            <Button disabled={busy !== null} onClick={() => void retirement()}>Confirm retirement</Button>
            <Button disabled={busy !== null} onClick={() => setRetirementReview(null)}>Keep claim</Button>
          </div>
        </div>}
        {receipts.map((r) => <div key={r.id} className="flex flex-col gap-2 break-words" data-testid={`repository-import-${r.id}`}>
          <strong>{r.plan.url}</strong>
          <p>{r.plan.destination}</p>
          <p>Import receipt: {r.id}{r.projectId ? `; project: ${r.projectId}` : ''}</p>
          <p role="status">Import: {r.retirement ? `retirement ${r.retirement.phase}; original ${r.phase}` : r.phase}{r.progress !== undefined && ACTIVE.has(r.phase) ? ` (${r.progress}%)` : ''}</p>
          {r.failedAt && <p>Failed operation: {r.failedAt}</p>}
          {r.message && <p>{r.message}</p>}
          <p>{r.recovery}</p>
          <p>Agent creation: {r.agentCreation?.phase ?? 'not requested'}{r.agentCreation?.agentId ? ` (${r.agentCreation.agentId})` : ''}. Import never starts an agent.</p>
          {r.agentRecovery && <p>{r.agentRecovery}</p>}
          <div className="flex gap-2">
            {!r.retirement && ACTIVE.has(r.phase) && <Button disabled={busy !== null} onClick={() => void cancel(r)}>{pendingCancels[r.id] ? 'Retry cancellation after approval' : 'Cancel this import'}</Button>}
            {!machine && !r.cloneCompleted && !r.projectId && !r.agentCreation && (!ACTIVE.has(r.phase) || r.retirement) && <Button disabled={busy !== null} onClick={() => void retirement(r)}>{r.retirement ? 'Review retirement outcome' : 'Review retirement'}</Button>}
            {r.projectId && <Button onClick={() => { useProjectStore.getState().setActiveProject(machine && r.projectId ? namespacedProjectId(machine, r.projectId) : r.projectId ?? null); setOpen(false); }}>Open existing project</Button>}
            {r.projectId && !r.agentCreation && dispatcher && !machine && <Button onClick={() => { setOpen(false); openDispatcher(); }}>Choose agent with Dispatcher</Button>}
          </div>
          {r.projectId && !r.agentCreation && !machine && <p className="text-xs">Ask for a template, CLI/model, access, orchestration and connection choices. Approve the exact creation in Needs you. Create only leaves it asleep; starting it is a separate requested and authorized action.</p>}
        </div>)}
      </div>
    </Modal>
  </>;
}
