import { CHAT_CONTRACT_VERSION } from '../../../shared/chat';
import { afterEach, expect, it, vi } from 'vitest';
import { act, renderHook, waitFor } from '@testing-library/react';
import { controllerAsks, initControllerAskSync, useControllerAsks } from './controllerAsks';
import { useDispatcherStore } from './dispatcherStore';
import { DISPATCHER_OFF } from '../../../shared/dispatcher-types';
import { createChatViewState, useChatStore, type PendingQuestion } from '../../stores/chatStore';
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
  let publish!: Parameters<typeof window.clubhouse.chat.onEvent>[0];
  vi.spyOn(window.clubhouse.chat, 'onEvent').mockImplementation((callback) => { publish = callback; return () => {}; });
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
    const started = (ts: number) => ({ agentId: 'controller', sessionId: session, seq: 1, ts, type: 'session_started', data: { provider: 'claude-code', driver: 'claude_stream_json', capabilities: {}, resumed: false } } as unknown as import('../../../shared/chat').ChatEvent);
    act(() => { const event = started(1); useChatStore.getState().applyEvent(event); publish(event); });
    expect(hook.result.current[0]?.question?.requestId).toBe('q1');
    expect(get).toHaveBeenCalledTimes(1);
    expect(read).not.toHaveBeenCalled();
    session = 'session-two';
    act(() => { const event = started(20); useChatStore.getState().applyEvent(event); publish(event); });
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
    publish({ v: CHAT_CONTRACT_VERSION, agentId: 'controller', sessionId: 'session-one', seq: 3, ts: 30, type: 'question_resolved', data: { requestId: 'q1', answers: {}, cancelled: true } });
    await act(async () => { complete({ sessionId: 'session-one', permissions: [], questions: [question] }); });
    expect(hook.result.current).toHaveLength(0);
    expect(get).toHaveBeenCalledTimes(1);
  } finally { stop(); }
});


it.each(['before start', 'during read', 'after read'] as const)('fences the previous run when a resume reuses its session id (old end %s)', async (oldEndTiming) => {
  useChatStore.setState({ agents: { controller: { ...createChatViewState('controller'), sessionId: 'same-session', sessionStartedAt: 1 } }, live: { controller: true }, loaded: {}, loading: {} });
  usePendingPermissionStore.setState({ byRequestId: {} });
  let publish!: Parameters<typeof window.clubhouse.chat.onEvent>[0];
  vi.spyOn(window.clubhouse.chat, 'onEvent').mockImplementation((callback) => { publish = callback; return () => {}; });
  const complete: Array<(snapshot: import('../../../shared/chat').ChatPendingAsksSnapshot) => void> = [];
  const get = vi.fn(() => new Promise<import('../../../shared/chat').ChatPendingAsksSnapshot>((resolve) => { complete.push(resolve); }));
  Object.assign(window.clubhouse.chat, { getPendingAsks: get });
  useDispatcherStore.getState().setState(state);
  const stop = initControllerAskSync();
  const emit = (event: import('../../../shared/chat').ChatEvent) => { useChatStore.getState().applyEvent(event); publish(event); };
  const oldEnd = { agentId: 'controller', sessionId: 'same-session', seq: 3, ts: 30, type: 'session_ended', data: { reason: 'stopped' } } as unknown as import('../../../shared/chat').ChatEvent;
  try {
    const hook = renderHook(useControllerAsks);
    act(() => { emit({ v: CHAT_CONTRACT_VERSION, agentId: 'controller', sessionId: 'same-session', seq: 2, ts: 20, type: 'question', data: { requestId: 'old-q', questions: question.questions } }); });
    if (oldEndTiming === 'before start') act(() => { emit(oldEnd); });
    act(() => { emit({ v: CHAT_CONTRACT_VERSION, agentId: 'controller', sessionId: 'same-session', seq: 10, ts: 100, type: 'session_started', data: { provider: 'claude-code', driver: 'claude_stream_json', capabilities: {}, resumed: true } } as unknown as import('../../../shared/chat').ChatEvent); });
    expect(get).toHaveBeenCalledTimes(2);
    expect(hook.result.current).toHaveLength(0);
    if (oldEndTiming === 'during read') act(() => { emit(oldEnd); });
    await act(async () => { complete[0]({ sessionId: 'same-session', sessionStartedSeq: 1, permissions: [], questions: [{ ...question, requestId: 'old-q' }] }); });
    expect(hook.result.current).toHaveLength(0);
    await act(async () => { complete[1]({ sessionId: 'same-session', sessionStartedSeq: 10, permissions: [], questions: [{ ...question, requestId: 'new-q' }] }); });
    if (oldEndTiming === 'after read') act(() => { emit(oldEnd); });
    expect(hook.result.current.map((ask) => ask.question?.requestId)).toEqual(['new-q']);
    expect(useChatStore.getState().live.controller).toBe(true);
    expect(get).toHaveBeenCalledTimes(2);
  } finally { stop(); }
});
