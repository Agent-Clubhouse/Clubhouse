import { act, renderHook } from '@testing-library/react';
import { useArmed } from './useArmed';

describe('useArmed', () => {
  afterEach(() => vi.useRealTimers());

  it('arms only after the delay, and starts over each time', () => {
    vi.useFakeTimers();
    const { result, rerender } = renderHook(({ active }) => useArmed(active, 800), { initialProps: { active: false } });
    expect(result.current).toBe(false);
    for (let round = 0; round < 2; round++) {
      rerender({ active: true });
      act(() => { vi.advanceTimersByTime(799); });
      expect(result.current).toBe(false);
      act(() => { vi.advanceTimersByTime(1); });
      expect(result.current).toBe(true);
      rerender({ active: false });
      expect(result.current).toBe(false);
    }
  });
});
