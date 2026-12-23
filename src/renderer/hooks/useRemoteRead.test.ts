import { act, renderHook } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { answerOf, useRemoteRead } from './useRemoteRead';

/** Answers given by hand, in any order. */
function answers() {
  const waiting: Array<{ resolve: (value: string) => void; reject: (err: unknown) => void }> = [];
  const ask = vi.fn(() => new Promise<string>((resolve, reject) => { waiting.push({ resolve, reject }); }));
  return { ask, give: (n: number, value: string) => act(async () => { waiting[n].resolve(value); }), fail: (n: number, err: unknown = new Error('no')) => act(async () => { waiting[n].reject(err); }) };
}
const MINI = { fingerprint: 'mini', connected: true, generation: 1, question: '' };
function open(read: () => Promise<string>, over: Partial<typeof MINI> = {}) {
  return renderHook((props: typeof MINI) => useRemoteRead(props, read, 'Could not read it.', props.question), { initialProps: { ...MINI, ...over } });
}

describe('useRemoteRead', () => {
  it('reads when connected, and nothing while offline', async () => {
    const { ask, give } = answers();
    const { result, rerender } = open(ask, { connected: false });
    await act(async () => { await result.current.reload(); });
    expect(ask).not.toHaveBeenCalled();
    expect(result.current).toMatchObject({ value: null, error: null, loading: false });
    rerender(MINI);
    expect(result.current.loading).toBe(true);
    await give(0, 'a');
    expect(result.current).toMatchObject({ value: 'a', error: null, loading: false });
  });

  it.each([
    ['the computer', { fingerprint: 'studio' }],
    ['the connection', { generation: 2 }],
    ['the question', { question: 'next page' }],
    ['being connected', { connected: false }],
  ])('shows nothing of before in the very render where %s changes, and drops its late answer', async (_what, change) => {
    const { ask, give } = answers();
    const seen: Array<string | null> = [];
    const { rerender, result } = renderHook((props: typeof MINI) => {
      const read = useRemoteRead(props, ask, 'x', props.question);
      seen.push(read.value);
      return read;
    }, { initialProps: MINI });
    await give(0, 'a');
    void act(() => { void result.current.reload(); });
    seen.length = 0;
    rerender({ ...MINI, ...change });
    expect(seen).not.toContain('a');
    await give(1, 'late');
    expect(result.current.value).toBeNull();
  });

  it('keeps the newest of two reads, whichever answers last', async () => {
    const { ask, give, fail } = answers();
    const { result } = open(ask);
    act(() => { void result.current.reload(); });
    await give(1, 'newer');
    await give(0, 'older');
    expect(result.current).toMatchObject({ value: 'newer', loading: false });
    act(() => { void result.current.reload(); });
    act(() => { void result.current.reload(); });
    await fail(2);
    expect(result.current).toMatchObject({ value: 'newer', error: null, loading: true });
    await give(3, 'newest');
    expect(result.current).toMatchObject({ value: 'newest', error: null, loading: false });
  });

  it('keeps what is shown when reading it again fails, and says so', async () => {
    const { ask, give, fail } = answers();
    const { result } = open(ask);
    await give(0, 'a');
    act(() => { void result.current.reload(); });
    await fail(1);
    expect(result.current).toMatchObject({ value: 'a', error: 'Could not read it.', loading: false });
    act(() => { void result.current.reload(); });
    expect(result.current.error).toBeNull();
  });

  it('shows what a change answers, one at a time, and why one failed', async () => {
    const { ask, give } = answers();
    const { result } = open(ask);
    const change = answers();
    await act(async () => { await result.current.save(change.ask, 'x'); });
    expect(change.ask).not.toHaveBeenCalled();
    await give(0, 'a');
    act(() => { void result.current.save(change.ask, 'Could not save it.'); });
    expect(change.ask).toHaveBeenCalledWith('a');
    expect(result.current.saving).toBe(true);
    await act(async () => { await result.current.save(change.ask, 'x'); });
    expect(change.ask).toHaveBeenCalledTimes(1);
    await change.give(0, 'b');
    expect(result.current).toMatchObject({ value: 'b', saving: false });
    act(() => { void result.current.save(change.ask, (err) => `Because: ${(err as Error).message}`); });
    await change.fail(1, new Error('full'));
    expect(result.current).toMatchObject({ value: 'b', error: 'Because: full', saving: false });
    act(() => { void result.current.save(change.ask, 'Could not save it.'); });
    expect(result.current.error).toBeNull();
    await change.fail(2);
    expect(result.current.error).toBe('Could not save it.');
  });

  it('doesn’t show or hold up another computer with a change that is still being made', async () => {
    const { ask, give } = answers();
    const { result, rerender } = open(ask);
    await give(0, 'a');
    const change = answers();
    act(() => { void result.current.save(change.ask, 'Could not save it.'); });
    rerender({ ...MINI, fingerprint: 'studio' });
    await give(1, 'of studio');
    expect(result.current).toMatchObject({ value: 'of studio', saving: false });
    await change.give(0, 'of mini');
    expect(result.current).toMatchObject({ value: 'of studio', error: null });
  });
});

describe('answerOf', () => {
  it('passes on an answer that is valid and refuses any other', async () => {
    const isText = (value: unknown): value is string => typeof value === 'string';
    await expect(answerOf(Promise.resolve('a'), isText)).resolves.toBe('a');
    await expect(answerOf(Promise.resolve(1), isText)).rejects.toThrow('Unexpected answer');
  });
});
