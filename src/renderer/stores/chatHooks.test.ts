import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import type { ChatEvent, ChatEventDataMap, ChatEventType } from '../../shared/chat';
import { onChatStatusChange } from '../features/agents/agent-status-store';
import { createChatViewState, useChatStatuses, useChatStore, useLiveChatPendingPermissions } from './chatStore';

let seq = 0;
function event<T extends ChatEventType>(type: T, data: ChatEventDataMap[T]): ChatEvent {
  return { v: 2, agentId: 'a', sessionId: 's', turnId: 't', seq: ++seq, ts: 1000 + seq, type, data } as ChatEvent;
}

const stops: Array<() => void> = [];
afterEach(() => {
  cleanup();
  stops.splice(0).forEach((stop) => stop());
  useChatStore.getState().reset('a');
  useChatStore.setState({ agents: {}, live: {}, answering: {} });
  seq = 0;
});

it('shares one read across status, permission and plugin listeners and skips other chats while streaming', () => {
  const { applyEvent, applyEvents } = useChatStore.getState();
  applyEvent(event('session_state', { state: 'running' }));
  let reads = 0;
  const other = { ...createChatViewState('b'), get state(): null { reads++; return null; } };
  useChatStore.setState((s) => ({ agents: { ...s.agents, b: other }, live: { a: true, b: true } }));
  const changed = vi.fn();
  stops.push(onChatStatusChange(changed), onChatStatusChange(changed));
  const first = renderHook(useChatStatuses);
  const second = renderHook(useChatStatuses);
  const pending = renderHook(useLiveChatPendingPermissions);
  expect(reads).toBe(1);
  const before = first.result.current;
  const requests = pending.result.current;
  reads = 0;
  act(() => {
    for (let i = 0; i < 10; i++) {
      applyEvents([event('agent_message_chunk', { messageId: 'm', text: 'a' }), event('agent_message_chunk', { messageId: 'm', text: 'b' })]);
    }
    useChatStore.setState({ answering: { 'a:p': true } });
  });
  expect(useChatStore.getState().agents.a.items[0]).toMatchObject({ text: 'ab'.repeat(10) });
  expect(reads).toBe(0);
  expect(changed).not.toHaveBeenCalled();
  expect(first.result.current).toBe(before);
  expect(pending.result.current).toBe(requests);

  act(() => applyEvent(event('turn_started', { trigger: 'prompt' })));
  expect(reads).toBe(1);
  expect(changed).toHaveBeenCalledTimes(2);
  expect(first.result.current.a).toEqual({ state: 'running', turnStartedAt: 1000 + seq });
  expect(second.result.current).toEqual(first.result.current);
  expect(pending.result.current).toBe(requests);
});

it('updates a pending request without notifying status readers and drops it on resolution', () => {
  const { applyEvent } = useChatStore.getState();
  applyEvent(event('session_state', { state: 'waiting_permission' }));
  const changed = vi.fn();
  stops.push(onChatStatusChange(changed));
  const statuses = renderHook(useChatStatuses);
  const before = statuses.result.current;
  const pending = renderHook(useLiveChatPendingPermissions);
  for (const title of ['Read file?', 'Read another file?']) {
    act(() => applyEvent(event('permission_request', { requestId: 'p', title, options: [] })));
    expect(pending.result.current.a.map((p) => p.title)).toEqual([title]);
  }
  act(() => applyEvent(event('permission_resolved', { requestId: 'p', optionId: 'yes', decision: 'allow', by: 'user' })));
  expect(pending.result.current).toEqual({});
  expect(statuses.result.current).toBe(before);
  expect(changed).not.toHaveBeenCalled();
});

it('publishes the first streamed view and handles a runtime stop inside a plugin notification', () => {
  const { setRuntimeLive, applyEvent } = useChatStore.getState();
  setRuntimeLive('a', true);
  const transitions: boolean[] = [];
  stops.push(onChatStatusChange(() => {
    const live = useChatStore.getState().live.a;
    transitions.push(live);
    if (live) setRuntimeLive('a', false);
  }));
  applyEvent(event('agent_message_chunk', { messageId: 'm', text: 'First' }));
  expect(transitions).toEqual([true, false]);
  expect(renderHook(useChatStatuses).result.current).toEqual({});
});

it('follows live membership, including a late view, a stopped runtime and a reset', () => {
  const { setRuntimeLive, reset } = useChatStore.getState();
  const changed = vi.fn();
  stops.push(onChatStatusChange(changed));
  const statuses = renderHook(useChatStatuses);
  const pending = renderHook(useLiveChatPendingPermissions);
  act(() => setRuntimeLive('a', true));
  expect(changed).not.toHaveBeenCalled();
  const a = { ...createChatViewState('a'), pendingPermissions: [{ requestId: 'p', title: 'Run?', options: [], ts: 10 }] };
  act(() => useChatStore.setState({ agents: { a } }));
  expect(statuses.result.current.a).toEqual({ state: null, turnStartedAt: null });
  expect(pending.result.current.a).toBe(a.pendingPermissions);
  act(() => setRuntimeLive('a', false));
  expect(statuses.result.current).toEqual({});
  expect(pending.result.current).toEqual({});
  act(() => useChatStore.setState({ agents: { a: { ...a, state: 'idle', pendingPermissions: [] } } }));
  expect(changed).toHaveBeenCalledTimes(2);
  act(() => setRuntimeLive('a', true));
  expect(statuses.result.current.a.state).toBe('idle');
  expect(pending.result.current).toEqual({});
  act(() => reset('a'));
  expect(statuses.result.current).toEqual({});
  expect(changed).toHaveBeenCalledTimes(4);
});
