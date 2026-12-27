import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Agent } from '../../../../shared/types';
import { COMPACTION_STARTED } from '../../../../shared/chat';
import { useChatStore } from '../../../stores/chatStore';
import { useToastStore } from '../../../stores/toastStore';
import { ChatViewBody } from './ChatView';
import { ChatFixture, FIXTURE_AGENT_ID, PROFILES } from './fixtures';
import { useChatActions } from './useChatSession';

const agent: Agent = { id: FIXTURE_AGENT_ID, name: 'Test', projectId: 'synthetic', color: 'blue', kind: 'durable', status: 'running' };

function View() {
  const state = useChatStore(s => s.agents[agent.id]);
  return <ChatViewBody agent={agent} state={state} actions={useChatActions(agent.id)} context="popout" />;
}

afterEach(() => {
  cleanup();
  useChatStore.getState().reset(agent.id);
  useToastStore.setState({ toasts: [] });
});

function open() {
  const p = PROFILES.copilot;
  const f = new ChatFixture().start(p.driver, p.provider, p.capabilities, { model: 'original' });
  f.emit('session_info', { models: [{ id: 'original', label: 'Original' }, { id: 'small', label: 'Smaller' }] });
  const publish = () => useChatStore.getState().applyEvents(f.events.splice(0));
  publish();
  let count = 0;
  const setModel = vi.spyOn(window.clubhouse.chat, 'setModel').mockImplementation(async () => {
    f.emit('question', { requestId: 'switch-' + ++count, userOnly: true, questions: [{
      id: 'decision', prompt: 'Switch to Smaller? Copilot needs to summarize earlier messages.',
      allowFreeText: false, cancelOptionId: 'cancel',
      options: [{ id: 'compact', label: 'Compact and switch' }, { id: 'cancel', label: 'Keep current model' }],
    }] });
    f.emit('session_state', { state: 'waiting_input' });
    publish();
  });
  const answer = vi.spyOn(window.clubhouse.chat, 'answerQuestion').mockImplementation(async (_agent, requestId, answers) => {
    f.emit('question_resolved', { requestId, answers });
    f.emit('session_state', { state: 'idle' });
    publish();
  });
  render(<View />);
  const pick = async () => {
    fireEvent.click(screen.getByTestId('chat-model-pill'));
    await act(async () => { fireEvent.click(within(screen.getByTestId('chat-model-menu')).getByText('Smaller')); });
    const card = screen.getByTestId('chat-question');
    expect(card).toHaveTextContent('Switch to Smaller?');
    expect(within(card).queryByRole('textbox')).toBeNull();
    return card;
  };
  return { f, publish, pick, setModel, answer };
}

describe('Copilot model switch in chat (#6308)', () => {
  it('keeps the old model until confirmed and applied, showing the normal compaction notices', async () => {
    const { f, publish, pick, setModel, answer } = open();
    const card = await pick();
    expect(setModel).toHaveBeenCalledExactlyOnceWith(agent.id, 'small', undefined);
    expect(answer).not.toHaveBeenCalled();
    await act(async () => { fireEvent.click(within(card).getByRole('button', { name: /Compact and switch/ })); });
    expect(answer).toHaveBeenCalledExactlyOnceWith(agent.id, 'switch-1', { decision: 'compact' });
    expect(screen.queryByTestId('chat-question')).toBeNull();
    expect(screen.getByTestId('chat-model-pill')).toHaveTextContent('Original');
    f.emit('notice', { code: COMPACTION_STARTED, level: 'info', message: 'Compacting context…' });
    act(publish);
    expect(screen.getByText('Compacting context…')).toBeVisible();
    f.emit('notice', { code: 'compacted', level: 'info', message: 'Context compacted' });
    f.emit('model_changed', { modelId: 'small' });
    act(publish);
    expect(await screen.findByText('Context compacted')).toBeVisible();
    expect(screen.getByTestId('chat-model-pill')).toHaveTextContent('Smaller');
  });

  it.each(['button', 'Escape'])('keeps the current model with no error via %s', async how => {
    const { pick, answer } = open();
    const card = await pick();
    await act(async () => {
      if (how === 'Escape') fireEvent.keyDown(card, { key: 'Escape' });
      else fireEvent.click(within(card).getByRole('button', { name: /Keep current model/ }));
    });
    expect(answer).toHaveBeenCalledExactlyOnceWith(agent.id, 'switch-1', { decision: 'cancel' });
    expect(screen.queryByTestId('chat-question')).toBeNull();
    expect(screen.getByTestId('chat-model-pill')).toHaveTextContent('Original');
    expect(useToastStore.getState().toasts).toEqual([]);
  });

  it('allows a failed answer to be retried and a failed switch to be selected afresh', async () => {
    const { f, publish, pick, answer } = open();
    answer.mockRejectedValueOnce(new Error('connection interrupted'));
    const card = await pick();
    const compact = within(card).getByRole('button', { name: /Compact and switch/ });
    await act(async () => { fireEvent.click(compact); });
    expect(useToastStore.getState().toasts[0].message).toContain('connection interrupted');
    expect(compact).toBeEnabled();
    await act(async () => { fireEvent.click(compact); });
    f.emit('notice', { code: 'model_switch_failed', level: 'warn', message: 'Could not compact and switch to small. Choose the model again to retry.' });
    act(publish);
    expect(screen.getByText(/Could not compact and switch/)).toBeVisible();
    expect(screen.getByTestId('chat-model-pill')).toHaveTextContent('Original');
    const retry = await pick();
    await act(async () => { fireEvent.click(within(retry).getByRole('button', { name: /Compact and switch/ })); });
    expect(answer).toHaveBeenLastCalledWith(agent.id, 'switch-2', { decision: 'compact' });
  });
});
