import { describe, it, expect } from 'vitest';
import { AsyncQueue } from './async-queue';

describe('AsyncQueue', () => {
  it('yields items pushed before iteration', async () => {
    const queue = new AsyncQueue<number>();
    queue.push(1);
    queue.push(2);
    queue.push(3);
    queue.finish();

    const items: number[] = [];
    for await (const item of queue) {
      items.push(item);
    }
    expect(items).toEqual([1, 2, 3]);
  });

  it('yields items pushed during iteration', async () => {
    const queue = new AsyncQueue<string>();
    const items: string[] = [];
    let notifyProgress: () => void = () => {};

    const consumer = (async () => {
      for await (const item of queue) {
        items.push(item);
        notifyProgress();
      }
    })();

    // Resolves once the consumer has observed at least `count` items.
    const consumed = (count: number) =>
      new Promise<void>((resolve) => {
        const check = () => {
          if (items.length >= count) resolve();
          else notifyProgress = check;
        };
        check();
      });

    queue.push('a');
    queue.push('b');
    await consumed(2);
    expect(items).toEqual(['a', 'b']);

    queue.push('c');
    queue.finish();

    await consumer;
    expect(items).toEqual(['a', 'b', 'c']);
  });

  it('stops iteration on finish()', async () => {
    const queue = new AsyncQueue<number>();
    queue.push(1);
    queue.finish();
    queue.push(2); // Should be ignored

    const items: number[] = [];
    for await (const item of queue) {
      items.push(item);
    }
    expect(items).toEqual([1]);
  });

  it('handles finish() before any push', async () => {
    const queue = new AsyncQueue<number>();
    queue.finish();

    const items: number[] = [];
    for await (const item of queue) {
      items.push(item);
    }
    expect(items).toEqual([]);
  });

  it('handles finish() while waiting for next item', async () => {
    const queue = new AsyncQueue<number>();
    const iter = queue[Symbol.asyncIterator]();

    // Nothing buffered, so this next() is pending until finish() resolves it.
    const pending = iter.next();
    queue.finish();

    await expect(pending).resolves.toEqual({ value: undefined, done: true });
    await expect(iter.next()).resolves.toEqual({ value: undefined, done: true });
  });

  it('rejects on fail() when error is set', async () => {
    const queue = new AsyncQueue<number>();
    queue.push(1);
    queue.fail(new Error('boom'));

    // Error takes precedence over buffered items
    await expect(async () => {
      for await (const _item of queue) {
        // should not reach here
      }
    }).rejects.toThrow('boom');
  });

  it('rejects immediately when fail() called while waiting', async () => {
    const queue = new AsyncQueue<number>();
    const iter = queue[Symbol.asyncIterator]();

    // Nothing buffered, so this next() is pending until fail() resolves it.
    const pending = iter.next();
    queue.fail(new Error('connection lost'));

    // The pending next() settles as done so a for-await loop exits normally...
    await expect(pending).resolves.toEqual({ value: undefined, done: true });
    // ...and the failure is surfaced by every subsequent next().
    await expect(iter.next()).rejects.toThrow('connection lost');
    await expect(iter.next()).rejects.toThrow('connection lost');
  });

  it('ignores push after fail()', async () => {
    const queue = new AsyncQueue<number>();
    queue.fail(new Error('err'));
    queue.push(1); // Should be ignored

    await expect(async () => {
      for await (const _ of queue) {
        // should not get here
      }
    }).rejects.toThrow('err');
  });

  it('can be iterated only via asyncIterator protocol', async () => {
    const queue = new AsyncQueue<number>();
    queue.push(42);
    queue.finish();

    const iter = queue[Symbol.asyncIterator]();
    const first = await iter.next();
    expect(first).toEqual({ value: 42, done: false });

    const second = await iter.next();
    expect(second.done).toBe(true);
  });
});
