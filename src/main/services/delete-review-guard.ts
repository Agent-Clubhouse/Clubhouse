import { assertRemoteManagementAuthority, RemoteManagementAuthorityError } from './remote-management-authority';
import { FolderInspectionRefusal, GIT_REMOVAL_RECOVERY, TRASH_RECOVERY } from './agent-errors';
import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';
import type { DurableAgentConfig } from '../../shared/types';

export type DeleteReviewProgress = 'registration' | 'checkout' | 'trash' | 'plain' | 'branch' | 'removed' | 'disposed' | 'released'
  | 'stopped' | 'helperStopped' | 'scratch' | 'media' | 'transcripts';
export type DeleteRecordAction = 'remove' | 'dispose' | 'release';

interface ReviewLimits {
  force: boolean;
  progress?: Set<DeleteReviewProgress>;
  checkRecord?: (project: string, agent: DurableAgentConfig, action: DeleteRecordAction) => void;
}

/** Stable fields from the approved record. Stop bookkeeping can change session fields. */
export function deleteRecordKey(config: DurableAgentConfig): string {
  return createHash('sha256').update(JSON.stringify({
    id: config.id, createdAt: config.createdAt, name: config.name, worktreePath: config.worktreePath,
    branch: config.branch, branchOwned: config.branchOwned, branchStartSha: config.branchStartSha,
    createdFromCommit: config.createdFromCommit, disposedAt: config.disposedAt, creation: config.creation,
    parentAgentId: config.parentAgentId, parentProjectPath: config.parentProjectPath,
    controllerHelper: config.controllerHelper, targetProjectPath: config.targetProjectPath,
  })).digest('hex');
}

/** Main-only guard retained through helper disposal and the final delete boundary. */
interface Review {
  refusals: WeakMap<Error, string>;
  guard: (projectPath: string, agentId: string) => Promise<void>;
  onEffect?: () => void;
  limits?: ReviewLimits;
  /** Synchronous refusal only: it can't approve what `guard` has not. */
  checkCurrent?: () => void;
}
const review = new AsyncLocalStorage<Review>();

export function withDeleteReview<T>(
  guard: Review['guard'], run: () => T, onEffect?: () => void, checkCurrent?: () => void, limits?: ReviewLimits,
): T {
  return review.run({ guard, onEffect, checkCurrent, limits, refusals: new WeakMap() }, run);
}

// Approval callbacks supply fixed explanations. Preserve the original error identity
// for interruptions without trusting similarly worded driver or filesystem errors.
function refuse(error: unknown): never {
  if (error instanceof Error) review.getStore()?.refusals.set(error, error.message);
  throw error;
}

export function reviewedDeleteMessage(error: unknown): string {
  if (error instanceof RemoteManagementAuthorityError || error instanceof FolderInspectionRefusal) return error.message;
  if (error instanceof Error) {
    const refusal = review.getStore()?.refusals.get(error);
    if (refusal) {
      // Removal can add recovery advice after the guard throws. Never echo arbitrary changes.
      for (const advice of [TRASH_RECOVERY, GIT_REMOVAL_RECOVERY]) {
        if (error.message === refusal + advice) return refusal + advice;
      }
      return refusal;
    }
  }
  return 'Clubhouse could not finish deleting this agent. Check its status and files before retrying.';
}

/** Review never takes its force flag from the internal delete mode. */
export function deleteReviewForceAllowed(): boolean {
  const active = review.getStore();
  return !active || active.limits?.force === true;
}

/** Write the receipt even if approval has since lapsed. This grants no new authority. */
export function noteDeleteReviewProgress(progress: DeleteReviewProgress): void {
  review.getStore()?.limits?.progress?.add(progress);
}

/** Check the rows actually being changed, including helpers added during a wait. */
export function assertDeleteReviewRecords(
  project: string, agents: readonly DurableAgentConfig[],
  changes: { remove?: string; dispose?: string; release?: readonly string[] },
): void {
  const check = review.getStore()?.limits?.checkRecord;
  if (!check) return;
  const pending = new Map<string, DeleteRecordAction>();
  if (changes.remove !== undefined) pending.set(changes.remove, 'remove');
  if (changes.dispose !== undefined) pending.set(changes.dispose, 'dispose');
  for (const id of changes.release ?? []) pending.set(id, 'release');
  const seen = new Set<string>();
  for (const agent of agents) {
    const action = pending.get(agent.id);
    if (action === undefined) continue;
    if (seen.has(agent.id)) refuse(new Error('More than one agent matches a reviewed record. Review the agents again.'));
    try {
      check(project, agent, action);
    } catch (error) {
      // telemetry-exempt: the approval refusal passes through unchanged.
      refuse(error);
    }
    seen.add(agent.id);
  }
  if (seen.size !== pending.size) refuse(new Error('A reviewed agent is no longer in this project. Review the agents again.'));
}

export async function assertDeleteReview(projectPath: string, agentId: string): Promise<void> {
  try {
    await review.getStore()?.guard(projectPath, agentId);
  } catch (error) {
    // telemetry-exempt: the approval refusal passes through unchanged.
    refuse(error);
  }
  assertRemoteManagementAuthority();
}

export function hasDeleteReview(): boolean { return review.getStore() !== undefined; }

/**
 * Throws when authority or approval has lapsed since `assertDeleteReview`. Call it with no `await` between it
 * and the change it protects. It records no effect.
 */
export function assertDeleteReviewCurrent(): void {
  try {
    review.getStore()?.checkCurrent?.();
  } catch (error) {
    // telemetry-exempt: the approval refusal passes through unchanged.
    refuse(error);
  }
  assertRemoteManagementAuthority();
}

/** Called immediately before a stop, file removal or membership write can change anything. */
export function noteDeleteReviewEffect(): void {
  assertDeleteReviewCurrent();
  review.getStore()?.onEffect?.();
}
