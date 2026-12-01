import { expect, it } from 'vitest';
import { reviewApprovalView } from './approval-routing';
import { DELETE_PATCH_COMMAND, deletePatchReviewCanonical, type DeletePatchPreview } from './delete-patch-command';
const preview = (): DeletePatchPreview => ({ version: 1, reviewId: 'opaque-original-human-review', commandId: 'original-command', epoch: 'original-host', expiresAt: 1000,
  selection: { projectId: 'p', agentId: 'a', helpers: 'keep', force: false }, outputs: [],
  deleteReview: { items: [{ index: 0, requestedProject: 'Project', requestedAgent: 'Agent', status: 'ready', mode: 'save-patch', worktree: 'delete', helpers: 'keep', force: false,
    target: { project: '/registered/project', agentId: 'a', name: 'Agent', worktreePath: '/registered/worktree', branch: 'a/standby' }, helperTargets: [] }] } });
it('uses the existing full #3989 canonical review without inventing a grant or agent owner', () => {
  const value = preview();
  expect(deletePatchReviewCanonical(value)).toBe(reviewApprovalView({ requestId: value.reviewId, toolName: DELETE_PATCH_COMMAND, deleteReview: value.deleteReview })?.canonical);
  expect(deletePatchReviewCanonical(value)).toContain('"mode":"save-patch"');
});
it.each(['review-id', 'target', 'force', 'helpers'] as const)('binds the actual human-reviewed %s rather than a reusable save intent', change => {
  const original = preview(), modified = structuredClone(original), row = modified.deleteReview.items[0];
  if (change === 'review-id') modified.reviewId = 'different-review';
  if (change === 'target') { row.target!.agentId = 'different-agent'; modified.selection.agentId = 'different-agent'; }
  if (change === 'force') { row.force = true; modified.selection.force = true; }
  if (change === 'helpers') { row.helpers = 'dispose'; modified.selection.helpers = 'dispose'; }
  expect(deletePatchReviewCanonical(modified)).not.toBe(deletePatchReviewCanonical(original));
});
it.each(['legacy-delete', 'keep-worktree', 'changed-selection', 'refused'] as const)('refuses %s without falling back to ordinary deletion', change => {
  const value = preview(), row = value.deleteReview.items[0];
  if (change === 'legacy-delete') row.mode = 'delete';
  if (change === 'keep-worktree') row.worktree = 'keep';
  if (change === 'changed-selection') value.selection.agentId = 'other';
  if (change === 'refused') row.status = 'refused';
  expect(() => deletePatchReviewCanonical(value)).toThrow('invalid_delete_patch_review');
});
