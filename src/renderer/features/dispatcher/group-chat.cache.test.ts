/**
 * The Dispatcher's group chat cleans each item once (#4463): a streamed chunk
 * recomputes only the message it changed, and unchanged items keep their
 * objects so the stream's row memo holds.
 */
import { describe, expect, it, vi, beforeEach } from 'vitest';
import type { ChatEvent, ChatEventDataMap, ChatEventType } from '../../../shared/chat';
import { MINIMAL_CHAT_CAPABILITIES } from '../../../shared/chat';
import { foldChatEvents, reduceChatEvent, type ChatViewState } from '../../stores/chatStore';
import { groupChatState } from './group-chat';

const calls = vi.hoisted(() => ({ reply: 0, message: 0 }));
vi.mock('../../../shared/dispatcher-group-chat', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../shared/dispatcher-group-chat')>();
  return {
    ...actual,
    groupChatReply: (...args: Parameters<typeof actual.groupChatReply>) => { calls.reply++; return actual.groupChatReply(...args); },
    groupChatMessage: (...args: Parameters<typeof actual.groupChatMessage>) => { calls.message++; return actual.groupChatMessage(...args); },
  };
});


const AGENT = 'dispatcher-chat';
let seq = 0;
const ev = <T extends ChatEventType>(type: T, data: ChatEventDataMap[T], turnId?: string): ChatEvent =>
  ({ v: 2, agentId: AGENT, sessionId: 's1', seq: ++seq, ts: 1000 + seq, type, data, ...(turnId && { turnId }) }) as ChatEvent;

describe('group chat per streamed chunk', () => {
  beforeEach(() => { calls.reply = 0; calls.message = 0; seq = 0; });

  it('cleans only the changed item and keeps every other item object', () => {
    const history: ChatEvent[] = [ev('session_started', { driver: 'claude_agent_sdk', provider: 'claude-code', cwd: '/', resumed: false, capabilities: MINIMAL_CHAT_CAPABILITIES })];
    for (let t = 0; t < 25; t++) {
      history.push(ev('user_message', { messageId: `u${t}`, content: [{ type: 'text', text: `ask ${t}` }], source: 'user', delivery: 'auto' }));
      history.push(ev('turn_started', { trigger: 'auto' }, `t${t}`));
      history.push(ev('agent_message', { messageId: `a${t}`, text: `answer ${t}` }, `t${t}`));
      history.push(ev('turn_ended', { stopReason: 'end_turn' }, `t${t}`));
    }
    history.push(ev('turn_started', { trigger: 'auto' }, 'live'));
    let state: ChatViewState = foldChatEvents(undefined, AGENT, history);
    const ctx = { ownAgentIds: new Set([AGENT]) };
    let shown = groupChatState(state, ctx);
    const first = { reply: calls.reply, message: calls.message };
    expect(first.reply).toBe(25);
    expect(first.message).toBe(25);

    for (let c = 0; c < 100; c++) {
      const before = shown.items;
      state = reduceChatEvent(state, ev('agent_message_chunk', { messageId: 'streaming', text: `word${c} ` }, 'live'));
      shown = groupChatState(state, ctx);
      // Every row but the streaming one is the same object as before the chunk.
      const prior = before.filter((i) => i.id !== `msg:s1:streaming`);
      expect(shown.items.slice(0, prior.length)).toEqual(prior);
      shown.items.slice(0, prior.length).forEach((item, i) => expect(item).toBe(prior[i]));
    }
    // One reply cleaning per chunk (the streaming message), and no message re-cleaned.
    expect(calls.reply - first.reply).toBe(100);
    expect(calls.message - first.message).toBe(0);
  });
});
