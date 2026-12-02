/** Renderer-only consumption of one host-issued review budget. Never a host authority check. */
export interface DeletePatchReviewTime { remainingMs(): number }
const MAX_REVIEW_MS = 5 * 60_000;
/** Capture once per original review response. Rerenders/remounts keep this same
 * latch; an absolute host wall timestamp never enters the local calculation. */
export function captureDeletePatchReviewTime(budget: unknown, now = () => performance.now()): DeletePatchReviewTime {
  if (!Number.isSafeInteger(budget) || (budget as number) < 0 || (budget as number) > MAX_REVIEW_MS) throw new Error('delete_patch_relative_review_time_unavailable');
  let remaining = budget as number, previous = now(), retired = !Number.isFinite(previous);
  return Object.freeze({ remainingMs() {
    const current = now();
    if (retired || !Number.isFinite(current) || current < previous) { retired = true; return 0; }
    remaining = Math.max(0, remaining - (current - previous)); previous = current;
    return remaining;
  } });
}
