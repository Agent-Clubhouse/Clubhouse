/**
 * Releasing chat state (#4463): gone agents lose their entry, and agents no
 * view shows keep their session but not their transcript items.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import type { ChatEvent, ChatEventDataMap, ChatEventType } from '../../shared/chat';
import { MINIMAL_CHAT_CAPABILITIES } from '../../shared/chat';
import {
  chatEventCount,
  holdChatItems,
  KEPT_UNVIEWED_EVENTS,
  KEPT_UNVIEWED_TRANSCRIPTS,
  resetChatItemHolders,
  useChatStore,
} from './chatStore';
import { initChatRelease } from './chatRelease';
import { useAgentStore } from './agentStore';
import { useProjectStore } from './projectStore';
import { useRemoteProjectStore } from './remoteProjectStore';
import { useChatTranscript } from '../features/agents/chat/useChatSession';
import type { Agent, Project } from '../../shared/types';

/** A long session for one agent: many turns of streamed replies and tool calls. */
function longSession(agentId: string, turns = 60): ChatEvent[] {
  let seq = 0;
  const ev = <T extends ChatEventType>(type: T, data: ChatEventDataMap[T], turnId?: string): ChatEvent =>
    ({ v: 2, agentId, sessionId: `${agentId}-s`, seq: ++seq, ts: 1000 + seq, type, data, ...(turnId && { turnId }) }) as ChatEvent;
  const events = [ev('session_started', { driver: 'claude_agent_sdk', provider: 'claude-code', cwd: '/', resumed: false, capabilities: MINIMAL_CHAT_CAPABILITIES })];
  for (let t = 0; t < turns; t++) {
    const turnId = `t${t}`;
    events.push(ev('user_message', { messageId: `u${t}`, content: [{ type: 'text', text: `ask ${t}` }], source: 'user', delivery: 'auto' }));
    events.push(ev('turn_started', { trigger: 'auto' }, turnId));
    for (let c = 0; c < 10; c++) events.push(ev('agent_message_chunk', { messageId: `m${t}`, text: `w${c} ` }, turnId));
    events.push(ev('tool_call', { toolCallId: `tool${t}`, kind: 'read', title: 'read', status: 'completed', rawInput: { path: '/a' } }, turnId));
    events.push(ev('turn_ended', { stopReason: 'end_turn' }, turnId));
  }
  return events;
}

/** The next events of the same session, as live events. */
function liveTurn(agentId: string, afterSeq: number, extra: Partial<Record<'permission', boolean>> = {}): ChatEvent[] {
  let seq = afterSeq;
  const ev = <T extends ChatEventType>(type: T, data: ChatEventDataMap[T], turnId?: string): ChatEvent =>
    ({ v: 2, agentId, sessionId: `${agentId}-s`, seq: ++seq, ts: 100_000 + seq, type, data, ...(turnId && { turnId }) }) as ChatEvent;
  const events = [
    ev('turn_started', { trigger: 'auto' }, 'live'),
    ev('agent_message_chunk', { messageId: 'live-m', text: 'still going' }, 'live'),
  ];
  if (extra.permission) events.push(ev('permission_request', { requestId: 'r1', title: 'Allow?', options: [] }, 'live'));
  return events;
}

const withItems = () => Object.entries(useChatStore.getState().agents).filter(([, a]) => a.items.length > 0).map(([id]) => id);

const agent = (id: string, projectId: string): Agent => ({ id, projectId, name: id, kind: 'durable', status: 'running', color: 'blue' } as unknown as Agent);

let stopRelease: () => void;
const readTranscript = window.clubhouse.chat.readTranscript;
const getAgentRuntime = window.clubhouse.chat.getAgentRuntime;

beforeEach(() => {
  resetChatItemHolders();
  useChatStore.setState({ agents: {}, loading: {}, loaded: {}, partial: {}, live: {}, remoteReadReceipts: {} });
  window.clubhouse.chat.readTranscript = vi.fn(async (agentId: string, tail?: number) => {
    const events = longSession(agentId);
    return tail !== undefined ? events.slice(-tail) : events;
  });
  window.clubhouse.chat.getAgentRuntime = vi.fn(async () => ({ chat: true, live: true, chatAvailable: true }));
  stopRelease = initChatRelease();
});

afterEach(() => {
  stopRelease();
  resetChatItemHolders();
  window.clubhouse.chat.readTranscript = readTranscript;
  window.clubhouse.chat.getAgentRuntime = getAgentRuntime;
});

describe('releasing transcripts nobody shows', () => {
  it('with 20 long-running chat agents and one view, only the recently viewed keep items', async () => {
    const ids = Array.from({ length: 20 }, (_, i) => `agent-${i}`);
    // Each was opened once, one after another, then closed.
    for (const id of ids) {
      const view = renderHook(() => useChatTranscript(id, 1500));
      await vi.waitFor(() => expect(useChatStore.getState().loaded[id]).toBe(true));
      expect(useChatStore.getState().agents[id].items.length).toBeGreaterThan(100);
      view.unmount();
    }
    // One stays open.
    const open = renderHook(() => useChatTranscript('agent-3', 1500));
    await vi.waitFor(() => expect(useChatStore.getState().loaded['agent-3']).toBe(true));
    // And each keeps running, sending live events while nobody looks.
    act(() => { for (const id of ids) for (const e of liveTurn(id, 10_000)) useChatStore.getState().applyEvent(e); });

    const kept = withItems();
    expect(kept.length).toBeLessThanOrEqual(KEPT_UNVIEWED_TRANSCRIPTS);
    expect(kept).toContain('agent-3');
    // The released keep their session: status surfaces still see the running turn.
    for (const id of ids) {
      const state = useChatStore.getState().agents[id];
      expect(state.state).toBe('running');
      expect(state.turnId).toBe('live');
      if (!kept.includes(id)) expect(useChatStore.getState().loaded[id]).toBeFalsy();
    }
    open.unmount();
  });

  it('releases a recently viewed agent once it has run on for a transcript tail with no view', async () => {
    const live = (from: number, count: number) => act(() => {
      for (let i = 0; i < count; i++) {
        useChatStore.getState().applyEvent({ v: 2, agentId: 'busy', sessionId: 'busy-s', seq: from + i, ts: from + i, type: 'tool_call', data: { toolCallId: `c${from + i}`, kind: 'read', title: 'read', status: 'completed' } } as ChatEvent);
      }
    });
    const view = renderHook(() => useChatTranscript('busy', 1500));
    await vi.waitFor(() => expect(useChatStore.getState().loaded.busy).toBe(true));
    // On screen it keeps everything, however long it runs.
    live(10_000, KEPT_UNVIEWED_EVENTS + 1);
    expect(useChatStore.getState().agents.busy.items.length).toBeGreaterThan(KEPT_UNVIEWED_EVENTS);
    view.unmount();

    live(20_000, KEPT_UNVIEWED_EVENTS);
    expect(withItems()).toEqual(['busy']);
    live(30_000, 1);
    expect(withItems()).toEqual([]);
    expect(useChatStore.getState().agents.busy.sessionId).toBe('busy-s');
    expect(useChatStore.getState().loaded.busy).toBeFalsy();

    // Showing it again reads the transcript, and starts the count over.
    const again = renderHook(() => useChatTranscript('busy', 1500));
    await vi.waitFor(() => expect(useChatStore.getState().loaded.busy).toBe(true));
    expect(withItems()).toEqual(['busy']);
    again.unmount();
    live(40_000, 10);
    expect(withItems()).toEqual(['busy']);
  });

  it('an agent never viewed keeps only its session from live events', () => {
    act(() => { for (const e of longSession('quiet', 5)) useChatStore.getState().applyEvent(e); });
    const state = useChatStore.getState().agents.quiet;
    expect(state.items).toHaveLength(0);
    expect(state.sessionId).toBe('quiet-s');
    expect(state.state).toBe('idle');
  });

  it('keeps the items of an agent with a request waiting for an answer', () => {
    act(() => {
      for (const e of longSession('asking', 3)) useChatStore.getState().applyEvent(e);
      for (const e of liveTurn('asking', 10_000, { permission: true })) useChatStore.getState().applyEvent(e);
    });
    const state = useChatStore.getState().agents.asking;
    expect(state.pendingPermissions).toHaveLength(1);
    expect(state.items.some((i) => i.kind === 'permission')).toBe(true);
  });

  it('a released agent reads its transcript again when a view opens it', async () => {
    const first = renderHook(() => useChatTranscript('again', 1500));
    await vi.waitFor(() => expect(useChatStore.getState().loaded.again).toBe(true));
    first.unmount();
    // Nine others viewed since push it out of the recent set.
    for (let i = 0; i < KEPT_UNVIEWED_TRANSCRIPTS; i++) holdChatItems(`other-${i}`)();
    expect(useChatStore.getState().agents.again.items).toHaveLength(0);
    const reads = vi.mocked(window.clubhouse.chat.readTranscript).mock.calls.length;
    const second = renderHook(() => useChatTranscript('again', 1500));
    await vi.waitFor(() => expect(useChatStore.getState().loaded.again).toBe(true));
    expect(vi.mocked(window.clubhouse.chat.readTranscript).mock.calls.length).toBe(reads + 1);
    expect(useChatStore.getState().agents.again.items.length).toBeGreaterThan(100);
    second.unmount();
  });
});

describe('forgetting agents that are gone', () => {
  const seed = (id: string) => act(() => {
    for (const e of longSession(id, 2)) useChatStore.getState().applyEvent(e);
  });

  it('deleting an agent removes its entry and its live event count', () => {
    act(() => { useAgentStore.setState({ agents: { gone: agent('gone', 'p1'), kept: agent('kept', 'p1') } }); });
    seed('gone');
    seed('kept');
    expect(chatEventCount('gone')).toBeGreaterThan(0);
    act(() => { useAgentStore.getState().removeAgent('gone'); });
    expect(useChatStore.getState().agents.gone).toBeUndefined();
    expect(useChatStore.getState().live.gone).toBeUndefined();
    expect(chatEventCount('gone')).toBe(0);
    expect(useChatStore.getState().agents.kept).toBeDefined();
  });

  it('closing a project removes the entries of its agents', () => {
    act(() => {
      useProjectStore.setState({ projects: [{ id: 'p1', name: 'one', path: '/one' }, { id: 'p2', name: 'two', path: '/two' }] as Project[] });
      useAgentStore.setState({ agents: { a1: agent('a1', 'p1'), a2: agent('a2', 'p2') } });
    });
    seed('a1');
    seed('a2');
    act(() => { useProjectStore.setState({ projects: [{ id: 'p2', name: 'two', path: '/two' }] as Project[] }); });
    expect(useChatStore.getState().agents.a1).toBeUndefined();
    expect(useChatStore.getState().agents.a2).toBeDefined();
  });

  it('removing a remote host removes the entries of its agents', () => {
    const remoteId = 'remote||sat-1||r1';
    act(() => { useRemoteProjectStore.setState({ remoteAgents: { [remoteId]: agent(remoteId, 'remote||sat-1||p') } }); });
    seed(remoteId);
    expect(useChatStore.getState().agents[remoteId]).toBeDefined();
    act(() => { useRemoteProjectStore.getState().removeSatellite('sat-1'); });
    expect(useChatStore.getState().agents[remoteId]).toBeUndefined();
  });
});
