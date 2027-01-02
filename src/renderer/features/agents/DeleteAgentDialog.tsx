import { useOperationReceipt } from '../../utils/use-operation-receipt';
import { useRemoteComputerName } from './useRemoteComputerName';
import { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import { useAgentStore, DeleteMode } from '../../stores/agentStore';
import { useProjectStore } from '../../stores/projectStore';
import { useRemoteProjectStore, isRemoteAgentId, parseNamespacedId, isRemoteProjectId } from '../../stores/remoteProjectStore';
import { useAnnexClientStore } from '../../stores/annexClientStore';
import { showDeleteNotice } from '../../stores/delete-notice';
import { nestedWorkText, worktreeHasWork } from '../../../shared/helper-work-summary';
import { LOOSE_COMMIT_KEPT, STAGED_NOT_RESTORED } from '../../../shared/types';
import { useArmed } from '../../hooks/useArmed';
import type { AgentDeleteResult, GitOperation, HelperDeleteChoice, HelperInProject, WorktreeStatus } from '../../../shared/types';
import { ipcErrorMessage } from '../../utils/ipc-error';
import { glyphText, textRole } from '../../components/typography';
import { Button } from '../../components/Button';
import { Modal } from '../../components/Modal';
import { Spinner } from '../../components/Spinner';
import { describeHelperBlock, listLiveHelpers } from '../../stores/agent/agentLifecycleSlice';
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
  /** Turned off, for the reason its description gives. */
  unavailable?: true;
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

/** What saving does while an operation is unfinished. */
function unfinishedNote(operation: GitOperation, filesListed: boolean): string {
  const savers = operation === 'rebase' ? 'Cleanup branch commits' : 'Commit & push and Cleanup branch commit';
  const heldElsewhere = !['merge', 'cherry-pick', 'revert'].includes(operation);
  return [
    `This worktree has an unfinished ${operation}.`,
    heldElsewhere && 'Git may hold changes for it that are not listed here, and saving below does not include them.',
    operation === 'merge' && 'Changes Git set aside when it started, if any, are not listed here.',
    operation !== 'bisect' && filesListed && `${savers} the listed files as they are now, including any conflict markers.`,
    'To keep it as it is, choose Leave files, then finish or abort it.',
  ].filter(Boolean).join(' ');
}

/** Why there may be no branch to commit to. A bisect that was only just started still has one checked out. */
const WITHOUT_BRANCH: Partial<Record<GitOperation, string>> = {
  rebase: 'no branch is checked out',
  bisect: 'Git may have a commit checked out instead of a branch',
};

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

/** For a computer that moves folders to the Trash: replaces "Force delete". */
const DELETE_EVERYTHING: OptionCard = {
  mode: 'trash',
  label: 'Delete all (unsaved work lost)',
  description: `Moves the whole folder to the Trash, where you can restore files. ${STAGED_NOT_RESTORED} Commits on branches stay in your project. ${LOOSE_COMMIT_KEPT}`,
  icon: '\u2717',
  destructive: true,
};

const ACTIVE_STATUSES = ['running', 'waking', 'spawning'];

function SelectedDeleteAgentDialog({ retainedAgent }: { retainedAgent: import('../../../shared/types').Agent | undefined }) {
  const deleteDialogAgent = useAgentStore((s) => s.deleteDialogAgent);
  const closeDeleteDialog = useAgentStore((s) => s.closeDeleteDialog);
  const executeDelete = useAgentStore((s) => s.executeDelete);
  const killAgent = useAgentStore((s) => s.killAgent);
  const isRemote = deleteDialogAgent ? isRemoteAgentId(deleteDialogAgent) : false;
  const localAgent = useAgentStore((s) => (deleteDialogAgent && !isRemote ? s.agents[deleteDialogAgent] : undefined));
  const remoteAgent = useRemoteProjectStore((s) => (deleteDialogAgent && isRemote ? s.remoteAgents[deleteDialogAgent] : undefined));
  const runningQuickChildIdsKey = useAgentStore((s) => {
    if (!deleteDialogAgent || isRemote) return '';
    const ids: string[] = [];
    for (const a of Object.values(s.agents)) {
      if (a.kind === 'quick' && a.parentAgentId === deleteDialogAgent && ACTIVE_STATUSES.includes(a.status)) {
        ids.push(a.id);
      }
    }
    return ids.join('\n');
  });
  const computerName = useRemoteComputerName(deleteDialogAgent);
  const activeProjectId = useProjectStore((s) => s.activeProjectId);
  const sendAgentDeleteDurable = useAnnexClientStore((s) => s.sendAgentDeleteDurable);
  const requestWorktreeStatus = useAnnexClientStore((s) => s.requestWorktreeStatus);

  const remoteParts = useMemo(() => deleteDialogAgent && isRemote ? parseNamespacedId(deleteDialogAgent) : null, [deleteDialogAgent, isRemote]);
  const agent = deleteDialogAgent
    ? (isRemote ? remoteAgent : localAgent) ?? retainedAgent
    : null;
  // The agent's own project: the new chrome's tree opens this dialog for agents
  // outside the active project. The active project is the fallback.
  const ownProjectId = agent?.projectId ?? activeProjectId;
  const activeProject = useProjectStore((s) =>
    s.projects.find((p) => p.id === ownProjectId) ?? s.projects.find((p) => p.id === s.activeProjectId));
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
  // The Trash would not take the folder: offer a permanent delete, confirmed a second time.
  const [trashFailed, setTrashFailed] = useState<string | null>(null);
  const [confirmingErase, setConfirmingErase] = useState(false);
  const eraseArmed = useArmed(confirmingErase);
  const localSelection = useMemo(() => ({ path: activeProject?.path, agent: deleteDialogAgent }), [activeProject?.path, deleteDialogAgent]);
  const [checkedSelection, setCheckedSelection] = useState<typeof localSelection>();
  // Ordinary status may refresh Git's index. Capture the preservation witness
  // after that read finishes, never concurrently against an older selection.
  const localPreview = useLegacyPatchPreview(!isRemote ? activeProject?.path : undefined, !isRemote ? deleteDialogAgent ?? undefined : undefined, !!agent?.worktreePath && !loading && checkedSelection === localSelection && !!status?.isValid && !status.checkError && !status.plainFolder);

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

  // Stopped before anything is listed, so nothing is being written while the person reads it.
  const runningQuickChildIds = runningQuickChildIdsKey ? runningQuickChildIdsKey.split('\n') : [];
  const runningIds = isRemote ? [] : [
    ...(ACTIVE_STATUSES.includes(agent.status) ? [agent.id] : []),
    ...runningQuickChildIds,
  ];
  const stopAndContinue = async () => {
    setExecuting(true);
    setError(null);
    try {
      for (const id of runningIds) await killAgent(id, activeProject!.path, { waitForExit: true });
      setLoading(true);
      await fetchStatus();
    } catch (err) {
      // telemetry-exempt: the stop records its own failure; the dialog shows why.
      setError(ipcErrorMessage(err) || `${agent.name} couldn't be stopped.`);
    }
    setExecuting(false);
  };

  const handleExecute = async (mode: DeleteMode, choice: HelperDeleteChoice | null = helperChoice) => {
    if (mode === 'save-patch' && !isRemote && !localPreview.preview) return;
    if (isRemote && mode === 'save-patch') return; // The file is saved on this computer, so only a local agent offers it.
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
            // telemetry-exempt: an older host without the preview route is expected; the delete below is checked on the host.
          }
        }
        await receipt.run(() => sendAgentDeleteDurable(
          remoteParts.satelliteId,
          remoteProjectParts.agentId, // original project ID
          remoteParts.agentId,         // original agent ID
          mode,
          choice ?? undefined,
        ), (result: AgentDeleteResult) => {
          showDeleteNotice(agent.name, result);
          if (result.ok) {
            // Remove from local remote agents store and close dialog
            useRemoteProjectStore.getState().removeRemoteAgent(remoteParts.satelliteId, remoteParts.agentId);
            closeDeleteDialog();
          } else if (result.needsHelperChoice) {
            // Its desktop found helpers: ask, then send the same mode with the choice.
            setRemoteHelperCount(result.needsHelperChoice.helpers.length);
            setPendingRemoteMode(mode);
            setHelperChoice(null);
          } else if (result.trashFailed) {
            setTrashFailed(result.message);
            setConfirmingErase(false);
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
        } else if (result.trashFailed) {
          setTrashFailed(result.message);
          setConfirmingErase(false);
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
  const dialogTitle = `Delete ${agent.name}${computerName ? ` on ${computerName}` : ''}?`;
  /** What the last request did, with why it failed. */
  const outcome = (margin: 'mt-3' | 'mb-3') => (
    <>
      {((receipt.message && !error && receipt.message !== 'cancelled') || receipt.pending) && <div role="status" className={`${margin} ${textRole.compact} text-ctp-warning`} data-testid="delete-operation-outcome">
        {receipt.message}
        {receipt.pending && <button type="button" className="ml-2 underline" disabled={receipt.busy} onClick={() => { void receipt.check(); }}>Check outcome</button>}
      </div>}
      {error && (
        <div role="alert" className={`${margin} px-3 py-2 rounded border border-ctp-error/30 ${textRole.error}`}>
          {error}
        </div>
      )}
    </>
  );
  const cancelButton = (dismiss: () => void) => (
    <Button kind="ghost" onClick={dismiss} disabled={dismissBusy}>
      Cancel
    </Button>
  );
  if (trashFailed) {
    return (
      <Modal
        open
        onClose={closeDeleteDialog}
        busy={dismissBusy}
        title={dialogTitle}
        width="w-[440px]"
        testId="delete-agent-trash-failed"
        footer={(dismiss) => (
          <>
            {cancelButton(dismiss)}
            <Button kind="danger-solid" onClick={() => confirmingErase ? handleExecute('erase') : setConfirmingErase(true)} disabled={isBusy || confirmingErase && !eraseArmed}>
              {executing && <Spinner size="xs" />}
              {confirmingErase ? 'Delete permanently' : 'Delete permanently\u2026'}
            </Button>
          </>
        )}
      >
        <p className={`${textRole.body} text-ctp-subtext0 [overflow-wrap:anywhere]`} data-testid="delete-check-note">
          {confirmingErase
            ? `Permanently delete ${agent.worktreePath}? Everything in it is erased, including unsaved work. This can't be undone.`
            : trashFailed}
        </p>
        {outcome('mt-3')}
      </Modal>
    );
  }

  const shownHelperCount = isRemote ? (remoteHelperCount || helperCount || allHelperCount) : (helperCount || allHelperCount);
  if (!loading && shownHelperCount > 0 && !helperChoice) {
    return (
      <Modal
        open
        onClose={closeDeleteDialog}
        busy={dismissBusy}
        title={dialogTitle}
        width="w-[440px]"
        testId="delete-agent-helpers-step"
        footer={cancelButton}
      >
        <p className={`${textRole.body} text-ctp-subtext0 mb-3`}>
          {agent.name} has {shownHelperCount === 1 ? '1 helper' : `${shownHelperCount} helpers`}. Choose what happens to {shownHelperCount === 1 ? 'it' : 'them'} first.
        </p>
        {outcome('mb-3')}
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
              <div className={`${textRole.label} ${textRole.emphasis}`}>{opt.label}</div>
              <div className={`${textRole.caption} mt-0.5`}>
                {opt.description}{opt.choice === 'dispose' && (isRemote && !status?.trashOnDelete
                  ? ' Files that Git ignores in a clean helper\u2019s folder are erased.'
                  : ' Their folders move to the Trash.')}
              </div>
            </button>
          ))}
        </div>
      </Modal>
    );
  }

  if (agent.worktreePath && runningIds.length > 0) {
    return (
      <Modal
        open
        onClose={closeDeleteDialog}
        busy={dismissBusy}
        title={dialogTitle}
        width="w-[440px]"
        testId="delete-agent-stop-step"
        footer={(dismiss) => (
          <>
            {cancelButton(dismiss)}
            <Button kind="ghost" onClick={() => handleExecute('unregister')} disabled={isBusy || loading}>
              Leave files
            </Button>
            <Button kind="primary" onClick={() => void stopAndContinue()} disabled={isBusy}>
              {executing && <Spinner size="xs" />}
              Stop and continue
            </Button>
          </>
        )}
      >
        <p className={`${textRole.body} text-ctp-subtext0`}>
          {runningIds[0] === agent.id
            ? `${agent.name} is still running. Stop it first to see what is unsaved.`
            : runningIds.length === 1
              ? `A quick agent of ${agent.name} is still running. Stop it first to see what is unsaved.`
              : `${runningIds.length} quick agents of ${agent.name} are still running. Stop them first to see what is unsaved.`}
        </p>
        {outcome('mt-3')}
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
            {cancelButton(dismiss)}
            <Button kind="danger-solid" onClick={() => handleExecute('unregister')} disabled={isBusy}>
              {executing && <Spinner size="xs" />}
              Remove
            </Button>
          </>
        )}
      >
        <p className={`${textRole.body} text-ctp-subtext0`}>
          This agent has no worktree. It will be removed from the sidebar.
        </p>
        {outcome('mt-3')}
      </Modal>
    );
  }

  const checkFailed = !!status?.checkError;
  // With the folder gone only the branch is left; nothing can be saved from
  // it here, so Leave files (which keeps the branch) is the only way out.
  const worktreeMissing = !!status?.worktreeMissing;
  // An older paired computer erases with Git and refuses what it can't check (#2245).
  const trashes = !isRemote || !!status?.trashOnDelete;
  const folderIsLink = trashes && !!status?.folderIsLink;
  // Some of the folder couldn't be listed. It can still be deleted, after saying so.
  const unlisted = trashes && !status?.blocked && !worktreeMissing && !folderIsLink && (status?.plainFolder ? !!status.unlisted : checkFailed);
  // A plain folder's files are its unsaved work, listed beside the reason agents may not delete it.
  const listed = !checkFailed || (trashes && !status?.blocked && !!status?.plainFolder);
  const isDirty = !unlisted && !folderIsLink && listed && !!status?.isValid &&
    worktreeHasWork(status);
  const deleteMode: DeleteMode = trashes ? 'trash' : 'force';
  const hiddenFiles = status?.uncommittedFiles.filter((f) => f.hiddenByGit) ?? [];
  const hiddenFlags = [...new Set(hiddenFiles.map((f) => f.hiddenByGit!))];
  const dirtyOptions = DIRTY_OPTIONS.filter((opt) => {
    if (worktreeMissing) return opt.mode === 'unregister';
    // Saving needs Git.
    if (status?.plainFolder) return opt.mode === 'force' || opt.mode === 'unregister';
    return !isRemote || opt.mode !== 'save-patch';
  }).map((opt): OptionCard => {
    if (opt.mode === 'force' && trashes) return DELETE_EVERYTHING;
    const why = opt.mode === 'commit-push' && status?.unfinished && WITHOUT_BRANCH[status.unfinished];
    if (why) return { ...opt, unavailable: true, description: `Not possible during a ${status.unfinished}, because ${why}. Cleanup branch can save instead.` };
    return opt;
  });

  const note = () => {
    if (folderIsLink) return `${agent.name}'s folder has been replaced by a link. Deleting removes only the link. What it points to is not touched, and the branch is kept.`;
    if (unlisted) return `Some files could not be listed. Everything in this folder will be deleted. It is moved to the Trash, where you can restore it. ${STAGED_NOT_RESTORED}`;
    if (status?.plainFolder && trashes && !status.blocked) return 'The agent folder will be moved to the Trash.';
    if (status?.plainFolder) return status.checkError ?? 'This will remove the agent folder. Any verified Clubhouse deliveries will move to Trash.';
    if (checkFailed && worktreeMissing) return 'Its worktree folder is missing. Check the branch and worktree registration in Git before deleting. Choose Leave files to keep them.';
    if (checkFailed) return `Couldn't check ${agent.name}'s worktree for unsaved work, because git couldn't read it. It can't be deleted until the check runs. Leave files keeps everything on disk.`;
    if (worktreeMissing) return 'Its worktree folder is already gone. Clubhouse removes the branch only if it can verify that it created the branch and no work would be lost.';
    if (status?.isValid) {
      return trashes
        ? 'Its folder, including files Git ignores, will be moved to the Trash. No unsaved changes were found. Its branch is removed only if no work would be lost.'
        : 'This will remove the worktree and branch. No uncommitted changes detected.';
    }
    return 'This agent\'s worktree could not be inspected. It may have already been removed.';
  };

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
          {cancelButton(dismiss)}
          <Button kind="ghost" onClick={() => handleExecute('unregister')} disabled={isBusy}>
            Leave files
          </Button>
          {(!checkFailed || unlisted || folderIsLink) && (
            <Button kind="danger-solid" onClick={() => handleExecute(deleteMode)} disabled={isBusy}>
              {executing && <Spinner size="xs" />}
              {unlisted ? DELETE_EVERYTHING.label : 'Delete'}
            </Button>
          )}
        </>
      ) : cancelButton}
    >
      {loading ? (
        <div className="flex items-center justify-center py-8">
          <Spinner />
        </div>
      ) : !isDirty ? (
        /* Clean state — simple confirmation */
        <>
          {/* Git's own output stays in the tooltip. */}
          <p className={`${textRole.body} text-ctp-subtext0`} title={checkFailed ? status!.checkError : undefined} data-testid="delete-check-note">
            {note()}
          </p>

          {outcome('mt-3')}
        </>
      ) : (
        /* Dirty state — show changes and options */
        <>
          <p className={`${textRole.caption} mb-3`} data-testid="delete-dirty-note">
            {worktreeMissing
              ? `Its worktree folder is missing, but its branch ${status.branch} has commits that deleting it would lose. Leave files keeps the branch.`
              : status.plainFolder
              ? 'This folder is not a Git worktree, and it has files in it.'
              : `This agent has unsaved work. Choose how to handle it${!status.hasRemote ? ' (local only — no remote)' : ''}.`}
          </p>

          {outcome('mb-3')}

          <div className="space-y-3">
            {status.unfinished && (
              <p className={`px-2.5 py-2 rounded border border-ctp-warning/30 ${textRole.caption}`} data-testid="delete-unfinished-note">
                {unfinishedNote(status.unfinished, status.uncommittedFiles.length > 0)}
              </p>
            )}

            {status.nested?.map((entry) => (
              <p key={entry.path} className={`px-2.5 py-2 rounded border border-ctp-warning/30 [overflow-wrap:anywhere] ${textRole.caption}`} data-testid="delete-nested-note">
                {nestedWorkText(entry)}. Saving below does not include that. When you delete, its files go to the Trash with this folder, and its commits are kept on a branch.
              </p>
            ))}

            {/* Uncommitted files */}
            {status.uncommittedFiles.length > 0 && (
              <div>
                <div className={`${textRole.subheading} text-ctp-overlay1 mb-1.5`}>
                  {status.plainFolder ? 'Files' : 'Uncommitted changes'} ({status.uncommittedFiles.length})
                </div>
                <div className="max-h-[120px] overflow-y-auto bg-surface-0 rounded border border-surface-0 p-2 space-y-0.5">
                  {status.uncommittedFiles.map((f, index) => {
                    const badge = STATUS_BADGE[f.status] || { label: f.status, cls: 'bg-surface-1 text-ctp-subtext1' };
                    return (
                      <div key={status.plainFolder ? index : f.path} className={`flex items-center gap-2 ${textRole.compact}`}>
                        <span className={`px-1 py-0.5 rounded ${textRole.subheading} font-mono flex-shrink-0 ${badge.cls}`}>
                          {badge.label}
                        </span>
                        <span className="text-ctp-subtext1 truncate" title={f.path}>{f.path}</span>
                        {f.hiddenByGit && (
                          <span
                            className={`ml-auto px-1.5 py-0.5 rounded ${textRole.meta} font-mono bg-ctp-warning/15 text-ctp-warning flex-shrink-0`}
                            title={`Git is set to hide changes to this file (${f.hiddenByGit})`}
                          >
                            {f.hiddenByGit}
                          </span>
                        )}
                      </div>
                    );
                  })}
                </div>
                {hiddenFiles.length > 0 && (
                  <div
                    className={`mt-2 px-2.5 py-2 rounded border border-ctp-warning/30 ${textRole.caption}`}
                    data-testid="delete-hidden-git-note"
                  >
                    Git is set to hide changes to {hiddenFiles.length === 1 ? '1 file' : `${hiddenFiles.length} files`} ({hiddenFlags.join(' / ')}), so <code className="font-mono">git status</code> and saving before delete will skip {hiddenFiles.length === 1 ? 'it' : 'them'}. Clear the {hiddenFlags.length > 1 ? 'flags' : 'flag'} with <code className="font-mono">git update-index</code> first to save {hiddenFiles.length === 1 ? 'it' : 'them'}, or choose Leave files.
                  </div>
                )}
              </div>
            )}

            {/* Unpushed commits */}
            {status.unpushedCommits.length > 0 && (
              <div>
                <div className={`${textRole.subheading} text-ctp-overlay1 mb-1.5`}>
                  Unpushed commits ({status.unpushedCommits.length})
                </div>
                <div className="max-h-[120px] overflow-y-auto bg-surface-0 rounded border border-surface-0 p-2 space-y-0.5">
                  {status.unpushedCommits.map((c) => (
                    <div key={c.hash} className={`flex items-center gap-2 ${textRole.compact}`}>
                      <span className="text-ctp-peach font-mono flex-shrink-0">{c.shortHash}</span>
                      <span className="text-ctp-subtext1 truncate">{c.subject}</span>
                    </div>
                  ))}
                </div>
              </div>
            )}

            <div className="space-y-1.5">
              {dirtyOptions.map((opt) => (
                <button
                  key={opt.mode}
                  type="button"
                  onClick={() => { if (!opt.unavailable) handleExecute(opt.mode); }}
                  // Not `disabled`, which would dim the reason and take it out of reach of the keyboard.
                  aria-disabled={opt.unavailable}
                  disabled={isBusy || opt.mode === 'save-patch' && !isRemote && !localPreview.preview}
                  className={`w-full text-left px-3 py-2.5 rounded-lg border flex items-start gap-3 ${
                    opt.unavailable ? 'border-surface-0 cursor-default'
                      : `transition-colors cursor-pointer disabled:opacity-50 ${opt.destructive
                        ? 'border-ctp-error/20 hover:border-ctp-error/40 hover:bg-ctp-error/5'
                        : 'border-surface-0 hover:border-surface-2 hover:bg-surface-0'}`
                  }`}
                >
                  <span className={`${glyphText.emoji.md} flex-shrink-0 mt-0.5 ${opt.unavailable ? 'opacity-50' : ''}`}>{opt.icon}</span>
                  <div className="min-w-0">
                    <div className={`${textRole.body} ${textRole.emphasis} ${opt.destructive ? 'text-ctp-error' : 'text-ctp-text'} ${opt.unavailable ? 'opacity-50' : ''}`}>
                      {opt.label}
                    </div>
                    <div className={`${textRole.caption} mt-0.5`}>{opt.description}</div>
                    {opt.mode === 'save-patch' && !isRemote && <LegacyIgnoredNotice preview={localPreview.preview} error={localPreview.error} />}
                  </div>
                  {executing && (
                    <Spinner size="xs" className="mt-1" />
                  )}
                </button>
              ))}
            </div>
          </div>
        </>
      )}
    </Modal>
  );
}
