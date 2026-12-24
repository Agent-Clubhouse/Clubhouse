import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { tel } from '../telemetry/facade';
import { APP_UPDATE_CHECK_INTERVAL_MS, PLUGIN_UPDATE_CHECK_INTERVAL_MS } from './update-check-intervals';

vi.mock('../telemetry/facade', () => ({ tel: { exception: vi.fn() } }));
import { backoff, deadlineTimer, every, MAX_TIMEOUT_MS, pendingCall, socketLiveness, withTimeout, settleWithin } from './timing';

beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(0);
  vi.mocked(tel.exception).mockImplementation(() => {}); });
afterEach(() => { vi.useRealTimers(); });

describe('deadlineTimer', () => {
  it('caps long deadlines and rearms until due', () => {
    const fire = vi.fn();
    const timer = deadlineTimer(fire);
    timer.schedule(MAX_TIMEOUT_MS + 50);
    vi.advanceTimersByTime(MAX_TIMEOUT_MS);
    expect(fire).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(1);
    vi.advanceTimersByTime(50);
    expect(fire).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });
  it('keeps earliest deadlines, supports clear, and permanently disposes', () => {
    const fire = vi.fn();
    const timer = deadlineTimer(fire);
    timer.schedule(100); timer.schedule(200); timer.schedule(50);
    vi.advanceTimersByTime(50);
    expect(fire).toHaveBeenCalledTimes(1);
    timer.schedule(60); timer.clear();
    vi.advanceTimersByTime(50);
    expect(fire).toHaveBeenCalledTimes(1);
    timer.schedule(200); timer.dispose(); timer.schedule(150);
    expect(vi.getTimerCount()).toBe(0);
  });
  it('rejects invalid deadlines and schedules past deadlines immediately', () => {
    const fire = vi.fn();
    const timer = deadlineTimer(fire);
    expect(() => timer.schedule(Infinity)).toThrow(RangeError);
    timer.schedule(-1); vi.advanceTimersByTime(0);
    expect(fire).toHaveBeenCalledOnce();
  });
});

describe('pendingCall', () => {
  it('keeps the wait it has, and can start again from its own callback', () => {
    const pendingInside: boolean[] = [];
    const call = pendingCall(() => {
      pendingInside.push(call.isPending());
      if (pendingInside.length === 1) call.start(10);
    });
    call.start(50); call.start(20);
    expect(call.isPending()).toBe(true);
    vi.advanceTimersByTime(49);
    expect(pendingInside).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(pendingInside).toEqual([false]);
    vi.advanceTimersByTime(10);
    expect(pendingInside).toEqual([false, false]);
    expect(call.isPending()).toBe(false);
  });

  it('clears, starts afresh after a clear, and never keeps the process alive', () => {
    const fire = vi.fn();
    const unref = vi.fn();
    const set = vi.spyOn(globalThis, 'setTimeout');
    const call = pendingCall(fire);
    call.clear();
    call.start(20); call.clear();
    expect(call.isPending()).toBe(false);
    vi.advanceTimersByTime(20);
    expect(fire).not.toHaveBeenCalled();
    set.mockReturnValueOnce({ unref } as never);
    call.start(30);
    expect(set).toHaveBeenLastCalledWith(expect.any(Function), 30);
    expect(unref).toHaveBeenCalledOnce();
    set.mockRestore();
  });
});

describe('deadlineTimer replacement', () => {
  it('replaces the pending deadline with a later or earlier one', () => {
    const fire = vi.fn();
    const timer = deadlineTimer(fire);
    timer.schedule(50); timer.reschedule(100);
    vi.advanceTimersByTime(99);
    expect(fire).not.toHaveBeenCalled();
    timer.reschedule(200); timer.reschedule(120);
    expect(vi.getTimerCount()).toBe(1);
    vi.advanceTimersByTime(21);
    expect(fire).toHaveBeenCalledOnce();
    expect(() => timer.reschedule(Infinity)).toThrow(RangeError);
  });

  it('restarts from now and returns the first wait armed', () => {
    const fire = vi.fn();
    const timer = deadlineTimer(fire, { maxStepMs: 60 });
    expect(timer.restart(20)).toBe(20);
    expect(timer.restart(150)).toBe(60);
    expect(vi.getTimerCount()).toBe(1);
    vi.advanceTimersByTime(149);
    expect(fire).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(fire).toHaveBeenCalledOnce();
    expect(timer.restart(-5)).toBe(0);
    vi.advanceTimersByTime(0);
    expect(fire).toHaveBeenCalledTimes(2);
  });

  it('keeps the earliest deadline against a restarted one', () => {
    const fire = vi.fn();
    const timer = deadlineTimer(fire);
    timer.restart(50); timer.schedule(100);
    vi.advanceTimersByTime(50);
    expect(fire).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('calls back after every step when asked, without rearming by itself', () => {
    const fire = vi.fn();
    const timer = deadlineTimer(fire, { maxStepMs: 60, wakeEachStep: true });
    timer.restart(150);
    vi.advanceTimersByTime(60);
    expect(fire).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('runs on an injected clock, waking even when that clock has not moved', () => {
    let at = 1_000;
    const pending = new Map<number, () => void>();
    let seq = 0;
    const clock = {
      now: () => at,
      setTimeout: vi.fn<(fn: () => void, ms: number) => unknown>(),
      clearTimeout: (handle: unknown) => { pending.delete(handle as number); },
    };
    clock.setTimeout.mockImplementation((fn) => { pending.set(++seq, fn); return seq; });
    const run = (): void => {
      for (const [id, fn] of [...pending]) { pending.delete(id); fn(); }
    };
    const due = vi.fn();
    const steady = deadlineTimer(due, { clock, unref: true });
    steady.reschedule(1_500);
    expect(clock.setTimeout).toHaveBeenLastCalledWith(expect.any(Function), 500);
    at = 1_200; run();
    expect(due).not.toHaveBeenCalled();
    expect(clock.setTimeout).toHaveBeenLastCalledWith(expect.any(Function), 300);
    at = 1_500; run();
    expect(due).toHaveBeenCalledOnce();
    const woke = vi.fn();
    const stepping = deadlineTimer(woke, { clock, wakeEachStep: true });
    stepping.restart(500); run();
    expect(woke).toHaveBeenCalledOnce();
    stepping.restart(500); stepping.clear();
    expect(pending.size).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('follows timers faked after it was created', () => {
    vi.useRealTimers();
    const fire = vi.fn();
    const timer = deadlineTimer(fire);
    vi.useFakeTimers({ now: 0 });
    timer.reschedule(100);
    vi.advanceTimersByTime(100);
    expect(fire).toHaveBeenCalledOnce();
  });

  it('ignores replacements once disposed', () => {
    const timer = deadlineTimer(() => {});
    timer.dispose();
    timer.reschedule(100);
    expect(timer.restart(100)).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('withTimeout', () => {
  it('clears resolved and rejected operation timers', async () => {
    await expect(withTimeout(Promise.resolve(42), 100)).resolves.toBe(42);
    expect(vi.getTimerCount()).toBe(0);
    await expect(withTimeout(Promise.reject(new Error('operation')), 100)).rejects.toThrow('operation');
    expect(vi.getTimerCount()).toBe(0);
  });
  it('rejects on timeout and clears its timer', async () => {
    const result = withTimeout(new Promise<never>(() => {}), 100);
    const assertion = expect(result).rejects.toThrow('Timed out after 100ms');
    await vi.advanceTimersByTimeAsync(100);
    await assertion;
    expect(vi.getTimerCount()).toBe(0);
  });
  it('uses a custom rejection reason', async () => {
    const result = withTimeout(new Promise<never>(() => {}), 1, () => 'custom');
    const assertion = expect(result).rejects.toBe('custom');
    await vi.advanceTimersByTimeAsync(1); await assertion;
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('every', () => {
  it('starts and stops idempotently and can restart', () => {
    const fire = vi.fn(); const timer = every(fire, 10);
    expect(timer.isRunning()).toBe(false);
    timer.start(); timer.start();
    expect(timer.isRunning()).toBe(true);
    vi.advanceTimersByTime(20); expect(fire).toHaveBeenCalledTimes(2);
    timer.stop(); timer.stop(); vi.advanceTimersByTime(20);
    expect(fire).toHaveBeenCalledTimes(2);
    expect(timer.isRunning()).toBe(false);
    timer.start(); vi.advanceTimersByTime(10); timer.stop();
    expect(fire).toHaveBeenCalledTimes(3);
  });
  it('unrefs by default and allows opting out', () => {
    const set = vi.fn(globalThis.setInterval);
    vi.stubGlobal('setInterval', set);
    try {
      const timer = every(() => {}, 10); timer.start();
      expect(set.mock.results[0].value.hasRef()).toBe(false); timer.stop();
      const referenced = every(() => {}, 10, { unref: false }); referenced.start();
      expect(set.mock.results[1].value.hasRef()).toBe(true); referenced.stop();
    } finally { vi.unstubAllGlobals(); }
  });
  it('preserves native callback error propagation', () => {
    const timer = every(() => { throw new Error('callback'); }, 10);
    timer.start();
    expect(() => vi.advanceTimersByTime(10)).toThrow('callback');
    expect(timer.isRunning()).toBe(true); timer.stop();
  });
});

// Constructed before each test installs its RNG spy, like service-level policies.
const moduleBackoff = backoff(1_000, 30_000, 0.5);

describe('backoff', () => {
  it('resolves the default RNG dynamically after module initialization', () => {
    const random = vi.spyOn(Math, 'random').mockReturnValue(0);
    try {
      expect(moduleBackoff(0)).toBe(500);
      random.mockReturnValue(1);
      expect(moduleBackoff(0)).toBe(1_500);
      expect(moduleBackoff(5)).toBe(30_000);
      expect(random).toHaveBeenCalledTimes(3);
    } finally { random.mockRestore(); }
  });

  it('doubles from attempt zero and caps without overflow', () => {
    const delay = backoff(10, 50);
    expect([0, 1, 2, 3, 1024].map(delay)).toEqual([10, 20, 40, 50, 50]);
    expect(backoff(0, 0)(1024)).toBe(0);
  });
  it('guarantees jitter bounds including RNG endpoints and capped attempts', () => {
    expect(backoff(100, 1000, 0.25, () => 0)(0)).toBe(75);
    expect(backoff(100, 1000, 0.25, () => 1)(0)).toBe(125);
    expect(backoff(100, 1000, 0.25, () => 0.5)(0)).toBe(100);
    expect(backoff(100, 1000, 1, () => 1)(10)).toBe(1000);
    expect(backoff(100, 1000, 1, () => 0)(10)).toBe(0);
    expect(() => backoff(1, 0)).toThrow(RangeError);
    expect(() => backoff(1, 2)(-1)).toThrow(RangeError);
    expect(() => backoff(1, 2, 1, () => 2)(0)).toThrow(RangeError);
  });
});

describe('socketLiveness', () => {
  it('accepts pongs, reports death once, and restarts', () => {
    const ping = vi.fn(); const onDead = vi.fn();
    const socket = socketLiveness({ ping, onDead, intervalMs: 100, pongTimeoutMs: 20 });
    socket.start(); socket.start(); vi.advanceTimersByTime(100);
    expect(ping).toHaveBeenCalledOnce(); socket.markAlive();
    vi.advanceTimersByTime(100); expect(onDead).not.toHaveBeenCalled();
    vi.advanceTimersByTime(20); expect(onDead).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
    socket.start(); vi.advanceTimersByTime(100); socket.stop(); socket.stop();
    vi.advanceTimersByTime(1000); expect(onDead).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });
  it('pings at 30 seconds and dies at 60 when timeout equals the interval', () => {
    const ping = vi.fn(); const onDead = vi.fn();
    const socket = socketLiveness({ ping, onDead, intervalMs: 30_000, pongTimeoutMs: 30_000 });
    socket.start();
    vi.advanceTimersByTime(29_999);
    expect(ping).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(ping).toHaveBeenCalledOnce();
    vi.advanceTimersByTime(29_999);
    expect(onDead).not.toHaveBeenCalled();
    // The interval and deadline are both due now: no second ping may escape.
    vi.advanceTimersByTime(1);
    expect(ping).toHaveBeenCalledOnce();
    expect(onDead).toHaveBeenCalledOnce();
    vi.advanceTimersByTime(90_000);
    expect(onDead).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('accepts pongs just before the next tick across multiple equal-timeout cycles', () => {
    const ping = vi.fn(); const onDead = vi.fn();
    const socket = socketLiveness({ ping, onDead, intervalMs: 30_000, pongTimeoutMs: 30_000 });
    socket.start();
    vi.advanceTimersByTime(30_000);
    for (let cycle = 0; cycle < 3; cycle++) {
      vi.advanceTimersByTime(29_999);
      socket.markAlive();
      vi.advanceTimersByTime(1);
      expect(ping).toHaveBeenCalledTimes(cycle + 2);
      expect(onDead).not.toHaveBeenCalled();
    }
    socket.stop();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('clears all timers when ping throws and propagates the error', () => {
    const failure = new Error('ping failed');
    const ping = vi.fn((): void => { throw failure; });
    const onDead = vi.fn();
    const socket = socketLiveness({ ping, onDead, intervalMs: 100, pongTimeoutMs: 20 });
    socket.start();
    expect(() => vi.advanceTimersByTime(100)).toThrow(failure);
    expect(vi.getTimerCount()).toBe(0);
    vi.advanceTimersByTime(1_000);
    expect(onDead).not.toHaveBeenCalled();
    ping.mockImplementation((): void => {});
    socket.start();
    vi.advanceTimersByTime(120);
    expect(onDead).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('leaves no deadline when ping stops synchronously', () => {
    const onDead = vi.fn();
    const socket = socketLiveness({ ping: (): void => { socket.stop(); }, onDead, intervalMs: 100, pongTimeoutMs: 20 });
    socket.start();
    vi.advanceTimersByTime(100);
    expect(vi.getTimerCount()).toBe(0);
    vi.advanceTimersByTime(100);
    expect(onDead).not.toHaveBeenCalled();
  });

  it('accepts a synchronous pong without leaving a deadline', () => {
    const onDead = vi.fn();
    const ping = vi.fn((): void => { socket.markAlive(); });
    const socket = socketLiveness({ ping, onDead, intervalMs: 100, pongTimeoutMs: 20 });
    socket.start();
    vi.advanceTimersByTime(320);
    expect(ping).toHaveBeenCalledTimes(3);
    expect(onDead).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(1);
    socket.stop();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('ignores already queued interval and deadline callbacks after stop', () => {
    const intervals = vi.fn(globalThis.setInterval);
    const timeouts = vi.fn(globalThis.setTimeout);
    vi.stubGlobal('setInterval', intervals);
    vi.stubGlobal('setTimeout', timeouts);
    try {
      const ping = vi.fn(); const onDead = vi.fn();
      const socket = socketLiveness({ ping, onDead, intervalMs: 100, pongTimeoutMs: 20 });
      socket.start();
      vi.advanceTimersByTime(100);
      const tick = intervals.mock.calls[0][0];
      const expire = timeouts.mock.calls[0][0];
      socket.stop();
      if (typeof tick !== 'function' || typeof expire !== 'function') throw new Error('Expected timer callbacks');
      tick(); expire();
      vi.advanceTimersByTime(100);
      expect(ping).toHaveBeenCalledOnce();
      expect(onDead).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
    } finally { vi.unstubAllGlobals(); }
  });

  it.each([true, false])('preserves unref=%s for both interval and deadline', (unref) => {
    const intervals = vi.fn(globalThis.setInterval);
    const timeouts = vi.fn(globalThis.setTimeout);
    vi.stubGlobal('setInterval', intervals);
    vi.stubGlobal('setTimeout', timeouts);
    try {
      const socket = socketLiveness({ ping: (): void => {}, onDead: (): void => {}, intervalMs: 100, pongTimeoutMs: 20, unref });
      socket.start();
      vi.advanceTimersByTime(100);
      expect(intervals.mock.results[0].value.hasRef()).toBe(!unref);
      expect(timeouts.mock.results[0].value.hasRef()).toBe(!unref);
      socket.stop();
    } finally { vi.unstubAllGlobals(); }
  });

  it('does not extend an outstanding pong deadline with another ping', () => {
    const ping = vi.fn(); const onDead = vi.fn();
    const socket = socketLiveness({ ping, onDead, intervalMs: 10, pongTimeoutMs: 25 });
    socket.start(); vi.advanceTimersByTime(35);
    expect(ping).toHaveBeenCalledOnce(); expect(onDead).toHaveBeenCalledOnce();
  });
});

it('pins the four hour app and plugin update check intervals', () => {
  expect(APP_UPDATE_CHECK_INTERVAL_MS).toBe(14_400_000);
  expect(PLUGIN_UPDATE_CHECK_INTERVAL_MS).toBe(14_400_000);
});

it('routes async interval rejections to onError or telemetry', async () => {
  const error = new Error('async callback');
  const onError = vi.fn();
  const custom = every(() => Promise.reject(error), 10, { onError });
  custom.start(); await vi.advanceTimersByTimeAsync(10); custom.stop();
  expect(onError).toHaveBeenCalledExactlyOnceWith(error);
  expect(tel.exception).not.toHaveBeenCalled();
  const fallback = every(() => Promise.reject(error), 10);
  fallback.start(); await vi.advanceTimersByTimeAsync(10); fallback.stop();
  expect(tel.exception).toHaveBeenCalledExactlyOnceWith(error, { origin: 'main', handled: true });
  expect(vi.getTimerCount()).toBe(0);
});

it('starts and stops when the timer handle has no unref method', () => {
  const nativeSet = globalThis.setInterval;
  const set = vi.fn(globalThis.setInterval);
  vi.stubGlobal('setInterval', set);
  try {
    set.mockImplementation((callback, delay) => {
      const handle = nativeSet(callback, delay);
      Object.defineProperty(handle, 'unref', { value: undefined });
      return handle;
    });
    const callback = vi.fn(); const timer = every(callback, 10);
    timer.start(); vi.advanceTimersByTime(10); timer.stop();
    expect(callback).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  } finally { vi.unstubAllGlobals(); }
});

it.each([0, -10])('expires a pending operation with timeout %s', async (timeoutMs) => {
  const result = withTimeout(new Promise<never>(() => {}), timeoutMs);
  const assertion = expect(result).rejects.toThrow(`Timed out after ${timeoutMs}ms`);
  await vi.advanceTimersByTimeAsync(0); await assertion;
  expect(vi.getTimerCount()).toBe(0);
});

it('fires an exact zero deadline once', () => {
  const callback = vi.fn(); const timer = deadlineTimer(callback);
  timer.schedule(0); vi.advanceTimersByTime(0);
  expect(callback).toHaveBeenCalledOnce(); expect(vi.getTimerCount()).toBe(0);
});

it.each([NaN, -1, Infinity, -Infinity])('rejects invalid backoff input %s', (value) => {
  expect(() => backoff(value, 100)).toThrow(RangeError);
  expect(() => backoff(1, value)).toThrow(RangeError);
  expect(() => backoff(1, 100, value)).toThrow(RangeError);
  expect(() => backoff(1, 100)(value)).toThrow(RangeError);
  expect(() => backoff(1, 100, 1, () => value)(0)).toThrow(RangeError);
});

it('settleWithin preserves values, rejections and fallback while clearing deadlines', async () => {
  await expect(settleWithin(Promise.resolve(42), 100, null)).resolves.toBe(42);
  const failure = new Error('operation');
  await expect(settleWithin(Promise.reject(failure), 100, null)).rejects.toBe(failure);
  expect(vi.getTimerCount()).toBe(0);
  const pending = settleWithin(new Promise<never>(() => {}), 100, null);
  await vi.advanceTimersByTimeAsync(100);
  await expect(pending).resolves.toBe(null);
  expect(vi.getTimerCount()).toBe(0);
});

it.each([true, false])('timeout helpers preserve unref=%s', async (unref) => {
  const set = vi.fn(globalThis.setTimeout);
  vi.stubGlobal('setTimeout', set);
  try {
    const pending = settleWithin(new Promise<never>(() => {}), 10, undefined, { unref });
    expect(set.mock.results[0].value.hasRef()).toBe(!unref);
    await vi.advanceTimersByTimeAsync(10);
    await pending;
    const rejected = withTimeout(new Promise<never>(() => {}), 10, () => new Error('late'), { unref });
    const assertion = expect(rejected).rejects.toThrow('late');
    expect(set.mock.results[1].value.hasRef()).toBe(!unref);
    await vi.advanceTimersByTimeAsync(10);
    await assertion;
    expect(vi.getTimerCount()).toBe(0);
  } finally { vi.unstubAllGlobals(); }
});

it('expires both relative waits when only timeout timers are faked', async () => {
  vi.useRealTimers();
  const realNow = Date.now;
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    expect(Date.now).toBe(realNow);
    const rejected = withTimeout(new Promise<never>(() => {}), 100);
    const assertion = expect(rejected).rejects.toThrow('Timed out after 100ms');
    const fallback = settleWithin(new Promise<never>(() => {}), 100, 'expired');
    await vi.advanceTimersByTimeAsync(100);
    await assertion;
    await expect(fallback).resolves.toBe('expired');
    expect(vi.getTimerCount()).toBe(0);
  } finally { vi.useRealTimers(); }
});

it('chunks long relative waits and clears a rearmed chunk on settlement', async () => {
  let finish: () => void = () => {};
  const operation = new Promise<void>(resolve => { finish = resolve; });
  const fallback = settleWithin(operation, MAX_TIMEOUT_MS + 50);
  const rejected = withTimeout(new Promise<never>(() => {}), MAX_TIMEOUT_MS + 50);
  const assertion = expect(rejected).rejects.toThrow(`Timed out after ${MAX_TIMEOUT_MS + 50}ms`);
  await vi.advanceTimersByTimeAsync(MAX_TIMEOUT_MS);
  expect(vi.getTimerCount()).toBe(2);
  finish();
  await fallback;
  expect(vi.getTimerCount()).toBe(1);
  await vi.advanceTimersByTimeAsync(50);
  await assertion;
  expect(vi.getTimerCount()).toBe(0);
});

it.each([Infinity, -Infinity, NaN, 0, -10])('normalizes duration %s to a single immediate tick', async (ms) => {
  const rejected = withTimeout(new Promise<never>(() => {}), ms);
  const assertion = expect(rejected).rejects.toThrow(`Timed out after ${ms}ms`);
  const fallback = settleWithin(new Promise<never>(() => {}), ms, 'expired');
  expect(vi.getTimerCount()).toBe(2);
  await vi.advanceTimersByTimeAsync(0);
  await assertion;
  await expect(fallback).resolves.toBe('expired');
  expect(vi.getTimerCount()).toBe(0);
});

it('ignores captured duration callbacks after disposal', async () => {
  const set = vi.fn(globalThis.setTimeout);
  vi.stubGlobal('setTimeout', set);
  try {
    const timeoutError = vi.fn(() => new Error('late'));
    const fallback = settleWithin(Promise.resolve('done'), MAX_TIMEOUT_MS + 50, 'expired');
    const rejected = withTimeout(Promise.resolve('done'), 10, timeoutError);
    const longCallback = set.mock.calls[0][0];
    const shortCallback = set.mock.calls[1][0];
    await expect(fallback).resolves.toBe('done');
    await expect(rejected).resolves.toBe('done');
    expect(vi.getTimerCount()).toBe(0);
    if (typeof longCallback !== 'function' || typeof shortCallback !== 'function') throw new Error('Expected timer callbacks');
    longCallback();
    shortCallback();
    await Promise.resolve();
    expect(set).toHaveBeenCalledTimes(2);
    expect(timeoutError).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  } finally { vi.unstubAllGlobals(); }
});
