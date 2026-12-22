import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AGENT_OPTIONS_CACHE, HELPER_ROUTING_CACHE, WarmCache } from './mobile-settings-cache';

const OPTIONS = { freshMs: 1_000, staleMs: 5_000, maxEntries: 2 };

/** A build that answers when it's told to. */
function held<T>() {
  const waiting: { resolve: (value: T) => void; reject: (error: Error) => void }[] = [];
  return { build: vi.fn(() => new Promise<T>((resolve, reject) => { waiting.push({ resolve, reject }); })), waiting };
}

describe('WarmCache', () => {
  beforeEach(() => { vi.useFakeTimers({ toFake: ['Date'], now: 1_000_000 }); });
  afterEach(() => { vi.useRealTimers(); });
  const pass = (ms: number) => vi.setSystemTime(Date.now() + ms);
  const settled = () => new Promise<void>((resolve) => { setImmediate(resolve); });

  it('builds once while fresh', async () => {
    const cache = new WarmCache<number>(OPTIONS);
    const build = vi.fn(async () => 1);
    expect(await cache.get('a', build)).toBe(1);
    pass(OPTIONS.freshMs - 1);
    expect(await cache.get('a', build)).toBe(1);
    expect(build).toHaveBeenCalledTimes(1);
  });

  it('serves a stale value at once while one new build runs, then serves the new one', async () => {
    const cache = new WarmCache<number>(OPTIONS);
    await cache.get('a', async () => 1);
    pass(OPTIONS.freshMs);
    const { build, waiting } = held<number>();
    expect(await cache.get('a', build)).toBe(1);
    expect(await cache.get('a', build)).toBe(1);
    expect(build).toHaveBeenCalledTimes(1);
    waiting[0].resolve(2);
    await settled();
    expect(await cache.get('a', build)).toBe(2);
    expect(build).toHaveBeenCalledTimes(1);
  });

  it('never serves a value past its stale limit, or one from a clock set back', async () => {
    const cache = new WarmCache<number>(OPTIONS);
    let n = 0;
    const build = vi.fn(async () => ++n);
    expect(await cache.get('a', build)).toBe(1);
    pass(OPTIONS.staleMs);
    expect(await cache.get('a', build)).toBe(2);
    pass(-1);
    expect(await cache.get('a', build)).toBe(3);
  });

  it('a failed background build keeps the stale value, then the next reader gets the error', async () => {
    const cache = new WarmCache<number>(OPTIONS);
    await cache.get('a', async () => 1);
    pass(OPTIONS.freshMs);
    const failing = vi.fn(async (): Promise<number> => { throw new Error('probe failed'); });
    expect(await cache.get('a', failing)).toBe(1);
    await settled();
    pass(OPTIONS.staleMs);
    await expect(cache.get('a', failing)).rejects.toThrow('probe failed');
    expect(failing).toHaveBeenCalledTimes(2);
  });

  it('shares one cold build, and does not keep a failure', async () => {
    const cache = new WarmCache<number>(OPTIONS);
    const { build, waiting } = held<number>();
    const both = Promise.allSettled([cache.get('a', build), cache.get('a', build)]);
    expect(build).toHaveBeenCalledTimes(1);
    waiting[0].reject(new Error('no'));
    expect((await both).map((result) => result.status)).toEqual(['rejected', 'rejected']);
    expect(await cache.get('a', async () => 5)).toBe(5);
  });

  it('refresh builds now though fresh, though one is running, and its value outlasts the older build', async () => {
    const cache = new WarmCache<string>(OPTIONS);
    const older = held<string>(), newer = held<string>();
    const first = cache.get('a', older.build);
    const refreshed = cache.get('a', newer.build, { refresh: true });
    expect(newer.build).toHaveBeenCalledTimes(1);
    newer.waiting[0].resolve('new');
    expect(await refreshed).toBe('new');
    older.waiting[0].resolve('old');
    expect(await first).toBe('old');
    const again = vi.fn(async () => 'again');
    expect(await cache.get('a', again)).toBe('new');
    expect(await cache.get('a', again, { refresh: true })).toBe('again');
  });

  it('returns but does not keep a value `keep` turns down, and drops the one before it', async () => {
    const cache = new WarmCache<number>(OPTIONS);
    await cache.get('a', async () => 1);
    expect(await cache.get('a', async () => 2, { refresh: true, keep: () => false })).toBe(2);
    const build = vi.fn(async () => 3);
    expect(await cache.get('a', build)).toBe(3);
    expect(build).toHaveBeenCalledTimes(1);
  });

  it.each([true, false])('an older build never comes back after a newer one was turned down (something kept before: %s)', async (before) => {
    const cache = new WarmCache<string>(OPTIONS);
    if (before) {
      await cache.get('a', async () => 'first');
      pass(OPTIONS.freshMs);
    }
    const older = held<string>();
    const reading = cache.get('a', older.build);
    expect(await cache.get('a', async () => 'turned down', { refresh: true, keep: () => false })).toBe('turned down');
    // Nor does the next reader wait on it.
    const next = held<string>();
    const joined = cache.get('a', next.build);
    expect(next.build).toHaveBeenCalledTimes(1);
    older.waiting[0].resolve('old');
    await reading;
    await settled();
    next.waiting[0].resolve('now');
    expect(await joined).toBe('now');
    const again = vi.fn(async () => 'again');
    expect(await cache.get('a', again)).toBe('now');
    expect(again).not.toHaveBeenCalled();
  });

  it('keeps nothing when the older build is the last to answer', async () => {
    const cache = new WarmCache<string>(OPTIONS);
    const older = held<string>();
    const reading = cache.get('a', older.build);
    await cache.get('a', async () => 'turned down', { refresh: true, keep: () => false });
    older.waiting[0].resolve('old');
    expect(await reading).toBe('old');
    const next = vi.fn(async () => 'now');
    expect(await cache.get('a', next)).toBe('now');
    expect(next).toHaveBeenCalledTimes(1);
  });

  it('clear drops what is kept, and a build from before it is not kept', async () => {
    const cache = new WarmCache<number>(OPTIONS);
    const { build, waiting } = held<number>();
    const before = cache.get('a', build);
    cache.clear();
    waiting[0].resolve(1);
    expect(await before).toBe(1);
    expect(await cache.get('a', async () => 2)).toBe(2);
  });

  it('keeps keys apart, and only the newest of them', async () => {
    const cache = new WarmCache<string>(OPTIONS);
    for (const key of ['a', 'b', 'c']) await cache.get(key, async () => key);
    const build = vi.fn(async () => 'rebuilt');
    expect(await cache.get('b', build)).toBe('b');
    expect(await cache.get('c', build)).toBe('c');
    expect(await cache.get('a', build)).toBe('rebuilt');
  });
});

it('keeps settings warm for seconds, not minutes on end', () => {
  expect(AGENT_OPTIONS_CACHE.freshMs).toBe(30_000);
  expect(HELPER_ROUTING_CACHE.freshMs).toBeLessThanOrEqual(30_000);
  for (const { freshMs, staleMs } of [AGENT_OPTIONS_CACHE, HELPER_ROUTING_CACHE]) {
    expect(staleMs).toBeGreaterThan(freshMs);
    expect(staleMs).toBeLessThanOrEqual(120_000);
  }
});
