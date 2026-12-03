import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { Agent } from '../../../../shared/types';
import { COPILOT_QUESTION_BOUNDARY as boundary } from '../../../../../test/copilot-question-boundary';
import { foldChatEvents } from '../../../stores/chatStore';
import { ChatViewBody } from './ChatView';
import { ChatFixture, FIXTURE_AGENT_ID, PROFILES } from './fixtures';
import type { ChatActions } from './useChatSession';

function fixture(kind: 'choices' | 'free-text' | 'prose', finalFirst: boolean) {
  const f = new ChatFixture();
  const p = PROFILES.copilot;
  f.start(p.driver, p.provider, p.capabilities, { model: 'synthetic-model', cliVersion: 'synthetic-cli' });
  f.prompt('synthetic-turn', 'Synthetic boundary request');
  if (kind !== 'prose') for (const id of ['first', 'second']) {
    f.tool('synthetic-turn', { toolCallId: id, toolName: 'shell', kind: 'execute', title: 'Synthetic tool', status: 'in_progress' });
  }
  f.emit('agent_thought_chunk', { messageId: 'synthetic-thought', text: boundary.thoughtChunk });
  const final = () => f.emit('agent_thought', { messageId: 'synthetic-thought', text: boundary.thoughtFinal });
  if (finalFirst) final();
  if (kind === 'prose') f.emit('agent_message', { messageId: 'synthetic-prose', text: boundary.prose });
  else {
    f.emit('tool_call', { toolCallId: 'synthetic-tool', toolName: 'ask_user', kind: 'other', title: 'Synthetic question', status: 'in_progress' });
    f.emit('question', { requestId: 'synthetic-question', toolCallId: 'synthetic-tool', questions: [{
      id: 'answer', prompt: boundary.prompt, allowFreeText: kind === 'free-text',
      ...(kind === 'choices' && { options: boundary.choices.map(value => ({ id: value, label: value })) }),
    }] });
    f.emit('session_state', { state: 'waiting_input' });
  }
  if (!finalFirst) final();
  return f;
}

const agent: Agent = { id: FIXTURE_AGENT_ID, projectId: 'synthetic-project', name: 'Synthetic agent', kind: 'durable', status: 'running', color: 'blue' };
const actions = (): ChatActions => ({
  send: vi.fn(async () => ({ delivery: 'prompt' as const })), interrupt: vi.fn(async () => true),
  respondPermission: vi.fn(async () => true), answerQuestion: vi.fn(async () => true), setLevel: vi.fn(async () => true),
});

/** Controlled healthy-path coverage; this is not a recording of the reported live failure. */
describe('Copilot question/reasoning renderer boundary (#4251)', () => {
  it.each((['choices', 'free-text', 'prose'] as const).flatMap(kind => [true, false].map(finalFirst => ({ kind, finalFirst }))))(
    'keeps $kind separate from reasoning (final first: $finalFirst), including transcript reload', async ({ kind, finalFirst }) => {
      const f = fixture(kind, finalFirst);
      const state = foldChatEvents(undefined, agent.id, f.events);
      const calls = actions();
      const { rerender } = render(<ChatViewBody agent={agent} state={state} actions={calls} context="popout" />);
      const reloaded = foldChatEvents(undefined, agent.id, JSON.parse(JSON.stringify(f.events)));
      rerender(<ChatViewBody agent={agent} state={reloaded} actions={calls} context="popout" />);
      expect(reloaded.items.filter(item => item.kind === 'thought')).toMatchObject([{ text: boundary.thoughtFinal }]);
      expect(screen.queryByText(boundary.thoughtFinal)).not.toBeInTheDocument();
      expect(calls.answerQuestion).not.toHaveBeenCalled();
      expect(calls.respondPermission).not.toHaveBeenCalled();
      if (kind === 'choices') {
        const card = screen.getByTestId('chat-question');
        expect(screen.getAllByTestId('chat-group-toggle').length).toBeGreaterThan(0);
        for (const value of boundary.choices) expect(within(card).getByRole('button', { name: new RegExp(`${value}$`) })).toBeVisible();
        expect(card.closest('[data-testid="chat-thought"]')).toBeNull();
        expect(reloaded.pendingQuestions[0].questions[0].options).toEqual(boundary.choices.map(value => ({ id: value, label: value })));
        fireEvent.keyDown(card, { key: '1', repeat: true });
        expect(calls.answerQuestion).not.toHaveBeenCalled();
        fireEvent.keyDown(card, { key: '2' });
        await act(async () => {});
        expect(calls.answerQuestion).toHaveBeenCalledExactlyOnceWith('synthetic-question', { answer: boundary.choices[1] });
      } else if (kind === 'free-text') {
        const card = screen.getByTestId('chat-question');
        expect(reloaded.pendingQuestions[0].questions[0].options).toBeUndefined();
        for (const value of boundary.choices) expect(within(card).queryByRole('button', { name: new RegExp(value) })).not.toBeInTheDocument();
        const send = within(card).getByRole('button', { name: 'Send answer' });
        expect(send).toBeDisabled();
        fireEvent.change(within(card).getByRole('textbox'), { target: { value: boundary.freeAnswer } });
        fireEvent.click(send);
        await act(async () => {});
        expect(calls.answerQuestion).toHaveBeenCalledExactlyOnceWith('synthetic-question', { answer: boundary.freeAnswer });
      } else {
        expect(reloaded.pendingQuestions).toEqual([]);
        expect(screen.queryByTestId('chat-question')).not.toBeInTheDocument();
        expect(screen.getByTestId('chat-agent-message')).toHaveTextContent(boundary.prose);
        const thought = screen.getByTestId('chat-thought');
        expect(within(thought).getByRole('button')).toHaveAttribute('aria-expanded', 'false');
        fireEvent.click(within(thought).getByRole('button'));
        expect(within(thought).getByText(boundary.thoughtFinal)).toBeInTheDocument();
        expect(screen.queryByTestId('chat-question')).not.toBeInTheDocument();
        expect(calls.answerQuestion).not.toHaveBeenCalled();
      }
    },
  );
});
