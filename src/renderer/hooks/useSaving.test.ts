import { act, renderHook } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { useBusy } from './useSaving';

describe('useBusy', () => {
  it('is busy until the work ends, and answers whether it worked', async () => {
    const { result } = renderHook(() => useBusy());
    let finish = () => {};
    let worked: Promise<boolean>;
    act(() => { worked = result.current.run(() => new Promise<void>((resolve) => { finish = resolve; })); });
    expect(result.current.busy).toBe(true);
    await act(async () => { finish(); await worked; });
    expect(result.current).toMatchObject({ busy: false, error: null });
    expect(await worked!).toBe(true);
  });

  it('shows why the work failed, also when it throws at once, until the next run', async () => {
    const { result } = renderHook(() => useBusy());
    await act(async () => { expect(await result.current.run(() => { throw new Error('no room'); })).toBe(false); });
    expect(result.current).toMatchObject({ busy: false, error: 'no room' });
    const thrown = new Error('raw');
    const said = vi.fn(() => 'Try again.');
    await act(async () => { await result.current.run(() => Promise.reject(thrown), said); });
    expect(said).toHaveBeenCalledWith(thrown);
    expect(result.current.error).toBe('Try again.');
    await act(async () => { await result.current.run(async () => {}); });
    expect(result.current.error).toBeNull();
  });
});
