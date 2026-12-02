/** Dedicated human command contract; never a GrantRequest or a legacy delete mode. */
import type { DeleteAgentsReview } from './delete-agents';
import { reviewApprovalView } from './approval-routing';
import type { HelperDeleteChoice, AgentDeleteResult } from './types';

export const DELETE_PATCH_COMMAND = 'agent.deleteWithPatch' as const;
export const DELETE_PATCH_EXECUTOR_FEATURE = 'delete-save-patch' as const;
export const DELETE_PATCH_VIEWER_FEATURE = 'delete-review-mode' as const;
export interface DeletePatchSelection { projectId: string; agentId: string; helpers: HelperDeleteChoice; force: boolean }
export interface DeletePatchOutputSummary {
  target: { projectId: string; agentId: string }; sourceVersion: string; base: string; head: string;
  exact: { bytes: number; sha256: string };
  plain: { bytes: number; sha256: string; scope: 'base-to-working' };
}
export interface DeletePatchPreview {
  version: 1; reviewId: string; commandId: string; epoch: string; expiresAt: number;
  /** Informational original host-monotonic review budget. Missing supports old status decoding only. */
  remainingMs?: number;
  selection: DeletePatchSelection; deleteReview: DeleteAgentsReview; outputs: DeletePatchOutputSummary[];
}
export interface DeletePatchSubmit extends DeletePatchSelection { reviewId: string; reviewedDigest: string }
export interface DeletePatchReceiptCommand extends DeletePatchSubmit { version: 1; type: typeof DELETE_PATCH_COMMAND; commandId: string; epoch: string }
export interface DeletePatchArtifactRef { id: string; bytes: number; sha256: string; expiresAt: number }
export interface DeletePatchRetainedOutput {
  format: 'exact-restore' | 'plain-patch'; target: { projectId: string; agentId: string }; artifact: DeletePatchArtifactRef;
  availability?: 'available' | 'expired' | 'unknown';
}
export interface DeletePatchStopOutcome {
  agentId: string; kind: 'root' | 'helper' | 'quick'; requested: boolean;
  state: 'not_requested' | 'already_stopped' | 'stopped' | 'still_running' | 'unknown';
  stopError?: 'stop_failed';
}
export interface DeletePatchLifecycleOutcome {
  stops: DeletePatchStopOutcome[];
  gate: 'unchanged' | 'closed' | 'restored' | 'kept_closed' | 'unknown';
}
/** A host-built membership step index, never an arbitrary destination or authority assertion. */
export interface DeletePatchMetadataOutcome {
  scope: number;
  publication: 'not_attempted' | 'renamed' | 'unknown';
  disk: 'original' | 'observed' | 'unknown';
  cache: 'not_accepted' | 'accepted' | 'unknown';
  stage: 'removed' | 'retained';
}
export interface DeletePatchTargetOutcome {
  target: { projectId: string; agentId: string };
  removal: 'not_observed' | 'observed' | 'already_absent' | 'refused' | 'partial';
  gone: boolean | null;
  effects: Array<'git' | 'folder'>;
  membership: 'observed' | 'pending' | 'conflict' | 'unknown';
  branch?: { status: 'removed' | 'kept'; reason?: string };
  metadata?: DeletePatchMetadataOutcome[];
}
export interface DeletePatchOutcome {
  state: 'refused' | 'completed' | 'partial' | 'unknown';
  artifacts: DeletePatchRetainedOutput[];
  result?: AgentDeleteResult;
  targets?: DeletePatchTargetOutcome[];
  lifecycle?: DeletePatchLifecycleOutcome;
  reason?: string;
}

/** #3989's exact reviewedDigest body. reviewId is an opaque command review, not a pending grant record. */
export function deletePatchReviewCanonical(preview: DeletePatchPreview): string {
  const row = preview?.deleteReview?.items?.[0], selection = preview?.selection;
  if (preview?.version !== 1 || typeof preview.reviewId !== 'string' || !preview.reviewId || !selection
    || !preview.deleteReview || !Array.isArray(preview.deleteReview.items) || preview.deleteReview.items.length !== 1 || row?.index !== 0 || row.status !== 'ready' || row.mode !== 'save-patch' || row.worktree !== 'delete'
    || row.target?.agentId !== selection.agentId || row.helpers !== selection.helpers || row.force !== selection.force
    || !['keep', 'dispose'].includes(selection.helpers) || typeof selection.force !== 'boolean') throw new Error('invalid_delete_patch_review');
  const canonical = reviewApprovalView({ requestId: preview.reviewId, toolName: DELETE_PATCH_COMMAND, deleteReview: preview.deleteReview })?.canonical;
  if (!canonical) throw new Error('delete_patch_review_unavailable');
  return canonical;
}
