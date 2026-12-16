import { afterEach, expect, it, vi } from 'vitest';
import { act, renderHook, waitFor } from '@testing-library/react';
import { controllerAsks, initControllerAskSync, useControllerAsks } from './controllerAsks';
import { useDispatcherStore } from './dispatcherStore';
import { DISPATCHER_OFF } from '../../../shared/dispatcher-types';
import { useChatStore, type PendingQuestion } from '../../stores/chatStore';
import { usePendingPermissionStore } from '../../stores/pendingPermissionStore';

const question: PendingQuestion = { requestId: 'q1', ts: 10, questions: [{ id: 'choice', prompt: 'Synthetic choice?', options: [{ id: 'yes', label: 'Yes' }], allowFreeText: false }] };
const queue = { requestId: 'queue-q1', agentId: 'controller', toolName: 'AskUserQuestion', message: 'Synthetic question', createdAt: 10 };
const state = { ...DISPATCHER_OFF, enabled: true, running: true, workRunning: true, agentId: 'controller', chatAgentId: 'dispatcher', chatPath: '/tmp/synthetic-dispatcher-chat' };

afterEach(() => {
  vi.restoreAllMocks();
  useDispatcherStore.getState().setState(DISPATCHER_OFF);
  usePendingPermissionStore.setState({ byRequestId: {} });
  useChatStore.setState({ agents: {}, live: {}, loaded: {}, loading: {} });
});

it('preserves queue-only and chat-only questions, merges either arrival order, and retains unrelated linked requests', () => {
  expect(controllerAsks('controller', true, [queue], [], [])).toMatchObject([{ permission: { requestId: queue.requestId } }]);
  expect(controllerAsks('controller', true, [], [], [question])).toMatchObject([{ question: { requestId: 'q1' } }]);
  expect(controllerAsks('controller', true, [queue], [], [question])).toHaveLength(2);
  for (const copy of [{ ...queue, chatRequestId: 'q1' }, { ...queue, toolName: 'synthetic_tool', chatRequestId: 'q1' }]) {
    const merged = controllerAsks('controller', true, [copy], [], [question]);
    expect(merged).toHaveLength(1);
    expect(merged[0].question?.requestId).toBe('q1');
  }
  const unrelated = { ...queue, requestId: 'queue-q2', chatRequestId: 'q2' };
  const asks = controllerAsks('controller', true, [{ ...queue, chatRequestId: 'q1' }, unrelated], [], [question]);
  expect(asks).toHaveLength(2);
  expect(asks[0].permission?.requestId).toBe('queue-q2');
  expect(controllerAsks('controller', true, [{ ...queue, chatRequestId: 'q1' }, { ...queue, requestId: 'unrelated-unlinked' }], [], [question])).toHaveLength(2);
  expect(controllerAsks('controller', false, [queue], [], [question])).toEqual([]);
});

it('loads a small live snapshot once on attach and each new session, without history reads', async () => {
  useChatStore.setState({ agents: {}, live: {}, loaded: {}, loading: {} });
  usePendingPermissionStore.setState({ byRequestId: {} });
  let session = 'session-one';
  const read = vi.spyOn(window.clubhouse.chat, 'readTranscript');
  const get = vi.fn(async () => ({ sessionId: session, sessionStartedSeq: 1, permissions: [], questions: [question] }));
  Object.assign(window.clubhouse.chat, { getPendingAsks: get });
  useDispatcherStore.getState().setState(state);
  const stop = initControllerAskSync();
  try {
    const hook = renderHook(useControllerAsks);
    await waitFor(() => expect(hook.result.current[0]?.question?.requestId).toBe('q1'));
    expect(get).toHaveBeenCalledTimes(1);
    act(() => { useChatStore.getState().applyEvent({ agentId: 'controller', sessionId: session, seq: 1, ts: 1, type: 'session_started', data: { provider: 'claude-code', driver: 'claude_stream_json', capabilities: {}, resumed: false } } as unknown as import('../../../shared/chat').ChatEvent); });
    expect(hook.result.current[0]?.question?.requestId).toBe('q1');
    expect(get).toHaveBeenCalledTimes(1);
    expect(read).not.toHaveBeenCalled();
    session = 'session-two';
    act(() => { useChatStore.setState((s) => ({ agents: { ...s.agents, controller: { ...s.agents.controller, sessionId: session } } })); });
    expect(hook.result.current).toHaveLength(0);
    await waitFor(() => expect(hook.result.current[0]?.question?.requestId).toBe('q1'));
    expect(get).toHaveBeenCalledTimes(2);
    expect(read).not.toHaveBeenCalled();
  } finally { stop(); }
});

it('replays a withdrawal received while the one snapshot read is in flight', async () => {
  useChatStore.setState({ agents: {}, live: {}, loaded: {}, loading: {} });
  usePendingPermissionStore.setState({ byRequestId: {} });
  let publish!: Parameters<typeof window.clubhouse.chat.onEvent>[0];
  vi.spyOn(window.clubhouse.chat, 'onEvent').mockImplementation((callback) => { publish = callback; return () => {}; });
  let complete!: (snapshot: import('../../../shared/chat').ChatPendingAsksSnapshot) => void;
  const get = vi.fn(() => new Promise<import('../../../shared/chat').ChatPendingAsksSnapshot>((resolve) => { complete = resolve; }));
  Object.assign(window.clubhouse.chat, { getPendingAsks: get });
  useDispatcherStore.getState().setState(state);
  const stop = initControllerAskSync();
  try {
    const hook = renderHook(useControllerAsks);
    publish({ agentId: 'controller', sessionId: 'session-one', seq: 3, ts: 30, type: 'question_resolved', data: { requestId: 'q1', answers: {}, cancelled: true } });
    await act(async () => { complete({ sessionId: 'session-one', permissions: [], questions: [question] }); });
    expect(hook.result.current).toHaveLength(0);
    expect(get).toHaveBeenCalledTimes(1);
  } finally { stop(); }
});
