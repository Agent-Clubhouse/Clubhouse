import { AsyncLocalStorage } from 'async_hooks';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { hostRosterChanged, markBoardChanged, markRosterChanged, onBoardChanged, onHostRosterChanged, onRosterChanged, resetGroupChangeSignalForTests } from './group-change-signal';

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { resetGroupChangeSignalForTests(); vi.useRealTimers(); });

describe('group change signal (#5470)', () => {
  it('tells a burst once, with every id in it', () => {
    const heard = vi.fn();
    onBoardChanged(heard);
    markBoardChanged(['a']); markBoardChanged(['b']); markBoardChanged(['a']);
    expect(heard).not.toHaveBeenCalled();
    vi.advanceTimersByTime(100);
    expect(heard.mock.calls).toEqual([[['a', 'b']]]);
  });

  it('a busy board tells about once a second, and always tells the last change', () => {
    const heard = vi.fn();
    onBoardChanged(heard);
    for (let i = 0; i < 100; i++) { markBoardChanged(['a']); vi.advanceTimersByTime(100); }
    const during = heard.mock.calls.length;
    expect(during).toBeGreaterThanOrEqual(9);
    expect(during).toBeLessThanOrEqual(11);
    markBoardChanged(['last']);
    vi.advanceTimersByTime(1_100);
    expect(heard.mock.lastCall?.[0]).toContain('last');
    heard.mockClear();
    vi.advanceTimersByTime(60_000);
    expect(heard).not.toHaveBeenCalled();
  });

  it('rosters are told at most every five seconds, and "any" covers named ones', () => {
    const heard = vi.fn();
    onRosterChanged(heard);
    markRosterChanged(['a']);
    vi.advanceTimersByTime(100);
    markRosterChanged(['b']); markRosterChanged(null); markRosterChanged(['c']);
    vi.advanceTimersByTime(4_000);
    expect(heard).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(1_100);
    expect(heard.mock.calls).toEqual([[['a']], [null]]);
  });

  it('keeps nothing while nobody listens, and one failing listener doesn\'t stop another', () => {
    markBoardChanged(['before']);
    const heard = vi.fn();
    onBoardChanged(() => { throw new Error('boom'); });
    const off = onBoardChanged(heard);
    vi.advanceTimersByTime(1_000);
    expect(heard).not.toHaveBeenCalled();
    markBoardChanged(['after']);
    vi.advanceTimersByTime(1_000);
    expect(heard.mock.calls).toEqual([[['after']]]);
    off();
    markBoardChanged(['later']);
    vi.advanceTimersByTime(2_000);
    expect(heard).toHaveBeenCalledTimes(1);
  });

  it('listeners run outside the write that marked the change', () => {
    const scope = new AsyncLocalStorage<string>();
    const seen: Array<string | undefined> = [];
    onBoardChanged(() => { seen.push(scope.getStore()); });
    scope.run('a write', () => { markBoardChanged(['a']); vi.advanceTimersByTime(100); });
    expect(seen).toEqual([undefined]);
  });

  it('passes on what another computer says at once, by its lowercase fingerprint', () => {
    const heard = vi.fn();
    onHostRosterChanged(heard);
    hostRosterChanged('AA:BB', ['gp1']);
    expect(heard.mock.calls).toEqual([['aa:bb', ['gp1']]]);
  });
});
