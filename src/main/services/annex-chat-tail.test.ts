import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CHAT_CONTRACT_VERSION, type AgentRuntime, type ChatEvent } from '../../shared/chat';
import { chatSessionFold, pendingOf } from '../../shared/chat/session-folds';
import { CHAT_PAGE_MAX_BYTES } from './annex-chat-pages';
import {
  annexChatTail, appendAnnexChatTail, clearAnnexChatTail, configureAnnexChatTailProjection, resetAnnexChatTail,
} from './annex-chat-tail';

// Keep the page projection real, with a small byte budget so the ring can fill cheaply.
vi.mock('./annex-chat-pages', async (original) => ({
  ...await original<typeof import('./annex-chat-pages')>(), CHAT_PAGE_MAX_BYTES: 128 * 1024,
}));

const envelope = { v: CHAT_CONTRACT_VERSION, agentId: 'a', sessionId: 's', ts: 1 } as const;
const message = (seq: number, text = 'hello'): ChatEvent => ({
  ...envelope, seq, type: 'agent_message', data: { messageId: 'm', text },
});
const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value));
const show = (event: ChatEvent) => event;
const runtime = {} as AgentRuntime;
const tail = () => annexChatTail(runtime)!;

beforeEach(() => {
  configureAnnexChatTailProjection(show);
  resetAnnexChatTail(runtime, 's');
});
afterEach(() => {
  clearAnnexChatTail(runtime);
  configureAnnexChatTailProjection(show);
});

describe('the active runtime chat tail', () => {
  it('starts at the transcript cursor, skips other sessions and stops recording when cleared', () => {
    resetAnnexChatTail(runtime, 's', 12);
    appendAnnexChatTail(runtime, { ...message(13), sessionId: 'different' });
    expect(tail()).toMatchObject({ lastSeq: 12, evictedThrough: 12 });
    expect(tail().hasEvents()).toBe(false);
    const replacement = {} as AgentRuntime;
    resetAnnexChatTail(replacement, 's');
    appendAnnexChatTail(replacement, message(1));
    clearAnnexChatTail(runtime);
    appendAnnexChatTail(runtime, message(14));
    expect(annexChatTail(runtime)).toBeUndefined();
    expect(annexChatTail(replacement)?.eventsAfter(0)).toEqual([message(1)]);
  });

  it('drops old projections and folds hidden state without exposing it in history', () => {
    appendAnnexChatTail(runtime, message(1));
    configureAnnexChatTailProjection(show);
    expect(tail().eventsAfter(0)).toEqual([message(1)]);
    configureAnnexChatTailProjection(() => null);
    expect(annexChatTail(runtime)).toBeUndefined();
    resetAnnexChatTail(runtime, 's');
    appendAnnexChatTail(runtime, { ...envelope, seq: 2, type: 'model_changed', data: { modelId: 'new' } });
    const queuedMessageIds = ['next'];
    appendAnnexChatTail(runtime, { ...envelope, seq: 3, type: 'queue_state', data: {
      queuedMessageIds, transition: { status: 'queued', messageIds: ['next'] },
    } });
    queuedMessageIds.length = 0;
    expect(tail().queue).toEqual({ queuedMessageIds: ['next'], queueStateSeq: 3 });
    expect(tail().fold.controls.model).toBe('new');
    expect(tail().lastSeq).toBe(3);
    expect(tail().eventsAfter(0)).toEqual([]);
  });

  it('stores a snapshot of the phone projection with desktop paths removed', () => {
    configureAnnexChatTailProjection(event => ({
      ...envelope, seq: event.seq, type: 'user_message',
      data: {
        messageId: 'm', source: 'user', delivery: 'prompt',
        content: [{ type: 'file', path: '/private/documents/report.pdf' }],
      },
    }));
    resetAnnexChatTail(runtime, 's');
    appendAnnexChatTail(runtime, message(1, 'desktop only'));
    const [first] = tail().eventsAfter(0);
    expect(first).toMatchObject({ type: 'user_message', data: { content: [{ type: 'file', path: 'report.pdf' }] } });
    first.seq = 99;
    expect(tail().eventsAfter(0)[0].seq).toBe(1);
  });

  it('falls back to transcript reads if projection throws', () => {
    configureAnnexChatTailProjection(() => { throw new Error('unavailable'); });
    resetAnnexChatTail(runtime, 's');
    appendAnnexChatTail(runtime, message(1));
    expect(annexChatTail(runtime)).toBeUndefined();
  });

  it('accepts an exact fit, rejects an oversized pending question and abandons a growing fold', () => {
    const fold = chatSessionFold();
    const question = { ...envelope, seq: 1, type: 'question' as const, data: {
      requestId: 'q', questions: [{ id: 'choice', prompt: '', allowFreeText: true }],
    } };
    fold.pending.questions.set('q', question);
    const overhead = bytes([pendingOf(fold.pending), fold.controls, fold.commands]);
    question.data.questions[0].prompt = 'x'.repeat(CHAT_PAGE_MAX_BYTES - overhead);
    resetAnnexChatTail(runtime, 's', 1, fold);
    expect(tail().lastSeq).toBe(1);
    clearAnnexChatTail(runtime);
    question.data.questions[0].prompt += 'x';
    resetAnnexChatTail(runtime, 's', 1, fold);
    expect(annexChatTail(runtime)).toBeUndefined();
    resetAnnexChatTail(runtime, 's');
    appendAnnexChatTail(runtime, { ...envelope, seq: 2, type: 'commands_available', data: {
      commands: [{ name: 'help', description: 'd'.repeat(CHAT_PAGE_MAX_BYTES) }],
    } });
    expect(annexChatTail(runtime)).toBeUndefined();
  });

  it('reads a bounded chronological slice after an exclusive cursor', () => {
    for (const seq of [1, 3, 5]) appendAnnexChatTail(runtime, message(seq));
    expect(tail().eventsAfter(1, 1)).toEqual([message(3)]);
    expect(tail().recentEvents(2)).toEqual([message(3), message(5)]);
    expect(tail().recentEvents(10)).toEqual([message(1), message(3), message(5)]);
    expect(tail().recentEvents(0)).toEqual([]);
    expect(tail().hasEvents()).toBe(true);
  });

  it('keeps only the last 500 events as the ring wraps', () => {
    for (let i = 1; i <= 1003; i++) appendAnnexChatTail(runtime, message(i));
    expect(tail().evictedThrough).toBe(503);
    expect(tail().eventsAfter(0)).toEqual(Array.from({ length: 500 }, (_, i) => message(i + 504)));
    expect(tail().recentEvents(1)).toEqual([message(1003)]);
  });

  it('retains exact fits and reclaims just enough space for the next UTF-8 event', () => {
    const first = message(1, 'é');
    const second = message(2, 'x'.repeat(CHAT_PAGE_MAX_BYTES - bytes(first) - bytes(message(2, ''))));
    appendAnnexChatTail(runtime, first);
    appendAnnexChatTail(runtime, second);
    expect(tail().evictedThrough).toBe(0);
    appendAnnexChatTail(runtime, message(3, 'abc'));
    expect(tail().evictedThrough).toBe(2);
    expect(tail().eventsAfter(0)).toEqual([message(3, 'abc')]);

    appendAnnexChatTail(runtime, message(4));
    expect(tail().eventsAfter(0).map(e => e.seq)).toEqual([3, 4]);
  });

  it('keeps a page-sized event but marks a one-byte overflow as left behind', () => {
    const exact = 'x'.repeat(CHAT_PAGE_MAX_BYTES - bytes(message(1, '')));
    appendAnnexChatTail(runtime, message(1, exact));
    expect(tail().hasEvents()).toBe(true);
    appendAnnexChatTail(runtime, message(2, exact.slice(1) + 'é'));
    expect(tail().evictedThrough).toBe(2);
    expect(tail().hasEvents()).toBe(false);
    appendAnnexChatTail(runtime, message(3));
    expect(tail().eventsAfter(2)).toEqual([message(3)]);
  });
});
