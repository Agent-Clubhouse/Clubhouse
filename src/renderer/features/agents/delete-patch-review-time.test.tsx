/** Independent renderer latch, using a modeled host response only; no shared DTO/host edit. */
import { act, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { captureDeletePatchReviewTime, type DeletePatchReviewTime } from './delete-patch-review-time';
import { useDeletePatchReviewTime } from './use-delete-patch-review-time';
beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(1_800_000_000_000); });
afterEach(() => vi.useRealTimers());
it.each([-86400000, 86400000])('consumes host remaining independently of controller wall skew %d and later wall correction', skew => {
  const response = { expiresAt: Date.now() - skew + 300_000, remainingMs: 300_000 }, clock = captureDeletePatchReviewTime(response.remainingMs);
  expect(clock.remainingMs()).toBe(300_000); vi.setSystemTime(Date.now() + skew); expect(clock.remainingMs()).toBe(300_000);
  vi.advanceTimersByTime(30_000); expect(clock.remainingMs()).toBe(270_000); response.remainingMs = 300_000; response.expiresAt += 86400000;
  expect(clock.remainingMs()).toBe(270_000); vi.setSystemTime(Date.now() - 2 * skew); expect(clock.remainingMs()).toBe(270_000);
  vi.advanceTimersByTime(270_000); expect(clock.remainingMs()).toBe(0); vi.setSystemTime(1); expect(clock.remainingMs()).toBe(0);
});
it.each([undefined, null, -1, 300001, 1.5, NaN, Infinity, '300000'])('refuses malformed/missing relative evidence %s without a host-wall fallback', budget => {
  expect(() => captureDeletePatchReviewTime(budget)).toThrow('relative_review_time_unavailable');
});
it('zero budget is expired and reads cannot renew it', () => { const clock = captureDeletePatchReviewTime(0); expect(clock.remainingMs()).toBe(0); vi.advanceTimersByTime(1); expect(clock.remainingMs()).toBe(0); });
it('a regressing/nonfinite purported monotonic source retires permanently', () => {
  let now = 100; const clock = captureDeletePatchReviewTime(300_000, () => now); now = 200; expect(clock.remainingMs()).toBe(299900);
  now = 50; expect(clock.remainingMs()).toBe(0); now = 1000; expect(clock.remainingMs()).toBe(0);
  const invalid = captureDeletePatchReviewTime(300_000, () => NaN); expect(invalid.remainingMs()).toBe(0);
});
function View({ clock, label = '' }: { clock: DeletePatchReviewTime; label?: string }) {
  const remaining = useDeletePatchReviewTime(clock); return <><span>{label}</span><button disabled={remaining <= 0}>Submit modeled review</button><p>{remaining > 0 ? 'original budget live' : 'original budget expired'}</p></>;
}
it('rerender and remount consume the same response latch, with expiry notification and no fresh budget', async () => {
  const clock = captureDeletePatchReviewTime(3000), view = render(<View clock={clock} />);
  expect(screen.getByRole('button')).toBeEnabled(); await act(() => vi.advanceTimersByTimeAsync(1000)); view.rerender(<View clock={clock} label="unrelated rerender" />);
  expect(clock.remainingMs()).toBe(2000); view.unmount(); await act(() => vi.advanceTimersByTimeAsync(1000)); render(<View clock={clock} />);
  expect(clock.remainingMs()).toBe(1000); expect(screen.getByRole('button')).toBeEnabled(); vi.setSystemTime(Date.now() - 86400000);
  await act(() => vi.advanceTimersByTimeAsync(1000)); expect(screen.getByRole('button')).toBeDisabled(); expect(screen.getByText('original budget expired')).toBeInTheDocument();
});
