/** Reading across every agent's chat: who is waiting, and for what. */
import { useMemo } from 'react';
import { useShallow } from 'zustand/react/shallow';
import type { ChatStatus } from '../../shared/chat-agent-status';
import { answerKey, type ChatStoreState, useChatStore } from './chatStore';
import type { ChatViewState, PendingPermission } from './chatViewState';
import { liveChatInputs } from './liveChatInputs';

/** True while an answer to this request is in flight from any view. */
export function useAnswering(agentId: string, requestId: string): boolean {
  return useChatStore((s) => !!s.answering[answerKey(agentId, requestId)]);
}

/**
 * Each live chat agent's session state and running turn's start, for status
 * surfaces such as the sidebar. Agents no chat runtime runs now are left out
 * (#2208). Re-renders only when one of them changes, not on every streamed chunk.
 */
export function useChatStatuses(): Record<string, ChatStatus> {
  const states = useChatStore(useShallow((s) => liveChatInputs(s).states));
  const turns = useChatStore(useShallow((s) => liveChatInputs(s).turns));
  return useMemo(() => {
    const out: Record<string, ChatStatus> = {};
    for (const [id, state] of Object.entries(states)) out[id] = { state, turnStartedAt: turns[id] ?? null };
    return out;
  }, [states, turns]);
}

/** Pending chat permissions for each live chat agent (empty entries omitted), selector-safe across streamed chunks (#5261). */
export function useLiveChatPendingPermissions(): Record<string, PendingPermission[]> {
  const permissions = useChatStore(useShallow((s) => liveChatInputs(s).permissions));
  // As with statuses, keep the shared index private to the selectors.
  return useMemo(() => ({ ...permissions }), [permissions]);
}

/** The chat view state of agents a chat runtime runs now (ChatStoreState.live). */
export function liveChatAgent(s: Pick<ChatStoreState, 'agents' | 'live'>, agentId: string): ChatViewState | undefined {
  return s.live[agentId] === true ? s.agents[agentId] : undefined;
}
