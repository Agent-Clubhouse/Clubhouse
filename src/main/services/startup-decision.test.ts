import { afterEach, describe, expect, it, vi } from 'vitest';
import { coordinateStartupDecision } from './startup-decision';
const deferred = <T>() => { let resolve!: (value: T) => void, reject!: (error: Error) => void; const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; };
afterEach(() => vi.useRealTimers());

describe('pre-dialog startup coordinator with inert lifecycle callbacks', () => {
  it.each([true, false])('shows the human prompt without waiting for bind, and awaits owned teardown before continuing (%s)', async choice => {
    const answer = deferred<boolean>(), listen = deferred<void>(), closing = deferred<void>();
    const calls: string[] = [], resumed = vi.fn(), close = vi.fn(() => closing.promise);
    const pending = coordinateStartupDecision({
      prompt: async () => { calls.push('prompt'); return answer.promise; },
      openStatus: signal => { calls.push('listen'); expect(signal.aborted).toBe(false); return { ready: listen.promise, close }; },
    }).then(value => { resumed(value); return value; });
    expect(calls).toEqual(['prompt', 'listen']); expect(resumed).not.toHaveBeenCalled();
    listen.resolve(); answer.resolve(choice); await vi.waitFor(() => expect(close).toHaveBeenCalledOnce());
    expect(resumed).not.toHaveBeenCalled(); closing.resolve(); expect(await pending).toBe(choice); expect(close).toHaveBeenCalledOnce();
  });
  it('bounds a stalled bind without timing out or choosing for the human', async () => {
    vi.useFakeTimers();
    const answer = deferred<boolean>(), listen = deferred<void>(), close = vi.fn(async () => {});
    let status!: AbortSignal;
    const continued = vi.fn();
    const pending = coordinateStartupDecision({ prompt: () => answer.promise,
      openStatus: signal => { status = signal; return { ready: listen.promise, close }; }, setupTimeoutMs: 1000 }).then(continued);
    await vi.advanceTimersByTimeAsync(1000);
    expect(status.aborted).toBe(true); expect(close).toHaveBeenCalledOnce(); expect(continued).not.toHaveBeenCalled();
    listen.resolve(); await Promise.resolve(); expect(status.aborted).toBe(true);
    answer.resolve(true); await pending; expect(continued).toHaveBeenCalledExactlyOnceWith(true);
  });
  it.each(['throw', 'reject'] as const)('keeps the prompt usable after listener %s', async failure => {
    const answer = deferred<boolean>(), close = vi.fn(async () => {});
    const pending = coordinateStartupDecision({ prompt: () => answer.promise, openStatus: () => {
      if (failure === 'throw') throw new Error('private listener error');
      return { ready: Promise.reject(new Error('private bind error')), close };
    } });
    answer.resolve(false); expect(await pending).toBe(false);
    if (failure === 'reject') expect(close).toHaveBeenCalledOnce();
  });
  it('retires original decision authority on quit and rejects a later normal response', async () => {
    const answer = deferred<boolean>(), controller = new AbortController(), continued = vi.fn();
    let assertCurrent!: () => void, status!: AbortSignal;
    const close = vi.fn(async () => {});
    const pending = coordinateStartupDecision({ signal: controller.signal, prompt: current => { assertCurrent = current; return answer.promise; },
      openStatus: signal => { status = signal; return { ready: Promise.resolve(), close }; } }).then(continued);
    const refused = expect(pending).rejects.toThrow('startup_decision_retired');
    controller.abort(); await refused; answer.resolve(false); await Promise.resolve();
    expect(status.aborted).toBe(true); expect(assertCurrent).toThrow('startup_decision_retired');
    expect(close).toHaveBeenCalledOnce(); expect(continued).not.toHaveBeenCalled();
  });
  it('does not continue on prompt rejection or uncertain teardown', async () => {
    const close = vi.fn(async () => {});
    await expect(coordinateStartupDecision({ prompt: async () => { throw new Error('no human answer'); }, openStatus: () => ({ ready: Promise.resolve(), close }) })).rejects.toThrow('no human answer');
    expect(close).toHaveBeenCalledOnce();
    await expect(coordinateStartupDecision({ prompt: async () => true, openStatus: () => ({ ready: Promise.resolve(), close: async () => { throw new Error('port not released'); } }) })).rejects.toThrow('port not released');
  });
});
