import { tel } from '../telemetry/facade';
import { deadlineTimer } from '../util/timeouts';

export { deadlineTimer, MAX_TIMEOUT_MS, pendingCall, settleWithin, withTimeout, type TimerClock } from '../util/timeouts';

export interface Deferred<T = void> { promise: Promise<T>; resolve: (value: T) => void }

/** A promise resolved from outside it. */
export function deferred<T = void>(): Deferred<T> {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((settle) => { resolve = settle; });
  return { promise, resolve };
}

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

/** Symmetric fractional jitter, clamped to [0, cap], with attempts starting at zero. */
export function backoff(base: number, cap: number, jitter = 0, rng: () => number = () => Math.random()) {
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
  const deadline = deadlineTimer(() => {
    if (!interval.isRunning() || !awaitingPong) return;
    stop();
    options.onDead();
  }, { unref: options.unref ?? true });
  const interval = every(() => {
    if (!interval.isRunning() || awaitingPong) return;
    awaitingPong = true;
    deadline.schedule(Date.now() + options.pongTimeoutMs);
    // Arm first so a synchronous pong/stop can clear it. A failed ping must
    // also retire the deadline, while preserving native error propagation.
    try { options.ping(); } catch (err) {
      stop();
      throw err;
    }
  }, options.intervalMs, { unref: options.unref });
  function stop(): void { interval.stop(); deadline.clear(); awaitingPong = false; }
  return {
    start: interval.start,
    stop,
    markAlive(): void { awaitingPong = false; deadline.clear(); },
  };
}
