import { afterEach, describe, expect, it, vi } from 'vitest';
import { CHAT_CONTRACT_VERSION, type ChatEvent } from '../../../shared/chat';
import { onChatEvent, publishChatEvent, removeAllChatEventListeners } from './chat-event-bus';

const base = { v: CHAT_CONTRACT_VERSION, agentId: 'a', sessionId: 's', ts: 1 } as const;
const events: ChatEvent[] = [
  { ...base, seq: 1, type: 'tool_call', data: { toolCallId: 'call', kind: 'other', title: 'Lookup', status: 'in_progress' } },
  { ...base, seq: 2, type: 'session_state', data: { state: 'running' } },
];

afterEach(removeAllChatEventListeners);

describe('chat event bus', () => {
  it('delivers each event to every listener in subscription order, until it unsubscribes', () => {
    const seen: Array<[string, ChatEvent]> = [];
    const off = onChatEvent(event => seen.push(['first', event]));
    onChatEvent(event => seen.push(['second', event]));
    publishChatEvent(events[0]);
    off();
    publishChatEvent(events[1]);
    expect(seen).toEqual([['first', events[0]], ['second', events[0]], ['second', events[1]]]);
  });

  it('keeps a failing listener from the publisher and the listeners after it', () => {
    const later = vi.fn();
    onChatEvent(() => { throw new Error('consumer failed'); });
    onChatEvent(later);
    publishChatEvent(events[0]);
    expect(later).toHaveBeenCalledExactlyOnceWith(events[0]);
  });
});
