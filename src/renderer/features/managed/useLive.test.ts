import { act, renderHook, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { useLive } from './managedApi';

describe('useLive', () => {
  it('reloads what is shown now when a save for the agent before it finishes late', async () => {
    const load = vi.fn(async (id: string) => `settings of ${id}`);
    const { result, rerender } = renderHook(({ id }) => useLive(() => load(id), [id], true, () => () => {}), { initialProps: { id: 'a' } });
    await waitFor(() => expect(result.current.value).toBe('settings of a'));
    const reloadFromBefore = result.current.reload;

    rerender({ id: 'b' });
    await waitFor(() => expect(result.current.value).toBe('settings of b'));
    await act(async () => { reloadFromBefore(); });

    expect(load.mock.calls.map(([id]) => id)).toEqual(['a', 'b', 'b']);
    expect(result.current.value).toBe('settings of b');
  });
});
