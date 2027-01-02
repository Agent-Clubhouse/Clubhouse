import { describe, it, expect, afterEach, vi } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import { useNow } from './useNow';

describe('useNow', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('shares a single interval across active callers with the same cadence and clears it on unmount', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-10-18T12:00:00Z'));
    const setIntervalSpy = vi.spyOn(globalThis, 'setInterval');
    const clearIntervalSpy = vi.spyOn(globalThis, 'clearInterval');

    const a = renderHook(() => useNow(true, 60_000));
    const b = renderHook(() => useNow(true, 60_000));
    const c = renderHook(() => useNow(true, 1_000));

    expect(setIntervalSpy).toHaveBeenCalledTimes(2);
    expect(a.result.current).toBe(Date.parse('2026-10-18T12:00:00Z'));
    expect(b.result.current).toBe(Date.parse('2026-10-18T12:00:00Z'));

    act(() => { vi.advanceTimersByTime(1_000); });
    expect(c.result.current).toBe(Date.parse('2026-10-18T12:00:01Z'));
    expect(a.result.current).toBe(Date.parse('2026-10-18T12:00:00Z'));

    act(() => { vi.advanceTimersByTime(59_000); });
    expect(a.result.current).toBe(Date.parse('2026-10-18T12:01:00Z'));
    expect(b.result.current).toBe(Date.parse('2026-10-18T12:01:00Z'));

    a.unmount();
    expect(clearIntervalSpy).toHaveBeenCalledTimes(0);

    b.unmount();
    expect(clearIntervalSpy).toHaveBeenCalledTimes(1);

    c.unmount();
    expect(clearIntervalSpy).toHaveBeenCalledTimes(2);
  });

  it('reads current time when since changes without recreating timers or double-rendering', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-10-18T12:00:00Z'));
    const setIntervalSpy = vi.spyOn(globalThis, 'setInterval');
    const clearIntervalSpy = vi.spyOn(globalThis, 'clearInterval');

    let renders = 0;
    const { result, rerender, unmount } = renderHook(
      ({ since }) => {
        renders += 1;
        return useNow(true, 60_000, since);
      },
      { initialProps: { since: 1 } },
    );

    expect(setIntervalSpy).toHaveBeenCalledTimes(1);
    expect(renders).toBe(1);

    vi.setSystemTime(new Date('2026-10-18T12:00:15Z'));
    rerender({ since: 2 });

    expect(result.current).toBe(Date.parse('2026-10-18T12:00:15Z'));
    expect(renders).toBe(2);
    expect(setIntervalSpy).toHaveBeenCalledTimes(1);
    expect(clearIntervalSpy).toHaveBeenCalledTimes(0);

    unmount();
    expect(clearIntervalSpy).toHaveBeenCalledTimes(1);
  });

  it('registers no timer while inactive and cleans up when deactivated', () => {
    vi.useFakeTimers();
    const setIntervalSpy = vi.spyOn(globalThis, 'setInterval');
    const clearIntervalSpy = vi.spyOn(globalThis, 'clearInterval');

    const { rerender, unmount } = renderHook(({ active }) => useNow(active, 30_000), {
      initialProps: { active: false },
    });
    expect(setIntervalSpy).toHaveBeenCalledTimes(0);

    rerender({ active: true });
    expect(setIntervalSpy).toHaveBeenCalledTimes(1);

    rerender({ active: false });
    expect(clearIntervalSpy).toHaveBeenCalledTimes(1);

    unmount();
  });

  it('pauses ticks while document.hidden is true and catches up immediately on return', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-10-18T12:00:00Z'));
    let renders = 0;
    const { result, unmount } = renderHook(() => {
      renders += 1;
      return useNow(true, 1_000);
    });
    renders = 0;

    Object.defineProperty(document, 'hidden', { configurable: true, get: () => true });
    for (let i = 0; i < 5; i++) {
      act(() => { vi.advanceTimersByTime(1_000); });
    }
    expect(renders).toBe(0);

    Object.defineProperty(document, 'hidden', { configurable: true, get: () => false });
    act(() => { document.dispatchEvent(new Event('visibilitychange')); });
    expect(renders).toBe(1);
    expect(result.current).toBe(Date.parse('2026-10-18T12:00:05Z'));
    unmount();
  });
});
