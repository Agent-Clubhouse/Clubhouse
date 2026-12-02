/** Original-review UI expiry notification. This does not submit, refresh or reconcile a command. */
import { useEffect, useState } from 'react';
import type { DeletePatchReviewTime } from './delete-patch-review-time';
export function useDeletePatchReviewTime(clock: DeletePatchReviewTime | undefined, enabled = true): number {
  const [revision, tick] = useState(0), remaining = clock?.remainingMs() ?? 0;
  useEffect(() => {
    if (!clock || !enabled) return;
    const value = clock.remainingMs(); if (value <= 0) return;
    const timer = setTimeout(() => tick(value => value + 1), Math.max(1, Math.ceil(value)));
    return () => clearTimeout(timer);
  }, [clock, enabled, revision]);
  return remaining;
}
