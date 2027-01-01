import { assertRemoteManagementAuthority, RemoteManagementAuthorityError } from './remote-management-authority';
/**
 * Deleting a durable agent with its helpers (#3182). The delete dialog and the
 * delete_agent MCP tool both come here, so an orchestrator's helpers are
 * settled the same way whichever started it:
 *
 * 1. With live helpers (in any project, helpers of helpers too) the caller
 *    must say what happens to them. Without a choice nothing changes and the
 *    result lists them.
 * 2. A caller with no dialog (`checkWorktree`) has the agent's own worktree
 *    checked before anything changes: unsaved work refuses a delete that
 *    removes it unless `forceWorktree`, and a check that couldn't run always
 *    refuses one.
 * 3. Helpers are disposed (stopped first, each in its own project, with the
 *    dispose checks; work at risk stops it unless `forceHelpers`) or kept.
 *    Its orchestration gate is closed meanwhile, so it can't start another;
 *    one whose start was already under way is settled too. If any helper is
 *    left, the agent is not deleted and the gate opens again.
 * 4. A running quick agent blocks reviewed worktree removal. Removal without
 *    a review can stop quick agents in the worktree. Keeping files leaves them running.
 * 5. The agent is stopped. With `checkWorktree`, its worktree is checked
 *    again now nothing runs in it: work written since the first check
 *    refuses the delete (unless `forceWorktree`), with the helpers settled
 *    and the agent stopped but nothing lost.
 * 6. It is deleted in the chosen mode.
 *
 * It runs under the agent's lock, so a dispose_helper or orchestration change
 * for the same agent can't run in the middle. Nothing here asks the user.
 * Each call is one `clubhouse.agent.delete` flow: a refusal is `skipped`.
 */

import { currentDirectory, directoryLocation, type DirectoryLocation } from './agent-directory-location';
import * as path from 'path';
import {
  assertDeleteReview, assertDeleteReviewCurrent, hasDeleteReview,
  noteDeleteReviewEffect, noteDeleteReviewProgress, reviewedDeleteMessage,
} from './delete-review-guard';
import { duringDelete } from './delete-in-progress';
import * as agentConfig from './agent-config';
import { folderRemoval, type FolderRemoval } from './agent-folder-removal';
import { FolderInspectionRefusal, hasUnverifiedHelperTarget, INTERRUPTED_HELPER_TARGET } from './agent-errors';
import { agentRegistry, type AgentRegistration } from './agent-registry';
import { isAgentRunning, killAgent } from './agent-system';
import { getBaseDirPath } from './base-dir';
import { listHelpersEverywhere } from './helper-index';
import { settleHelpers, withAgentLock } from './orchestration-policy';
import * as dispatcher from './dispatcher/dispatcher-service';
import { appLog } from './log-service';
import { logFailure } from './log-failure';
import { postNotice } from './one-time-notices';
import { isCrossProjectEnabled, isOrchestrationEnabled, orchestrationControl, setOrchestrationEnabled } from './clubhouse-mcp/orchestration-gate';
import { tel, withErrorType } from '../telemetry/facade';
import { errorText } from '../../shared/error-text';
import { worktreeHasWork } from '../../shared/helper-work-summary';
import { ATTR } from '../../shared/telemetry/attributes';
import type { AgentDeleteMode, AgentDeleteResult, DeleteResult, HelperCascadeResult, HelperDeleteChoice, WorktreeStatus } from '../../shared/types';
import { SavePatchError, savePatchRefusal } from './save-patch-before-delete';
import { pathKey, samePath } from '../util/same-path';

export type { AgentDeleteMode, AgentDeleteResult };

export const AGENT_DELETE_MODES: readonly AgentDeleteMode[] = ['commit-push', 'cleanup-branch', 'save-patch', 'force', 'unregister', 'trash', 'erase'];

export function isAgentDeleteMode(value: unknown): value is AgentDeleteMode {
  return (AGENT_DELETE_MODES as readonly unknown[]).includes(value);
}

export interface AgentDeleteRequest {
  mode: AgentDeleteMode;
  /** Where save-patch writes the patch. Required for that mode. */
  savePath?: string;
  /** What happens to the agent's helpers. Required when it has any. */
  helpers?: HelperDeleteChoice;
  /** Dispose helpers whose work is at risk anyway. Never overrides a check that couldn't run. */
  forceHelpers?: boolean;
  /** Check the agent's own worktree before anything changes (callers with no dialog). */
  checkWorktree?: boolean;
  /** With `checkWorktree`: delete a worktree with unsaved work anyway. A failed check still refuses. */
  forceWorktree?: boolean;
}

/** Whether `child` is `root` or a folder inside it. */
function isWithin(root: string, child: string): boolean {
  const rel = path.relative(pathKey(root), pathKey(child));
  return rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

type RunningQuickAgent = { id: string; registration: AgentRegistration; cwd: string; nonce?: string; uncertain: boolean };

/**
 * Running quick agents working in the agent's worktree: the quick agents
 * started from it (they run in its worktree), and any other quick run
 * pointed inside it. Main knows no parent link for a quick agent, only where
 * it runs.
 */
function runningQuickAgentsIn(worktreePath: string | undefined): RunningQuickAgent[] {
  if (!worktreePath) return [];
  const out: RunningQuickAgent[] = [];
  let physicalWorktree: DirectoryLocation | null | undefined;
  for (const [id, registration] of agentRegistry.getAllRegistrations()) {
    const { cwd } = registration;
    if (!id.startsWith('quick_') || !cwd || !isAgentRunning(id)) continue;
    const quick = { id, registration, cwd, nonce: registration.nonce };
    if (isWithin(worktreePath, cwd)) {
      out.push({ ...quick, uncertain: false });
      continue;
    }
    if (physicalWorktree === undefined) physicalWorktree = directoryLocation(worktreePath) ?? null;
    const physicalCwd = physicalWorktree && directoryLocation(cwd);
    if (physicalWorktree && physicalCwd && isWithin(physicalWorktree.path, physicalCwd.path)) {
      out.push({ ...quick, uncertain: !physicalWorktree.current || !physicalCwd.current });
    }
  }
  return out;
}

const QUICK_AGENT_IN_WORKTREE = 'A quick agent is running in the worktree. Stop it before removing the worktree.';
const QUICK_AGENT_LOCATION_UNVERIFIED = "Clubhouse couldn't confirm where a quick agent is working. Check its folder before removing the worktree, or choose Leave files.";
const QUICK_STOP_UNVERIFIED = "Clubhouse couldn't verify that it can stop a quick agent in this worktree. Stop the quick agent before removing the worktree, or choose Leave files.";
const QUICK_STOP_CHANGED = "A quick agent's session or working folder changed while preparing to stop it. Review again or choose Leave files.";

export class QuickAgentInWorktreeError extends FolderInspectionRefusal {
  constructor() { super(QUICK_AGENT_IN_WORKTREE); }
}

class QuickAgentFolderRefusal extends FolderInspectionRefusal {}

function isQuickAgentRefusal(error: unknown): error is QuickAgentInWorktreeError | QuickAgentFolderRefusal {
  return error instanceof QuickAgentInWorktreeError || error instanceof QuickAgentFolderRefusal;
}

export function assertNoQuickAgentsIn(worktreePath: string | undefined): void {
  const quicks = runningQuickAgentsIn(worktreePath);
  if (quicks.some(quick => !quick.uncertain)) throw new QuickAgentInWorktreeError();
  if (quicks.length) throw new QuickAgentFolderRefusal(QUICK_AGENT_LOCATION_UNVERIFIED);
}

/** An alias can protect a folder from removal. Automatically stopping an agent requires the recorded containment too. */
function quickStopCheck(storage: string, worktree: string, quick: RunningQuickAgent): () => void {
  const storagePath = currentDirectory(storage);
  const worktreePath = currentDirectory(worktree);
  const cwd = currentDirectory(quick.cwd);
  if (!storagePath || !worktreePath || !cwd || !isWithin(worktree, quick.cwd)) {
    throw new QuickAgentFolderRefusal(QUICK_STOP_UNVERIFIED);
  }
  const expectedWorktree = isWithin(storage, worktree) ? path.join(storagePath, path.relative(storage, worktree)) : worktree;
  if (!isWithin(storagePath, expectedWorktree) || !samePath(expectedWorktree, worktreePath)
    || !samePath(path.join(worktreePath, path.relative(worktree, quick.cwd)), cwd)) {
    throw new QuickAgentFolderRefusal(QUICK_STOP_UNVERIFIED);
  }
  return () => {
    const current = agentRegistry.get(quick.id);
    if (current !== quick.registration || current.cwd !== quick.cwd || current.nonce !== quick.nonce
      || currentDirectory(storage) !== storagePath || currentDirectory(worktree) !== worktreePath || currentDirectory(quick.cwd) !== cwd) {
      throw new QuickAgentFolderRefusal(QUICK_STOP_CHANGED);
    }
  };
}

const MODE_ATTR: Record<AgentDeleteMode, Parameters<typeof ATTR.deleteMode>[0]> = {
  'commit-push': 'commit_push',
  'cleanup-branch': 'cleanup_branch',
  'save-patch': 'save_patch',
  force: 'force',
  unregister: 'unregister',
  trash: 'force',
  erase: 'force',
};

/**
 * A delete that was refused rather than failed: nothing was lost and the
 * caller can choose again (helpers to choose for, work at risk, a worktree
 * with unsaved work). A helper that failed part way is a failure.
 */
export function isDeleteRefusal(result: AgentDeleteResult): boolean {
  if (result.ok || result.stopFailed) return false;
  if (result.needsHelperChoice || result.worktree
    || [QUICK_AGENT_IN_WORKTREE, QUICK_AGENT_LOCATION_UNVERIFIED, QUICK_STOP_UNVERIFIED, QUICK_STOP_CHANGED, INTERRUPTED_HELPER_TARGET].includes(result.message)) return true;
  return !!result.helpers && !result.helpers.ok && !result.helpers.failed?.length;
}

/** Modes that remove the worktree with whatever is in it. */
function losesWorktree(mode: AgentDeleteMode): boolean {
  return mode === 'force' || mode === 'trash' || mode === 'erase';
}

/** A delete a person confirmed: the folder is moved to the Trash, or erased after the Trash would not take it. */
function removalFor(agentId: string, mode: AgentDeleteMode): FolderRemoval | undefined {
  if (mode === 'trash') return { person: { agentId } };
  if (mode === 'erase') return { person: { agentId, erase: true } };
}

export async function deleteAgent(projectPath: string, agentId: string, request: AgentDeleteRequest): Promise<AgentDeleteResult> {
  if (!isAgentDeleteMode(request.mode)) return { ok: false, message: `Unknown delete mode: ${String(request.mode)}` };
  if (request.mode === 'save-patch' && !request.savePath) return { ok: false, message: 'save-patch needs a file to save to' };
  if (dispatcher.isDispatcherPath(projectPath) || dispatcher.isDispatcherIdentityAgentId(agentId)) {
    return { ok: false, message: 'The Dispatcher can\'t be deleted.' };
  }
  const run = () => tel.flow('clubhouse.agent.delete', { attrs: [ATTR.deleteMode(MODE_ATTR[request.mode])] },
    () => withErrorType('delete_failed', () => withAgentLock(projectPath, agentId, () => duringDelete(() => deleteLocked(projectPath, agentId, request)))),
    { classify: (r) => (r.ok ? 'ok' : isDeleteRefusal(r) ? { outcome: 'skipped' } : { error: 'delete_failed' }) });
  const removal = removalFor(agentId, request.mode);
  return removal ? folderRemoval.run(removal, run) : run();
}

/** Its orchestration gate as it is, to close while helpers settle and open again if the agent stays. */
function closeGate(agentId: string): () => void {
  assertRemoteManagementAuthority();
  if (!isOrchestrationEnabled(agentId)) return () => {};
  const crossProject = isCrossProjectEnabled(agentId);
  const control = orchestrationControl(agentId);
  setOrchestrationEnabled(agentId, false);
  return () => setOrchestrationEnabled(agentId, true, { crossProject, ...(control !== undefined && { control }) });
}

async function deleteLocked(projectPath: string, agentId: string, request: AgentDeleteRequest): Promise<AgentDeleteResult> {
  const reviewed = hasDeleteReview();
  // The local destination picker does not supply a reviewed agent-tool intent.
  // Refuse this unsupported composition before loading/recovering agent state.
  if (request.mode === 'save-patch' && reviewed) {
    const refused = savePatchRefusal(new SavePatchError('reviewed_delete'));
    return { ok: false, message: `${refused.message} Nothing was stopped or deleted.` };
  }
  await assertDeleteReview(projectPath, agentId);
  const agent = await agentConfig.getDurableConfig(projectPath, agentId);
  // Already gone (a failed creation rolled back, or another window deleted it):
  // there is nothing left to delete, so the row a window still shows can go (#3246).
  if (!agent) return { ok: true, deleted: true, message: 'It was already removed.' };
  const removesWorktree = request.mode !== 'unregister';
  if (removesWorktree && hasUnverifiedHelperTarget(agent)) return { ok: false, message: INTERRUPTED_HELPER_TARGET };
  const reviewedWorktree = reviewed && removesWorktree ? agent.worktreePath : undefined;
  let reopenGate: (() => void) | undefined;
  let deleted = false;
  let cascade: HelperCascadeResult | undefined;
  const stopped: Pick<AgentDeleteResult, 'helpers' | 'stoppedQuickAgents'> = {};
  try {
    assertNoQuickAgentsIn(reviewedWorktree);
    const patchOriginal = request.mode === 'save-patch' ? structuredClone(agent) : undefined;
    const helpers = await listHelpersEverywhere(projectPath, agentId, { recursive: true });
    assertNoQuickAgentsIn(reviewedWorktree);
    if (helpers.length > 0 && !request.helpers) {
      return {
        ok: false,
        message: `${agent.name} has ${helpers.length === 1 ? '1 helper' : `${helpers.length} helpers`}. Choose whether to delete or keep ${helpers.length === 1 ? 'it' : 'them'}.`,
        needsHelperChoice: { helpers: helpers.map(({ config }) => ({ id: config.id, name: config.name })) },
      };
    }

    let patch: Awaited<ReturnType<typeof agentConfig.prepareSaveAsPatch>> | undefined;
    if (request.mode === 'save-patch') {
      if (helpers.length) return { ok: false, message: 'A plain patch cannot preserve these helpers. Keep the agent and handle its helpers separately. Nothing was changed.' };
      if (request.checkWorktree && !request.forceWorktree) return { ok: false, message: 'Deleting after a nonempty patch needs an explicit worktree force choice for this caller. Nothing was changed.' };
      try { patch = await agentConfig.prepareSaveAsPatch(projectPath, agentId, request.savePath!, patchOriginal); patch.current(); }
      catch (error) {
        // telemetry-exempt: refusal is logged via appLog and returned as ok: false for the delete flow to record.
        const refused = savePatchRefusal(error);
        appLog('core:agent-config', 'info', 'Plain patch deletion refused', { meta: { agentId, reason: refused.code } });
        return { ok: false, message: `${refused.message} Nothing was stopped or deleted; any saved patch was kept.` };
      }
    }

    const checksWorktree = !!request.checkWorktree && losesWorktree(request.mode) && !!agent.worktreePath;
    // Checked before the helpers are touched, so a refusal changes nothing.
    if (checksWorktree) {
      const status = await agentConfig.getWorktreeStatus(projectPath, agentId);
      assertNoQuickAgentsIn(reviewedWorktree);
      const refused = worktreeRefusal(agent.name, status, request, 'Nothing was changed.');
      if (refused) return refused;
    }

    patch?.current();
    reopenGate = closeGate(agentId);
    if (helpers.length > 0 && request.helpers) {
      cascade = await settleHelpers(projectPath, agentId, request.helpers, request.forceHelpers);
      stopped.helpers = cascade;
      // A start already under way when the gate closed can still land: settle it the same way.
      if (cascade.ok && (await listHelpersEverywhere(projectPath, agentId, { recursive: true })).length > 0) {
        assertNoQuickAgentsIn(reviewedWorktree);
        let again: HelperCascadeResult;
        try {
          again = await settleHelpers(projectPath, agentId, request.helpers, request.forceHelpers);
        } catch (err) {
          // telemetry-exempt: the receipt keeps the helpers the first pass already settled.
          if (!reviewed || isQuickAgentRefusal(err)) throw err;
          return { ok: false, message: reviewedDeleteMessage(err), ...stopped };
        }
        const folderNotes = [cascade.folderNotes, again.folderNotes].filter(Boolean).join(' ');
        cascade = {
          ...again,
          ...(folderNotes && { folderNotes }),
          helperIds: [...(cascade.helperIds ?? []), ...(again.helperIds ?? [])],
          ...((cascade.disposedAgents || again.disposedAgents) && { disposedAgents: [...(cascade.disposedAgents ?? []), ...(again.disposedAgents ?? [])] }),
        };
        stopped.helpers = cascade;
      }
      if (!cascade.ok) {
        appLog('core:agent-config', 'info', 'Agent delete stopped by its helpers', {
          meta: { agentId, choice: request.helpers, blocked: cascade.blocked?.length ?? 0, failed: cascade.failed?.length ?? 0 },
        });
        return { ok: false, message: cascade.message, helpers: cascade };
      }
    }

    assertNoQuickAgentsIn(reviewedWorktree);
    // Only a delete outside review can stop quick agents. Wait for their exit
    // so they release any files that would be removed (EBUSY on Windows).
    const quickWorktree = !reviewed && removesWorktree ? agent.worktreePath : undefined;
    const quickStops = quickWorktree ? runningQuickAgentsIn(quickWorktree).map(quick => ({
      quick,
      beforeStop: quickStopCheck(agent.controllerHelper ? getBaseDirPath() : projectPath, quickWorktree, quick),
    })) : [];
    for (const { quick, beforeStop } of quickStops) {
      noteDeleteReviewEffect();
      beforeStop();
      try {
        await killAgent(quick.id, quick.registration.projectPath, undefined, 'user',
          { waitForExit: true, throwOnFailure: true, beforeStop });
      } catch (err) {
        if (err instanceof RemoteManagementAuthorityError || isQuickAgentRefusal(err)) throw err;
        // telemetry-exempt: the stop result carries a fixed failure code.
        return {
          ok: false,
          message: "A quick agent couldn't be stopped. The worktree was not removed.",
          stopFailed: 'stop_failed',
          ...stopped,
        };
      }
      if (!isAgentRunning(quick.id)) {
        (stopped.stoppedQuickAgents ??= []).push(quick.id);
      } else {
        return {
          ok: false,
          message: 'A quick agent is still running. The worktree was not removed.',
          stopFailed: 'agent_still_running',
          ...stopped,
        };
      }
    }

    // A stop that fails, or leaves it running, refuses the delete: the worktree
    // isn't removed under a running agent. Settled helpers are still reported (#3199).
    const stoppingMain = isAgentRunning(agentId);
    if (stoppingMain) {
      let stopFailed: AgentDeleteResult['stopFailed'];
      let refusal: string | undefined;
      let stopCheckFailure: { error: unknown } | undefined;
      const checkStop = (check: () => void) => {
        try { check(); }
        catch (error) { stopCheckFailure = { error }; throw error; }
      };
      try {
        checkStop(noteDeleteReviewEffect);
        await killAgent(agentId, projectPath, undefined, 'user',
          {
            waitForExit: true,
            throwOnFailure: true,
            ...(reviewed && {
              recheckBeforeEscalation: true,
              beforeStop: () => checkStop(() => {
                assertDeleteReviewCurrent();
                assertNoQuickAgentsIn(reviewedWorktree);
              }),
            }),
          });
      } catch (err) {
        if (isQuickAgentRefusal(err)) throw err;
        if (err instanceof RemoteManagementAuthorityError || (stopCheckFailure && Object.is(err, stopCheckFailure.error))) {
          if (!reviewed) throw err;
          refusal = reviewedDeleteMessage(err);
        }
        // telemetry-exempt: the result carries the failure; the delete flow records it as delete_failed.
        stopFailed = 'stop_failed';
      }
      if (!stopFailed && isAgentRunning(agentId)) stopFailed = 'agent_still_running';
      if (stopFailed) {
        const settled = cascade ? 'Its helpers were settled, but it' : 'It';
        appLog('core:agent-config', 'warn', 'Agent delete stopped: the agent did not stop', { meta: { agentId, error: stopFailed } });
        return {
          ok: false,
          message: `${agent.name} couldn't be stopped${refusal ? ` (${refusal})` : ''}. ${settled} was not deleted.`,
          stopFailed,
          ...stopped,
        };
      }
      noteDeleteReviewProgress('stopped');
    }

    assertNoQuickAgentsIn(reviewedWorktree);
    // Again now nothing runs in it: work written while helpers settled and agents stopped isn't lost.
    if (checksWorktree) {
      const status = await agentConfig.getWorktreeStatus(projectPath, agentId);
      assertNoQuickAgentsIn(reviewedWorktree);
      // Report only what this refusal kept. A reviewed batch adds its own
      // receipt for completed stops and helper changes.
      const helperNote = !reviewed && cascade?.helperIds?.length
        ? (request.helpers === 'dispose' ? 'Its helpers were deleted. ' : 'Its helpers were kept. ') : '';
      const stopNote = !reviewed && stoppingMain ? 'It was stopped. ' : '';
      const refused = worktreeRefusal(agent.name, status, request,
        `${stopNote}${helperNote}The agent and its worktree were kept.`);
      if (refused) return { ...refused, ...stopped };
    }

    try {
      await assertDeleteReview(projectPath, agentId);
    } catch (err) {
      // telemetry-exempt: returned with every helper/stop consequence already incurred.
      if (!reviewed || isQuickAgentRefusal(err)) throw err;
      return { ok: false, message: reviewedDeleteMessage(err), ...stopped };
    }
    let result: DeleteResult;
    try {
      assertNoQuickAgentsIn(reviewedWorktree);
      result = await deleteInMode(projectPath, agentId, request, patch);
    } catch (err) {
      if (patch) return { ...patch.failure(err), ...stopped };
      // Batch receipts must retain already-settled helpers even if a late guard or write throws.
      // telemetry-exempt: the receipt carries the failure and consequences.
      if (!reviewed || isQuickAgentRefusal(err)) throw err;
      return { ok: false, message: reviewedDeleteMessage(err), ...stopped };
    }
    deleted = result.ok;
    return { ...result, ...(result.ok && { deleted: true }), ...stopped };
  } catch (err) {
    if (!isQuickAgentRefusal(err)) {
      const helperNotes = stopped.helpers?.folderNotes;
      if (!helperNotes) throw err;
      // Helpers are gone by now, with something left of them, and a thrown error can't say so.
      if (err instanceof RemoteManagementAuthorityError) {
        // Its caller may not be told any more, so this computer is.
        postNotice({ id: `helpers-deleted:${agentId}:${Date.now()}`, text: `${agent.name} was not deleted, but some of its helpers were. ${helperNotes}`, kind: 'error', once: false, mainOnly: true, sticky: true });
        throw err;
      }
      logFailure('core:agent-config', 'Agent delete failed after its helpers were deleted', err, { agentId }, 'error');
      return { ok: false, message: errorText(err), ...stopped };
    }
    // telemetry-exempt: the refusal and any completed helper settlement are in the receipt.
    return { ok: false, message: err.message, ...stopped };
  } finally {
    if (!deleted) reopenGate?.();
  }
}

/** Unsaved work in the worktree, or a check that couldn't run, refuses a delete that would remove it. */
function worktreeRefusal(name: string, status: WorktreeStatus, request: AgentDeleteRequest, changed: string): AgentDeleteResult | null {
  if (status.checkError) {
    return {
      ok: false,
      message: `${name}'s worktree couldn't be checked for unsaved work (${status.checkError}), so it can't be deleted, even with force. Keeping its files on disk still works. ${changed}`,
      worktree: status,
    };
  }
  if (worktreeHasWork(status) && !request.forceWorktree) {
    return { ok: false, message: `${name}'s worktree has unsaved work that deleting it would lose. ${changed}`, worktree: status };
  }
  return null;
}

async function deleteInMode(projectPath: string, agentId: string, request: AgentDeleteRequest, patch?: Awaited<ReturnType<typeof agentConfig.prepareSaveAsPatch>>): Promise<DeleteResult> {
  let result: DeleteResult;
  switch (request.mode) {
    case 'commit-push': result = await agentConfig.deleteCommitAndPush(projectPath, agentId); break;
    case 'cleanup-branch': result = await agentConfig.deleteWithCleanupBranch(projectPath, agentId); break;
    case 'save-patch': result = patch ? await patch.run(() => agentConfig.deleteSaveAsPatch(projectPath, agentId, request.savePath!))
      : await agentConfig.deleteSaveAsPatch(projectPath, agentId, request.savePath!); break;
    case 'force':
    case 'trash':
    case 'erase': result = await agentConfig.deleteForce(projectPath, agentId); break;
    case 'unregister': result = await agentConfig.deleteUnregister(projectPath, agentId); break;
  }
  return result;
}
