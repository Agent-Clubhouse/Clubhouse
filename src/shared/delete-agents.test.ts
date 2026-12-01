import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { canonical } from './canonical';
import { reviewApprovalView } from './approval-routing';
import { deleteReviewError, type DeleteAgentsReview } from './delete-agents';
const item = { index: 0, requestedProject: '/work', requestedAgent: 'a', status: 'ready' as const, worktree: 'delete' as const, helpers: 'keep' as const, force: false, helperTargets: [] };
const legacy: DeleteAgentsReview = { items: [item] };
const digest = (review: DeleteAgentsReview, toolName = 'delete_agents') => reviewApprovalView({ requestId: 'gr_1', deleteReview: review, toolName })?.canonical;
describe('delete-review mode compatibility', () => {
  it('keeps legacy canonical bytes and digest, including explicit plain delete', () => {
    const golden = canonical({ requestId: 'gr_1', deleteReview: legacy });
    expect(digest(legacy)).toBe(golden);
    expect(digest({ items: [{ ...item, mode: 'delete' }] })).toBe(golden);
    expect(createHash('sha256').update(golden).digest('hex')).toBe('0902c1bf9a1efbb94536773e9153950f6d6c3d0bfb9d0f4d8f71cd7e2624f5e4');
  });
  it('binds save-patch only on the new executor operation', () => {
    const patch: DeleteAgentsReview = { items: [{ ...item, mode: 'save-patch' }] };
    expect(deleteReviewError(patch, 'agent.deleteWithPatch')).toBeNull();
    expect(digest(patch, 'agent.deleteWithPatch')).toContain('"mode":"save-patch"');
    expect(digest(patch)).toBeUndefined();
    expect(deleteReviewError(patch, 'delete_agent')).toBe('invalid_review');
    expect(digest(patch, 'agent.deleteWithPatch')).not.toBe(digest(legacy));
  });
  it.each(['save-patch', 'delete', 'other'])('rejects mode %s for worktree keep', (mode) => {
    expect(deleteReviewError({ items: [{ ...item, worktree: 'keep', mode }] } as DeleteAgentsReview, 'agent.deleteWithPatch')).toBe('invalid_review');
  });
  it('rejects unknown mode and malformed review items', () => {
    expect(deleteReviewError({ items: [{ ...item, mode: 'other' }] } as unknown as DeleteAgentsReview, 'agent.deleteWithPatch')).toBe('invalid_review');
    expect(deleteReviewError({ items: [null] } as unknown as DeleteAgentsReview)).toBe('invalid_review');
  });
});

it('handles malformed relay review item arrays without throwing', async () => {
  const { hasSavePatchReview } = await import('./delete-agents');
  for (const value of [undefined, {}, { items: null }, { items: {} }, { items: [null] }]) {
    expect(hasSavePatchReview(value as DeleteAgentsReview | undefined)).toBe(false);
  }
  expect(hasSavePatchReview({ items: [{ ...item, mode: 'save-patch' }] })).toBe(true);
});
