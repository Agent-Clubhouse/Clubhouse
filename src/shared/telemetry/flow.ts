/** The flow and step contract, and how one is observed. The main and renderer facades both use this. */
import type { ERROR_TYPES, Outcome, TelAttr } from './attributes';

export type ErrorType = (typeof ERROR_TYPES)[number];

export interface SpanHandle {
  set(...attrs: TelAttr[]): void;
}

export interface FlowOptions {
  attrs?: TelAttr[];
  /** Marks the flow `cancelled` if it aborts before `fn` settles. */
  signal?: AbortSignal;
}

/** Return-value classification for flows that fail without throwing. */
export type Classification = 'ok' | { error: ErrorType } | { outcome: Exclude<Outcome, 'error'> };

export interface FlowExtras<T> {
  classify?: (result: Awaited<T>) => Classification;
}

export const NOOP_SPAN: SpanHandle = { set: () => {} };

export function isPromiseLike<T>(value: unknown): value is PromiseLike<T> {
  return !!value && typeof (value as { then?: unknown }).then === 'function';
}

/** What a span records for `c`. A flow whose signal aborted is `cancelled`, whatever it returned or threw. */
export function outcomeOf(c: Classification, signal?: AbortSignal): { outcome: Outcome; errorType?: ErrorType } {
  if (signal?.aborted) return { outcome: 'cancelled' };
  if (c === 'ok') return { outcome: 'ok' };
  if ('error' in c) return { outcome: 'error', errorType: c.error };
  return { outcome: c.outcome };
}

/**
 * Run a span body and report how it ended: `settled` with its classification,
 * or `failed` with what it threw or rejected with. The caller gets the body's
 * own result, promise or error, unchanged.
 */
export function observeFlow<T>(
  run: () => T,
  extras: FlowExtras<T> | undefined,
  settled: (c: Classification) => void,
  failed: (err: unknown) => void,
): T {
  const classify = (r: Awaited<T>): Classification => {
    try {
      return extras?.classify ? extras.classify(r) : 'ok';
    } catch { /* telemetry-exempt: telemetry internals are best effort; preserve the existing fallback without recursive reporting */
      return 'ok';
    }
  };
  let result: T;
  try {
    result = run();
  } catch (err) {
    failed(err);
    throw err;
  }
  if (isPromiseLike<Awaited<T>>(result)) {
    void Promise.resolve(result).then((r) => settled(classify(r)), failed);
    return result;
  }
  settled(classify(result as Awaited<T>));
  return result;
}
