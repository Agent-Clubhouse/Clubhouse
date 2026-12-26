import { describe, expect, it } from 'vitest';
import { CHAT_CONTRACT_VERSION, type ChatEvent, type ChatEventDraft } from './chat';
import {
  compactControllerEvents, CONTROLLER_CHAT_MAX_BYTES, CONTROLLER_CHAT_PATH, controllerEventKey,
} from './controller-chat';

function event(seq: number, draft: ChatEventDraft, sessionId = 'first'): ChatEvent {
  return { v: CHAT_CONTRACT_VERSION, agentId: 'agent', sessionId, seq, ts: 100 + seq, ...draft };
}

function call(seq: number, toolCallId = 'shared'): ChatEvent {
  return event(seq, {
    type: 'tool_call', turnId: 'turn',
    data: {
      toolCallId, kind: 'read', status: 'in_progress', title: 'Read ' + seq, toolName: 'Read',
      locations: [{ path: 'file.txt' }], rawInput: { line: seq }, content: [{ type: 'text', text: 'partial' }],
    },
  });
}

function update(seq: number, toolCallId = 'shared'): ChatEvent {
  return event(seq, {
    type: 'tool_call_update',
    data: { toolCallId, status: 'completed', content: [{ type: 'text', text: 'result ' + seq }] },
  });
}

const message = { messageId: 'shared', text: 'body' };

it('exposes the read-only controller chat endpoint and its 8 MiB limit', () => {
  expect(CONTROLLER_CHAT_PATH).toBe('/api/v1/network/dispatcher/controller/chat');
  expect(CONTROLLER_CHAT_MAX_BYTES).toBe(8 * 1024 * 1024);
});

describe('controllerEventKey', () => {
  it('shares keys across chunks and replacements but separates sessions, kinds and body IDs', () => {
    const events = [
      event(1, { type: 'agent_message_chunk', data: message }),
      event(2, { type: 'agent_message', data: message }),
      event(3, { type: 'agent_thought_chunk', data: message }),
      event(4, { type: 'agent_thought', data: message }),
      call(5), update(6), call(7, 'other'),
    ];
    for (const sessionId of ['first', 'second']) {
      expect(events.map((e) => controllerEventKey({ ...e, sessionId }))).toEqual([
        sessionId + ':message:shared', sessionId + ':message:shared',
        sessionId + ':thought:shared', sessionId + ':thought:shared',
        sessionId + ':tool:shared', sessionId + ':tool:shared', sessionId + ':tool:other',
      ]);
    }
  });

  it('does not compact user messages or permission requests even when they refer to a shared ID', () => {
    expect(controllerEventKey(event(1, {
      type: 'user_message', data: { messageId: 'shared', content: [], delivery: 'prompt', source: 'user' },
    }))).toBeNull();
    expect(controllerEventKey(event(2, {
      type: 'permission_request', data: { requestId: 'ask', toolCallId: 'shared', title: 'Read?', options: [] },
    }))).toBeNull();
  });
});

describe('compactControllerEvents', () => {
  it('chooses the highest sequence per stream while leaving survivors in input order', () => {
    const start = event(1, { type: 'turn_started', data: { trigger: 'prompt' } });
    const end = event(9, { type: 'turn_ended', data: { stopReason: 'end_turn' } });
    const answer = event(8, { type: 'agent_message', data: message });
    const thought = event(5, { type: 'agent_thought_chunk', data: message });
    const parallel = event(2, { type: 'agent_message_chunk', data: message }, 'second');
    const other = event(6, { type: 'agent_message', data: { ...message, messageId: 'other' } });
    const events = [
      start, event(3, { type: 'agent_thought_chunk', data: message }), answer, thought, parallel,
      event(4, { type: 'agent_message_chunk', data: message }), other, end,
    ];
    expect(compactControllerEvents(events)).toStrictEqual([start, answer, thought, parallel, other, end]);
  });

  it('keeps only the newest tool metadata and the newest update without modifying the transcript', () => {
    const latestCall = call(5);
    const latestUpdate = update(8);
    const events = [call(1), update(3), latestCall, latestUpdate, call(2), update(7)];
    const original = structuredClone(events);
    const compacted = compactControllerEvents(events);
    expect(compacted).toStrictEqual([
      { ...latestCall, data: { ...latestCall.data, content: [] } }, latestUpdate,
    ]);
    expect(compacted[0]).not.toBe(latestCall);
    expect(compacted[0].data).not.toBe(latestCall.data);
    expect(events).toStrictEqual(original);
  });

  it('preserves the complete call when it supersedes an earlier update or belongs to another tool', () => {
    const latest = call(7);
    const other = call(3, 'other');
    const events = [call(1), other, latest, update(6)];
    const expected = structuredClone([other, latest]);
    expect(compactControllerEvents(events)).toStrictEqual(expected);
  });

  it('keeps only the latest update when the original call is on an earlier page', () => {
    const last = update(8);
    expect(compactControllerEvents([last, update(3)])).toStrictEqual([last]);
  });

  it('retains a sequence-zero body and a sequence-zero call superseded by an update', () => {
    const initial = call(0);
    const reply = update(1);
    const first = event(0, { type: 'agent_message_chunk', data: message }, 'second');
    expect(compactControllerEvents([first, initial, reply])).toStrictEqual([
      first, { ...initial, data: { ...initial.data, content: [] } }, reply,
    ]);
  });
});
