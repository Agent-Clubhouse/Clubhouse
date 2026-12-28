import { expect, it } from 'vitest';
import fixtures from '../../../specs/fixtures/chat-streaming-and-recovery.json';
import { foldChatEvents } from '../../renderer/stores/chatFold';
import { CHAT_CONTRACT_VERSION, coalesceUpdateTexts, type ChatEvent, type ChatEventDataMap } from '../chat';
import { chatSessionFoldOf, pendingOf } from '../chat/session-folds';

const envelope = { v: CHAT_CONTRACT_VERSION, agentId: 'agent', sessionId: 'conversation', ts: 1 } as const;

it(fixtures.reply.scenario, () => {
  const { inputs, expected } = fixtures.reply;
  const chunks: ChatEvent[] = inputs.chunks.map((text, index) => ({
    ...envelope, seq: index + 1, type: 'agent_message_chunk', data: { messageId: inputs.messageId, text },
  }));
  const draft = foldChatEvents(undefined, envelope.agentId, chunks);
  expect(draft.items).toMatchObject([{ messageId: inputs.messageId, text: expected.draft, streaming: true }]);
  const complete = foldChatEvents(draft, envelope.agentId, [{
    ...envelope, seq: chunks.length + 1, type: 'agent_message', data: { messageId: inputs.messageId, text: inputs.finalText },
  }]);
  expect(complete.items).toMatchObject([{ id: draft.items[0].id, text: expected.completed, streaming: false }]);
});

it(fixtures.helperUpdates.scenario, () => {
  const { inputs, expected } = fixtures.helperUpdates;
  expect(coalesceUpdateTexts(inputs.texts)).toBe(expected.text);
});

it(fixtures.queueRemoval.scenario, () => {
  const { inputs, expected } = fixtures.queueRemoval;
  const sends: ChatEvent[] = inputs.messageIds.map((messageId, index) => ({
    ...envelope, seq: index + 1, type: 'user_message',
    data: { messageId, source: 'user', delivery: 'queued', content: [{ type: 'text', text: messageId }] },
  }));
  const initial = foldChatEvents(undefined, envelope.agentId, sends);
  expect(initial.queued.map(message => message.messageId)).toEqual(inputs.messageIds);
  const afterRemoval = foldChatEvents(initial, envelope.agentId, [{
    ...envelope, seq: sends.length + 1, type: 'queue_state',
    data: {
      queuedMessageIds: inputs.messageIds.filter(id => id !== inputs.removedId),
      transition: { status: 'removed', messageIds: [inputs.removedId] },
    },
  }]);
  expect(afterRemoval.queued.map(message => message.messageId)).toEqual(expected.remainingIds);
  const afterDelivery = foldChatEvents(afterRemoval, envelope.agentId, [{
    ...envelope, seq: sends.length + 2, type: 'queue_state',
    data: { queuedMessageIds: [], transition: { status: 'delivered', messageIds: afterRemoval.queued.map(message => message.messageId) } },
  }]);
  expect(afterDelivery.queued).toEqual([]);
  expect(afterDelivery.items.flatMap(item => item.kind === 'user_message' ? [item.messageId] : [])).toEqual(expected.deliveredIds);
});

it(fixtures.interruptedReply.scenario, () => {
  const { inputs, expected } = fixtures.interruptedReply;
  const turnId = 'turn';
  const state = foldChatEvents(undefined, envelope.agentId, [
    { ...envelope, turnId, seq: 1, type: 'turn_started', data: { trigger: 'prompt' } },
    { ...envelope, turnId, seq: 2, type: 'agent_message_chunk', data: inputs },
    { ...envelope, turnId, seq: 3, type: 'turn_ended', data: { stopReason: 'cancelled' } },
  ]);
  expect(state.items.filter(item => item.kind === 'agent_message')).toMatchObject([expected]);
  expect(state.sessionId).toBe(envelope.sessionId);
  expect(state.turnId).toBeNull();
});

it(fixtures.duplicateReply.scenario, () => {
  const { inputs, expected } = fixtures.duplicateReply;
  const replies: ChatEvent[] = inputs.replyIds.map((messageId, index) => ({
    ...envelope, seq: index + 1, type: 'agent_message', data: { messageId, text: inputs.texts[index] },
  }));
  const live = foldChatEvents(undefined, envelope.agentId, [replies[0]]);
  const recovered = foldChatEvents(live, envelope.agentId, replies);
  expect(recovered.items.flatMap(item => item.kind === 'agent_message' ? [item.text] : [])).toEqual(expected.texts);
});

it(fixtures.endedSession.scenario, () => {
  const { inputs, expected } = fixtures.endedSession;
  const question: ChatEventDataMap['question'] = {
    requestId: inputs.questionId, questions: [{ id: inputs.questionId, prompt: 'Which region?', allowFreeText: true }],
  };
  const pending: ChatEvent[] = [
    { ...envelope, seq: 1, type: 'question', data: question },
    { ...envelope, seq: 2, type: 'permission_request', data: { requestId: inputs.permissionId, title: 'Review plan', options: [] } },
  ];
  expect(pendingOf(chatSessionFoldOf(pending).pending)).toMatchObject({
    pendingQuestions: [{ data: { requestId: inputs.questionId } }],
    pendingPermissions: [{ data: { requestId: inputs.permissionId } }],
  });
  const ended = pendingOf(chatSessionFoldOf([...pending, {
    ...envelope, seq: 3, type: 'session_ended', data: { reason: 'stopped' },
  }]).pending);
  expect(ended.pendingQuestions.map(event => event.data.requestId)).toEqual(expected.pendingQuestionIds);
  expect(ended.pendingPermissions.map(event => event.data.requestId)).toEqual(expected.pendingPermissionIds);
});
