import { act, fireEvent, render, renderHook, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { PendingPermissionInfo } from '../../../../shared/permission-types';
import { usePendingPermissionStore } from '../../../stores/pendingPermissionStore';
import type { ChatActions } from './useChatSession';
import { PendingSteps, usePendingAnswers } from './usePendingAnswers';

function makeActions(overrides: Partial<ChatActions> = {}): ChatActions {
  return {
    send: vi.fn(async () => null),
    interrupt: vi.fn(async () => true),
    respondPermission: vi.fn(async () => true),
    answerQuestion: vi.fn(async () => true),
    setLevel: vi.fn(async () => true),
    isSessionCurrent: vi.fn(() => true),
    isRequestCurrent: vi.fn(() => true),
    ...overrides,
  };
}

function makeQueuePermission(
  requestId: string,
  overrides: Partial<PendingPermissionInfo> = {},
): PendingPermissionInfo {
  return {
    requestId,
    agentId: 'agent-1',
    toolName: 'Bash',
    createdAt: 1000,
    timeoutMs: 60_000,
    ...overrides,
  };
}

describe('usePendingAnswers', () => {
  beforeEach(() => {
    usePendingPermissionStore.setState({ byRequestId: {}, selectedTarget: null });
  });

  it('filters unlinked queue entries to the current agent in oldest-first order and excludes linked chat requests', () => {
    usePendingPermissionStore.setState({
      byRequestId: {
        q2: makeQueuePermission('q2', { agentId: 'agent-1', createdAt: 200 }),
        q1: makeQueuePermission('q1', { agentId: 'agent-1', createdAt: 100 }),
        qLinked: makeQueuePermission('qLinked', { agentId: 'agent-1', chatRequestId: 'chat-1', createdAt: 50 }),
        qOther: makeQueuePermission('qOther', { agentId: 'agent-2', createdAt: 10 }),
      },
      selectedTarget: null,
    });

    const { result } = renderHook(() =>
      usePendingAnswers({
        agentId: 'agent-1',
        sessionId: 'sess-1',
        waiting: ['chat-1', 'chat-2'],
        actions: makeActions(),
      }),
    );

    expect(result.current.unlinkedQueue.map((p) => p.requestId)).toEqual(['q1', 'q2']);
    expect(result.current.queueIndex).toBe(0);
    expect(result.current.requestIndex).toBe(0);
  });

  it('answers each request once, locks synchronously against duplicate clicks, and forwards respondPermission arguments', async () => {
    let finishFirst!: (ok: boolean) => void;
    const respondPermission = vi.fn(() => new Promise<boolean>((resolve) => { finishFirst = resolve; }));
    const actions = makeActions({ respondPermission });
    const waiting = ['req-1', 'req-2'];

    const { result } = renderHook(() =>
      usePendingAnswers({ agentId: 'agent-1', sessionId: 'sess-1', waiting, actions }),
    );

    let firstPromise!: Promise<boolean>;
    let duplicateResult = true;
    await act(async () => {
      firstPromise = result.current.respondPermission('req-1', 'allow_once', { message: 'looks good' });
      // Same-tick second call is immediately rejected by the synchronous lock
      duplicateResult = await result.current.respondPermission('req-1', 'reject_once');
    });

    expect(duplicateResult).toBe(false);
    expect(respondPermission).toHaveBeenCalledTimes(1);
    expect(respondPermission).toHaveBeenCalledWith('req-1', 'allow_once', { message: 'looks good' });
    expect(result.current.answered.has('req-1')).toBe(true);

    let firstResult = false;
    await act(async () => {
      finishFirst(true);
      firstResult = await firstPromise;
    });
    expect(firstResult).toBe(true);
    expect(result.current.answered.has('req-1')).toBe(true);

    // Already-answered request remains locked while still in waiting
    let repeat = true;
    await act(async () => {
      repeat = await result.current.respondPermission('req-1', 'allow_once');
    });
    expect(repeat).toBe(false);
    expect(respondPermission).toHaveBeenCalledTimes(1);
  });

  it('releases the lock and allows retry when send returns false or throws', async () => {
    const actions = makeActions();
    const waiting = ['q-1'];
    const { result } = renderHook(() =>
      usePendingAnswers({ agentId: 'agent-1', sessionId: 'sess-1', waiting, actions }),
    );

    // 1. send resolves false -> unlocks for retry
    const failedSend = vi.fn(async () => false);
    let first = true;
    await act(async () => {
      first = await result.current.answer('question', 'q-1', failedSend);
    });
    expect(first).toBe(false);
    expect(result.current.answered.has('q-1')).toBe(false);

    // 2. send rejects -> propagates rejection and still unlocks in finally
    const throwingSend = vi.fn(async () => { throw new Error('IPC disconnected'); });
    let caught: unknown;
    await act(async () => {
      try {
        await result.current.answer('question', 'q-1', throwingSend);
      } catch (err) {
        caught = err;
      }
    });
    expect(caught).toBeInstanceOf(Error);
    expect((caught as Error).message).toBe('IPC disconnected');
    expect(result.current.answered.has('q-1')).toBe(false);

    // 3. Subsequent retry succeeds
    const okSend = vi.fn(async () => true);
    let retried = false;
    await act(async () => {
      retried = await result.current.answer('question', 'q-1', okSend);
    });
    expect(retried).toBe(true);
    expect(result.current.answered.has('q-1')).toBe(true);
  });

  it('blocks answering when request is absent from waiting or live session/request guards fail', async () => {
    const send = vi.fn(async () => true);
    const isSessionCurrent = vi.fn(() => true);
    const isRequestCurrent = vi.fn(() => true);
    const actions = makeActions({ isSessionCurrent, isRequestCurrent });

    const { result } = renderHook(() =>
      usePendingAnswers({ agentId: 'agent-1', sessionId: 'sess-1', waiting: ['req-1'], actions }),
    );

    // Not in waiting
    let missingResult = true;
    await act(async () => {
      missingResult = await result.current.answer('permission', 'req-missing', send);
    });
    expect(missingResult).toBe(false);
    expect(send).not.toHaveBeenCalled();

    // Session no longer current
    isSessionCurrent.mockReturnValueOnce(false);
    let sessionResult = true;
    await act(async () => {
      sessionResult = await result.current.answer('permission', 'req-1', send);
    });
    expect(sessionResult).toBe(false);
    expect(isSessionCurrent).toHaveBeenCalledWith('sess-1');
    expect(send).not.toHaveBeenCalled();

    // Request no longer current
    isRequestCurrent.mockReturnValueOnce(false);
    let requestResult = true;
    await act(async () => {
      requestResult = await result.current.answer('question', 'req-1', send);
    });
    expect(requestResult).toBe(false);
    expect(isRequestCurrent).toHaveBeenCalledWith('sess-1', 'req-1', 'question');
    expect(send).not.toHaveBeenCalled();
  });

  it('isolates stale closures across agent/session switches and preserves queue selection on first hydration only', async () => {
    usePendingPermissionStore.setState({
      byRequestId: {
        q1: makeQueuePermission('q1', { agentId: 'agent-1', createdAt: 100 }),
        q2: makeQueuePermission('q2', { agentId: 'agent-1', createdAt: 200 }),
      },
      selectedTarget: null,
    });

    const actions = makeActions();
    const waiting = ['req-1', 'req-2'];
    const { result, rerender } = renderHook(
      ({ agentId, sessionId, w }: { agentId: string; sessionId: string | null; w: readonly string[] }) =>
        usePendingAnswers({ agentId, sessionId, waiting: w, actions }),
      { initialProps: { agentId: 'agent-1', sessionId: null as string | null, w: waiting } },
    );

    act(() => {
      result.current.selectQueue('q2');
      result.current.selectRequest('req-2');
    });
    expect(result.current.queueIndex).toBe(1);
    expect(result.current.requestIndex).toBe(1);

    await act(async () => { await result.current.answer('permission', 'req-1', async () => true); });
    expect(result.current.answered.has('req-1')).toBe(true);

    const staleAnswerFromNullSession = result.current.answer;

    // First hydration (sessionId: null -> 'sess-1') clears answered and request selection,
    // but preserves selectedQueueRequest
    rerender({ agentId: 'agent-1', sessionId: 'sess-1', w: waiting });
    expect(result.current.answered.size).toBe(0);
    expect(result.current.requestIndex).toBe(0);
    expect(result.current.queueIndex).toBe(1);

    // Calling the stale answer closure from before hydration is refused
    const staleSend = vi.fn(async () => true);
    let staleResult = true;
    await act(async () => {
      staleResult = await staleAnswerFromNullSession('permission', 'req-1', staleSend);
    });
    expect(staleResult).toBe(false);
    expect(staleSend).not.toHaveBeenCalled();

    // Switching to a new session ('sess-1' -> 'sess-2') resets selectedQueueRequest too
    rerender({ agentId: 'agent-1', sessionId: 'sess-2', w: waiting });
    expect(result.current.queueIndex).toBe(0);

    // Switching to a different agent resets selections and locks
    act(() => { result.current.selectRequest('req-2'); });
    expect(result.current.requestIndex).toBe(1);
    rerender({ agentId: 'agent-2', sessionId: 'sess-2', w: waiting });
    expect(result.current.requestIndex).toBe(0);
    expect(result.current.answered.size).toBe(0);
  });

  it('prunes answered ids when they leave waiting and prevents an old failing send from unlocking a replacement lock', async () => {
    const actions = makeActions();
    let finishOld!: (ok: boolean) => void;
    const oldSend = vi.fn(() => new Promise<boolean>((resolve) => { finishOld = resolve; }));

    const { result, rerender } = renderHook(
      ({ w }: { w: readonly string[] }) =>
        usePendingAnswers({ agentId: 'agent-1', sessionId: 'sess-1', waiting: w, actions }),
      { initialProps: { w: ['req-1', 'req-2'] as readonly string[] } },
    );

    let oldPromise!: Promise<boolean>;
    await act(async () => {
      oldPromise = result.current.answer('permission', 'req-1', oldSend);
    });
    expect(result.current.answered.has('req-1')).toBe(true);

    // req-1 leaves waiting -> pruned from answered and lock map
    rerender({ w: ['req-2'] });
    expect(result.current.answered.has('req-1')).toBe(false);

    // req-1 re-enters waiting and starts a brand-new attempt
    rerender({ w: ['req-1', 'req-2'] });
    let finishNew!: (ok: boolean) => void;
    const newSend = vi.fn(() => new Promise<boolean>((resolve) => { finishNew = resolve; }));
    let newPromise!: Promise<boolean>;
    await act(async () => {
      newPromise = result.current.answer('permission', 'req-1', newSend);
    });
    expect(result.current.answered.has('req-1')).toBe(true);

    // Old attempt resolves false -> token mismatch means it must NOT clear the new lock
    await act(async () => {
      finishOld(false);
      await oldPromise;
    });
    expect(result.current.answered.has('req-1')).toBe(true);

    await act(async () => {
      finishNew(true);
      await newPromise;
    });
    expect(result.current.answered.has('req-1')).toBe(true);
  });

  it('routes selectedTarget to chat or unlinked queue, ignores other agents, and lets manual selection supersede pending targets', () => {
    usePendingPermissionStore.setState({
      byRequestId: {
        q1: makeQueuePermission('q1', { agentId: 'agent-1', createdAt: 100 }),
        q2: makeQueuePermission('q2', { agentId: 'agent-1', createdAt: 200 }),
      },
      selectedTarget: null,
    });

    const actions = makeActions();
    const { result, rerender } = renderHook(
      ({ w }: { w: readonly string[] }) =>
        usePendingAnswers({ agentId: 'agent-1', sessionId: 'sess-1', waiting: w, actions }),
      { initialProps: { w: ['chat-1', 'chat-2'] as readonly string[] } },
    );

    // Target for another agent is ignored
    act(() => {
      usePendingPermissionStore.getState().selectTarget({ agentId: 'agent-other', chatRequestId: 'chat-2' });
    });
    expect(result.current.requestIndex).toBe(0);

    // Target for unlinked queue selects q2
    act(() => {
      usePendingPermissionStore.getState().selectTarget({ agentId: 'agent-1', source: 'queue', requestId: 'q2' });
    });
    expect(result.current.queueIndex).toBe(1);

    // Target for chatRequestId selects chat-2 and clears selectedQueueRequest
    act(() => {
      usePendingPermissionStore.getState().selectTarget({ agentId: 'agent-1', chatRequestId: 'chat-2' });
    });
    expect(result.current.requestIndex).toBe(1);
    expect(result.current.queueIndex).toBe(0);

    // Target arriving before chat-3 enters waiting does not override manual selection once user navigates
    act(() => {
      usePendingPermissionStore.getState().selectTarget({ agentId: 'agent-1', chatRequestId: 'chat-3' });
    });
    act(() => {
      result.current.selectRequest('chat-1');
    });
    expect(result.current.requestIndex).toBe(0);

    rerender({ w: ['chat-1', 'chat-2', 'chat-3'] });
    expect(result.current.requestIndex).toBe(0);

    // A fresh target with a new nonce applies once its chatRequestId is present
    act(() => {
      usePendingPermissionStore.getState().selectTarget({ agentId: 'agent-1', chatRequestId: 'chat-3' });
    });
    expect(result.current.requestIndex).toBe(2);
  });

  it('handles unmount cleanly even when an answer promise settles afterwards', async () => {
    let finish!: (ok: boolean) => void;
    const actions = makeActions({
      respondPermission: vi.fn(() => new Promise<boolean>((resolve) => { finish = resolve; })),
    });
    const { result, unmount } = renderHook(() =>
      usePendingAnswers({ agentId: 'agent-1', sessionId: 'sess-1', waiting: ['req-1'], actions }),
    );

    let pending!: Promise<boolean>;
    await act(async () => {
      pending = result.current.respondPermission('req-1', 'allow_once');
    });
    unmount();

    let settled = true;
    await act(async () => {
      finish(false);
      settled = await pending;
    });
    expect(settled).toBe(false);
  });
});

describe('PendingSteps', () => {
  it('renders a single pending status without navigation buttons', () => {
    render(<PendingSteps ids={['r1']} index={0} onSelect={vi.fn()} />);

    expect(screen.getByRole('status')).toHaveTextContent('1 pending');
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('navigates between multiple chat requests and disables boundary buttons', () => {
    const onSelect = vi.fn();
    const ids = ['r1', 'r2', 'r3'];
    const { rerender } = render(<PendingSteps ids={ids} index={0} onSelect={onSelect} />);

    expect(screen.getByRole('status')).toHaveTextContent('3 pending; showing 1 of 3');
    expect(screen.getByRole('button', { name: 'Previous request' })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'Next request' }));
    expect(onSelect).toHaveBeenLastCalledWith('r2');

    rerender(<PendingSteps ids={ids} index={1} onSelect={onSelect} />);
    expect(screen.getByRole('status')).toHaveTextContent('3 pending; showing 2 of 3');
    fireEvent.click(screen.getByRole('button', { name: 'Previous request' }));
    expect(onSelect).toHaveBeenLastCalledWith('r1');
    fireEvent.click(screen.getByRole('button', { name: 'Next request' }));
    expect(onSelect).toHaveBeenLastCalledWith('r3');

    rerender(<PendingSteps ids={ids} index={2} onSelect={onSelect} />);
    expect(screen.getByRole('status')).toHaveTextContent('3 pending; showing 3 of 3');
    expect(screen.getByRole('button', { name: 'Previous request' })).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Next request' })).toBeDisabled();
  });

  it('labels queue requests when kind="queue "', () => {
    const onSelect = vi.fn();
    render(<PendingSteps kind="queue " ids={['q1', 'q2']} index={0} onSelect={onSelect} />);

    expect(screen.getByRole('status')).toHaveTextContent('2 queue pending; showing 1 of 2');
    expect(screen.getByRole('button', { name: 'Previous queue request' })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'Next queue request' }));
    expect(onSelect).toHaveBeenCalledWith('q2');
  });
});
