import { AsyncLocalStorage } from 'node:async_hooks';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { gathered } from './gathered-signal';

let signal: ReturnType<typeof gathered>;
let deliveries: (string[] | null)[];

beforeEach(() => {
  vi.useFakeTimers();
  signal = gathered(500);
  deliveries = [];
});

afterEach(() => {
  signal.reset();
  vi.useRealTimers();
});

function listen() {
  return signal.on(ids => deliveries.push(ids));
}

describe('gathered', () => {
  it('discards changes made without listeners, including after unsubscribe', () => {
    signal.mark(['before']);
    expect(vi.getTimerCount()).toBe(0);
    const unsubscribe = listen();
    signal.mark(['during']);
    vi.advanceTimersByTime(100);
    expect(deliveries).toEqual([['during']]);
    unsubscribe();
    signal.mark(null);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('gathers unique IDs in first-seen order for 100 ms from the first mark', () => {
    listen();
    signal.mark(['a']);
    vi.advanceTimersByTime(60);
    signal.mark(['a', 'b', 'b']);
    vi.advanceTimersByTime(39);
    expect(deliveries).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(deliveries).toEqual([['a', 'b']]);
  });

  it('keeps IDs case-sensitive and distinguishes an empty list from all IDs changing', () => {
    listen();
    signal.mark(['A', 'a', 'A']);
    vi.advanceTimersByTime(100);
    signal.mark([]);
    vi.advanceTimersByTime(500);
    expect(deliveries).toEqual([['A', 'a'], []]);
  });

  it('lets null override earlier and later IDs for this burst alone', () => {
    listen();
    signal.mark(['a']);
    signal.mark(null);
    signal.mark(['c']);
    vi.advanceTimersByTime(100);
    expect(deliveries).toEqual([null]);
    signal.mark(['d']);
    vi.advanceTimersByTime(500);
    expect(deliveries).toEqual([null, ['d']]);
  });

  it('paces a stream from the previous delivery and sends the last change after it stops', () => {
    listen();
    signal.mark(['start']);
    vi.advanceTimersByTime(100);
    expect(deliveries).toEqual([['start']]);

    for (const id of ['a', 'b', 'c', 'd']) {
      vi.advanceTimersByTime(100);
      signal.mark([id]);
    }
    vi.advanceTimersByTime(99);
    expect(deliveries).toEqual([['start']]);
    vi.advanceTimersByTime(1);
    expect(deliveries).toEqual([['start'], ['a', 'b', 'c', 'd']]);

    signal.mark(['last']);
    vi.advanceTimersByTime(499);
    expect(deliveries).toHaveLength(2);
    vi.advanceTimersByTime(1);
    expect(deliveries).toEqual([['start'], ['a', 'b', 'c', 'd'], ['last']]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('still gathers for 100 ms when the interval is shorter', () => {
    signal = gathered(25);
    listen();
    signal.mark(['a']);
    vi.advanceTimersByTime(100);
    signal.mark(['b']);
    vi.advanceTimersByTime(99);
    expect(deliveries).toEqual([['a']]);
    vi.advanceTimersByTime(1);
    expect(deliveries).toEqual([['a'], ['b']]);
  });

  it('gives a mark near the end of a long interval a full gathering window', () => {
    listen();
    signal.mark(['first']);
    vi.advanceTimersByTime(550);
    signal.mark(['late']);
    vi.advanceTimersByTime(99);
    expect(deliveries).toEqual([['first']]);
    vi.advanceTimersByTime(1);
    expect(deliveries).toEqual([['first'], ['late']]);
  });

  it('runs listeners outside the write scope even when delivery occurs inside it', () => {
    const scope = new AsyncLocalStorage<string>();
    const observed: (string | undefined)[] = [];
    signal.on(() => observed.push(scope.getStore()));
    scope.run('write-scope', () => {
      signal.mark(['x']);
      vi.advanceTimersByTime(100);
      expect(scope.getStore()).toBe('write-scope');
    });
    expect(observed).toStrictEqual([undefined]);
  });

  it('waits until the next burst to notify a listener added during delivery', () => {
    signal.on(() => { listen(); });
    signal.mark(['first']);
    vi.advanceTimersByTime(100);
    expect(deliveries).toEqual([]);
    signal.mark(['next']);
    vi.advanceTimersByTime(500);
    expect(deliveries).toEqual([['next']]);
  });

  it('resets the timer, pending IDs, listeners and last delivery time together', () => {
    listen();
    signal.mark(['old']);
    vi.advanceTimersByTime(100);
    signal.mark(['pending']);
    signal.reset();
    expect(vi.getTimerCount()).toBe(0);
    const fresh: (string[] | null)[] = [];
    signal.on(ids => fresh.push(ids));
    signal.mark(['new']);
    vi.advanceTimersByTime(99);
    expect(fresh).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(fresh).toEqual([['new']]);
    vi.advanceTimersByTime(500);
    expect(deliveries).toEqual([['old']]);
  });
});
