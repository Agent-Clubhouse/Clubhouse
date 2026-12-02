/**
 * Observation only (#4011): which Ask first outcomes happened while a call ran. Never changes an
 * outcome, places a request or answers one. Lets a federation receiver say a call stopped at Ask first.
 */
import { AsyncLocalStorage } from 'node:async_hooks';

export type ObservedAskOutcome = 'approved' | 'asked' | 'refused';
const observers = new AsyncLocalStorage<ObservedAskOutcome[]>();

export function noteAskOutcome(kind: ObservedAskOutcome): void { observers.getStore()?.push(kind); }

export async function observeAskOutcomes<T>(run: () => Promise<T>): Promise<{ value: T; outcomes: ReadonlyArray<ObservedAskOutcome> }> {
  const outcomes: ObservedAskOutcome[] = [];
  const value = await observers.run(outcomes, run);
  return { value, outcomes: [...outcomes] };
}
