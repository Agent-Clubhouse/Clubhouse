import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  flushRegisteredPersistBarriers,
  listRegisteredPersistBarriers,
  registerPersistBarrier,
} from './persist-barrier';
import { deferredVoid as deferred } from '../../../test/deferred';

const cleanups: Array<() => void> = [];

function register(name: string, settle: () => Promise<void>): () => void {
  const unregister = registerPersistBarrier(name, settle);
  cleanups.push(unregister);
  return unregister;
}

afterEach(() => {
  vi.useRealTimers();
  while (cleanups.length > 0) cleanups.pop()?.();
});

describe('persist-barrier (#4461)', () => {
  it('registers, lists, and idempotently unregisters barriers without clobbering same-name entries', () => {
    const unregisterA1 = register('store-a.json', async () => {});
    const unregisterA2 = register('store-a.json', async () => {});
    const unregisterB = register('store-b.json', async () => {});

    expect(listRegisteredPersistBarriers()).toContain('store-a.json');
    expect(listRegisteredPersistBarriers()).toContain('store-b.json');
    expect(listRegisteredPersistBarriers().filter((n) => n === 'store-a.json')).toHaveLength(2);

    unregisterA1();
    unregisterA1(); // idempotent
    expect(listRegisteredPersistBarriers().filter((n) => n === 'store-a.json')).toHaveLength(1);
    expect(listRegisteredPersistBarriers()).toContain('store-b.json');

    unregisterA2();
    unregisterB();
    expect(listRegisteredPersistBarriers()).not.toContain('store-a.json');
    expect(listRegisteredPersistBarriers()).not.toContain('store-b.json');
  });

  it('awaits all registered barriers in parallel and absorbs rejections without blocking siblings', async () => {
    const gateA = deferred();
    const gateB = deferred();
    const settled: string[] = [];

    register('alpha.json', async () => {
      await gateA.promise;
      settled.push('alpha');
    });
    register('failing.json', async () => {
      settled.push('failing');
      throw new Error('write failed');
    });
    register('beta.json', async () => {
      await gateB.promise;
      settled.push('beta');
    });

    const flushing = flushRegisteredPersistBarriers(5_000);
    await Promise.resolve();
    expect(settled).toEqual(['failing']);

    gateB.resolve();
    await Promise.resolve();
    gateA.resolve();

    await expect(flushing).resolves.toEqual({ timedOut: [] });
    expect(settled).toEqual(['failing', 'beta', 'alpha']);
  });

  it('returns the deduplicated names of unsettled barriers when timeoutMs elapses', async () => {
    vi.useFakeTimers();
    const hung = new Promise<void>(() => undefined);
    register('fast.json', async () => {});
    register('hung-a.json', () => hung);
    register('hung-a.json', () => hung);
    register('hung-b.json', () => hung);

    const flushing = flushRegisteredPersistBarriers(1_000);
    await vi.advanceTimersByTimeAsync(999);
    let done = false;
    void flushing.then(() => { done = true; });
    await Promise.resolve();
    expect(done).toBe(false);

    await vi.advanceTimersByTimeAsync(1);
    const result = await flushing;
    expect(result.timedOut).toEqual(['hung-a.json', 'hung-b.json']);
  });
});
