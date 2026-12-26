import { act, renderHook } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { deferred } from '../../../test/deferred';
import type { OperationOutcome } from '../../shared/operation-receipt';
import { useOperationReceipt } from './use-operation-receipt';

function receipt(state: OperationOutcome['operationReceipt']['state'], host = 'host-a', id = 'id-1'): OperationOutcome {
  return {
    ok: false, message: `${state} (${id})`,
    operationReceipt: { host, id, state, lookup: state === 'not-sent' ? 'unavailable' : 'available' },
  };
}

const idle: Pick<ReturnType<typeof useOperationReceipt>, 'message' | 'pending' | 'busy' | 'blocked'> = {
  message: '', pending: undefined, busy: false, blocked: false,
};
const pending = receipt('pending');
const done = { ok: true, message: 'Completed' };

function setup() {
  const lookup = vi.mocked(window.clubhouse.annexClient.operationReceipt);
  return { ...renderHook(useOperationReceipt, { initialProps: 'A' }), lookup };
}

describe('useOperationReceipt', () => {
  it('blocks duplicate sends and checks and calls only the original callback', async () => {
    const { result, rerender, lookup } = setup();
    const action = deferred(), check = deferred();
    const send = vi.fn(() => action.promise);
    const original = vi.fn(), other = vi.fn(), repeat = vi.fn(async () => done);
    lookup.mockReturnValueOnce(check.promise);
    let running!: Promise<unknown>, checking!: Promise<void>;
    await act(async () => {
      await result.current.check();
      running = result.current.run(send, original);
      await result.current.run(repeat, other);
      await result.current.check();
    });
    expect(result.current).toMatchObject({ ...idle, busy: true, blocked: true });
    expect(lookup).not.toHaveBeenCalled();
    await act(async () => { action.resolve(pending); expect(await running).toBe(pending); });
    rerender('A');
    expect(result.current).toMatchObject({ pending, message: pending.message, busy: false, blocked: true });

    await act(async () => {
      await result.current.run(repeat, other);
      checking = result.current.check();
      await result.current.check();
    });
    expect(result.current).toMatchObject({ pending, message: pending.message, busy: true, blocked: true });
    expect(lookup).toHaveBeenCalledExactlyOnceWith('host-a', 'id-1');
    expect(original).not.toHaveBeenCalled();
    await act(async () => { check.resolve(done); await checking; await result.current.check(); });
    expect(lookup).toHaveBeenCalledOnce();
    expect(send).toHaveBeenCalledOnce();
    expect(repeat).not.toHaveBeenCalled();
    expect(other).not.toHaveBeenCalled();
    expect(original).toHaveBeenCalledExactlyOnceWith(done);
    expect(result.current).toMatchObject(idle);
  });

  it('keeps the handle and callback through a failed check and an unknown reply', async () => {
    const { result, lookup } = setup();
    const terminal = vi.fn(), send = vi.fn(async () => pending), uncertain = receipt('unknown');
    lookup.mockRejectedValueOnce(new Error("Error invoking remote method 'check': Error: offline"))
      .mockResolvedValueOnce(uncertain).mockResolvedValueOnce(done);
    await act(async () => { await result.current.run(send, terminal); await result.current.check(); });
    expect(result.current).toMatchObject({ message: 'Outcome unknown. offline', pending, busy: false, blocked: true });
    await act(async () => { await result.current.run(send); await result.current.check(); });
    expect(result.current).toMatchObject({ message: uncertain.message, pending: uncertain, busy: false, blocked: true });
    expect(terminal).not.toHaveBeenCalled();
    await act(async () => { await result.current.run(send); await result.current.check(); });
    expect(send).toHaveBeenCalledOnce();
    expect(lookup.mock.calls).toEqual([['host-a', 'id-1'], ['host-a', 'id-1'], ['host-a', 'id-1']]);
    expect(terminal).toHaveBeenCalledExactlyOnceWith(done);
    expect(result.current).toMatchObject(idle);
  });

  it('allows retry after a send error and a not-sent receipt', async () => {
    const { result, lookup } = setup();
    const first = vi.fn(), retry = vi.fn(), refused = receipt('not-sent');
    const send = vi.fn<() => Promise<unknown>>()
      .mockRejectedValueOnce(new Error("Error invoking remote method 'send': Error: denied"))
      .mockResolvedValueOnce(refused).mockResolvedValueOnce(done);
    await act(async () => { await result.current.run(send, first); });
    expect(result.current).toMatchObject({ ...idle, message: 'denied' });
    await act(async () => { await result.current.run(send, first); await result.current.check(); });
    expect(result.current).toMatchObject({ ...idle, message: refused.message });
    expect(lookup).not.toHaveBeenCalled();
    await act(async () => { expect(await result.current.run(send, retry)).toBe(done); });
    expect(send).toHaveBeenCalledTimes(3);
    expect(first).not.toHaveBeenCalled();
    expect(retry).toHaveBeenCalledExactlyOnceWith(done);
    expect(result.current).toMatchObject(idle);
  });

  it.each([
    [{ ok: false, message: 'Denied', error: 'details' }, 'Denied'],
    [{ ok: false, error: 'Conflict' }, 'Conflict'],
    [{ ok: false }, 'Operation failed.'],
  ] as const)('reports terminal failure %o as %s and releases the action', async (failure, message) => {
    const { result } = setup();
    const terminal = vi.fn();
    await act(async () => { await result.current.run(async () => failure, terminal); });
    expect(terminal).toHaveBeenCalledExactlyOnceWith(failure);
    expect(result.current).toMatchObject({ ...idle, message });
  });

  it.each([
    ['send', 'success'], ['send', 'rejection'], ['check', 'success'], ['check', 'rejection'],
  ])('ignores an old %s %s after A → B → A without erasing the new receipt', async (phase, outcome) => {
    const { result, rerender, lookup } = setup();
    const late = deferred(), retired = vi.fn(), current = vi.fn();
    const fresh = receipt('pending', 'host-b', 'id-2');
    const send = vi.fn((_current: () => boolean) => phase === 'send' ? late.promise : Promise.resolve(pending));
    let old!: Promise<unknown>;
    await act(async () => {
      old = result.current.run(send, retired);
      if (phase === 'check') {
        await old;
        lookup.mockReturnValueOnce(late.promise);
        old = result.current.check();
      }
    });
    expect(send).toHaveBeenCalledOnce();
    const [[isCurrent]] = send.mock.calls;
    expect(isCurrent()).toBe(true);
    if (phase === 'check') expect(lookup).toHaveBeenCalledExactlyOnceWith('host-a', 'id-1');
    rerender('B');
    expect(result.current).toMatchObject(idle);
    rerender('A');
    expect(isCurrent()).toBe(false);
    expect(result.current).toMatchObject(idle);
    await act(async () => { await result.current.run(async () => fresh, current); });
    await act(async () => {
      if (outcome === 'success') late.resolve(done);
      else late.reject(new Error('stale'));
      await old;
    });
    expect(result.current).toMatchObject({ pending: fresh, message: fresh.message, busy: false, blocked: true });
    expect(retired).not.toHaveBeenCalled();
    expect(current).not.toHaveBeenCalled();
    lookup.mockResolvedValueOnce(done);
    await act(async () => { await result.current.check(); });
    expect(lookup).toHaveBeenLastCalledWith('host-b', 'id-2');
    expect(current).toHaveBeenCalledExactlyOnceWith(done);
    expect(retired).not.toHaveBeenCalled();
  });

  it('skips a prior scope and ignores a send that completes after unmount', async () => {
    const { result, rerender, unmount, lookup } = setup();
    await act(async () => { await result.current.run(async () => pending); });
    rerender('B');
    await act(async () => { await result.current.check(); });
    expect(lookup).not.toHaveBeenCalled();
    const late = deferred(), terminal = vi.fn();
    const send = vi.fn((_current: () => boolean) => late.promise);
    let running!: Promise<unknown>;
    act(() => { running = result.current.run(send, terminal); });
    expect(send).toHaveBeenCalledOnce();
    const [[isCurrent]] = send.mock.calls;
    expect(isCurrent()).toBe(true);
    unmount();
    expect(isCurrent()).toBe(false);
    await act(async () => { late.resolve(done); await running; });
    expect(terminal).not.toHaveBeenCalled();
  });
});
