import { act, renderHook } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { readThen, useRead, useReadFor } from './useRead';

/** Answers given by hand, in any order. */
function answers() {
  const waiting: Array<{ resolve: (value: string) => void; reject: (err: unknown) => void }> = [];
  const ask = vi.fn(() => new Promise<string>((resolve, reject) => { waiting.push({ resolve, reject }); }));
  return {
    ask,
    give: (n: number, value: string) => act(async () => { waiting[n].resolve(value); }),
    fail: (n: number) => act(async () => { waiting[n].reject(new Error('no')); }),
  };
}

describe('readThen', () => {
  it('hands over the answer, or why it failed, also when the read throws at once', async () => {
    const show = vi.fn();
    const fail = vi.fn();
    const thrown = new Error('missing');
    readThen(async () => 'a', show, fail);
    readThen(() => { throw thrown; }, show, fail);
    await act(async () => {});
    expect(show.mock.calls).toEqual([['a']]);
    expect(fail.mock.calls).toEqual([[thrown]]);
  });

  it('says nothing once stopped', async () => {
    const { ask, give, fail } = answers();
    const said = vi.fn();
    const stops = [readThen(ask, said, said), readThen(ask, said, said)];
    stops.forEach((stop) => stop());
    await give(0, 'a');
    await fail(1);
    expect(ask).toHaveBeenCalledTimes(2);
    expect(said).not.toHaveBeenCalled();
  });
});

describe('useRead', () => {
  it('keeps the last answer while it asks again, and drops an answer to the older read', async () => {
    const { ask, give } = answers();
    const { result, rerender } = renderHook(({ dep }) => useRead(true, ask, 'none', [dep])[0], { initialProps: { dep: 1 } });
    expect(result.current).toBe('none');
    await give(0, 'a');
    expect(result.current).toBe('a');
    rerender({ dep: 2 });
    rerender({ dep: 3 });
    expect(result.current).toBe('a');
    await give(2, 'c');
    await give(1, 'b');
    expect(result.current).toBe('c');
  });

  it('is empty while inactive, asking nothing', async () => {
    const { ask, give } = answers();
    const { result, rerender } = renderHook(({ active }) => useRead(active, ask, 'none', [])[0], { initialProps: { active: true } });
    await give(0, 'a');
    rerender({ active: false });
    expect(result.current).toBe('none');
    expect(ask).toHaveBeenCalledTimes(1);
  });

  it('shows what a failure shows, also when the read throws at once', async () => {
    const { ask, fail } = answers();
    const rejected = renderHook(() => useRead<string | null>(true, ask, null, [], 'failed')[0]);
    await fail(0);
    expect(rejected.result.current).toBe('failed');
    const thrown = renderHook(() => useRead(true, () => { throw new Error('missing'); }, 'none', [])[0]);
    await act(async () => {});
    expect(thrown.result.current).toBe('none');
  });
});

describe('useReadFor', () => {
  it('shows nothing of the old subject in the very render where the subject changes', async () => {
    const { ask, give } = answers();
    const seen: Array<string | null> = [];
    const { rerender } = renderHook(({ id }) => { seen.push(useReadFor(true, [id], ask, 'failed')); }, { initialProps: { id: 1 } });
    await give(0, 'a');
    expect(seen.at(-1)).toBe('a');
    seen.length = 0;
    rerender({ id: 2 });
    expect(seen).not.toContain('a');
    await give(1, 'b');
    expect(seen.at(-1)).toBe('b');
  });

  it('keeps the answer while asked again about the same subject, and reports only answers still wanted', async () => {
    const { ask, give, fail } = answers();
    const onAnswer = vi.fn();
    const { result, rerender } = renderHook(({ again }) => useReadFor(true, ['x'], ask, 'failed', { again: [again], onAnswer }), { initialProps: { again: 1 } });
    await give(0, 'a');
    rerender({ again: 2 });
    rerender({ again: 3 });
    expect(result.current).toBe('a');
    await give(1, 'late');
    expect(onAnswer.mock.calls).toEqual([['a']]);
    await fail(2);
    expect(result.current).toBe('failed');
    expect(onAnswer).toHaveBeenCalledTimes(1);
  });
});
