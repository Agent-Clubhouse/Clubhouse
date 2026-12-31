/**
 * Disposing one helper (#2232, mockup "Disposing"). The checks from #2241 run
 * as the dialog opens:
 * - clean: Dispose is the main action;
 * - work would be lost: the dialog lists it and offers to delete everything;
 * - a check couldn't run: the same offer if the folder can still be moved,
 *   else only Check again.
 * The folder goes to the Trash. If that fails, a permanent delete is offered
 * and confirmed a second time.
 * Main does the rest in the dispose_helper tool's order: check, stop the
 * helper if it runs, check again, dispose. If more is at risk after the stop
 * than the user confirmed, nothing is disposed and the dialog shows the new
 * list to confirm again. "Just sleep" stops it and keeps everything.
 *
 * `requestedBy` is for a dispose the orchestrator asked the user to decide
 * (#2251's HELPER_DISPOSE_REQUEST); Cancel then reads Decline and reports it.
 */

import { useCallback, useEffect, useState } from 'react';
import { STAGED_NOT_RESTORED, type Agent, type HelperDisposeChecks } from '../../../../shared/types';
import { useArmed } from '../../../hooks/useArmed';
import { textRole } from '../../../components/typography';
import { Modal } from '../../../components/Modal';
import { Button } from '../../../components/Button';
import { useAgentStore } from '../../../stores/agentStore';
import { showDeleteNotice } from '../../../stores/delete-notice';
import { checkLines, checksFailed, hasWorkAtRisk, plainFailure } from './helper-model';
import { CheckList } from './CheckList';
import { relativeFolder } from '../details/agentDetailsHelpers';

export interface DisposeHelperTarget {
  id: string;
  name: string;
  projectId: string;
  worktreePath?: string;
  /** The rail's status, to stop it first and offer Just sleep. */
  status?: Agent['status'];
}

interface Props {
  helper: DisposeHelperTarget;
  projectPath: string;
  /** The orchestrator that asked, when the request came from it (#2251). */
  requestedBy?: string;
  onClose: () => void;
  onDisposed?: () => void;
  /** The user declined an orchestrator's request (only with `requestedBy`). */
  onDeclined?: () => void;
}

type Phase = 'checking' | 'ready' | 'disposing' | 'sleeping';

export function DisposeHelperDialog({ helper, projectPath, requestedBy, onClose, onDisposed, onDeclined }: Props) {
  const killAgent = useAgentStore((s) => s.killAgent);
  const removeAgent = useAgentStore((s) => s.removeAgent);
  const liveStatus = useAgentStore((s) => s.agents[helper.id]?.status) ?? helper.status;
  const [checks, setChecks] = useState<HelperDisposeChecks | null>(null);
  const [phase, setPhase] = useState<Phase>('checking');
  const [error, setError] = useState<string | null>(null);
  const [trashFailed, setTrashFailed] = useState<string | null>(null);
  const [confirmingErase, setConfirmingErase] = useState(false);
  const eraseArmed = useArmed(confirmingErase);

  const runChecks = useCallback(async () => {
    setPhase('checking');
    setError(null);
    try {
      setChecks(await window.clubhouse.agent.getDisposeChecks(projectPath, helper.id));
    } catch (err) {
      // telemetry-exempt: shown as a failed check, which blocks disposal.
      setChecks({ dirty: 0, unpushed: 0, unmerged: null, error: err instanceof Error ? err.message : String(err) });
    }
    setPhase('ready');
  }, [projectPath, helper.id]);

  useEffect(() => { void runChecks(); }, [runChecks]);

  const running = liveStatus === 'running';
  const busy = phase === 'disposing' || phase === 'sleeping';
  const failed = !!checks && checksFailed(checks);
  const atRisk = !!checks && !failed && hasWorkAtRisk(checks);
  // Not checked, but the folder is there to move whole.
  const unlisted = failed && !!checks?.canDeleteAll;
  const blocked = failed && !unlisted;
  const folder = relativeFolder(helper.worktreePath, projectPath) ?? helper.worktreePath;

  const close = () => {
    if (busy) return;
    if (requestedBy) onDeclined?.();
    onClose();
  };

  const dispose = async (erase = false) => {
    if (!checks) return;
    setPhase('disposing');
    setError(null);
    try {
      // Main checks again, stops the helper if it runs, and checks once more
      // before it deletes anything. `checks` is what the user confirmed.
      const force = atRisk || unlisted || undefined;
      const result = erase
        ? await window.clubhouse.agent.disposeHelper(projectPath, helper.id, force, checks, true)
        : await window.clubhouse.agent.disposeHelper(projectPath, helper.id, force, checks);
      if (result.ok) {
        showDeleteNotice(helper.name, { ok: true, notice: result.notice });
        removeAgent(helper.id);
        onDisposed?.();
        onClose();
        return;
      }
      if (result.checks) setChecks(result.checks);
      setConfirmingErase(false);
      setTrashFailed(result.trashFailed ? result.message : null);
      if (result.trashFailed) {
        setPhase('ready');
        return;
      }
      // Erasing can stop part way, so nothing is promised about the files then.
      const stopped = erase ? '' : result.stopped ? ` ${helper.name} is stopped and nothing was deleted.` : ' Nothing was deleted.';
      // A failed check's git output is in the check line's tooltip, not the sentence.
      const message = result.checks?.error
        ? `${helper.name} wasn’t deleted because it couldn’t be checked`
        : plainFailure(result.message, `${helper.name} wasn’t deleted`).text.replace(/\.$/, '');
      setError(result.changed
        ? `${message}. Review what would be lost and confirm again.${result.stopped ? ` ${helper.name} is stopped.` : ''}`
        : `${message}.${stopped}`);
    } catch (err) {
      // telemetry-exempt: shown in the dialog.
      setError(erase
        ? `Couldn’t finish deleting ${helper.name}. Some files may already be gone.`
        : plainFailure(err instanceof Error ? err.message : String(err), `Couldn’t delete ${helper.name}. Nothing was deleted.`).text);
    }
    setPhase('ready');
  };

  const justSleep = async () => {
    setPhase('sleeping');
    try {
      await killAgent(helper.id, projectPath);
      if (requestedBy) onDeclined?.();
      onClose();
    } catch (err) {
      // telemetry-exempt: shown in the dialog.
      setError(err instanceof Error ? err.message : String(err));
      setPhase('ready');
    }
  };

  const errorLine = error && <p className={textRole.error} role="alert" data-testid="dispose-error">{error}</p>;
  const intro = requestedBy
    ? atRisk
      ? `${requestedBy} asked to delete ${helper.name}, but it has work that would be lost.`
      : `${requestedBy} asked to delete ${helper.name}.`
    : blocked ? null
    : `This stops ${helper.name} and moves its folder to the Trash. Its local branch is deleted only if no work would be lost. Anything already pushed stays on the remote.`;

  if (trashFailed) {
    return (
      <Modal
        open
        onClose={close}
        busy={busy}
        title={`Delete ${helper.name}?`}
        width="w-[520px]"
        testId="dispose-helper-trash-failed"
        footer={(
          <>
            <Button kind="quiet" onClick={close} disabled={busy}>{requestedBy ? 'Decline' : 'Cancel'}</Button>
            <Button kind="danger-solid" onClick={() => confirmingErase ? void dispose(true) : setConfirmingErase(true)} disabled={busy || confirmingErase && !eraseArmed}>
              {confirmingErase ? 'Delete permanently' : 'Delete permanently\u2026'}
            </Button>
          </>
        )}
      >
        <p className={`${textRole.body} text-ctp-subtext1 [overflow-wrap:anywhere]`} role="alert">
          {confirmingErase
            ? `Permanently delete ${folder}? Everything in it is erased, including unsaved work. This can't be undone.`
            : trashFailed}
        </p>
        {errorLine}
      </Modal>
    );
  }

  const footer = (
    <>
      <Button kind="quiet" onClick={close} disabled={busy} data-testid="dispose-cancel">{requestedBy ? 'Decline' : 'Cancel'}</Button>
      {running && !failed && (
        <Button kind="ghost" onClick={() => void justSleep()} disabled={busy || phase === 'checking'} data-testid="dispose-sleep">
          {phase === 'sleeping' ? 'Stopping…' : 'Just sleep'}
        </Button>
      )}
      {failed && (
        <Button kind="ghost" onClick={() => void runChecks()} disabled={phase === 'checking'} data-testid="dispose-recheck">Check again</Button>
      )}
      {(!failed || unlisted) && (
        <Button kind="danger-solid" onClick={() => void dispose()} disabled={busy || phase === 'checking' || !checks} data-testid="dispose-confirm">
          {phase === 'disposing' ? 'Deleting…' : atRisk || unlisted ? 'Delete everything, including unsaved work' : 'Delete'}
        </Button>
      )}
    </>
  );

  return (
    <Modal open onClose={close} title={`Delete ${helper.name}?`} width="w-[520px]" testId="dispose-helper-dialog" footer={footer}>
      <div className={`flex flex-col gap-2 ${textRole.body} text-ctp-subtext1 leading-normal`}>
        {intro && <p>{intro}</p>}
        {phase === 'checking' || !checks ? (
          <p className={textRole.help} data-testid="dispose-checking">Checking for uncommitted and unpushed work…</p>
        ) : (
          <CheckList lines={checkLines(checks)} testId="dispose-checks" />
        )}
        {failed && (
          <p className={textRole.help} data-testid="dispose-blocked-note">
            {unlisted
              ? `Some files could not be listed. Everything in this folder will be deleted. It is moved to the Trash, where you can restore it. ${STAGED_NOT_RESTORED}`
              : 'Clubhouse can’t delete this helper until the check runs.'}
          </p>
        )}
        {atRisk && (
          <p className={textRole.help} data-testid="dispose-risk-note">
            This moves {helper.name}’s folder to the Trash, where you can restore files. {STAGED_NOT_RESTORED} Commits on its branch stay in your project.
          </p>
        )}
        {!blocked && (
          <p className={textRole.help}>
            {folder ? <>Moves <span className="font-mono break-all">{folder}</span> to the Trash. </> : null}
            {helper.name} stays in the Helpers card as deleted until you remove it.
          </p>
        )}
        {errorLine}
      </div>
    </Modal>
  );
}
