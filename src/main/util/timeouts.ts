/** Largest delay Node can represent without overflowing to a one millisecond timer. */
export const MAX_TIMEOUT_MS = 2_147_483_647;

/** One call waiting for its delay. A start while it waits keeps the wait it has. It never keeps the process alive. */
export function pendingCall(callback: () => void) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return {
    start(delayMs: number): void {
      if (timer !== undefined) return;
      timer = setTimeout(() => {
        timer = undefined;
        callback();
      }, delayMs);
      timer.unref?.();
    },
    clear(): void {
      if (timer !== undefined) clearTimeout(timer);
      timer = undefined;
    },
    isPending(): boolean { return timer !== undefined; },
  };
}

/** The time source and native timer calls a deadline runs on. */
export interface TimerClock {
  now(): number;
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

/**
 * One pending deadline. `schedule` keeps the earliest one requested; `reschedule` and
 * `restart` replace it, even with a later one.
 */
export function deadlineTimer(callback: () => void, options: {
  unref?: boolean;
  now?: () => number;
  /** Used instead of the global timers and `now`. */
  clock?: TimerClock;
  /** The longest single wait; a later deadline is reached in steps. */
  maxStepMs?: number;
  /** Call back after every wait, due or not, so the owner can look again and reschedule. */
  wakeEachStep?: boolean;
} = {}) {
  let timer: unknown;
  let due: number | undefined;
  let disposed = false;
  // Resolved on each call, so timers faked after this one was made still apply.
  const clock: TimerClock = options.clock ?? {
    now: options.now ?? (() => Date.now()),
    setTimeout: (fn, ms) => setTimeout(fn, ms),
    clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
  };
  const maxStepMs = Math.min(MAX_TIMEOUT_MS, options.maxStepMs ?? MAX_TIMEOUT_MS);
  const clear = (): void => {
    if (timer !== undefined) clock.clearTimeout(timer);
    timer = undefined;
    due = undefined;
  };
  const arm = (delayMs: number): number => {
    const step = Math.min(maxStepMs, Math.max(0, delayMs));
    timer = clock.setTimeout(() => {
      timer = undefined;
      if (!options.wakeEachStep && due !== undefined && clock.now() < due) { arm(due - clock.now()); return; }
      due = undefined;
      callback();
    }, step);
    if (options.unref) (timer as { unref?: () => void }).unref?.();
    return step;
  };
  const assertFinite = (dueAtMs: number): void => {
    if (!Number.isFinite(dueAtMs)) throw new RangeError('Deadline must be finite');
  };
  const reschedule = (dueAtMs: number): void => {
    assertFinite(dueAtMs);
    if (disposed) return;
    clear();
    due = dueAtMs;
    arm(dueAtMs - clock.now());
  };
  return {
    schedule(dueAtMs: number): void {
      assertFinite(dueAtMs);
      if (due !== undefined && due <= dueAtMs) return;
      reschedule(dueAtMs);
    },
    reschedule,
    /**
     * Replaces the deadline with one `delayMs` from now and returns the first wait armed
     * (0 once disposed). The delay is not validated: it behaves as `setTimeout` would.
     */
    restart(delayMs: number): number {
      if (disposed) return 0;
      clear();
      due = clock.now() + delayMs;
      return arm(delayMs);
    },
    clear,
    dispose(): void { clear(); disposed = true; },
  };
}

/** A relative wait, chunked without consulting the wall clock. */
function armDuration(ms: number, onFire: () => void, unref = false): () => void {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let remaining = Number.isFinite(ms) && ms > 0 ? ms : 0;
  let disposed = false;
  const arm = (): void => {
    if (disposed) return;
    const chunk = Math.min(MAX_TIMEOUT_MS, remaining);
    timer = setTimeout(() => {
      if (disposed) return;
      timer = undefined;
      remaining -= chunk;
      if (remaining > 0) arm();
      else onFire();
    }, chunk);
    if (unref) timer.unref?.();
  };
  arm();
  return () => {
    disposed = true;
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
  };
}

/** Always cancels the deadline, including when the operation rejects. */
export async function withTimeout<T>(operation: PromiseLike<T>, timeoutMs: number,
  timeoutError: () => unknown = () => new Error(`Timed out after ${timeoutMs}ms`),
  options: { unref?: boolean } = {}): Promise<T> {
  let rejectTimeout: (reason: unknown) => void = () => {};
  const timeout = new Promise<never>((_resolve, reject) => { rejectTimeout = reject; });
  const clear = armDuration(timeoutMs, () => {
    void Promise.resolve().then(timeoutError).then(rejectTimeout, rejectTimeout);
  }, options.unref);
  try {
    return await Promise.race([operation, timeout]);
  } finally {
    clear();
  }
}

/** Resolves to a fallback on timeout; operation rejections still propagate. */
export async function settleWithin<T, F = undefined>(operation: PromiseLike<T> | T, timeoutMs: number,
  fallback: F = undefined as F, options: { unref?: boolean } = {}): Promise<T | F> {
  let resolveTimeout: (value: F) => void = () => {};
  const timeout = new Promise<F>(resolve => { resolveTimeout = resolve; });
  const clear = armDuration(timeoutMs, () => resolveTimeout(fallback), options.unref);
  try {
    return await Promise.race([operation, timeout]);
  } finally { clear(); }
}
