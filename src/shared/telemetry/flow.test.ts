import { describe, expect, it, vi } from 'vitest';
import { isPromiseLike, NOOP_SPAN, observeFlow, outcomeOf, type Classification } from './flow';

describe('telemetry flow helpers', () => {
  it('provides a callable no-op span', () => {
    expect(NOOP_SPAN.set()).toBeUndefined();
    expect(NOOP_SPAN.set({ key: 'count', kind: 'int', value: 3 })).toBeUndefined();
  });

  it('recognizes native promises, object thenables and callable thenables without invoking them', () => {
    const then = vi.fn();
    for (const value of [Promise.resolve(1), { then }, Object.assign(() => 1, { then })]) {
      expect(isPromiseLike(value)).toBe(true);
    }
    expect(then).not.toHaveBeenCalled();
    for (const value of [null, undefined, 0, 1, true, '', 'ok', {}, () => 1, { then: 123 }]) {
      expect(isPromiseLike(value)).toBe(false);
    }
  });

  it('distinguishes errors from explicit non-error outcomes on a live signal', () => {
    const { signal } = new AbortController();
    expect(outcomeOf('ok')).toStrictEqual({ outcome: 'ok' });
    expect(outcomeOf({ error: 'timeout' }, signal)).toStrictEqual({ outcome: 'error', errorType: 'timeout' });
    expect(outcomeOf({ error: 'write_failed' })).toStrictEqual({ outcome: 'error', errorType: 'write_failed' });
    expect(outcomeOf({ outcome: 'cancelled' }, signal)).toStrictEqual({ outcome: 'cancelled' });
    expect(outcomeOf({ outcome: 'skipped' }, signal)).toStrictEqual({ outcome: 'skipped' });
  });

  it('lets cancellation override every classification without retaining an error type', () => {
    const controller = new AbortController();
    controller.abort();
    const results: Classification[] = ['ok', { error: 'timeout' }, { outcome: 'skipped' }];
    for (const result of results) expect(outcomeOf(result, controller.signal)).toStrictEqual({ outcome: 'cancelled' });
  });
});

describe('observeFlow', () => {
  function observer() {
    const classify = vi.fn((_value: unknown): Classification => ({ error: 'timeout' }));
    return { classify, settled: vi.fn(), failed: vi.fn() };
  }

  it('runs and classifies synchronously, returning the original value', () => {
    const { classify, settled, failed } = observer();
    const value = { ok: false };
    const run = vi.fn(() => value);
    expect(observeFlow(run, { classify }, settled, failed)).toBe(value);
    expect(run).toHaveBeenCalledTimes(1);
    expect(classify).toHaveBeenCalledExactlyOnceWith(value);
    expect(settled).toHaveBeenCalledExactlyOnceWith({ error: 'timeout' });
    expect(failed).not.toHaveBeenCalled();
  });

  it('falls back to success when classification is absent or throws', () => {
    const classify = vi.fn(() => { throw new Error('Telemetry failed'); });
    for (const extras of [undefined, {}, { classify }]) {
      const { settled, failed } = observer();
      expect(observeFlow(() => 0, extras, settled, failed)).toBe(0);
      expect(settled).toHaveBeenCalledExactlyOnceWith('ok');
      expect(failed).not.toHaveBeenCalled();
    }
    expect(classify).toHaveBeenCalledOnce();
  });

  it('reports and rethrows the exact synchronous failure without classifying it', () => {
    const { classify, settled, failed } = observer();
    const error = new Error('Body failed');
    let thrown: unknown;
    try { observeFlow(() => { throw error; }, { classify }, settled, failed); } catch (err) { thrown = err; }
    expect(thrown).toBe(error);
    expect(failed).toHaveBeenCalledOnce();
    expect(failed.mock.calls[0][0]).toBe(error);
    expect(classify).not.toHaveBeenCalled();
    expect(settled).not.toHaveBeenCalled();
  });

  it.each(['promise', 'thenable'])('returns the original %s before classifying its fulfillment', async kind => {
    const { classify, settled, failed } = observer();
    const value = { ok: false };
    const promise = Promise.resolve(value);
    const result = kind === 'promise' ? promise : { then: promise.then.bind(promise) };
    expect(observeFlow(() => result, { classify }, settled, failed)).toBe(result);
    expect(settled).not.toHaveBeenCalled();
    expect(classify).not.toHaveBeenCalled();
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(classify).toHaveBeenCalledExactlyOnceWith(value);
    expect(settled).toHaveBeenCalledExactlyOnceWith({ error: 'timeout' });
    expect(failed).not.toHaveBeenCalled();
  });

  it.each(['promise', 'thenable'])('reports the original rejection without settling or replacing the %s', async kind => {
    const { classify, settled, failed } = observer();
    const reason = new Error('Async body failed');
    const promise = Promise.reject(reason);
    const result = kind === 'promise' ? promise : { then: promise.then.bind(promise) };
    const observed = observeFlow(() => result, { classify }, settled, failed);
    expect(failed).not.toHaveBeenCalled();
    await expect(Promise.resolve(observed)).rejects.toBe(reason);
    expect(observed).toBe(result);
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(failed).toHaveBeenCalledOnce();
    expect(failed.mock.calls[0][0]).toBe(reason);
    expect(classify).not.toHaveBeenCalled();
    expect(settled).not.toHaveBeenCalled();
  });
});
