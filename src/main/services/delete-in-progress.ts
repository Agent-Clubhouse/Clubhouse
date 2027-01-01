/**
 * Whether an agent delete is running anywhere in this process. A delete is asked for, and approved, for named
 * agents only, so loading a project's agents must not save its own repairs meanwhile (#6823).
 */
import { AsyncLocalStorage } from 'node:async_hooks';

// Held work is no part of a delete, so it runs without any delete's review or remote authority.
const outsideAnyRequest = AsyncLocalStorage.snapshot();
let running = 0;
const held: Array<() => void> = [];

export function isDeleteRunning(): boolean { return running > 0; }

/** Run `work` once no delete is running: at once if none is. */
export function afterDeletes(work: () => void): void {
  if (running === 0) outsideAnyRequest(work);
  else held.push(work);
}

export async function duringDelete<T>(run: () => Promise<T>): Promise<T> {
  running++;
  try {
    return await run();
  } finally {
    if (--running === 0) for (const work of held.splice(0)) outsideAnyRequest(work);
  }
}

/** `change` as a delete: see {@link duringDelete}. */
export function asDelete<Args extends unknown[], Result>(change: (...args: Args) => Promise<Result>): (...args: Args) => Promise<Result> {
  return (...args) => duringDelete(() => change(...args));
}
