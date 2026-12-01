import { useEffect, useRef, useState } from 'react';
import type { ImportStatus } from '../../../shared/project-import';
import { Button } from '../../components/Button';
import { Modal } from '../../components/Modal';
import { useProjectStore } from '../../stores/projectStore';
import { openDispatcher } from '../dispatcher/dispatcherNav';
import { useDispatcherStore } from '../dispatcher/dispatcherStore';
import { useUIStore } from '../../stores/uiStore';
import { useAnnexClientStore } from '../../stores/annexClientStore';
import { namespacedProjectId } from '../../stores/remoteProjectStore';
import type { ProjectManagementResult } from '../../../shared/remote-project-management';
import { rendererLog } from '../../plugins/renderer-logger';

const ACTIVE = new Set(['reserved', 'initializing', 'fetching', 'checking_out', 'cloned', 'registering']);

export function RepositoryImports() {
  const machine = useUIStore(s => s.activeHostId);
  const currentMachine = useRef(machine);
  currentMachine.current = machine;
  const computer = useAnnexClientStore(s => s.satellites.find(host => host.id === machine)?.alias) ?? machine;
  const [pendingCancels, setPendingCancels] = useState<Record<string, Record<string, unknown>>>({});
  const [actionNotice, setActionNotice] = useState<string | null>(null);
  const [receipts, setReceipts] = useState<ImportStatus[]>([]);
  const [open, setOpen] = useState(false);
  const [readError, setReadError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const dispatcher = useDispatcherStore((s) => !!s.project);
  useEffect(() => {
    let disposed = false;
    setReceipts([]); setPendingCancels({}); setActionNotice(null); setActionError(null); setBusy(null);
    let timer: ReturnType<typeof setTimeout>;
    const load = async () => {
      try {
        const remote = machine ? await window.clubhouse.annexClient.projectManagement(machine, 'imports', {}) : null;
        const result = remote ? remote.status === 'completed' ? { ok: true as const, value: remote.imports ?? [] } : { ok: false as const, message: remote.message ?? `Import status is unavailable on ${computer}.` } : await window.clubhouse.project.listImports();
        if (!disposed) {
          if (result.ok === true) { setReceipts(result.value); setReadError(null); }
          else setReadError(result.message);
        }
      } catch {
        // telemetry-exempt: raw IPC diagnostics stay private; visible failure is actionable.
        rendererLog('core:project', 'warn', 'Repository import status could not be read');
        if (!disposed) setReadError('Import status is unavailable. Check the recorded destination before retrying.');
      } finally {
        if (!disposed) timer = setTimeout(() => void load(), 1_000);
      }
    };
    void load();
    return () => { disposed = true; clearTimeout(timer); };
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
  const error = actionError ?? readError;
  if (!machine && !receipts.length && !error) return null;
  const running = receipts.filter((r) => ACTIVE.has(r.phase)).length;
  return <>
    <div className="fixed bottom-3 right-3 z-30">
      <Button onClick={() => setOpen(true)} data-testid="repository-imports-open">
        Repository imports{computer ? ` on ${computer}` : ''}{running ? ` (${running} running)` : ''}
      </Button>
    </div>
    <Modal open={open} onClose={() => setOpen(false)} title={computer ? `Repository imports on ${computer}` : 'Repository imports'} width="w-[600px]" testId="repository-imports">
      <div className="flex flex-col gap-4 text-sm">
        {error && <p role="alert">{error}</p>}
        {actionNotice && <p role="status">{actionNotice}</p>}
        {machine && !receipts.length && !readError && <p>No imports recorded on {computer}.</p>}
        {receipts.map((r) => <div key={r.id} className="flex flex-col gap-2 break-words" data-testid={`repository-import-${r.id}`}>
          <strong>{r.plan.url}</strong>
          <p>{r.plan.destination}</p>
          <p>Import receipt: {r.id}{r.projectId ? `; project: ${r.projectId}` : ''}</p>
          <p role="status">Import: {r.phase}{r.progress !== undefined && ACTIVE.has(r.phase) ? ` (${r.progress}%)` : ''}</p>
          {r.failedAt && <p>Failed operation: {r.failedAt}</p>}
          {r.message && <p>{r.message}</p>}
          <p>{r.recovery}</p>
          <p>Agent creation: {r.agentCreation?.phase ?? 'not requested'}{r.agentCreation?.agentId ? ` (${r.agentCreation.agentId})` : ''}. Import never starts an agent.</p>
          {r.agentRecovery && <p>{r.agentRecovery}</p>}
          <div className="flex gap-2">
            {ACTIVE.has(r.phase) && <Button disabled={busy !== null} onClick={() => void cancel(r)}>{pendingCancels[r.id] ? 'Retry cancellation after approval' : 'Cancel this import'}</Button>}
            {r.projectId && <Button onClick={() => { useProjectStore.getState().setActiveProject(machine && r.projectId ? namespacedProjectId(machine, r.projectId) : r.projectId ?? null); setOpen(false); }}>Open existing project</Button>}
            {r.projectId && !r.agentCreation && dispatcher && !machine && <Button onClick={() => { setOpen(false); openDispatcher(); }}>Choose agent with Dispatcher</Button>}
          </div>
          {r.projectId && !r.agentCreation && !machine && <p className="text-xs">Ask for a template, CLI/model, access, orchestration and connection choices. Approve the exact creation in Needs you. Create only leaves it asleep; starting it is a separate requested and authorized action.</p>}
        </div>)}
      </div>
    </Modal>
  </>;
}
