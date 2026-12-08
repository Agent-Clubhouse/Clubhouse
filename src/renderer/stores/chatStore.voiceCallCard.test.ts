import { describe, it, expect } from 'vitest';
import type { ChatEvent } from '../../shared/chat';
import { VOICE_CALL_CARD_CODE, type VoiceCallCard } from '../../shared/chat/events';
import { foldChatEvents, reduceChatEvent } from './chatStore';

const AGENT = 'dispatcher-chat';

function events(): ChatEvent[] {
  let seq = 0;
  const notice = (data: object): ChatEvent => ({ v: 2, agentId: AGENT, sessionId: 's1', seq: ++seq, ts: 1_000 + seq, type: 'notice', data } as ChatEvent);
  const card = (callId: string, state: VoiceCallCard['state'], summary?: string): VoiceCallCard => ({ callId, page: `calls/${callId}.md`, title: `Voice call ${callId}`, state, ...(summary && { summary }) });
  return [
    notice({ level: 'info', code: VOICE_CALL_CARD_CODE, message: 'a pending', voiceCall: card('a', 'pending') }),
    notice({ level: 'info', code: 'other', message: 'something else' }),
    notice({ level: 'info', code: VOICE_CALL_CARD_CODE, message: 'b pending', voiceCall: card('b', 'pending') }),
    notice({ level: 'info', code: VOICE_CALL_CARD_CODE, message: 'a written', voiceCall: card('a', 'written', 'Summary of a') }),
  ];
}

describe('the voice call card in the chat', () => {
  it('shows one card per call: the summary replaces the pending card in place', () => {
    let state = undefined as ReturnType<typeof reduceChatEvent> | undefined;
    for (const event of events()) state = reduceChatEvent(state, event);
    const cards = state!.items.filter((i) => i.kind === 'notice' && i.voiceCall);
    expect(cards).toHaveLength(2);
    const first = cards[0];
    expect(first.kind === 'notice' && first.voiceCall).toMatchObject({ callId: 'a', state: 'written', summary: 'Summary of a' });
    // It kept its place: still before the other notice and call b's card.
    expect(state!.items.indexOf(first)).toBeLessThan(state!.items.indexOf(cards[1]));
  });

  it('folding the events gives the same items as reducing them one by one', () => {
    let state = undefined as ReturnType<typeof reduceChatEvent> | undefined;
    for (const event of events()) state = reduceChatEvent(state, event);
    expect(foldChatEvents(undefined, AGENT, events()).items).toEqual(state!.items);
  });
});
