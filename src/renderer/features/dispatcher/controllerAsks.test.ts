import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import { CHAT_CONTRACT_VERSION, type ChatEvent, type ChatPendingAsksSnapshot } from '../../../shared/chat';
import { initControllerAskSync, useControllerAsks, useControllerAskStore, answerControllerAsk } from './controllerAsks';
import { useDispatcherStore } from './dispatcherStore';
import { DISPATCHER_OFF } from '../../../shared/dispatcher-types';
import { useChatStore } from '../../stores/chatStore';

const state = { ...DISPATCHER_OFF, enabled: true, running: true, workRunning: true, agentId: 'controller', chatAgentId: 'dispatcher', chatPath: '/tmp/synthetic-dispatcher-chat' };
const snapshot = (id: string, sessionId = 'same-session'): ChatPendingAsksSnapshot => ({ runId: 'fixture-run', sessionId, permissions: [], questions: [{ requestId: id, ts: 10, questions: [{ id: 'choice', prompt: 'Synthetic question?', allowFreeText: true }] }] });
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((ok, fail) => { resolve = ok; reject = fail; });
  return { promise, resolve, reject };
}
let listeners: Set<(event: ChatEvent) => void>;
function event(type: string, seq: number, sessionId = 'same-session', resumed = true): ChatEvent {
  const data = type === 'session_started' ? { provider: 'claude-code', driver: 'claude_stream_json', capabilities: {}, resumed }
    : type === 'question' ? { requestId: 'old-question', questions: [] }
      : type === 'session_ended' ? { reason: 'stopped' } : {};
  return { v: CHAT_CONTRACT_VERSION, agentId: 'controller', sessionId, seq, ts: seq * 10, type, data } as ChatEvent;
}
const emit = (e: ChatEvent) => { for (const listener of listeners) listener(e); };
beforeEach(() => {
  listeners = new Set();
  vi.spyOn(window.clubhouse.chat, 'onEvent').mockImplementation((callback) => { listeners.add(callback); return () => { listeners.delete(callback); }; });
  useControllerAskStore.setState({ agentId: null, snapshot: undefined });
  useChatStore.setState({ agents: {}, live: {}, loaded: {}, loading: {} });
  useDispatcherStore.getState().setState(state);
});
afterEach(() => { vi.useRealTimers(); useDispatcherStore.getState().setState(DISPATCHER_OFF); vi.restoreAllMocks(); });

it.each(['success', 'error'] as const)('keeps controller asks expired while A history buffers the full B run (%s)', async (outcome) => {
  const a = { ...event('session_started', 1, 'A'), data: { ...event('session_started', 1, 'A').data, resumed: false } } as ChatEvent;
  useChatStore.getState().applyEvent(a);
  const history = deferred<ChatEvent[]>();
  vi.spyOn(window.clubhouse.chat, 'readTranscript').mockReturnValue(history.promise);
  vi.spyOn(window.clubhouse.chat, 'getAgentRuntime').mockResolvedValue({ chat: true, live: true } as never);
  const reading = useChatStore.getState().loadTranscript('controller');
  const first = deferred<ChatPendingAsksSnapshot | undefined>();
  const get = vi.spyOn(window.clubhouse.chat, 'getPendingAsks').mockReturnValueOnce(first.promise).mockResolvedValue(undefined);
  const sharedWrites = vi.spyOn(useChatStore, 'setState');
  const stop = initControllerAskSync();
  try {
    const hook = renderHook(useControllerAsks);
    act(() => { for (const e of [event('session_started', 1, 'B', false), event('question', 2, 'B'), event('session_ended', 3, 'B')]) { useChatStore.getState().applyEvent(e); emit(e); } });
    await act(async () => { first.resolve(snapshot('expired', 'B')); });
    expect(get).toHaveBeenCalledTimes(2);
    await act(async () => { if (outcome === 'success') history.resolve([a]); else history.reject(new Error('synthetic read error')); await reading; });
    expect(hook.result.current).toEqual([]);
    expect(sharedWrites).not.toHaveBeenCalled();
  } finally { stop(); }
});

it('coalesces a burst behind one in-flight read and applies only the read begun after the last event', async () => {
  const reads: Array<ReturnType<typeof deferred<ChatPendingAsksSnapshot | undefined>>> = [];
  let active = 0;
  let maximum = 0;
  const get = vi.spyOn(window.clubhouse.chat, 'getPendingAsks').mockImplementation(() => {
    active++; maximum = Math.max(maximum, active);
    const read = deferred<ChatPendingAsksSnapshot | undefined>(); reads.push(read);
    return read.promise.finally(() => { active--; });
  });
  const stop = initControllerAskSync();
  try {
    const hook = renderHook(useControllerAsks);
    act(() => { for (let seq = 1; seq <= 10; seq++) emit(event('question', seq)); });
    expect(get).toHaveBeenCalledTimes(1);
    await act(async () => { reads[0].resolve(snapshot('stale')); });
    expect(hook.result.current).toEqual([]);
    expect(get).toHaveBeenCalledTimes(2);
    await act(async () => { reads[1].resolve(snapshot('final')); });
    expect(hook.result.current.map((ask) => ask.question?.requestId)).toEqual(['final']);
    expect(maximum).toBe(1);
  } finally { stop(); }
});

it('refreshes a resume with the same session id without replaying an old end', async () => {
  const get = vi.spyOn(window.clubhouse.chat, 'getPendingAsks').mockResolvedValueOnce(snapshot('old')).mockResolvedValue(snapshot('new'));
  const stop = initControllerAskSync();
  try {
    const hook = renderHook(useControllerAsks);
    await act(async () => {});
    expect(hook.result.current[0]?.question?.requestId).toBe('old');
    act(() => { emit(event('session_ended', 2)); emit(event('session_started', 3)); emit(event('session_ended', 1)); });
    await act(async () => {});
    expect(hook.result.current[0]?.question?.requestId).toBe('new');
    expect(get).toHaveBeenCalledTimes(3);
  } finally { stop(); }
});

it('ignores an old disposed reader completing after the newer reader', async () => {
  const old = deferred<ChatPendingAsksSnapshot | undefined>();
  vi.spyOn(window.clubhouse.chat, 'getPendingAsks').mockReturnValueOnce(old.promise).mockResolvedValue(snapshot('new'));
  const first = initControllerAskSync(); first();
  const second = initControllerAskSync();
  try {
    await act(async () => {});
    await act(async () => { old.resolve(snapshot('old')); });
    expect(useControllerAskStore.getState().snapshot?.questions[0].requestId).toBe('new');
  } finally { second(); }
});

it('retries once and retains the same-agent snapshot until another retry or event', async () => {
  vi.useFakeTimers();
  const get = vi.spyOn(window.clubhouse.chat, 'getPendingAsks').mockRejectedValueOnce(new Error('first')).mockResolvedValue(snapshot('retained'));
  const stop = initControllerAskSync();
  try {
    await act(async () => {});
    expect(get).toHaveBeenCalledTimes(2);
    get.mockRejectedValue(new Error('offline'));
    act(() => { emit(event('question_resolved', 3)); });
    await act(async () => {});
    expect(get).toHaveBeenCalledTimes(4);
    expect(useControllerAskStore.getState().snapshot?.questions[0].requestId).toBe('retained');
    await act(async () => {});
    expect(get).toHaveBeenCalledTimes(4);
    get.mockResolvedValue(undefined);
    act(() => { emit(event('turn_ended', 4)); });
    await act(async () => {});
    expect(useControllerAskStore.getState().snapshot).toBeUndefined();
  } finally { stop(); }
});

it('clears immediately on agent change or stop and never writes shared chat state, including answers', async () => {
  vi.spyOn(window.clubhouse.chat, 'getPendingAsks').mockResolvedValue(snapshot('q'));
  const send = vi.spyOn(window.clubhouse.chat, 'answerQuestion').mockResolvedValue(undefined);
  const writes = vi.spyOn(useChatStore, 'setState');
  const stop = initControllerAskSync();
  try {
    await act(async () => {});
    expect(await answerControllerAsk('controller', 'same-session', 'fixture-run', 'question', 'q', { choice: 'yes' })).toBe(true);
    expect(send).toHaveBeenCalledWith('controller', 'q', { choice: 'yes' }, 'same-session', 'fixture-run');
    act(() => { useDispatcherStore.getState().setState({ ...state, agentId: 'other' }); });
    expect(useControllerAskStore.getState().snapshot).toBeUndefined();
    act(() => { useDispatcherStore.getState().setState({ ...state, workRunning: false }); });
    expect(useControllerAskStore.getState().snapshot).toBeUndefined();
    expect(writes).not.toHaveBeenCalled();
  } finally { stop(); }
});


it('makes bounded delayed retries after the immediate retry, then stops until an event', async () => {
  vi.useFakeTimers();
  const get = vi.spyOn(window.clubhouse.chat, 'getPendingAsks').mockRejectedValue(new Error('offline'));
  const stop = initControllerAskSync();
  try {
    await act(async () => {});
    expect(get).toHaveBeenCalledTimes(2);
    await act(async () => { await vi.advanceTimersByTimeAsync(1_999); });
    expect(get).toHaveBeenCalledTimes(2);
    await act(async () => { await vi.advanceTimersByTimeAsync(1); });
    expect(get).toHaveBeenCalledTimes(3);
    await act(async () => { await vi.advanceTimersByTimeAsync(8_000); });
    expect(get).toHaveBeenCalledTimes(4);
    await act(async () => { await vi.advanceTimersByTimeAsync(20_000); });
    expect(get).toHaveBeenCalledTimes(5);
    await act(async () => { await vi.advanceTimersByTimeAsync(120_000); });
    expect(get).toHaveBeenCalledTimes(5);
    get.mockResolvedValue(snapshot('recovered'));
    act(() => { emit(event('question', 40)); });
    await act(async () => {});
    expect(get).toHaveBeenCalledTimes(6);
    expect(useControllerAskStore.getState().snapshot?.questions[0].requestId).toBe('recovered');
  } finally { stop(); }
});

it.each(['event', 'agent', 'stop'] as const)('cancels delayed retries on %s', async (change) => {
  vi.useFakeTimers();
  const get = vi.spyOn(window.clubhouse.chat, 'getPendingAsks').mockRejectedValue(new Error('offline'));
  const stop = initControllerAskSync();
  try {
    await act(async () => {});
    get.mockResolvedValue(snapshot('fresh'));
    act(() => {
      if (change === 'event') emit(event('question', 2));
      else useDispatcherStore.getState().setState({ ...state, agentId: change === 'agent' ? 'other' : state.agentId, workRunning: change !== 'stop' });
    });
    await act(async () => {});
    const count = get.mock.calls.length;
    expect(count).toBe(change === 'stop' ? 2 : 3);
    await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
    expect(get).toHaveBeenCalledTimes(count);
  } finally { stop(); }
});

it.each(['agent', 'restart'] as const)('starts a fresh read on %s even when an obsolete read never settles', async (change) => {
  const old = deferred<ChatPendingAsksSnapshot | undefined>();
  const get = vi.spyOn(window.clubhouse.chat, 'getPendingAsks').mockReturnValueOnce(old.promise).mockResolvedValue(snapshot('fresh'));
  const stop = initControllerAskSync();
  try {
    act(() => {
      if (change === 'agent') useDispatcherStore.getState().setState({ ...state, agentId: 'other' });
      else {
        useDispatcherStore.getState().setState({ ...state, workRunning: false });
        useDispatcherStore.getState().setState(state);
      }
    });
    await act(async () => {});
    expect(get).toHaveBeenCalledTimes(2);
    expect(useControllerAskStore.getState().snapshot?.questions[0].requestId).toBe('fresh');
    await act(async () => { old.resolve(snapshot('obsolete')); });
    expect(useControllerAskStore.getState().snapshot?.questions[0].requestId).toBe('fresh');
  } finally { stop(); }
});
