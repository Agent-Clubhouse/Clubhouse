/**
 * The Dispatcher's group chat (#3043) on the desktop: the shared rules
 * (shared/dispatcher-group-chat.ts) applied to the chat store's items as
 * ChatView draws them. A phone gets the same rules applied in main.
 * useGroupChatContext tells ChatView when they apply.
 */
import { useMemo } from 'react';
import { groupChatArtifactProjection, groupChatMessage, groupChatReply, isSubagentWork, showsTurnEnd, type GroupChatContext } from '../../../shared/dispatcher-group-chat';
import type { ChatItem, ChatViewState } from '../../stores/chatStore';
import type { Agent } from '../../../shared/types';
import { isDispatcherAgent, useDispatcherStore } from './dispatcherStore';

/** One item as the group chat shows it, or null when it isn't shown. */
export function groupChatItem(item: ChatItem, ctx: GroupChatContext): ChatItem | null {
  if ('subagentId' in item && isSubagentWork(item)) return null;
  switch (item.kind) {
    case 'tool_call':
    case 'thought':
    case 'plan_document':
      return null;
    case 'turn_end':
      return showsTurnEnd(item.stopReason) ? item : null;
    case 'agent_message': {
      const text = groupChatReply(item.text, item.streaming);
      if (text === null) return null;
      return text === item.text ? item : { ...item, text };
    }
    case 'user_message': {
      const shown = groupChatMessage(item, ctx);
      if (shown === 'own') return item;
      if (!shown) return null;
      const projection = groupChatArtifactProjection(item.content, item.routed, shown);
      return { ...item, ...projection, routed: shown };
    }
    default:
      return item;
  }
}

/**
 * Each item's group-chat form, per context. Items are immutable and a changed
 * one is a new object, so a streamed chunk recomputes only the item it changed,
 * and an unchanged item keeps the object the row memo already drew (#4463).
 */
const shownCache = new WeakMap<GroupChatContext, WeakMap<ChatItem, ChatItem | null>>();

/** groupChatItem, remembered per item and context. */
export function groupChatItemCached(item: ChatItem, ctx: GroupChatContext): ChatItem | null {
  let byItem = shownCache.get(ctx);
  if (!byItem) { byItem = new WeakMap(); shownCache.set(ctx, byItem); }
  const cached = byItem.get(item);
  if (cached !== undefined) return cached;
  const shown = groupChatItem(item, ctx);
  byItem.set(item, shown);
  return shown;
}

/** The chat's items as the group chat shows them. */
export function groupChatItems(items: readonly ChatItem[], ctx: GroupChatContext): ChatItem[] {
  const out: ChatItem[] = [];
  for (const item of items) {
    const shown = groupChatItemCached(item, ctx);
    if (shown) out.push(shown);
  }
  return out;
}

/** The chat view state as the group chat shows it. The same object when nothing changes. */
export function groupChatState(state: ChatViewState, ctx: GroupChatContext): ChatViewState {
  const items = groupChatItems(state.items, ctx);
  const same = items.length === state.items.length && items.every((item, i) => item === state.items[i]);
  return same ? state : { ...state, items };
}

/** Why the debug view (#3188) marks an item: the chat hides it, or shows it cleaned. */
export type GroupChatDebugMark = 'hidden' | 'raw';

/**
 * With the Dispatcher debug view on, the chat shows every item as it is and
 * marks the ones the group chat would hide or change: these marks, by item id.
 * Off, nothing reads them.
 */
export function groupChatDebugMarks(items: readonly ChatItem[], ctx: GroupChatContext): ReadonlyMap<string, GroupChatDebugMark> {
  const marks = new Map<string, GroupChatDebugMark>();
  for (const item of items) {
    const shown = groupChatItemCached(item, ctx);
    if (shown === item) continue;
    marks.set(item.id, shown ? 'raw' : 'hidden');
  }
  return marks;
}

/** The group chat's context when this agent is the Dispatcher, else null: any other agent's chat shows everything. */
export function useGroupChatContext(agent: Pick<Agent, 'id' | 'projectId'>): GroupChatContext | null {
  const chatId = useDispatcherStore((s) => s.state?.chatAgentId ?? null);
  const coordinatorId = useDispatcherStore((s) => s.state?.agentId ?? null);
  const isDispatcher = isDispatcherAgent(agent) || agent.id === chatId;
  return useMemo(() => {
    if (!isDispatcher) return null;
    const ids = [agent.id, chatId, coordinatorId].filter((id): id is string => !!id);
    return { ownAgentIds: new Set(ids) };
  }, [isDispatcher, agent.id, chatId, coordinatorId]);
}
