/**
 * Keeps Forget everything and memory saves apart (#6754).
 *
 * A save is one whole read-then-write job, run through {@link withMemoryWork}.
 * Any number run at once. A reset runs alone, through {@link withMemoryReset}:
 * it waits for the jobs under way, holds the ones that come after it, and lets
 * them go when it ends, whether it worked or failed after starting.
 *
 * A held job was usually composed from memory as it was before the reset, so
 * by default it is dropped with {@link MemoryWasResetError}. One that builds
 * what it writes from what is there when it runs asks to run after the reset.
 *
 * Order, so nothing can wait on itself: the gate comes first, then a page's
 * own lock. A job never waits for the Dispatcher service's queue, whose work
 * can itself be held here; a reset rewrites the instructions after it lets go.
 *
 * An agent editing the files itself doesn't pass through here.
 */
import { AsyncLocalStorage } from 'async_hooks';

export class MemoryWasResetError extends Error {
  constructor() {
    super('Memory was just reset, so this was not saved. Read memory again before writing.');
    this.name = 'MemoryWasResetError';
  }
}

/** The job this code runs in. Closed once it ends, so work it left behind is a job of its own. */
const currentJob = new AsyncLocalStorage<{ open: boolean }>();
let underWay = 0;
/** Set while a reset waits or runs; resolves when it ends. */
let reset: Promise<void> | null = null;
/** How many resets have ended, whether they worked or not. */
let ended = 0;
/** The waiting reset's wake-up, called when the last job under way ends. */
let onIdle: (() => void) | null = null;

async function runJob<T>(job: () => Promise<T>): Promise<T> {
  const self = { open: true };
  underWay++;
  try {
    return await currentJob.run(self, job);
  } finally {
    self.open = false;
    if (--underWay === 0) onIdle?.();
  }
}

/** A mark for a save that waits its turn before it gets here: pass it as `since`, so a reset that ended meanwhile drops it too. */
export function memoryMark(): number {
  return ended;
}

/**
 * Run one whole save. A job started inside another belongs to it and is never
 * held. `afterReset` says what happens to one a reset held: `drop` rejects
 * with MemoryWasResetError, `run` runs it once the reset is over. With
 * `since`, a reset that ended after that mark drops it as well.
 */
export async function withMemoryWork<T>(job: () => Promise<T>, options: { afterReset?: 'drop' | 'run'; since?: number } = {}): Promise<T> {
  if (!currentJob.getStore()?.open && reset) {
    const mark = ended;
    while (reset) await reset;
    if (ended !== mark && options.afterReset !== 'run') throw new MemoryWasResetError();
  }
  if (options.since !== undefined && options.since !== ended) throw new MemoryWasResetError();
  return runJob(job);
}

/** Run alone after active saves finish. Deferred resets call begin after their final checks.
 * If the checks refuse, waiting saves resume with their original memory mark.
 */
export async function withMemoryReset<T>(work: (begin: () => void) => Promise<T>, options: { deferReset?: boolean } = {}): Promise<T> {
  if (currentJob.getStore()?.open) throw new Error('Memory can\'t be reset from inside a save.');
  while (reset) await reset;
  let release!: () => void;
  reset = new Promise<void>((resolve) => { release = resolve; });
  let started = !options.deferReset;
  try {
    while (underWay > 0) await new Promise<void>((resolve) => { onIdle = resolve; });
    onIdle = null;
    return await runJob(() => work(() => { started = true; }));
  } finally {
    onIdle = null;
    reset = null;
    if (started) ended++;
    release();
  }
}
