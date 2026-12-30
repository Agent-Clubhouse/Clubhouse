import { assertRemoteManagementAuthority } from './remote-management-authority';
import { AsyncLocalStorage } from 'node:async_hooks';

/** Main-only guard retained through helper disposal and the final delete boundary. */
interface Review {
  guard: (projectPath: string, agentId: string) => Promise<void>;
  onEffect?: () => void;
  /** Synchronous refusal only: it can't approve what `guard` has not. */
  checkCurrent?: () => void;
}
const review = new AsyncLocalStorage<Review>();

export function withDeleteReview<T>(guard: Review['guard'], run: () => T, onEffect?: () => void, checkCurrent?: () => void): T {
  return review.run({ guard, onEffect, checkCurrent }, run);
}

export async function assertDeleteReview(projectPath: string, agentId: string): Promise<void> {
  await review.getStore()?.guard(projectPath, agentId);
  assertRemoteManagementAuthority();
}

export function hasDeleteReview(): boolean { return review.getStore() !== undefined; }

/**
 * Throws when authority or approval has lapsed since `assertDeleteReview`. Call it with no `await` between it
 * and the change it protects. It records no effect.
 */
export function assertDeleteReviewCurrent(): void {
  review.getStore()?.checkCurrent?.();
  assertRemoteManagementAuthority();
}

/** Called immediately before a stop, file removal or membership write can change anything. */
export function noteDeleteReviewEffect(): void {
  assertDeleteReviewCurrent();
  review.getStore()?.onEffect?.();
}
