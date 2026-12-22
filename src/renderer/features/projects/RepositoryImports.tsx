import { useEffect, useRef, useState } from 'react';
import type { ImportStatus, ImportRetirementReview } from '../../../shared/project-import';
import { NoticeCard } from '../../components/NoticeCard';
import { Button } from '../../components/Button';
import { Modal } from '../../components/Modal';
import { useProjectStore } from '../../stores/projectStore';
import { useAgentStore } from '../../stores/agentStore';
import { useUIStore } from '../../stores/uiStore';
import { useChromeStore } from '../../chrome/chromeStore';
import { hostOf, switchHost } from '../../chrome/hosts';
import { openDispatcher } from '../dispatcher/dispatcherNav';
import { useDispatcherStore } from '../dispatcher/dispatcherStore';
import { useDisplayedHost } from '../../chrome/useDisplayedHost';
import { namespacedProjectId } from '../../stores/remoteProjectStore';
import type { ProjectManagementResult } from '../../../shared/remote-project-management';
import { rendererLog } from '../../plugins/renderer-logger';
import { onRemoteImportsChanged, useAnnexClientStore } from '../../stores/annexClientStore';

const ACTIVE = new Set(['reserved', 'initializing', 'fetching', 'checking_out', 'cloned', 'registering']);
/** While an import is active: the first rate while receipts change, then slower for each read that finds them unchanged (#5436). */
const ACTIVE_POLL_MS = [1_000, 5_000, 15_000];
const IDLE_OPEN_POLL_MS = 15_000;
const IDLE_CLOSED_POLL_MS = 60_000;
/** Just past the importer's longest Git time limit (10 minutes), so a quiet step that is still within it isn't reported. */
const UNCHANGED_LOG_MS = 11 * 60_000;

/**
 * Whether this window is told when the imports on `machine` change (#5470): this
 * computer's own are, and a connected computer's when it agreed to say so. Any
 * other (older, or away) is polled.
 */
function useImportsTold(machine: string | null): boolean {
  const hostTells = useAnnexClientStore((s) => machine !== null
    && s.satellites.some((sat) => sat.id === machine && sat.state === 'connected' && sat.importChangeEvents === true));
  return machine !== null ? hostTells : !!window.clubhouse.project?.onImportsChanged;
}

/** What two reads are compared by, per receipt. */
function receiptsSignature(receipts: ImportStatus[]): string {
  return receipts.map((r) => JSON.stringify([r.id, r.phase, r.progress, r.updatedAt, r.retirement?.phase])).sort().join();
}

function openImportedProject(machine: string | null, rawProjectId: string): void {
  const targetProjectId = machine ? namespacedProjectId(machine, rawProjectId) : rawProjectId;
  useChromeStore.getState().closeNewAgent();
  useUIStore.getState().setDispatcherOpen(false);
  switchHost(hostOf(targetProjectId));
  useProjectStore.getState().setActiveProject(targetProjectId);
  useAgentStore.getState().setActiveAgent(null, targetProjectId);
  useChromeStore.getState().setProjectScope(targetProjectId);
  useChromeStore.getState().setProjectCollapsed(targetProjectId, false);
  const ui = useUIStore.getState();
  if (ui.explorerTab === 'settings' || ui.explorerTab === 'help' || ui.explorerTab.startsWith('plugin:app:')) {
    ui.restoreProjectView(targetProjectId);
  }
}

function useRepositoryImportsState(
  machine: string | null,
  computer: string | null,
  enabled = true,
  isOpen = true,
) {
  const currentMachine = useRef(machine);
  currentMachine.current = machine;
  const openRef = useRef(isOpen);
  openRef.current = isOpen;
  const refreshRef = useRef<(() => void) | null>(null);
  const readRef = useRef<(() => void) | null>(null);
  const told = useImportsTold(machine);
  const toldRef = useRef(told);
  toldRef.current = told;
  /** What `told` was when the imports were last read for it. */
  const readAsTold = useRef(told);
  const [pendingCancels, setPendingCancels] = useState<Record<string, Record<string, unknown>>>({});
  const [actionNotice, setActionNotice] = useState<string | null>(null);
  const [receipts, setReceipts] = useState<ImportStatus[]>([]);
  const [readError, setReadError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [retirementReview, setRetirementReview] = useState<ImportRetirementReview | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

  useEffect(() => {
    let disposed = false;
    let inFlight = false;
    let queued = false;
    // Index into ACTIVE_POLL_MS. -1 after a person asks, so the next result starts at the first rate.
    let step = 0;
    let restart = false;
    let seen: string | undefined;
    let unchangedSince = 0;
    let unchangedLogged = false;
    setRetirementReview(null);
    setReceipts([]);
    setPendingCancels({});
    setActionNotice(null);
    setActionError(null);
    setReadError(null);
    setBusy(null);
    if (!enabled) {
      refreshRef.current = null;
      return () => { disposed = true; };
    }
    readAsTold.current = toldRef.current;
    const warnUnchanged = () => {
      unchangedLogged = true;
      rendererLog('core:project', 'warn', 'An active repository import has not changed for a long time');
    };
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
      if (restart) { restart = false; step = -1; }
      let hasActive = false;
      let hadError = false;
      try {
        const remote = machine ? await window.clubhouse.annexClient.projectManagement(machine, 'imports', {}) : null;
        const result = remote
          ? remote.status === 'completed'
            ? { ok: true as const, value: remote.imports ?? [] }
            : { ok: false as const, message: remote.message ?? `Import status is unavailable on ${computer ?? machine}.` }
          : await window.clubhouse.project.listImports();
        if (!disposed) {
          if (result.ok === true) {
            setReceipts(result.value);
            setReadError(null);
            hasActive = result.value.some((r) => !r.retirement && ACTIVE.has(r.phase));
            const signature = receiptsSignature(result.value);
            const changed = signature !== seen;
            if (changed) {
              seen = signature;
              unchangedSince = Date.now();
              unchangedLogged = false;
            } else if (hasActive && !unchangedLogged && Date.now() - unchangedSince >= UNCHANGED_LOG_MS) {
              warnUnchanged();
            }
            step = changed ? 0 : Math.min(step + 1, ACTIVE_POLL_MS.length - 1);
          } else {
            setReadError(result.message);
            hadError = true;
          }
        }
      } catch {
        // telemetry-exempt: raw IPC diagnostics stay private; visible failure is actionable.
        rendererLog('core:project', 'warn', 'Repository import status could not be read');
        if (!disposed) setReadError('Import status is unavailable. Check the recorded destination before retrying.');
        hadError = true;
      } finally {
        inFlight = false;
        if (!disposed) {
          if (queued) {
            queued = false;
            void load();
          } else if (toldRef.current && !hadError) {
            // The next change is told. Only an import that goes quiet needs a timer, and it reads nothing.
            if (hasActive && !unchangedLogged) timer = setTimeout(warnUnchanged, Math.max(0, unchangedSince + UNCHANGED_LOG_MS - Date.now()));
          } else {
            const idle = openRef.current ? IDLE_OPEN_POLL_MS : IDLE_CLOSED_POLL_MS;
            schedule(hasActive ? Math.min(ACTIVE_POLL_MS[step], idle) : (hadError ? IDLE_CLOSED_POLL_MS : idle));
          }
        }
      }
    };
    refreshRef.current = () => { restart = true; void load(); };
    readRef.current = () => { void load(); };
    void load();
    return () => { disposed = true; clearTimeout(timer); refreshRef.current = null; readRef.current = null; };
  }, [machine, computer, enabled]);

  useEffect(() => {
    if (!enabled) return;
    // Started or stopped being told: read what the change between them may have hidden, and poll again if need be.
    if (readAsTold.current !== told) {
      readAsTold.current = told;
      readRef.current?.();
    }
    if (!told) return;
    const read = () => readRef.current?.();
    return machine === null
      ? window.clubhouse.project?.onImportsChanged?.(read)
      : onRemoteImportsChanged((from) => { if (from === machine) read(); });
  }, [machine, enabled, told]);

  const onOpen = () => {
    openRef.current = true;
    refreshRef.current?.();
  };

  const cancel = async (receipt: ImportStatus) => {
    setBusy(receipt.id);
    setActionError(null);
    setActionNotice(null);
    try {
      if (machine) {
        const input = pendingCancels[receipt.id] ?? { importId: receipt.id, destination: receipt.plan.destination, operationId: crypto.randomUUID() };
        const result: ProjectManagementResult = await window.clubhouse.annexClient.projectManagement(machine, 'cancel-import', input);
        if (currentMachine.current !== machine) return;
        if (result.status === 'needs_approval' || result.status === 'queued') setPendingCancels(current => ({ ...current, [receipt.id]: input }));
        else setPendingCancels(current => { const next = { ...current }; delete next[receipt.id]; return next; });
        if (result.status === 'completed') setActionNotice(result.message ?? `Cancellation request received on ${result.computer}. Read progress for its final outcome.`);
        else setActionError(result.message ?? `Cancellation was not completed on ${computer ?? machine}.`);
        return;
      }
      const result = await window.clubhouse.project.cancelImport(receipt.id, receipt.plan.destination);
      if (currentMachine.current === machine && result.ok === false) setActionError(result.message);
    } catch {
      // telemetry-exempt: report the visible cancellation error without raw diagnostics.
      rendererLog('core:project', 'warn', 'Repository import cancellation could not be sent');
      if (currentMachine.current === machine) setActionError('Cancellation could not be sent. Check status; no files were deleted.');
    } finally {
      if (currentMachine.current === machine) {
        setBusy(null);
        // Read the outcome now, and follow it closely again.
        refreshRef.current?.();
      }
    }
  };

  const retirement = async (receipt?: ImportStatus) => {
    setBusy(receipt?.id ?? retirementReview?.importId ?? 'retirement');
    setActionError(null);
    setActionNotice(null);
    try {
      if (receipt) {
        const result = machine
          ? await window.clubhouse.annexClient.projectImportRetireReview(machine, receipt.plan.agentId, receipt.id, receipt.plan.destination)
          : await window.clubhouse.project.reviewImportRetirement(receipt.plan.agentId, receipt.id, receipt.plan.destination);
        if (currentMachine.current !== machine) return;
        if (result.ok === true) setRetirementReview(result.value);
        else setActionError(result.message);
      } else if (retirementReview) {
        const result = machine
          ? await window.clubhouse.annexClient.projectImportRetire(machine, retirementReview.id)
          : await window.clubhouse.project.retireImport(retirementReview.id);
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

  return {
    pendingCancels,
    actionNotice,
    receipts,
    readError,
    actionError,
    retirementReview,
    setRetirementReview,
    busy,
    cancel,
    retirement,
    onOpen,
  };
}

function RepositoryImportsContent({
  machine,
  computer,
  state,
  onClose,
}: {
  machine: string | null;
  computer: string | null;
  state: ReturnType<typeof useRepositoryImportsState>;
  onClose?: () => void;
}) {
  const dispatcher = useDispatcherStore((s) => !!s.project);
  const error = state.actionError ?? state.readError;
  const hostLabel = computer ?? machine;

  return (
    <div className="flex flex-col gap-4 text-sm">
      {error && <p role="alert">{error}</p>}
      {state.actionNotice && <p role="status">{state.actionNotice}</p>}
      {!state.receipts.length && !state.readError && (
        <p className="text-ctp-subtext0">
          {machine ? `No imports recorded on ${hostLabel}.` : 'No repository imports recorded on this computer.'}
        </p>
      )}
      {state.retirementReview && (
        <div className="flex flex-col gap-2 border p-3" data-testid="import-retirement-review">
          <strong>Retire this failed pre-clone import claim?</strong>
          <p>Caller: {state.retirementReview.agentId}; import: {state.retirementReview.importId}</p>
          <p>{state.retirementReview.destination}</p>
          <p>Original outcome: {state.retirementReview.outcome.phase}; stage: {state.retirementReview.outcome.failedAt}; reason: {state.retirementReview.outcome.reason}</p>
          <p>{state.retirementReview.project ? `Independent registered project: ${state.retirementReview.project.id}` : 'No registered project. Registration remains a separate action.'}</p>
          <p>Confirm that any checkout here was acquired independently. Release only this stale import claim and retain its history. Files, Git, settings, permissions, agents and connections are preserved. This grants no registration, creation, connection or wake approval.</p>
          <div className="flex gap-2">
            <Button disabled={state.busy !== null} onClick={() => void state.retirement()}>Confirm retirement</Button>
            <Button disabled={state.busy !== null} onClick={() => state.setRetirementReview(null)}>Keep claim</Button>
          </div>
        </div>
      )}
      {state.receipts.map((r) => (
        <div key={r.id} className="flex flex-col gap-2 break-words" data-testid={`repository-import-${r.id}`}>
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
            {!r.retirement && ACTIVE.has(r.phase) && (
              <Button disabled={state.busy !== null} onClick={() => void state.cancel(r)}>
                {state.pendingCancels[r.id] ? 'Retry cancellation after approval' : 'Cancel this import'}
              </Button>
            )}
            {!r.cloneCompleted && !r.projectId && !r.agentCreation && (!ACTIVE.has(r.phase) || r.retirement) && (
              <Button disabled={state.busy !== null} onClick={() => void state.retirement(r)}>
                {r.retirement ? 'Review retirement outcome' : 'Review retirement'}
              </Button>
            )}
            {r.projectId && (
              <Button onClick={() => {
                openImportedProject(machine, r.projectId!);
                onClose?.();
              }}>
                Open existing project
              </Button>
            )}
            {r.projectId && !r.agentCreation && dispatcher && !machine && (
              <Button onClick={() => { onClose?.(); openDispatcher(); }}>Choose agent with Dispatcher</Button>
            )}
          </div>
          {r.projectId && !r.agentCreation && !machine && (
            <p className="text-xs">Ask for a template, CLI/model, access, orchestration and connection choices. Approve the exact creation in Needs you. Create only leaves it asleep; starting it is a separate requested and authorized action.</p>
          )}
        </div>
      ))}
    </div>
  );
}

/** Inline Repository imports panel used inside Settings > Repository imports (#4700). */
export function RepositoryImportsPanel({ machine, computer = null }: { machine: string | null; computer?: string | null }) {
  const state = useRepositoryImportsState(machine, computer, true, true);
  return <RepositoryImportsContent machine={machine} computer={computer} state={state} />;
}

/** Local import notice in the same sidebar stack as app updates. History lives in Settings. */
export function RepositoryImports({ variant = 'card' }: { variant?: 'card' | 'bar' } = {}) {
  const machine = useDisplayedHost();
  const [open, setOpen] = useState(false);
  const state = useRepositoryImportsState(null, null, machine === null, open);
  const error = state.actionError ?? state.readError;
  if (machine !== null) return null;
  const needsAttention = state.receipts.some((r) => r.retirement
    ? r.retirement.phase === 'pending'
    : ['failed', 'partial', 'interrupted'].includes(r.phase)
      || r.agentCreation?.phase === 'failed' || r.agentCreation?.phase === 'reserved'
      || r.agentCreation?.receiptSaved === false);
  const running = state.receipts.filter((r) => !r.retirement && ACTIVE.has(r.phase)).length;
  const action = <Button kind="quiet" onClick={() => { setOpen(true); state.onOpen(); }} data-testid="repository-imports-open">
    Repository imports{running ? ` (${running} running)` : ''}
  </Button>;
  return (
    <>
      {(running > 0 || needsAttention || error) && (variant === 'card'
        ? <NoticeCard tone={needsAttention || error ? 'warning' : 'neutral'} title="Repository imports" testId="repository-imports-notice" actions={action}>
            {needsAttention || error ? 'Needs attention' : `${running} running`}
          </NoticeCard>
        : action)}
      <Modal open={open} onClose={() => setOpen(false)} title="Repository imports" width="w-[600px]" testId="repository-imports">
        <RepositoryImportsContent machine={null} computer={null} state={state} onClose={() => setOpen(false)} />
      </Modal>
    </>
  );
}
