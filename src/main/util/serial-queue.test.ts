import { describe, expect, it } from 'vitest';
import { keyedSerialQueue, serialQueue } from './serial-queue';

function gate() {
  let release: () => void = () => undefined;
  const promise = new Promise<void>((resolve) => { release = resolve; });
  return { promise, release };
}

describe('serialQueue', () => {
  it('runs sync and async work in strict FIFO order and propagates values', async () => {
    const queue = serialQueue();
    const blocked = gate();
    const events: number[] = [];
    const first = queue(async () => { events.push(1); await blocked.promise; events.push(2); return 'first'; });
    const second = queue(() => { events.push(3); return 42; });
    const third = queue(async () => { events.push(4); return true; });
    await Promise.resolve();
    expect(events).toEqual([1]);
    blocked.release();
    expect(await Promise.all([first, second, third])).toEqual(['first', 42, true]);
    expect(events).toEqual([1, 2, 3, 4]);
    await queue.settled();
  });

  it('isolates async rejection and sync throws without an unhandled internal rejection', async () => {
    const queue = serialQueue();
    const unhandled: unknown[] = [];
    const listener = (reason: unknown): void => { unhandled.push(reason); };
    process.on('unhandledRejection', listener);
    try {
      const failure = new Error('failed');
      const first = queue(async () => { throw failure; });
      const checked = expect(first).rejects.toBe(failure);
      const second = queue(() => 7);
      await checked;
      expect(await second).toBe(7);
      await expect(queue(() => { throw failure; })).rejects.toBe(failure);
      await queue.settled();
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(unhandled).toEqual([]);
      expect(await queue(() => 8)).toBe(8);
    } finally { process.off('unhandledRejection', listener); }
  });
});

describe('keyedSerialQueue', () => {
  it('runs distinct keys concurrently and serializes an interleaved same-key task', async () => {
    const queue = keyedSerialQueue<number>();
    const blocked = gate();
    const events: string[] = [];
    const first = queue(1, async () => { events.push('first'); await blocked.promise; });
    const other = queue(2, () => { events.push('other'); return 2; });
    const second = queue(1, () => { events.push('second'); return 3; });
    expect(queue.pendingKeys()).toBe(2);
    expect(await other).toBe(2);
    expect(events).toEqual(['first', 'other']);
    expect(queue.pendingKeys()).toBe(1);
    blocked.release();
    await first;
    // The first completion cannot remove the newer same-key tail.
    expect(queue.pendingKeys()).toBe(1);
    expect(await second).toBe(3);
    expect(events).toEqual(['first', 'other', 'second']);
    expect(queue.pendingKeys()).toBe(0);
  });

  it('cleans rejected idle keys and preserves a newer queue after a rejection', async () => {
    const queue = keyedSerialQueue();
    const failure = new Error('failed');
    await expect(queue('idle', () => { throw failure; })).rejects.toBe(failure);
    expect(queue.pendingKeys()).toBe(0);
    const blocked = gate();
    const first = queue('key', async () => { throw failure; });
    const checked = expect(first).rejects.toBe(failure);
    const second = queue('key', async () => { await blocked.promise; return 'ok'; });
    await checked;
    expect(queue.pendingKeys()).toBe(1);
    const third = queue('key', () => 'last');
    blocked.release();
    expect(await second).toBe('ok');
    expect(queue.pendingKeys()).toBe(1);
    expect(await third).toBe('last');
    expect(queue.pendingKeys()).toBe(0);
  });
});
