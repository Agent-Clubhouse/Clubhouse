import type { WorktreeStatus } from './types';

export interface DeleteAgentReviewTarget {
  project: string;
  agentId: string;
  name: string;
  worktreePath?: string;
  branch?: string;
  work?: WorktreeStatus;
}

export interface DeleteAgentsReviewItem {
  /** Part of the phone contract. No computer prepares save-patch: saving a patch works only for agents on this computer. */
  mode?: 'delete' | 'save-patch';
  index: number;
  requestedProject: string;
  requestedAgent: string;
  status: 'ready' | 'refused';
  reason?: string;
  target?: DeleteAgentReviewTarget;
  worktree: 'delete' | 'keep';
  helpers: 'dispose' | 'keep';
  force: boolean;
  helperTargets: DeleteAgentReviewTarget[];
}

export interface DeleteAgentsReview {
  items: DeleteAgentsReviewItem[];
}

/** Mode is a host review contract, never an argument that changes legacy delete_agents execution. */
export function deleteReviewError(review: DeleteAgentsReview | undefined, operation?: string | null): 'invalid_review' | null {
  if (!review) return null;
  if (!Array.isArray(review.items)) return 'invalid_review';
  for (const item of review.items) {
    if (!item || typeof item !== 'object') return 'invalid_review';
    if (item.mode === undefined) continue;
    if (item.worktree !== 'delete' || item.mode !== 'delete' && item.mode !== 'save-patch') return 'invalid_review';
    if (item.mode === 'save-patch' && operation !== 'agent.deleteWithPatch') return 'invalid_review';
  }
  return null;
}
export const hasSavePatchReview = (review: DeleteAgentsReview | undefined): boolean => Array.isArray(review?.items) && review.items.some((item) => item?.mode === 'save-patch');

/** Explicit delete is the legacy absent key. Preserve every other legacy byte/field and never add a patch destination. */
export function normalizedDeleteReview(review: DeleteAgentsReview): DeleteAgentsReview {
  return { ...review, items: review.items.map((item) => item.mode === 'delete'
    ? Object.fromEntries(Object.entries(item).filter(([key]) => key !== 'mode')) as unknown as DeleteAgentsReviewItem : item) };
}
