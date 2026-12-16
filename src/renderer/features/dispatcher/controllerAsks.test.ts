import { afterEach, expect, it, vi } from 'vitest';
import { act, renderHook, waitFor } from '@testing-library/react';
import { controllerAsks, initControllerAskSync, useControllerAsks } from './controllerAsks';
import { useDispatcherStore } from './dispatcherStore';
import { DISPATCHER_OFF } from '../../../shared/dispatcher-types';
import { useChatStore, type PendingQuestion } from '../../stores/chatStore';
import { usePendingPermissionStore } from '../../stores/pendingPermissionStore';
import type { ChatEvent } from '../../../shared/chat';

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
  for (const copy of [queue, { ...queue, chatRequestId: 'q1' }, { ...queue, toolName: 'synthetic_tool', chatRequestId: 'q1' }]) {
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

it('seeds chat-only questions on reload and reads again after the controller restarts', async () => {
  useChatStore.setState({ agents: {}, live: {}, loaded: {}, loading: {} });
  usePendingPermissionStore.setState({ byRequestId: {} });
  let session = 'session-one';
  const events = () => [
    { agentId: 'controller', sessionId: session, seq: 1, ts: 1, type: 'session_started', data: { provider: 'claude-code', driver: 'claude_stream_json', capabilities: {}, resumed: false } },
    { agentId: 'controller', sessionId: session, seq: 2, ts: 10, type: 'question', data: { requestId: question.requestId, questions: question.questions } },
  ] as unknown as ChatEvent[];
  const read = vi.spyOn(window.clubhouse.chat, 'readTranscript').mockImplementation(async () => events());
  vi.spyOn(window.clubhouse.chat, 'getAgentRuntime').mockResolvedValue({ chat: true, live: true } as never);
  useDispatcherStore.getState().setState(state);
  const stop = initControllerAskSync();
  try {
    const hook = renderHook(useControllerAsks);
    await waitFor(() => expect(hook.result.current[0]?.question?.requestId).toBe('q1'));
    expect(read).toHaveBeenCalledWith('controller', undefined);
    act(() => { useDispatcherStore.getState().setState({ ...state, workRunning: false }); });
    expect(hook.result.current).toHaveLength(0);
    session = 'session-two';
    act(() => { useDispatcherStore.getState().setState(state); });
    await waitFor(() => expect(useChatStore.getState().agents.controller.sessionId).toBe('session-two'));
    expect(hook.result.current[0]?.question?.requestId).toBe('q1');
  } finally { stop(); }
});
