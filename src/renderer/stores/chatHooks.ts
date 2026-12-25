/** Reading across every agent's chat: who is waiting, and for what. */
import { useMemo } from 'react';
import { useShallow } from 'zustand/react/shallow';
import type { ChatSessionState } from '../../shared/chat';
import { answerKey, type ChatStoreState, useChatStore } from './chatStore';
import type { ChatViewState, PendingPermission } from './chatViewState';

/** True while an answer to this request is in flight from any view. */
export function useAnswering(agentId: string, requestId: string): boolean {
  return useChatStore((s) => !!s.answering[answerKey(agentId, requestId)]);
}

/**
 * Each live chat agent's session state and running turn's start, for status
 * surfaces such as the sidebar. Agents no chat runtime runs now are left out
 * (#2208). Re-renders only when one of them changes, not on every streamed chunk.
 */
export function useChatStatuses(): Record<string, { state: ChatSessionState | null; turnStartedAt: number | null }> {
  const states = useChatStore(useShallow((s) => mapAgents(liveAgents(s), (a) => a.state)));
  const turns = useChatStore(useShallow((s) => mapAgents(liveAgents(s), (a) => a.turnStartedAt)));
  return useMemo(() => mapAgents(states, (state, id) => ({ state, turnStartedAt: turns[id] ?? null })), [states, turns]);
}

/** Pending chat permissions for each live chat agent (empty entries omitted), selector-safe across streamed chunks (#5261). */
export function useLiveChatPendingPermissions(): Record<string, PendingPermission[]> {
  return useChatStore(useShallow((s) => {
    const out: Record<string, PendingPermission[]> = {};
    for (const [id, a] of Object.entries(liveAgents(s))) {
      if (a.pendingPermissions.length > 0) out[id] = a.pendingPermissions;
    }
    return out;
  }));
}

/** The chat view state of agents a chat runtime runs now (ChatStoreState.live). */
export function liveChatAgent(s: Pick<ChatStoreState, 'agents' | 'live'>, agentId: string): ChatViewState | undefined {
  return s.live[agentId] === true ? s.agents[agentId] : undefined;
}

function liveAgents(s: Pick<ChatStoreState, 'agents' | 'live'>): Record<string, ChatViewState> {
  const out: Record<string, ChatViewState> = {};
  for (const [id, a] of Object.entries(s.agents)) if (s.live[id] === true) out[id] = a;
  return out;
}

function mapAgents<T, U>(record: Record<string, T>, fn: (value: T, id: string) => U): Record<string, U> {
  const out: Record<string, U> = {};
  for (const [id, value] of Object.entries(record)) out[id] = fn(value, id);
  return out;
}
