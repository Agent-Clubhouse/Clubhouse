import { useOperationReceipt } from '../../utils/use-operation-receipt';
import { useRemoteComputerName } from './useRemoteComputerName';
import { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import { useAgentStore, DeleteMode } from '../../stores/agentStore';
import { useProjectStore } from '../../stores/projectStore';
import { useRemoteProjectStore, isRemoteAgentId, parseNamespacedId, isRemoteProjectId } from '../../stores/remoteProjectStore';
import { useAnnexClientStore } from '../../stores/annexClientStore';
import type { AgentDeleteResult, HelperDeleteChoice, HelperInProject, WorktreeStatus } from '../../../shared/types';
import { ipcErrorMessage } from '../../utils/ipc-error';
import { Button } from '../../components/Button';
import { Modal } from '../../components/Modal';
import { Spinner } from '../../components/Spinner';
import { describeHelperBlock, listLiveHelpers } from '../../stores/agent/agentLifecycleSlice';
import { RemoteDeletePatchDialog } from './RemoteDeletePatchDialog';
import { useLegacyPatchPreview, LegacyIgnoredNotice } from './LegacyPatchPreview';

const STATUS_BADGE: Record<string, { label: string; cls: string }> = {
  M: { label: 'M', cls: 'bg-ctp-warning/20 text-ctp-warning' },
  A: { label: 'A', cls: 'bg-ctp-success/20 text-ctp-success' },
  D: { label: 'D', cls: 'bg-ctp-error/20 text-ctp-error' },
  '??': { label: '??', cls: 'bg-ctp-info/20 text-ctp-info' },
  R: { label: 'R', cls: 'bg-ctp-accent/20 text-ctp-accent' },
};

interface OptionCard {
  mode: DeleteMode;
  label: string;
  description: string;
  icon: string;
  destructive?: boolean;
}

const DIRTY_OPTIONS: OptionCard[] = [
  {
    mode: 'commit-push',
    label: 'Commit & push',
    description: 'Commit all changes to the current branch and push, then delete.',
    icon: '\u2191',
  },
  {
    mode: 'cleanup-branch',
    label: 'Cleanup branch',
    description: 'Save to a <name>/cleanup branch, push, then delete.',
    icon: '\u2442',
  },
  {
    mode: 'save-patch',
    label: 'Save as patch',
    description: 'Save working file contents to a .patch file, then delete. Commit history and staging are not preserved.',
    icon: '\u2913',
  },
  {
    mode: 'force',
    label: 'Force delete',
    description: 'Delete everything immediately. Uncommitted work will be lost.',
    icon: '\u2717',
    destructive: true,
  },
  {
    mode: 'unregister',
    label: 'Leave files',
    description: 'Remove from sidebar only. Worktree and files stay on disk.',
    icon: '\u21A9',
  },
];

const HELPER_OPTIONS: Array<{ choice: HelperDeleteChoice; label: string; description: string }> = [
  {
    choice: 'dispose',
    label: 'Delete helpers',
    description: 'Remove their worktrees and branches, and those of their own helpers. Stops if any has uncommitted or unpushed work.',
  },
  {
    choice: 'keep',
    label: 'Keep helpers',
    description: 'They stay as ordinary agents with their worktrees. Their own helpers stay with them.',
  },
];

export function DeleteAgentDialog() {
  const id = useAgentStore((s) => s.deleteDialogAgent);
  const local = useAgentStore((s) => id ? s.agents[id] : undefined);
  const remote = useRemoteProjectStore((s) => id ? s.remoteAgents[id] : undefined);
  const retained = useRef({ id, agent: remote ?? local });
  if (retained.current.id !== id || remote || local) retained.current = { id, agent: remote ?? local };
  const agent = retained.current.agent;
  // Keep the original receipt accessible if its successful deletion removes the snapshot row.
  return <SelectedDeleteAgentDialog key={JSON.stringify([id, agent?.projectId, agent?.worktreePath])} retainedAgent={agent} />;
}

function SelectedDeleteAgentDialog({ retainedAgent }: { retainedAgent: import('../../../shared/types').Agent | undefined }) {
  const { deleteDialogAgent, closeDeleteDialog, executeDelete, agents } = useAgentStore();
  const computerName = useRemoteComputerName(deleteDialogAgent);
  const remoteAgents = useRemoteProjectStore((s) => s.remoteAgents);
  const { projects, activeProjectId } = useProjectStore();
  const sendAgentDeleteDurable = useAnnexClientStore((s) => s.sendAgentDeleteDurable);
  const requestWorktreeStatus = useAnnexClientStore((s) => s.requestWorktreeStatus);

  const isRemote = deleteDialogAgent ? isRemoteAgentId(deleteDialogAgent) : false;
  const remoteParts = useMemo(() => deleteDialogAgent && isRemote ? parseNamespacedId(deleteDialogAgent) : null, [deleteDialogAgent, isRemote]);
  const agent = deleteDialogAgent
    ? (isRemote ? remoteAgents[deleteDialogAgent] : agents[deleteDialogAgent]) ?? retainedAgent
    : null;
  // The agent's own project: the new chrome's tree opens this dialog for agents
  // outside the active project. The active project is the fallback.
  const ownProjectId = agent?.projectId ?? activeProjectId;
  const activeProject = projects.find((p) => p.id === ownProjectId) ?? projects.find((p) => p.id === activeProjectId);
  const remoteProjectParts = useMemo(() => ownProjectId && isRemoteProjectId(ownProjectId) ? parseNamespacedId(ownProjectId) : null, [ownProjectId]);

  const remoteTargetValid = !!remoteParts?.agentId && !!remoteProjectParts?.agentId
    && remoteParts.satelliteId === remoteProjectParts.satelliteId;

  const receipt = useOperationReceipt(JSON.stringify([deleteDialogAgent, ownProjectId, agent?.worktreePath]));
  const [status, setStatus] = useState<WorktreeStatus | null>(null);
  const [loading, setLoading] = useState(true);
  // Helpers (#2224): an orchestrator's helpers are disposed or kept before it goes.
  const [helperCount, setHelperCount] = useState(0);
  // Every live helper below it, helpers of helpers too: main asks for a choice when there are any (#3182).
  const [allHelperCount, setAllHelperCount] = useState(0);
  const [helperChoice, setHelperChoice] = useState<HelperDeleteChoice | null>(null);
  // A remote agent's helpers are known when its desktop asks for a choice (#3199); the mode chosen waits for it.
  const [remoteHelperCount, setRemoteHelperCount] = useState(0);
  const [pendingRemoteMode, setPendingRemoteMode] = useState<DeleteMode | null>(null);
  const [executing, setExecuting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [patchActive, setPatchActive] = useState(false);
  const localSelection = useMemo(() => ({ path: activeProject?.path, agent: deleteDialogAgent }), [activeProject?.path, deleteDialogAgent]);
  const [checkedSelection, setCheckedSelection] = useState<typeof localSelection>();
  // Ordinary status may refresh Git's index. Capture the preservation witness
  // after that read finishes, never concurrently against an older selection.
  const localPreview = useLegacyPatchPreview(!isRemote ? activeProject?.path : undefined, !isRemote ? deleteDialogAgent ?? undefined : undefined, !!agent?.worktreePath && !loading && checkedSelection === localSelection && !!status?.isValid && !status.checkError);

  const fetchStatus = useCallback(async () => {
    if (!deleteDialogAgent) return;
    setLoading(true);
    try {
      if (isRemote) {
        if (!remoteTargetValid) throw new Error('The original remote deletion target is no longer selected.');
        const listRemoteHelpers = (recursive: boolean): Promise<HelperInProject[]> =>
          typeof window.clubhouse.annexClient?.agentListHelpers === 'function'
            ? window.clubhouse.annexClient.agentListHelpers(
                remoteParts.satelliteId,
                remoteProjectParts.agentId,
                remoteParts.agentId,
                recursive,
                false,
              ).then((rows) => (Array.isArray(rows) ? rows : [])).catch((): HelperInProject[] => [])
            : Promise.resolve([]);
        const [s, helpers, allHelpers] = await Promise.all([
          requestWorktreeStatus(
            remoteParts.satelliteId,
            remoteProjectParts.agentId, // original project ID
            remoteParts.agentId,         // original agent ID
          ),
          listRemoteHelpers(false),
          listRemoteHelpers(true),
        ]);
        setStatus(s as WorktreeStatus);
        setHelperCount(helpers.length);
        setAllHelperCount(allHelpers.length);
      } else if (activeProject) {
        const [s, helpers, allHelpers] = await Promise.all([
          window.clubhouse.agent.getWorktreeStatus(activeProject.path, deleteDialogAgent),
          // Direct helpers: Keep releases these; their own helpers stay with them.
          listLiveHelpers(activeProject.path, deleteDialogAgent, false),
          listLiveHelpers(activeProject.path, deleteDialogAgent),
        ]);
        setStatus(s);
        setHelperCount(helpers.length);
        setAllHelperCount(allHelpers.length);
        setCheckedSelection(localSelection);
      }
    } catch (err) {
      // telemetry-exempt: the failure blocks deleting and reaches the user in the dialog.
      // A status that couldn't be fetched blocks deleting, like a git failure (#2245).
      setStatus({
        isValid: false, branch: '', uncommittedFiles: [], unpushedCommits: [], hasRemote: false,
        checkError: `couldn't get its status: ${err instanceof Error ? err.message : String(err)}`,
      });
    }
    setLoading(false);
  }, [deleteDialogAgent, activeProject, isRemote, remoteParts, remoteProjectParts, remoteTargetValid, requestWorktreeStatus, localSelection]);

  useEffect(() => {
    fetchStatus();
  }, [fetchStatus]);

  if (!agent || (!activeProject && !isRemote)) return null;

  const handleExecute = async (mode: DeleteMode, choice: HelperDeleteChoice | null = helperChoice) => {
    if (mode === 'save-patch' && !isRemote && !localPreview.preview) return;
    if (patchActive || isRemote && mode === 'save-patch') return; // Dedicated reviewed command only; never the legacy remote exporter/delete route.
    if (isRemote && !remoteTargetValid) { setError('The original remote deletion target is no longer selected.'); return; }
    if (!isRemote) setExecuting(true);
    setError(null);
    try {
      if (isRemote && remoteParts && remoteProjectParts) {
        if (choice === 'dispose' && typeof window.clubhouse.annexClient?.agentDeleteHelpersPreview === 'function') {
          try {
            const preview = await window.clubhouse.annexClient.agentDeleteHelpersPreview(
              remoteParts.satelliteId,
              remoteProjectParts.agentId,
              remoteParts.agentId,
              'dispose',
            );
            if (preview && !preview.ok) {
              setError(describeHelperBlock(preview));
              setPendingRemoteMode(mode);
              setHelperChoice(null);
              return;
            }
          } catch {
            // Older host without preview route: fall through to delete which checks on the host.
          }
        }
        await receipt.run(() => sendAgentDeleteDurable(
          remoteParts.satelliteId,
          remoteProjectParts.agentId, // original project ID
          remoteParts.agentId,         // original agent ID
          mode,
          choice ?? undefined,
        ), (result: AgentDeleteResult) => {
          if (result.ok) {
            // Remove from local remote agents store and close dialog
            useRemoteProjectStore.getState().removeRemoteAgent(remoteParts.satelliteId, remoteParts.agentId);
            closeDeleteDialog();
          } else if (result.needsHelperChoice) {
            // Its desktop found helpers: ask, then send the same mode with the choice.
            setRemoteHelperCount(result.needsHelperChoice.helpers.length);
            setPendingRemoteMode(mode);
            setHelperChoice(null);
          } else if (result.message !== 'cancelled') {
            setError(result.message);
            // Helpers that blocked it get the choice again, for the same mode.
            if (choice) setPendingRemoteMode(mode);
            setHelperChoice(null);
          }
        });
      } else if (activeProject) {
        const result = mode === 'save-patch'
          ? await executeDelete(deleteDialogAgent, mode, activeProject.path, choice ?? undefined, localPreview.preview!.reference)
          : helperChoice
          ? await executeDelete(deleteDialogAgent, mode, activeProject.path, helperChoice)
          : await executeDelete(deleteDialogAgent, mode, activeProject.path);
        if (mode === 'save-patch') localPreview.refresh();
        if (result.ok) {
          closeDeleteDialog();
        } else if (result.message !== 'cancelled') {
          setError(result.message);
          // Read again what is there now: helpers that blocked the delete, or
          // ones that appeared since it opened, get the choice; none left, none asked.
          setHelperChoice(null);
          await fetchStatus();
        }
      }
    } catch (err) {
      // telemetry-exempt: the delete flow in main records it; the dialog shows why.
      setError(ipcErrorMessage(err) || 'An error occurred');
    }
    if (!isRemote) setExecuting(false);
  };

  const chooseHelpers = (choice: HelperDeleteChoice) => {
    setHelperChoice(choice);
    if (isRemote && pendingRemoteMode) {
      const mode = pendingRemoteMode;
      setPendingRemoteMode(null);
      void handleExecute(mode, choice);
    }
  };

  const isBusy = executing || receipt.blocked;
  // Leaving is blocked only while a request is in flight. A pending or unknown outcome still locks the delete choices, but the user can close and check later.
  const dismissBusy = executing || receipt.busy;
  const shownHelperCount = isRemote ? (remoteHelperCount || helperCount || allHelperCount) : (helperCount || allHelperCount);
  if (!loading && shownHelperCount > 0 && !helperChoice) {
    return (
      <Modal
        open
        onClose={closeDeleteDialog}
        busy={dismissBusy}
        title={`Delete ${agent.name}${computerName ? ` on ${computerName}` : ''}?`}
        width="w-[440px]"
        testId="delete-agent-helpers-step"
        footer={(dismiss) => (
          <Button kind="ghost" onClick={dismiss} disabled={dismissBusy}>
            Cancel
          </Button>
        )}
      >
        <p className="text-sm text-ctp-subtext0 mb-3">
          {agent.name} has {shownHelperCount === 1 ? '1 helper' : `${shownHelperCount} helpers`}. Choose what happens to {shownHelperCount === 1 ? 'it' : 'them'} first.
        </p>
        {((receipt.message && !error && receipt.message !== 'cancelled') || receipt.pending) && <div role="status" className="mb-3 text-xs text-ctp-warning" data-testid="delete-operation-outcome">
          {receipt.message}
          {receipt.pending && <button type="button" className="ml-2 underline" disabled={receipt.busy} onClick={() => { void receipt.check(); }}>Check outcome</button>}
        </div>}
        {error && (
          <div role="alert" className="mb-3 px-3 py-2 rounded bg-ctp-error/10 border border-ctp-error/30 text-ctp-error text-xs">
            {error}
          </div>
        )}
        <div className="space-y-1.5">
          {HELPER_OPTIONS.map((opt) => (
            <button
              key={opt.choice}
              type="button"
              onClick={() => chooseHelpers(opt.choice)}
              disabled={isBusy}
              data-testid={`delete-agent-helpers-${opt.choice}`}
              className="w-full text-left px-3 py-2.5 rounded-lg border border-surface-0 hover:border-surface-2 hover:bg-surface-0 transition-colors cursor-pointer"
            >
              <div className="text-sm font-medium text-ctp-text">{opt.label}</div>
              <div className="text-xs text-ctp-subtext0 mt-0.5">{opt.description}</div>
            </button>
          ))}
        </div>
      </Modal>
    );
  }

  // Non-worktree agents get a simple unregister dialog
  if (!agent.worktreePath) {
    return (
      <Modal
        open
        onClose={closeDeleteDialog}
        busy={dismissBusy}
        title={`Remove ${agent.name}${computerName ? ` on ${computerName}` : ''}?`}
        width="w-[400px]"
        footer={(dismiss) => (
          <>
            <Button kind="ghost" onClick={dismiss} disabled={dismissBusy}>
              Cancel
            </Button>
            <Button kind="danger-solid" onClick={() => handleExecute('unregister')} disabled={isBusy}>
              {executing && <Spinner size="xs" />}
              Remove
            </Button>
          </>
        )}
      >
        <p className="text-sm text-ctp-subtext0">
          This agent has no worktree. It will be removed from the sidebar.
        </p>
        {((receipt.message && !error && receipt.message !== 'cancelled') || receipt.pending) && <div role="status" className="mt-3 text-xs text-ctp-warning" data-testid="delete-operation-outcome">
          {receipt.message}
          {receipt.pending && <button type="button" className="ml-2 underline" disabled={receipt.busy} onClick={() => { void receipt.check(); }}>Check outcome</button>}
        </div>}
        {error && (
          <div role="alert" className="mt-3 px-3 py-2 rounded bg-ctp-error/10 border border-ctp-error/30 text-ctp-error text-xs">
            {error}
          </div>
        )}
      </Modal>
    );
  }

  // The check could not run, so the worktree is not known to be clean.
  // Deleting is blocked, never offered "anyway" (#2245).
  const checkFailed = !!status?.checkError;
  const isDirty = !checkFailed && status?.isValid &&
    (status.uncommittedFiles.length > 0 || status.unpushedCommits.length > 0);
  // With the folder gone only the branch is left; nothing can be saved from
  // it here, so Leave files (which keeps the branch) is the only way out.
  const worktreeMissing = !!status?.worktreeMissing;
  const dirtyOptions = DIRTY_OPTIONS.filter((opt) =>
    worktreeMissing ? opt.mode === 'unregister' : !isRemote || opt.mode !== 'save-patch',
  );

  const handleSimpleDelete = () => handleExecute('force');
  const handleLeaveFiles = () => handleExecute('unregister');
  const dialogTitle = `Delete ${agent.name}${computerName ? ` on ${computerName}` : ''}?`;

  return (
    <Modal
      open
      onClose={closeDeleteDialog}
      busy={dismissBusy}
      title={loading ? undefined : dialogTitle}
      aria-label={loading ? dialogTitle : undefined}
      width="w-[480px]"
      footer={loading ? undefined : !isDirty ? (dismiss) => (
        <>
          <Button kind="ghost" onClick={dismiss} disabled={dismissBusy}>
            Cancel
          </Button>
          <Button kind="ghost" onClick={handleLeaveFiles} disabled={isBusy}>
            Leave files
          </Button>
          {!checkFailed && (
            <Button kind="danger-solid" onClick={handleSimpleDelete} disabled={isBusy}>
              {executing && <Spinner size="xs" />}
              Delete
            </Button>
          )}
        </>
      ) : (dismiss) => (
        <Button kind="ghost" onClick={dismiss} disabled={dismissBusy}>
          Cancel
        </Button>
      )}
    >
      {loading ? (
        <div className="flex items-center justify-center py-8">
          <Spinner />
        </div>
      ) : !isDirty ? (
        /* Clean state — simple confirmation */
        <>
          {/* Git's own output stays in the tooltip. */}
          <p className="text-sm text-ctp-subtext0" title={checkFailed ? status!.checkError : undefined} data-testid="delete-check-note">
            {checkFailed
              ? `Couldn't check ${agent.name}'s ${worktreeMissing ? 'branch' : 'worktree'} for unsaved work, because ${worktreeMissing ? 'its worktree folder is missing and git couldn\'t read the branch' : 'git couldn\'t read it'}. It can't be deleted until the check runs. Leave files keeps everything on disk.`
              : worktreeMissing
              ? 'Its worktree folder is already gone. This will remove its branch. No unpushed commits detected.'
              : status?.isValid
              ? 'This will remove the worktree and branch. No uncommitted changes detected.'
              : 'This agent\'s worktree could not be inspected. It may have already been removed.'}
          </p>

          {((receipt.message && !error && receipt.message !== 'cancelled') || receipt.pending) && <div role="status" className="mt-3 text-xs text-ctp-warning" data-testid="delete-operation-outcome">
            {receipt.message}
            {receipt.pending && <button type="button" className="ml-2 underline" disabled={receipt.busy} onClick={() => { void receipt.check(); }}>Check outcome</button>}
          </div>}
          {error && (
            <div role="alert" className="mt-3 px-3 py-2 rounded bg-ctp-error/10 border border-ctp-error/30 text-ctp-error text-xs">
              {error}
            </div>
          )}
        </>
      ) : (
        /* Dirty state — show changes and options */
        <>
          <p className="text-xs text-ctp-subtext0 mb-3" data-testid="delete-dirty-note">
            {worktreeMissing
              ? `Its worktree folder is missing, but its branch ${status.branch} has commits that deleting it would lose. Leave files keeps the branch.`
              : `This agent has unsaved work. Choose how to handle it${!status.hasRemote ? ' (local only — no remote)' : ''}.`}
          </p>

          {((receipt.message && !error && receipt.message !== 'cancelled') || receipt.pending) && <div role="status" className="mb-3 text-xs text-ctp-warning" data-testid="delete-operation-outcome">
            {receipt.message}
            {receipt.pending && <button type="button" className="ml-2 underline" disabled={receipt.busy} onClick={() => { void receipt.check(); }}>Check outcome</button>}
          </div>}
          {error && (
            <div role="alert" className="mb-3 px-3 py-2 rounded bg-ctp-error/10 border border-ctp-error/30 text-ctp-error text-xs">
              {error}
            </div>
          )}

          <div className="space-y-3">
            {/* Uncommitted files */}
            {status.uncommittedFiles.length > 0 && (
              <div>
                <div className="text-xs font-semibold text-ctp-overlay1 mb-1.5">
                  Uncommitted changes ({status.uncommittedFiles.length})
                </div>
                <div className="max-h-[120px] overflow-y-auto bg-surface-0 rounded border border-surface-0 p-2 space-y-0.5">
                  {status.uncommittedFiles.map((f) => {
                    const badge = STATUS_BADGE[f.status] || { label: f.status, cls: 'bg-surface-1 text-ctp-subtext1' };
                    return (
                      <div key={f.path} className="flex items-center gap-2 text-xs">
                        <span className={`px-1 py-0.5 rounded text-xs font-mono font-bold ${badge.cls}`}>
                          {badge.label}
                        </span>
                        <span className="text-ctp-subtext1 truncate">{f.path}</span>
                      </div>
                    );
                  })}
                </div>
              </div>
            )}

            {/* Unpushed commits */}
            {status.unpushedCommits.length > 0 && (
              <div>
                <div className="text-xs font-semibold text-ctp-overlay1 mb-1.5">
                  Unpushed commits ({status.unpushedCommits.length})
                </div>
                <div className="max-h-[120px] overflow-y-auto bg-surface-0 rounded border border-surface-0 p-2 space-y-0.5">
                  {status.unpushedCommits.map((c) => (
                    <div key={c.hash} className="flex items-center gap-2 text-xs">
                      <span className="text-ctp-peach font-mono flex-shrink-0">{c.shortHash}</span>
                      <span className="text-ctp-subtext1 truncate">{c.subject}</span>
                    </div>
                  ))}
                </div>
              </div>
            )}

            {/* Legacy modes keep their existing path; remote save-patch uses its own reviewed controller below. */}
            <div className="space-y-1.5">
              {dirtyOptions.map((opt) => (
                <button
                  key={opt.mode}
                  type="button"
                  onClick={() => handleExecute(opt.mode)}
                  disabled={isBusy || patchActive || opt.mode === 'save-patch' && !isRemote && !localPreview.preview}
                  className={`w-full text-left px-3 py-2.5 rounded-lg border transition-colors cursor-pointer disabled:opacity-50 flex items-start gap-3 ${
                    opt.destructive
                      ? 'border-ctp-error/20 hover:border-ctp-error/40 hover:bg-ctp-error/5'
                      : 'border-surface-0 hover:border-surface-2 hover:bg-surface-0'
                  }`}
                >
                  <span className="text-base flex-shrink-0 mt-0.5">{opt.icon}</span>
                  <div className="min-w-0">
                    <div className={`text-sm font-medium ${opt.destructive ? 'text-ctp-error' : 'text-ctp-text'}`}>
                      {opt.label}
                    </div>
                    <div className="text-xs text-ctp-subtext0 mt-0.5">{opt.description}</div>
                    {opt.mode === 'save-patch' && !isRemote && <LegacyIgnoredNotice preview={localPreview.preview} error={localPreview.error} />}
                  </div>
                  {executing && (
                    <Spinner size="xs" className="mt-1" />
                  )}
                </button>
              ))}
            </div>
            {isRemote && remoteTargetValid && agent.worktreePath && <RemoteDeletePatchDialog host={remoteParts!.satelliteId} hostName={computerName ?? 'another computer'}
              projectId={remoteProjectParts!.agentId} agentId={remoteParts!.agentId} originalDialogId={deleteDialogAgent!} worktreePath={agent.worktreePath} activeChanged={setPatchActive} blocked={isBusy} />}
          </div>
        </>
      )}
    </Modal>
  );
}
