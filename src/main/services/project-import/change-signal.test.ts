import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { markImportsChanged, onImportsChanged, resetImportsChangeSignalForTests } from './change-signal';

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { resetImportsChangeSignalForTests(); vi.useRealTimers(); });

describe('imports change signal (#5470)', () => {
  it('tells a burst once, and says nothing of changes before anyone listened', () => {
    markImportsChanged();
    const heard = vi.fn();
    const off = onImportsChanged(heard);
    vi.advanceTimersByTime(60_000);
    expect(heard).not.toHaveBeenCalled();
    markImportsChanged(); markImportsChanged();
    vi.advanceTimersByTime(100);
    expect(heard.mock.calls).toEqual([[]]);
    off();
    markImportsChanged();
    vi.advanceTimersByTime(60_000);
    expect(heard).toHaveBeenCalledTimes(1);
  });

  it('tells streaming Git progress about once a second, always including the last', () => {
    const heard = vi.fn();
    onImportsChanged(heard);
    for (let i = 0; i < 100; i++) { markImportsChanged(); vi.advanceTimersByTime(100); }
    expect(heard.mock.calls.length).toBeGreaterThanOrEqual(9);
    expect(heard.mock.calls.length).toBeLessThanOrEqual(11);
    heard.mockClear();
    markImportsChanged();
    vi.advanceTimersByTime(1_100);
    expect(heard).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(60_000);
    expect(heard).toHaveBeenCalledTimes(1);
  });
});
