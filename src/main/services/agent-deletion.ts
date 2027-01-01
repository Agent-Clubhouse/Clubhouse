import { agentFolderKind } from './agent-folder-review';
/** Deleting an agent, by what happens to the work in its worktree. */
import { isDisposedAgent } from '../../shared/agent-helpers';
import { validateAgentGitName } from '../../shared/agent-name';
import { DeleteResult, DurableAgentConfig, HelperDisposeChecks } from '../../shared/types';
import { getDurableConfig } from './agent-config-queries';
import { readAgents, readAgentsEntry, settleCreationRecovery, writeAgents } from './agent-config-store';
import { activeCreations, creationInProgressResult, isCreationOwnedElsewhere, isDurableCreationActive, stopDurableCreation } from './agent-durable-creation';
import { afterDeletion, helpersEnded, releaseForeignHelpersOf, releaseHelpersOf } from './agent-ending';
import { execGitFileAsync } from './agent-git';
import { TrashFailedError, withFolderNote, type FolderRemoval } from './agent-folder-removal';
import { removeScratchWorktrees } from './agent-loss-checks';
import { cleanAgentScratch } from './agent-scratch-cleanup';
import { assertNotReviewed, prepareSaveAsPatch, savePatchFailure } from './agent-patch-delete';
import { removeAgentChatMedia } from './agent-runtime/chat-media-retention';
import { removeAgentTranscripts } from './agent-runtime/chat-transcript';
import { asAgentActivity } from './agent-transition';
import { asDelete } from './delete-in-progress';
import { assertAgentFolderRemovalReady, removeAgentWorktree, savePatchScope } from './agent-worktree-removal';
import {
  assertDeleteReview, assertDeleteReviewCurrent, assertDeleteReviewRecords, hasDeleteReview,
  noteDeleteReviewEffect, noteDeleteReviewProgress, reviewedDeleteMessage,
} from './delete-review-guard';
import { dropGrantRequestsFor } from './grant-requests';
import { captureHelperUsage } from './helper-evals-capture';
import { captureHelperEval } from './helper-evals-store';
import { appLog } from './log-service';
import { forgetDelivery } from './managed-agents/delivery-records';
import { SavePatchError } from './save-patch-before-delete';
import {
  assertNoHiddenGitEdits, assertNoUnpushedSessionConfigCommits, assertTreeSessionConfigClassifiable, gitFailureText, planWorktreeSessionConfigSave,
  SAVE_MAX_BUFFER, type SavedBeforeDelete, savedDeleteMessage, saveRefusedMessage, saveWorktreeBeforeDelete,
} from './save-worktree-before-delete';

/**
 * Cancel a creation in progress: stops git, removes the partial worktree and
 * any branch Clubhouse made, and removes the agent's record. If the creation
 * finished (ready or failed) just before the cancel took effect, the agent is
 * deleted the normal way instead. Resolves false when the agent is not being
 * created.
 */
export async function cancelDurableCreation(projectPath: string, agentId: string): Promise<boolean> {
  const active = activeCreations.get(agentId);
  if (!(await stopDurableCreation(projectPath, agentId))) return false;
  const remaining = (await readAgentsEntry(active!.projectPath)).agentsById.get(agentId);
  if (remaining?.creation?.cleanupPending) throw new Error(remaining.creation.reason);
  if (remaining) await deleteDurable(active!.projectPath, agentId);
  return true;
}

async function deleteDurableGuardedInner(projectPath: string, agentId: string, report?: (outcome: NonNullable<DeleteResult['branch']>) => void, forced = false): Promise<void> {
  await assertDeleteReview(projectPath, agentId);
  const patch = savePatchScope.getStore();
  patch?.check(projectPath, agentId);
  // Deleting an agent that is still being created stops the creation, which
  // cleans up after itself. If it finished just before the stop took effect,
  // the record is still there and is deleted below like any other (#2226).
  await stopDurableCreation(projectPath, agentId);
  const { agentsById } = await readAgentsEntry(projectPath);
  let agent = agentsById.get(agentId);
  if (agent?.creation?.state === 'creating' && !activeCreations.has(agentId) && !isCreationOwnedElsewhere(agent.creation)) {
    const createdAt = agent.createdAt;
    await settleCreationRecovery(projectPath, agent);
    await assertDeleteReview(projectPath, agentId);
    agent = (await readAgentsEntry(projectPath)).agentsById.get(agentId);
    if (agent?.createdAt === createdAt && agent.creation?.state === 'creating' &&
        !activeCreations.has(agentId) && !isCreationOwnedElsewhere(agent.creation)) {
      // A late interruption missed the one startup check. Do not run project-wide cleanup inside Delete.
      throw new Error('Creation is still marked in progress. If no other window is creating this agent, save your work and restart Clubhouse. Review the folder before retrying Delete.');
    }
    if (agent && (agent.createdAt !== createdAt || agent.creation?.state !== 'failed')) {
      throw new Error('The interrupted creation changed. Review the agent again before deleting.');
    }
  }
  patch?.check(projectPath, agentId, agent ?? null);
  if (!agent) return;

  if (agent.creation?.state === 'creating' && !activeCreations.has(agentId) && isCreationOwnedElsewhere(agent.creation)) {
    throw new Error(`${agent.name} can't be deleted because it is still being created in another Clubhouse window`);
  }

  await assertDeleteReview(projectPath, agentId);
  // A known refusal must leave even the agent’s separate scratch worktrees intact.
  if (agent.worktreePath) {
    await assertAgentFolderRemovalReady(projectPath, agent);
    await assertDeleteReview(projectPath, agentId);
  }
  const scratch = await removeScratchWorktrees(projectPath, agent);
  const branch = agent.worktreePath ? await removeAgentWorktree(projectPath, agent, patch?.witness) : undefined;

  // Re-read: the cache may have been replaced while git ran.
  const agents = await readAgents(projectPath);
  patch?.check(projectPath, agentId, agents.find((row) => row.id === agentId) ?? null);
  if (patch && !patch.worktreeRemoved) throw new SavePatchError('removal_not_observed');
  const released: string[] = [];
  const remaining = releaseHelpersOf(agents.filter((a) => a.id !== agentId), agentId, released);
  assertDeleteReviewRecords(projectPath, agents, { remove: agentId, release: released });
  noteDeleteReviewEffect();
  await writeAgents(projectPath, remaining);
  noteDeleteReviewProgress('removed');
  if (released.length) noteDeleteReviewProgress('released');
  if (patch) patch.recordRemoved = true;
  if (agent.parentAgentId && !isDisposedAgent(agent)) {
    const checks: HelperDisposeChecks = { dirty: 0, unpushed: 0, unmerged: null };
    captureHelperEval((store) => store.dispose(agentId, forced, checks));
    captureHelperUsage(agentId, { final: true });
  }
  dropGrantRequestsFor(agentId);
  helpersEnded([agentId, ...released]);
  forgetDelivery(agentId);
  try {
    if (scratch) await cleanAgentScratch(scratch);
    await releaseForeignHelpersOf(projectPath, agentId);
    await removeDeletedAgentChat(agentId);
  } finally {
    // The membership write already committed. Retire connections even if cleanup lost approval.
    await afterDeletion(agentId);
  }
  if (branch) report?.(branch);
}

// Removing chat files (#2828, #4485) is separate from retiring a deleted agent's access.
async function removeDeletedAgentChat(agentId: string): Promise<void> {
  assertDeleteReviewCurrent();
  if (hasDeleteReview()) await removeAgentChatMedia(agentId, assertDeleteReviewCurrent);
  else await removeAgentChatMedia(agentId);
  assertDeleteReviewCurrent();
  if (hasDeleteReview()) await removeAgentTranscripts(agentId, assertDeleteReviewCurrent);
  else await removeAgentTranscripts(agentId);
}

/** The worktree a delete has to save first. With nothing to save, the agent is deleted here and the result comes back instead. */
async function worktreeToSave(projectPath: string, agentId: string): Promise<DeleteResult | { agent: DurableAgentConfig; wt: string }> {
  // Mid-create there is no finished worktree to save; deleting cancels the creation (#2226).
  if (isDurableCreationActive(agentId)) {
    await deleteDurable(projectPath, agentId);
    return { ok: true, message: 'Creation cancelled' };
  }
  const { agentsById } = await readAgentsEntry(projectPath);
  const agent = agentsById.get(agentId);
  if (!agent) return { ok: false, message: 'Agent not found' };

  const wt = agent.worktreePath;
  if (!wt) {
    await deleteDurable(projectPath, agentId);
    return { ok: true, message: 'Deleted (no worktree)' };
  }
  if (await agentFolderKind(projectPath, agent) !== 'git') {
    return { ok: false, message: 'Saving to Git requires a verified worktree. Move or back up the folder contents, or choose Leave files.' };
  }
  return { agent, wt };
}

/** The work is saved by now. Say where the folder went, and what Git still holds. */
const withFolder = (message: string, folder: Omit<FolderRemoval, 'person'>) => ({
  ok: true, message: folder.note ? `${message}. ${folder.note}` : message, ...folderFacts(folder),
});

const folderFacts = ({ note, kept, notice }: Omit<FolderRemoval, 'person'>): Partial<DeleteResult> =>
  ({ ...(note && { folderNote: note }), ...(kept && { folderKept: true as const }), ...(notice && { notice }) });

async function deleteCommitAndPushGuardedInner(projectPath: string, agentId: string): Promise<DeleteResult> {
  const target = await worktreeToSave(projectPath, agentId);
  if ('ok' in target) return target;
  const { agent, wt } = target;

  let saved: SavedBeforeDelete;
  try {
    saved = await saveWorktreeBeforeDelete(wt, agent, { commitMessage: 'Save work before deletion' });
  } catch (err: any) {
    // telemetry-exempt: logged via appLog and returned as a typed save refusal to the caller.
    appLog('core:agent-config', 'error', 'Failed to commit during agent deletion', {
      meta: { agentId, error: err.message },
    });
    return { ok: false, message: saveRefusedMessage(err.message || 'Failed to commit') };
  }

  const folder = await withFolderNote(() => deleteDurable(projectPath, agentId));
  return withFolder(savedDeleteMessage(saved), folder);
}

/**
 * The branch an agent's work is saved to before deletion: `<name>/cleanup`.
 * Names can be renamed freely after creation, so when that is not a valid
 * branch name this falls back to the standby branch's prefix, then the id.
 */
export function cleanupBranchFor(agent: Pick<DurableAgentConfig, 'id' | 'name' | 'branch'>): string {
  const standbyPrefix = agent.branch?.endsWith('/standby') ? agent.branch.slice(0, -'/standby'.length) : undefined;
  for (const prefix of [agent.name, standbyPrefix, agent.id]) {
    if (!prefix) continue;
    const candidate = `${prefix}/cleanup`;
    if (!validateAgentGitName(candidate, 'branch')) return candidate;
  }
  return 'clubhouse-agent/cleanup';
}

async function deleteWithCleanupBranchGuardedInner(projectPath: string, agentId: string): Promise<DeleteResult> {
  const target = await worktreeToSave(projectPath, agentId);
  if ('ok' in target) return target;
  const { agent, wt } = target;

  const cleanupBranch = cleanupBranchFor(agent);

  let onCleanupBranch = false;
  let saved: SavedBeforeDelete;
  try {
    // Preflight session config classification and hidden-edit detection before creating or switching branches.
    await planWorktreeSessionConfigSave(wt);
    await assertNoHiddenGitEdits(wt);
    let existingCleanupBranch = false;
    try {
      const tip = (await execGitFileAsync(['rev-parse', '--verify', '--quiet', `refs/heads/${cleanupBranch}^{commit}`], wt)).trim();
      existingCleanupBranch = /^[0-9a-f]{40,64}$/i.test(tip);
    } catch {
      // telemetry-exempt: cleanup branch does not exist yet.
    }
    const preflightRemote = (await execGitFileAsync(['remote'], wt, SAVE_MAX_BUFFER)).trim();
    if (existingCleanupBranch) {
      await assertTreeSessionConfigClassifiable(wt, `refs/heads/${cleanupBranch}`);
      if (preflightRemote) {
        await assertNoUnpushedSessionConfigCommits(wt, `refs/heads/${cleanupBranch}`);
      }
    } else if (preflightRemote) {
      await assertNoUnpushedSessionConfigCommits(wt, 'HEAD');
    }

    // Create and checkout cleanup branch
    try {
      await execGitFileAsync(['checkout', '-b', cleanupBranch], wt);
    } catch {
      // Branch may exist, try just checking out
      try {
        await execGitFileAsync(['checkout', cleanupBranch], wt);
      } catch (err) {
        throw new Error(`Couldn't switch to ${cleanupBranch}: ${gitFailureText(err)}`);
      }
    }
    onCleanupBranch = true;

    saved = await saveWorktreeBeforeDelete(wt, agent, {
      commitMessage: 'Cleanup: save work before agent deletion',
      branch: cleanupBranch,
    });
  } catch (err: any) {
    // telemetry-exempt: logged via appLog and returned as a typed cleanup-branch refusal to the caller.
    appLog('core:agent-config', 'error', 'Failed to create cleanup branch during agent deletion', {
      meta: { agentId, error: err.message },
    });
    // Left on the cleanup branch: its files are intact there, and switching back could fail too.
    const where = onCleanupBranch ? ` The worktree is now on ${cleanupBranch}.` : '';
    return { ok: false, message: saveRefusedMessage(err.message || 'Failed to create cleanup branch', where) };
  }

  const folder = await withFolderNote(() => deleteDurable(projectPath, agentId));
  return withFolder(savedDeleteMessage(saved, cleanupBranch), folder);
}

async function deleteSaveAsPatchGuardedInner(projectPath: string, agentId: string, savePath: string): Promise<DeleteResult> {
  const scope = savePatchScope.getStore();
  try {
    if (!scope) {
      const prepared = await prepareSaveAsPatch(projectPath, agentId, savePath);
      return await prepared.run(() => deleteSaveAsPatchGuardedInner(projectPath, agentId, savePath));
    }
    assertNotReviewed();
    if (scope.savePath !== savePath) throw new SavePatchError('patch_changed');
    let branch: DeleteResult['branch'];
    const folder = await withFolderNote(() => deleteDurable(projectPath, agentId, (value) => { branch = value; }));
    if (!scope.worktreeRemoved || !scope.recordRemoved) throw new SavePatchError('removal_not_observed');
    return { ...withFolder(`Patch saved to ${savePath}`, folder), ...(branch && { branch }) };
  } catch (error) {
    // telemetry-exempt: savePatchFailure maps the error to a typed DeleteResult refusal for the caller.
    return savePatchFailure(error, scope);
  }
}

async function deleteForceGuardedInner(projectPath: string, agentId: string): Promise<DeleteResult> {
  try {
    const agent = await getDurableConfig(projectPath, agentId);
    let branch: DeleteResult['branch'];
    const folder = await withFolderNote(() => deleteDurable(projectPath, agentId, (value) => { branch = value; }, true));
    const done = folder.note ? `Deleted the agent. ${folder.note}` : agent?.worktreePath ? 'Deleted the agent and its worktree' : 'Deleted the agent';
    return { ok: true, message: done, ...(branch && { branch }), ...folderFacts(folder) };
  } catch (err: any) {
    // telemetry-exempt: the caller receives a refusal, never raw diagnostics on a reviewed delete.
    return { ok: false, message: hasDeleteReview() ? reviewedDeleteMessage(err) : err.message || 'Failed to force delete',
      ...(err instanceof TrashFailedError && { trashFailed: true as const }) };
  }
}

async function deleteUnregisterGuardedInner(projectPath: string, agentId: string): Promise<DeleteResult> {
  // "Remove from list" keeps the files, which a creation in progress cannot promise (#2226).
  const creating = creationInProgressResult(agentId);
  if (creating) return creating;
  await assertDeleteReview(projectPath, agentId);
  const agents = await readAgents(projectPath);
  const creatingElsewhere = agents.find((a) => a.id === agentId);
  if (creatingElsewhere?.creation?.state === 'creating' && isCreationOwnedElsewhere(creatingElsewhere.creation)) {
    return { ok: false, message: 'The agent is still being created in another Clubhouse window' };
  }
  const filtered = agents.filter((a) => a.id !== agentId);
  const released: string[] = [];
  const remaining = releaseHelpersOf(filtered, agentId, released);
  assertDeleteReviewRecords(projectPath, agents, { remove: agentId, release: released });
  noteDeleteReviewEffect();
  await writeAgents(projectPath, remaining);
  if (released.length) noteDeleteReviewProgress('released');
  if (filtered.length < agents.length) {
    noteDeleteReviewProgress('removed');
    dropGrantRequestsFor(agentId);
  }
  helpersEnded([agentId, ...released]);
  forgetDelivery(agentId);
  const agent = agents.find((a) => a.id === agentId);
  // Only when it was in this project: chat files are keyed by agent id alone (#2828, #4485).
  if (filtered.length < agents.length) {
    if (agent?.parentAgentId && !isDisposedAgent(agent)) {
      const checks: HelperDisposeChecks = { dirty: 0, unpushed: 0, unmerged: null };
      captureHelperEval((store) => store.dispose(agentId, false, checks));
      captureHelperUsage(agentId, { final: true });
    }
    try {
      await releaseForeignHelpersOf(projectPath, agentId);
      await removeDeletedAgentChat(agentId);
    } finally {
      await afterDeletion(agentId);
    }
  } else {
    await releaseForeignHelpersOf(projectPath, agentId);
  }
  return { ok: true, message: 'Removed from agents list (files left on disk)', ...(agent?.branch && { branch: { status: 'kept' as const, reason: 'worktree kept' } }) };
}
export const deleteDurable = asAgentActivity(asDelete(deleteDurableGuardedInner));
export const deleteCommitAndPush = asAgentActivity(asDelete(deleteCommitAndPushGuardedInner));
export const deleteWithCleanupBranch = asAgentActivity(asDelete(deleteWithCleanupBranchGuardedInner));
export const deleteSaveAsPatch = asAgentActivity(asDelete(deleteSaveAsPatchGuardedInner));
export const deleteForce = asAgentActivity(asDelete(deleteForceGuardedInner));
export const deleteUnregister = asAgentActivity(asDelete(deleteUnregisterGuardedInner));
