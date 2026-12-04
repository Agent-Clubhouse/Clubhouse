import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Agent } from '../../../../shared/types';
import { COPILOT_QUESTION_BOUNDARY as boundary } from '../../../../../test/copilot-question-boundary';
import { foldChatEvents, useChatStore } from '../../../stores/chatStore';
import type { ChatEvent } from '../../../../shared/chat';
import { buildStreamBlocks } from './view-model';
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
  f.emit('agent_thought_chunk', { messageId: 'synthetic-during', text: boundary.thoughtDuring });
  if (kind !== 'prose') for (const id of ['third', 'fourth']) {
    f.tool('synthetic-turn', { toolCallId: id, toolName: 'shell', kind: 'execute', title: 'Synthetic tool', status: 'in_progress' });
  }
  if (!finalFirst) final();
  f.emit('agent_thought', { messageId: 'synthetic-during', text: boundary.thoughtDuring });
  return f;
}

const agent: Agent = { id: FIXTURE_AGENT_ID, projectId: 'synthetic-project', name: 'Synthetic agent', kind: 'durable', status: 'running', color: 'blue' };
afterEach(() => useChatStore.getState().reset(agent.id));
const actions = (): ChatActions => ({
  send: vi.fn(async () => ({ delivery: 'prompt' as const })), interrupt: vi.fn(async () => true),
  respondPermission: vi.fn(async () => true), answerQuestion: vi.fn(async () => true), setLevel: vi.fn(async () => true),
});

/** Controlled healthy-path coverage; this is not a recording of the reported live failure. */
describe('Copilot question/reasoning renderer boundary (#4251)', () => {
  it.each((['choices', 'free-text', 'prose'] as const).flatMap(kind => [true, false].map(finalFirst => ({ kind, finalFirst }))))(
    'keeps $kind separate from reasoning (final first: $finalFirst), including transcript reload', async ({ kind, finalFirst }) => {
      const f = fixture(kind, finalFirst);
      const firstQuestion = f.events.findIndex(event => event.type === (kind === 'prose' ? 'agent_message' : 'question'));
      let state = foldChatEvents(undefined, agent.id, f.events.slice(0, firstQuestion));
      const calls = actions();
      const { rerender } = render(<ChatViewBody agent={agent} state={state} actions={calls} context="popout" />);
      expect(screen.queryByTestId('chat-question')).not.toBeInTheDocument();
      for (const event of f.events.slice(firstQuestion)) {
        state = foldChatEvents(state, agent.id, [event]);
        rerender(<ChatViewBody agent={agent} state={state} actions={calls} context="popout" />);
        if (kind !== 'prose') {
          const card = screen.getByTestId('chat-question');
          expect(card).toBeVisible();
          const options = state.pendingQuestions[0].questions[0].options;
          expect(options).toEqual(kind === 'choices' ? boundary.choices.map(value => ({ id: value, label: value })) : undefined);
          for (const option of options ?? []) expect(within(card).getByRole('button', { name: new RegExp(`${option.label}$`) })).toBeVisible();
          // A question breaks chatter runs; neither its options nor its stand-in tool are folded away.
          const blocks = buildStreamBlocks(state);
          expect(blocks.filter(block => block.type === 'item' && block.item.kind === 'question')).toHaveLength(1);
          for (const block of blocks) if (block.type === 'group' || block.type === 'explore') {
            expect(block.items.some(item => item.kind === 'question')).toBe(false);
          }
        } else expect(screen.queryByTestId('chat-question')).not.toBeInTheDocument();
        expect(screen.queryByText(boundary.thoughtFinal)).not.toBeInTheDocument();
        expect(screen.queryByText(boundary.thoughtDuring)).not.toBeInTheDocument();
        expect(calls.answerQuestion).not.toHaveBeenCalled();
      }
      const reloaded = foldChatEvents(undefined, agent.id, JSON.parse(JSON.stringify(f.events)));
      rerender(<ChatViewBody agent={agent} state={reloaded} actions={calls} context="popout" />);
      expect(reloaded.items.filter(item => item.kind === 'thought')).toMatchObject([{ text: boundary.thoughtFinal }, { text: boundary.thoughtDuring }]);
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
        const thought = screen.getAllByTestId('chat-thought')[0];
        expect(within(thought).getByRole('button')).toHaveAttribute('aria-expanded', 'false');
        fireEvent.click(within(thought).getByRole('button'));
        expect(within(thought).getByText(boundary.thoughtFinal)).toBeInTheDocument();
        expect(screen.queryByTestId('chat-question')).not.toBeInTheDocument();
        expect(calls.answerQuestion).not.toHaveBeenCalled();
      }
    },
  );

  it.each(['choices', 'free-text', 'prose'] as const)('reloads a resumed %s run with overlapping live reasoning without restoring an old request', async kind => {
    const f = fixture(kind, false), start = f.events[0];
    if (start.type !== 'session_started') throw new Error('Expected synthetic session start');
    f.emit('session_started', { ...start.data, resumed: true });
    f.prompt('synthetic-resumed-turn', 'Synthetic resumed request');
    f.emit('agent_thought_chunk', { messageId: 'resumed-thought', text: boundary.thoughtChunk });
    const checkpoint = f.events.length;
    if (kind === 'prose') f.emit('agent_message_chunk', { messageId: 'resumed-prose', text: boundary.prose });
    else {
      f.emit('tool_call', { toolCallId: 'resumed-tool', toolName: 'ask_user', kind: 'other', title: 'Synthetic question', status: 'in_progress' });
      f.emit('question', { requestId: 'resumed-question', toolCallId: 'resumed-tool', questions: [{
        id: 'answer', prompt: boundary.prompt, allowFreeText: kind === 'free-text',
        ...(kind === 'choices' && { options: boundary.choices.map(value => ({ id: value, label: value })) }),
      }] });
      f.emit('session_state', { state: 'waiting_input' });
    }
    f.emit('agent_thought_chunk', { messageId: 'resumed-during', text: boundary.thoughtDuring });
    f.emit('agent_thought', { messageId: 'resumed-thought', text: boundary.thoughtFinal });
    if (kind === 'prose') f.emit('agent_message', { messageId: 'resumed-prose', text: boundary.prose });
    f.emit('agent_thought', { messageId: 'resumed-during', text: boundary.thoughtDuring });

    vi.spyOn(window.clubhouse.chat, 'getAgentRuntime').mockResolvedValue({ chat: true, chatAvailable: true });
    let finishRead!: (events: ChatEvent[]) => void;
    const read = vi.spyOn(window.clubhouse.chat, 'readTranscript').mockImplementation(() => new Promise(resolve => { finishRead = resolve; }));
    for (const event of f.events.slice(0, checkpoint)) useChatStore.getState().applyEvent(event);
    const loading = useChatStore.getState().loadTranscript(agent.id);
    for (const event of f.events.slice(checkpoint)) useChatStore.getState().applyEvent(event);
    // The question/message is present in both the disk snapshot and the buffered stream.
    finishRead(JSON.parse(JSON.stringify(f.events.slice(0, checkpoint + (kind === 'prose' ? 1 : 2)))));
    await loading;
    const state = useChatStore.getState().agents[agent.id], calls = actions();
    const { rerender } = render(<ChatViewBody agent={agent} state={state} actions={calls} context="popout" />);
    expect(state.runs.at(-1)?.resumed).toBe(true);
    expect(state.items.filter(item => item.kind === 'question' && item.requestId === 'synthetic-question')).toMatchObject(kind === 'prose' ? [] : [{ expired: true }]);
    expect(state.pendingQuestions.map(request => request.requestId)).toEqual(kind === 'prose' ? [] : ['resumed-question']);
    expect(screen.queryByText(boundary.thoughtFinal)).not.toBeInTheDocument();
    expect(screen.queryByText(boundary.thoughtDuring)).not.toBeInTheDocument();
    if (kind === 'prose') expect(screen.queryByTestId('chat-question')).not.toBeInTheDocument();
    else {
      const card = screen.getByTestId('chat-question');
      if (kind === 'choices') for (const choice of boundary.choices) expect(within(card).getByRole('button', { name: new RegExp(`${choice}$`) })).toBeVisible();
      else expect(within(card).getByRole('textbox')).toBeVisible();
      expect(state.pendingQuestions[0].questions[0].options).toEqual(kind === 'choices' ? boundary.choices.map(value => ({ id: value, label: value })) : undefined);
      f.emit('question_resolved', { requestId: 'resumed-question', answers: { answer: kind === 'choices' ? boundary.choices[0] : boundary.freeAnswer } });
    }
    f.emit('agent_thought', { messageId: 'resumed-after', text: boundary.thoughtAfter });
    read.mockResolvedValue(JSON.parse(JSON.stringify(f.events)));
    await useChatStore.getState().loadTranscript(agent.id);
    const settled = useChatStore.getState().agents[agent.id];
    rerender(<ChatViewBody agent={agent} state={settled} actions={calls} context="popout" />);
    expect(settled.pendingQuestions).toEqual([]);
    expect(screen.queryByTestId('chat-question')).not.toBeInTheDocument();
    expect(screen.queryByText(boundary.thoughtAfter)).not.toBeInTheDocument();
    expect(calls.answerQuestion).not.toHaveBeenCalled();
    expect(calls.respondPermission).not.toHaveBeenCalled();
  });
});
