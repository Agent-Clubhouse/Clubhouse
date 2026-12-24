import { describe, expect, it, vi } from 'vitest';
import { listenerSet } from './listener-set';

describe('listenerSet', () => {
  it('tells every listener, until it stops listening', () => {
    const set = listenerSet<[id: string, count: number]>();
    const first = vi.fn(), second = vi.fn();
    const stop = set.on(first);
    set.on(second);
    set.emit('a', 1);
    stop();
    set.emit('b', 2);
    expect(first.mock.calls).toEqual([['a', 1]]);
    expect(second.mock.calls).toEqual([['a', 1], ['b', 2]]);
    expect(set.size()).toBe(1);
    set.clear();
    expect(set.size()).toBe(0);
  });

  it('goes on after a listener throws, and hands the error over with the event', () => {
    const failed = vi.fn(), last = vi.fn();
    const error = new Error('broken');
    const set = listenerSet<[id: string]>(failed);
    set.on(() => { throw error; });
    set.on(last);
    set.emit('a');
    set.emitToCurrent('b');
    expect(failed.mock.calls).toEqual([[error, 'a'], [error, 'b']]);
    expect(last.mock.calls).toEqual([['a'], ['b']]);
  });

  it('drops the error when nobody asked for it', () => {
    const set = listenerSet();
    set.on(() => { throw new Error('broken'); });
    expect(() => set.emit()).not.toThrow();
  });

  it('includes changes made while telling only with emit', () => {
    const set = listenerSet();
    const added = vi.fn(), removed = vi.fn();
    let stop = (): void => undefined;
    set.on(() => { stop(); set.on(added); });
    stop = set.on(removed);
    set.emitToCurrent();
    expect(removed).toHaveBeenCalledTimes(1);
    expect(added).not.toHaveBeenCalled();

    set.clear();
    set.on(() => { stop(); set.on(added); });
    stop = set.on(removed);
    set.emit();
    expect(removed).toHaveBeenCalledTimes(1);
    expect(added).toHaveBeenCalledTimes(1);
  });
});
