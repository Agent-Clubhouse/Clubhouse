/**
 * Whether an agent delete is running anywhere in this process. A delete is asked for, and approved, for named
 * agents only, so loading a project's agents must not save its own repairs meanwhile (#6823).
 */
import { AsyncLocalStorage } from 'node:async_hooks';

// Held work is no part of a delete, so it runs without any delete's review or remote authority.
const outsideAnyRequest = AsyncLocalStorage.snapshot();
let running = 0;
const held: Array<() => void> = [];
const recoveryEffects = new Set<Promise<void>>();
const deleteWaiters = new Set<() => void>();

export function isDeleteRunning(): boolean { return running > 0; }

/** Run `work` once no delete is running: at once if none is. */
export function afterDeletes(work: () => void): void {
  if (running === 0) outsideAnyRequest(work);
  else held.push(work);
}

export function waitForDeletes(): Promise<void> {
  return new Promise<void>(afterDeletes);
}

/** Admit a recovery effect at its mutation boundary. The next delete waits for admitted effects to settle. */
export function tryBeginRecoveryEffect(): (() => void) | undefined {
  if (isDeleteRunning()) return;
  let resolve!: () => void;
  const effect = new Promise<void>(finish => { resolve = finish; });
  recoveryEffects.add(effect);
  return () => {
    recoveryEffects.delete(effect);
    resolve();
  };
}

export async function withRecoveryEffect<T>(work: () => T | Promise<T>): Promise<T> {
  let finish = tryBeginRecoveryEffect();
  while (!finish) {
    await waitForDeletes();
    finish = tryBeginRecoveryEffect();
  }
  try { return await work(); }
  finally { finish(); }
}

/** Initialization can wait for recovery while idle. Release its readers once a delete is requested. */
export async function waitForRecoveryOrDelete(recovery: Promise<void>): Promise<void> {
  if (isDeleteRunning()) return;
  let release!: () => void;
  const deleteStarted = new Promise<void>(resolve => { release = resolve; });
  deleteWaiters.add(release);
  try { await Promise.race([recovery, deleteStarted]); }
  finally { deleteWaiters.delete(release); }
}

export async function duringDelete<T>(run: () => Promise<T>): Promise<T> {
  // Register the delete before draining so further background effects yield to it.
  if (++running === 1) for (const ready of deleteWaiters) ready();
  try {
    if (recoveryEffects.size) await Promise.all(recoveryEffects);
    return await run();
  } finally {
    if (--running === 0) for (const work of held.splice(0)) afterDeletes(work);
  }
}

/** `change` as a delete: see {@link duringDelete}. */
export function asDelete<Args extends unknown[], Result>(change: (...args: Args) => Promise<Result>): (...args: Args) => Promise<Result> {
  return (...args) => duringDelete(() => change(...args));
}
