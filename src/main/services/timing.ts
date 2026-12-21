import { tel } from '../telemetry/facade';

/** Largest delay Node can represent without overflowing to a one millisecond timer. */
export const MAX_TIMEOUT_MS = 2_147_483_647;

/** An interval whose callback retains native setInterval error propagation. */
export function every(callback: () => void | Promise<unknown>, intervalMs: number,
  options: { unref?: boolean; onError?: (err: unknown) => void } = {}) {
  let timer: ReturnType<typeof setInterval> | undefined;
  return {
    start(): void {
      if (timer !== undefined) return;
      timer = setInterval(() => {
        const result = callback();
        if (result && typeof result.then === 'function') {
          void result.then(undefined, (err: unknown) => {
            if (options.onError) options.onError(err);
            else tel.exception(err, { origin: 'main', handled: true });
          });
        }
      }, intervalMs);
      if (options.unref !== false) timer.unref?.();
    },
    stop(): void {
      if (timer !== undefined) clearInterval(timer);
      timer = undefined;
    },
    isRunning(): boolean { return timer !== undefined; },
  };
}

/** Keeps the earliest requested deadline; clear permits scheduling a later one. */
export function deadlineTimer(callback: () => void, options: { unref?: boolean; now?: () => number } = {}) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let due: number | undefined;
  let disposed = false;
  const now = options.now ?? Date.now;
  const clear = (): void => {
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
    due = undefined;
  };
  const arm = (): void => {
    if (due === undefined) return;
    timer = setTimeout(() => {
      timer = undefined;
      if (due !== undefined && now() < due) { arm(); return; }
      due = undefined;
      callback();
    }, Math.min(MAX_TIMEOUT_MS, Math.max(0, due - now())));
    if (options.unref) timer.unref?.();
  };
  return {
    schedule(dueAtMs: number): void {
      if (!Number.isFinite(dueAtMs)) throw new RangeError('Deadline must be finite');
      if (disposed || (due !== undefined && due <= dueAtMs)) return;
      clear();
      due = dueAtMs;
      arm();
    },
    clear,
    dispose(): void { clear(); disposed = true; },
  };
}

/** Always cancels the deadline, including when the operation rejects. */
export async function withTimeout<T>(operation: PromiseLike<T>, timeoutMs: number,
  timeoutError: () => unknown = () => new Error(`Timed out after ${timeoutMs}ms`)): Promise<T> {
  const timer = deadlineTimer(() => {
    void Promise.resolve().then(timeoutError).then(rejectTimeout, rejectTimeout);
  });
  let rejectTimeout: (reason: unknown) => void = () => {};
  const timeout = new Promise<never>((_resolve, reject) => { rejectTimeout = reject; });
  try {
    timer.schedule(Date.now() + timeoutMs);
    return await Promise.race([operation, timeout]);
  } finally {
    timer.dispose();
  }
}

/** Symmetric fractional jitter, clamped to [0, cap], with attempts starting at zero. */
export function backoff(base: number, cap: number, jitter = 0, rng: () => number = Math.random) {
  if (!Number.isFinite(base) || !Number.isFinite(cap) || base < 0 || cap < base
    || !Number.isFinite(jitter) || jitter < 0 || jitter > 1) throw new RangeError('Invalid backoff bounds');
  return (attempt: number): number => {
    if (!Number.isInteger(attempt) || attempt < 0) throw new RangeError('Invalid backoff attempt');
    const delay = Math.min(cap, base === 0 ? 0 : base * 2 ** attempt);
    const sample = jitter === 0 ? 0.5 : rng();
    if (!Number.isFinite(sample) || sample < 0 || sample > 1) throw new RangeError('RNG must return a value in [0, 1]');
    return Math.min(cap, Math.max(0, delay * (1 + jitter * (2 * sample - 1))));
  };
}

/** One outstanding ping at a time; a missed pong stops the helper before onDead. */
export function socketLiveness(options: {
  ping: () => void; onDead: () => void; intervalMs: number; pongTimeoutMs: number; unref?: boolean;
}) {
  let awaitingPong = false;
  const deadline = deadlineTimer(() => { stop(); options.onDead(); }, { unref: options.unref ?? true });
  const interval = every(() => {
    if (awaitingPong) return;
    awaitingPong = true;
    deadline.schedule(Date.now() + options.pongTimeoutMs);
    options.ping();
  }, options.intervalMs, { unref: options.unref });
  function stop(): void { interval.stop(); deadline.clear(); awaitingPong = false; }
  return {
    start: interval.start,
    stop,
    markAlive(): void { awaitingPong = false; deadline.clear(); },
  };
}
