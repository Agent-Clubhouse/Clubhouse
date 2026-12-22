import { typePrompt, promptSource } from './prompt-editor.testing';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, fireEvent, render, renderHook, screen, waitFor, within, cleanup } from '@testing-library/react';
import type { Agent } from '../../../../shared/types';
import type { ChatEvent } from '../../../../shared/chat';
import { foldChatEvents, useChatStore, type ChatViewState } from '../../../stores/chatStore';
import { CHAT_TRANSCRIPT_TAIL, ChatView, ChatViewBody } from './ChatView';
import { useChatDraftStore, useChatActions, type ChatActions } from './useChatSession';
import { chatFixture, FEWER_CAPABILITIES, FIXTURE_AGENT_ID, PROFILES, type FixtureProvider } from './fixtures';
import { useAgentDetailsStore } from '../details/detailsStore';
import { useProjectStore } from '../../../stores/projectStore';
import { DISPATCHER_PROJECT_ID } from '../../../../shared/dispatcher-types';
import { useDispatcherDebugStore } from '../../dispatcher/dispatcherDebug';
import { useDispatcherStore } from '../../dispatcher/dispatcherStore';
import { useGrantRequestStore } from '../../../stores/grantRequestStore';
import type { GrantRequest } from '../../../../shared/grant-requests';
import { GrantRequestDialog } from '../GrantRequestDialog';

const agent: Agent = {
  id: FIXTURE_AGENT_ID,
  projectId: 'proj-1',
  name: 'gallant-swift',
  kind: 'durable',
  status: 'running',
  color: 'emerald',
};

function makeActions(): ChatActions & { [K in keyof ChatActions]: ReturnType<typeof vi.fn> } {
  return {
    send: vi.fn(async () => ({ delivery: 'prompt' as const })),
    interrupt: vi.fn(async () => true),
    respondPermission: vi.fn(async () => true),
    answerQuestion: vi.fn(async () => true),
    setLevel: vi.fn(async () => true),
    removeQueued: vi.fn(async () => true),
  };
}

/** A card's Allow once. The pinned card keeps it and Decline in a row of their own, after any other options. */
const allowIn = (card: HTMLElement) => card.querySelector<HTMLElement>('[data-option-kind="allow_once"]')!;

function fold(events: ChatEvent[]): ChatViewState {
  return foldChatEvents(undefined, FIXTURE_AGENT_ID, events);
}

async function renderState(state: ChatViewState, actions = makeActions()) {
  const utils = await renderSettled(<ChatViewBody agent={agent} state={state} actions={actions} providerName="Provider" onSwitchToTerminal={vi.fn()} />);
  return { ...utils, actions };
}

async function renderFixture(p: FixtureProvider, scenario: Parameters<typeof chatFixture>[1], actions = makeActions(), capabilities?: Parameters<typeof chatFixture>[3]) {
  return renderState(fold(chatFixture(p, scenario, undefined, capabilities)), actions);
}

beforeEach(() => {
  useChatDraftStore.setState({ drafts: {}, attachments: {}, pendingSends: {}, failedSends: {}, uncertainDrafts: {} });
});

/** Append events after a fixture, continuing its seq. */
function extend(events: ChatEvent[], ...more: Array<Pick<ChatEvent, 'type' | 'data'>>): ChatEvent[] {
  const last = events[events.length - 1];
  return [...events, ...more.map((m, i) => ({ ...last, seq: last.seq + 1 + i, type: m.type, data: m.data }) as ChatEvent)];
}

describe('sending from the composer', () => {
  it('asks the stream to return to the bottom, before the send reports back', async () => {
    const actions = makeActions();
    actions.send.mockImplementation(() => new Promise(() => { /* still sending */ }));
    await act(async () => { useChatDraftStore.setState({ drafts: { [FIXTURE_AGENT_ID]: 'One more thing' }, attachments: {} }); });
    await renderState(fold(chatFixture('claude', 'conversation')), actions);

    // jsdom has no layout: a view at its bottom, then a real scroll up that pauses it.
    const stream = screen.getByTestId('chat-stream');
    let top = 1600;
    Object.defineProperty(stream, 'clientHeight', { configurable: true, get: () => 400 });
    Object.defineProperty(stream, 'scrollHeight', { configurable: true, get: () => 2000 });
    Object.defineProperty(stream, 'scrollTop', { configurable: true, get: () => top, set: (v: number) => { top = Math.min(v, 1600); } });
    await act(async () => { fireEvent.scroll(stream); });
    await act(async () => { fireEvent.wheel(stream, { deltaY: -100 }); });
    top = 500;
    await act(async () => { fireEvent.scroll(stream); });
    expect(screen.getByTestId('chat-window-latest')).toBeInTheDocument();

    await act(async () => { fireEvent.click(screen.getByTestId('chat-send')); });
    expect(actions.send).toHaveBeenCalledWith('One more thing', 'auto');
    expect(top).toBe(1600);
    expect(screen.queryByTestId('chat-window-latest')).not.toBeInTheDocument();
  });
});

describe('send acknowledgement and recovery', () => {
  it('keeps the next draft editable, blocks duplicates, and unlocks after acknowledgement', async () => {
    const actions = makeActions();
    let acknowledge!: (value: { delivery: 'prompt' }) => void;
    actions.send.mockImplementationOnce(() => new Promise((resolve) => { acknowledge = resolve; }));
    (await renderFixture('claude', 'conversation', actions));
    typePrompt(screen.getByLabelText('Message'), 'first');
    await act(async () => { fireEvent.click(screen.getByTestId('chat-send')); });
    expect(screen.getByTestId('chat-send-pending')).toHaveTextContent('Sending');
    typePrompt(screen.getByLabelText('Message'), 'next draft');
    await act(async () => { fireEvent.keyDown(screen.getByLabelText('Message'), { key: 'Enter' }); });
    await act(async () => { fireEvent.click(screen.getByTestId('chat-send')); });
    expect(actions.send).toHaveBeenCalledTimes(1);
    expect(promptSource(screen.getByLabelText('Message'))).toBe('next draft');
    await act(async () => acknowledge({ delivery: 'prompt' }));
    expect(screen.queryByTestId('chat-send-pending')).not.toBeInTheDocument();
    expect(screen.getByTestId('chat-send')).not.toBeDisabled();
    expect(promptSource(screen.getByLabelText('Message'))).toBe('next draft');
  });

  it('keeps delivery uncertainty visible when the agent received a message but acknowledgement was lost', async () => {
    const delivered: string[] = [];
    const actions = makeActions();
    actions.send.mockImplementationOnce(async (text: string) => {
      delivered.push(text); // The remote accepted the prompt before the response was lost.
      throw new Error('Transport acknowledgement timed out');
    });
    (await renderFixture('claude', 'conversation', actions));
    typePrompt(screen.getByLabelText('Message'), 'may already be delivered');
    await act(async () => { fireEvent.click(screen.getByTestId('chat-send')); });
    await waitFor(() => expect(screen.getByTestId('chat-draft-unconfirmed')).toHaveTextContent('may already have reached the agent'));
    expect(promptSource(screen.getByLabelText('Message'))).toBe('may already be delivered');
    expect(delivered).toEqual(['may already be delivered']);
    expect(actions.send).toHaveBeenCalledTimes(1);
    expect(screen.queryByText('Message not sent.')).not.toBeInTheDocument();
  });

  it.each(['null', 'reject', 'throw'])('retains failed text and files alongside a newer draft (%s)', async (failure) => {
    const actions = makeActions();
    let fail!: () => void;
    if (failure === 'throw') actions.send.mockImplementationOnce(() => { throw new Error('failed'); });
    else actions.send.mockImplementationOnce(() => new Promise((resolve, reject) => {
      fail = () => failure === 'null' ? resolve(null) : reject(new Error('failed'));
    }));
    const file = { id: 'staged-file', name: 'notes.txt', kind: 'file' as const };
    await act(async () => { useChatDraftStore.setState({ drafts: { [agent.id]: 'failed text' }, attachments: { [agent.id]: [file] } }); });
    (await renderFixture('claude', 'conversation', actions));
    await act(async () => {
      fireEvent.click(screen.getByTestId('chat-send'));
      typePrompt(screen.getByLabelText('Message'), 'new draft');
    });
    await act(async () => { fail?.(); });
    expect(promptSource(screen.getByLabelText('Message'))).toBe('new draft');
    expect(screen.getByTestId('chat-send-recovery')).toHaveTextContent('1 saved message');
    expect(screen.getByTestId('chat-send-recovery')).toHaveTextContent('Delivery unconfirmed');
    expect(screen.getByText('Restore saved message')).toBeDisabled();
    act(() => useChatDraftStore.getState().setDraft(agent.id, ''));
    await act(async () => { fireEvent.click(screen.getByText('Restore saved message')); });
    expect(promptSource(screen.getByLabelText('Message'))).toBe('failed text');
    expect(screen.getByTestId('chat-draft-unconfirmed')).toHaveTextContent('may already have reached the agent');
    expect(screen.getByTestId('chat-attachment')).toHaveTextContent('notes.txt');
    expect(actions.send).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId('chat-send-recovery')).not.toBeInTheDocument();
  });

  it('shares pending state across views and retains recovery after unmount', async () => {
    const actions = makeActions();
    let fail!: (value: null) => void;
    actions.send.mockImplementationOnce(() => new Promise((resolve) => { fail = resolve; }));
    const state = fold(chatFixture('claude', 'conversation'));
    const { unmount } = await renderState(state, actions);
    typePrompt(screen.getByLabelText('Message'), 'first');
    await act(async () => { fireEvent.click(screen.getByTestId('chat-send')); });
    unmount();
    await renderState(state, actions);
    expect(screen.getByTestId('chat-send-pending')).toBeInTheDocument();
    typePrompt(screen.getByLabelText('Message'), 'new draft');
    await act(async () => { fireEvent.keyDown(screen.getByLabelText('Message'), { key: 'Enter' }); });
    expect(actions.send).toHaveBeenCalledTimes(1);
    await act(async () => fail(null));
    expect(screen.getByTestId('chat-send-recovery')).toBeInTheDocument();
    expect(promptSource(screen.getByLabelText('Message'))).toBe('new draft');
  });

  it('finishes a failed send against its original agent after switching agents', async () => {
    const actions = makeActions();
    let fail!: (value: null) => void;
    actions.send.mockImplementationOnce(() => new Promise((resolve) => { fail = resolve; }));
    const state = fold(chatFixture('claude', 'conversation'));
    const { rerender } = await renderState(state, actions);
    typePrompt(screen.getByLabelText('Message'), 'original');
    await act(async () => { fireEvent.click(screen.getByTestId('chat-send')); });
    await act(async () => { rerender(<ChatViewBody agent={{ ...agent, id: 'other-agent' }} state={state} actions={actions} />); });
    typePrompt(screen.getByLabelText('Message'), 'other draft');
    await act(async () => fail(null));
    expect(promptSource(screen.getByLabelText('Message'))).toBe('other draft');
    expect(useChatDraftStore.getState().drafts[agent.id]).toBe('original');
    expect(screen.queryByTestId('chat-send-pending')).not.toBeInTheDocument();
  });

  it.each([true, false])('unlocks a new session and isolates late old-session completion (success=%s)', async (ok) => {
    const actions = makeActions();
    let settle!: (value: { delivery: 'prompt' } | null) => void;
    actions.send.mockImplementationOnce(() => new Promise((resolve) => { settle = resolve; }));
    const state = fold(chatFixture('claude', 'conversation'));
    const { rerender } = await renderState(state, actions);
    typePrompt(screen.getByLabelText('Message'), 'old pending text');
    await act(async () => { fireEvent.click(screen.getByTestId('chat-send')); });
    expect(screen.getByText('old pending text')).toBeInTheDocument();
    await act(async () => { rerender(<ChatViewBody agent={agent} state={{ ...state, sessionId: 'new-session' }} actions={actions} />); });
    expect(screen.queryByTestId('chat-send-pending')).not.toBeInTheDocument();
    expect(screen.getByTestId('chat-send-recovery')).toHaveTextContent('Delivery unconfirmed');
    expect(screen.getByText('old pending text')).toHaveClass('select-text');
    typePrompt(screen.getByLabelText('Message'), 'new session draft');
    expect(screen.getByTestId('chat-send')).not.toBeDisabled();
    await act(async () => settle(ok ? { delivery: 'prompt' } : null));
    expect(promptSource(screen.getByLabelText('Message'))).toBe('new session draft');
    await act(async () => { fireEvent.click(screen.getByTestId('chat-send')); });
    expect(actions.send).toHaveBeenLastCalledWith('new session draft', 'auto');
  });

  it.each([false, true])('does not send an old Stop & send into a new session (new send=%s)', async (sendInNewSession) => {
    const actions = makeActions();
    let interrupted!: (value: boolean) => void;
    let acknowledged!: (value: { delivery: 'prompt' }) => void;
    actions.interrupt.mockImplementationOnce(() => new Promise((resolve) => { interrupted = resolve; }));
    actions.send.mockImplementationOnce(() => new Promise((resolve) => { acknowledged = resolve; }));
    const oldState = fold(chatFixture('copilot', 'steer', undefined, FEWER_CAPABILITIES));
    const file = { id: 'old-file', name: 'old-notes.txt', kind: 'file' as const };
    await act(async () => { useChatDraftStore.setState({ drafts: { [agent.id]: 'old stopped-turn prompt' }, attachments: { [agent.id]: [file] } }); });
    const { rerender } = await renderState(oldState, actions);
    await act(async () => { fireEvent.click(screen.getByTestId('chat-send-primary')); });
    expect(actions.interrupt).toHaveBeenCalledTimes(1);
    expect(actions.send).not.toHaveBeenCalled();

    await act(async () => { rerender(<ChatViewBody agent={agent} state={{ ...oldState, sessionId: 'replacement-session', state: 'idle' }} actions={actions} />); });
    typePrompt(screen.getByLabelText('Message'), 'new session prompt');
    if (sendInNewSession) await act(async () => { fireEvent.click(screen.getByTestId('chat-send')); });
    typePrompt(screen.getByLabelText('Message'), 'new draft');
    const newPending = useChatDraftStore.getState().pendingSends[agent.id];
    await act(async () => interrupted(true));

    expect(actions.send).toHaveBeenCalledTimes(sendInNewSession ? 1 : 0);
    if (sendInNewSession) expect(actions.send).toHaveBeenCalledWith('new session prompt', 'auto');
    expect(useChatDraftStore.getState().pendingSends[agent.id]).toBe(newPending);
    expect(promptSource(screen.getByLabelText('Message'))).toBe('new draft');
    expect(useChatDraftStore.getState().failedSends[agent.id]).toEqual([
      expect.objectContaining({ text: 'old stopped-turn prompt', attachments: [file], uncertain: false }),
    ]);
    expect(screen.getByTestId('chat-send-recovery')).toHaveTextContent('Message not sent');
    if (sendInNewSession) await act(async () => acknowledged({ delivery: 'prompt' }));
    act(() => useChatDraftStore.getState().setDraft(agent.id, ''));
    await act(async () => { fireEvent.click(screen.getByText('Restore saved message')); });
    expect(promptSource(screen.getByLabelText('Message'))).toBe('old stopped-turn prompt');
    expect(screen.getByTestId('chat-attachment')).toHaveTextContent('old-notes.txt');
  });

  it.each([false, true])('checks authoritative session after unmount (session changed=%s)', async (changed) => {
    const state = fold(chatFixture('copilot', 'steer', undefined, FEWER_CAPABILITIES));
    await act(async () => { useChatStore.setState({ agents: { [agent.id]: state } }); });
    const { result } = renderHook(() => useChatActions(agent.id));
    const actions = makeActions();
    actions.isSessionCurrent = result.current.isSessionCurrent;
    let interrupted!: (value: boolean) => void;
    actions.interrupt.mockImplementationOnce(() => new Promise((resolve) => { interrupted = resolve; }));
    const { unmount } = await renderState(state, actions);
    typePrompt(screen.getByLabelText('Message'), 'prompt before unmount');
    await act(async () => { fireEvent.click(screen.getByTestId('chat-send-primary')); });
    unmount();
    if (changed) await act(async () => { useChatStore.setState({ agents: { [agent.id]: { ...state, sessionId: 'replacement-session' } } }); });
    await act(async () => interrupted(true));
    expect(actions.send).toHaveBeenCalledTimes(changed ? 0 : 1);
    if (changed) {
      expect(useChatDraftStore.getState().drafts[agent.id]).toBe('prompt before unmount');
      expect(useChatDraftStore.getState().uncertainDrafts[agent.id]).toBe(false);
    } else expect(actions.send).toHaveBeenCalledWith('prompt before unmount', 'auto');
  });

  it('checks the live session after interruption even before the view rerenders', async () => {
    const actions = makeActions();
    let interrupted!: (value: boolean) => void;
    actions.interrupt.mockImplementationOnce(() => new Promise((resolve) => { interrupted = resolve; }));
    actions.isSessionCurrent = vi.fn(() => false);
    const state = fold(chatFixture('copilot', 'steer', undefined, FEWER_CAPABILITIES));
    await renderState(state, actions);
    typePrompt(screen.getByLabelText('Message'), 'old prompt');
    await act(async () => { fireEvent.click(screen.getByTestId('chat-send-primary')); });
    await act(async () => interrupted(true));
    expect(actions.isSessionCurrent).toHaveBeenCalledWith(state.sessionId);
    expect(actions.send).not.toHaveBeenCalled();
    expect(promptSource(screen.getByLabelText('Message'))).toBe('old prompt');
    expect(screen.queryByTestId('chat-draft-unconfirmed')).not.toBeInTheDocument();
  });

  it('holds the send lock while Stop & send awaits interruption', async () => {
    const actions = makeActions();
    let stop!: (value: boolean) => void;
    actions.interrupt.mockImplementationOnce(() => new Promise((resolve) => { stop = resolve; }));
    (await renderFixture('copilot', 'steer', actions, FEWER_CAPABILITIES));
    typePrompt(screen.getByLabelText('Message'), 'first');
    await act(async () => { fireEvent.click(screen.getByTestId('chat-send-primary')); });
    typePrompt(screen.getByLabelText('Message'), 'new draft');
    await act(async () => { fireEvent.keyDown(screen.getByLabelText('Message'), { key: 'Enter' }); });
    expect(actions.interrupt).toHaveBeenCalledTimes(1);
    expect(actions.send).not.toHaveBeenCalled();
    await act(async () => stop(false));
    expect(actions.send).not.toHaveBeenCalled();
    expect(promptSource(screen.getByLabelText('Message'))).toBe('new draft');
    expect(screen.getByTestId('chat-send-recovery')).toBeInTheDocument();
  });

  it('shows slow acknowledgement feedback at the threshold without retrying or unlocking', async () => {
    vi.useFakeTimers();
    try {
      const actions = makeActions();
      actions.send.mockImplementationOnce(() => new Promise(() => {}));
      const state = fold(chatFixture('claude', 'conversation'));
      const { unmount } = await renderState(state, actions);
      typePrompt(screen.getByLabelText('Message'), 'first');
      await act(async () => { fireEvent.click(screen.getByTestId('chat-send')); });
      act(() => vi.advanceTimersByTime(9999));
      expect(screen.getByTestId('chat-send-pending')).toHaveTextContent('Sending');
      unmount();
      act(() => vi.advanceTimersByTime(1));
      await renderState(state, actions);
      expect(screen.getByTestId('chat-send-pending')).toHaveTextContent('may have reached the agent');
      typePrompt(screen.getByLabelText('Message'), 'next');
      await act(async () => { fireEvent.keyDown(screen.getByLabelText('Message'), { key: 'Enter' }); });
      expect(actions.send).toHaveBeenCalledTimes(1);
      expect(screen.getByTestId('chat-send')).toBeDisabled();
    } finally { vi.useRealTimers(); }
  });
});

describe('Dispatcher Clubhouse approvals (#3282)', () => {
  const dispatcher = { ...agent, id: 'dispatcher-chat', projectId: DISPATCHER_PROJECT_ID, name: 'Dispatcher' };
  const request = (over: Partial<GrantRequest> = {}): GrantRequest => ({
    requestId: 'approval-1', kind: 'call', agentId: 'dispatcher-controller', agentName: 'Dispatcher',
    projectPath: 'dispatcher-controller-dir', actions: ['project.add'], where: 'a project',
    toolName: 'add_project', argumentsText: '{"path":"project-dir"}', details: '{"path":"project-dir"}',
    createdAt: new Date(0).toISOString(), expiresAt: new Date(86400000).toISOString(), ...over,
  });
  const view = (shown = dispatcher) => (
    <>
      <ChatViewBody agent={shown} state={fold(chatFixture('claude', 'conversation'))} actions={makeActions()} providerName="Provider" onSwitchToTerminal={vi.fn()} />
      <GrantRequestDialog />
    </>
  );
  beforeEach(() => {
    useGrantRequestStore.setState({ requests: {}, reviewing: null });
    useDispatcherStore.getState().setState({
      enabled: true, flagOn: true, agentId: 'dispatcher-controller', path: 'dispatcher-controller-dir',
      chatAgentId: dispatcher.id, chatPath: 'dispatcher-chat-dir', config: null,
    });
  });
  afterEach(() => {
    cleanup();
    useGrantRequestStore.setState({ requests: {}, reviewing: null });
    useDispatcherStore.getState().setState(null);
  });

  it('announces the controller request above the composer without taking focus, and reviews the exact call', async () => {
    await renderSettled(view());
    const composer = screen.getByTestId('chat-composer');
    const input = within(composer).getByRole('textbox');
    input.focus();
    act(() => useGrantRequestStore.getState().add(request()));
    const bar = screen.getByTestId('dispatcher-pending-approvals');
    expect(bar).toHaveTextContent('Clubhouse approval: Add or open projects');
    expect(bar.parentElement).toHaveAttribute('aria-live', 'polite');
    expect(bar.compareDocumentPosition(composer) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(input).toHaveFocus();
    expect(screen.queryByTestId('grant-request-dialog')).not.toBeInTheDocument();
    await act(async () => { fireEvent.click(within(bar).getByRole('button', { name: 'Review' })); });
    expect(screen.getByTestId('grant-request-dialog')).toHaveTextContent('{"path":"project-dir"}');
    expect(useGrantRequestStore.getState().reviewing).toBe('dispatcher-controller');
  });

  it('keeps requests queued while another agent or app view is shown', async () => {
    const { rerender } = await renderSettled(view(agent));
    act(() => useGrantRequestStore.getState().add(request()));
    expect(screen.queryByTestId('dispatcher-pending-approvals')).not.toBeInTheDocument();
    expect(useGrantRequestStore.getState().reviewing).toBeNull();
    await act(async () => { rerender(<GrantRequestDialog />); });
    act(() => useGrantRequestStore.getState().add(request({ requestId: 'approval-2' })));
    expect(screen.queryByTestId('grant-request-dialog')).not.toBeInTheDocument();
    await act(async () => { rerender(view()); });
    expect(screen.getByTestId('dispatcher-pending-approvals')).toHaveTextContent('2 requests');
  });

  it('counts both identities and stays in sync when requests close here or elsewhere', async () => {
    useGrantRequestStore.getState().add(request());
    useGrantRequestStore.getState().add(request({ requestId: 'approval-2', agentId: dispatcher.id, createdAt: new Date(1).toISOString() }));
    useGrantRequestStore.getState().add(request({ requestId: 'unrelated', agentId: agent.id }));
    await renderSettled(view());
    const bar = screen.getByTestId('dispatcher-pending-approvals');
    expect(bar).toHaveTextContent('2 requests');
    await act(async () => { fireEvent.click(within(bar).getByRole('button', { name: 'Review' })); });
    await act(async () => { fireEvent.click(screen.getByTestId('grant-request-decline')); });
    await waitFor(() => expect(useGrantRequestStore.getState().requests['approval-1']).toBeUndefined());
    expect(bar).not.toHaveTextContent('2 requests');
    expect(screen.queryByTestId('grant-request-dialog')).not.toBeInTheDocument();
    await act(async () => { fireEvent.click(within(bar).getByRole('button', { name: 'Review' })); });
    expect(useGrantRequestStore.getState().reviewing).toBe(dispatcher.id);
    act(() => useGrantRequestStore.getState().remove(['approval-2']));
    expect(screen.queryByTestId('dispatcher-pending-approvals')).not.toBeInTheDocument();
    expect(screen.queryByTestId('grant-request-dialog')).not.toBeInTheDocument();
    expect(useGrantRequestStore.getState().requests.unrelated).toBeDefined();
  });
});

describe('ChatView conversation', () => {
  it.each(['claude', 'codex', 'copilot'] as const)('renders one stream for %s', async (p) => {
    (await renderFixture(p, 'conversation'));
    expect(screen.getByTestId('chat-user-message')).toHaveTextContent('The agent list rows are too tall');
    expect(screen.getByTestId('chat-thought')).toHaveTextContent('Thought for 6s');
    expect(screen.getByTestId('chat-explore-group')).toHaveTextContent('Explored 3 files, 2 searches');
    // The edits and the command fold into one row, and aren't built until it opens (#2664).
    const group = screen.getByTestId('chat-group-toggle');
    expect(group).toHaveTextContent('Made 3 tool calls');
    expect(screen.queryByTestId('chat-diff-card')).not.toBeInTheDocument();
    await act(async () => { fireEvent.click(group); });
    const diffs = screen.getAllByTestId('chat-diff-card');
    expect(diffs).toHaveLength(2);
    expect(diffs[0]).toHaveTextContent('src/renderer/features/agents/AgentListItem.tsx');
    expect(diffs[0]).toHaveTextContent('+3');
    expect(diffs[0]).toHaveTextContent('−2');
    expect(diffs[1]).toHaveTextContent('Created');
    const cmd = screen.getByTestId('chat-command-card');
    expect(cmd).toHaveTextContent('$ npm run typecheck');
    expect(cmd).toHaveTextContent('exit 0');
    // Collapsed by default (#2110): output shows once the row is opened.
    expect(cmd).not.toHaveTextContent('0 errors');
    await act(async () => { fireEvent.click(within(cmd).getByRole('button', { expanded: false })); });
    expect(cmd).toHaveTextContent('0 errors');
    expect(screen.getAllByTestId('chat-agent-message')).toHaveLength(2);
    expect(screen.getByTestId('chat-turn-footer')).toHaveTextContent('Turn 1');
    expect(screen.getByTestId('chat-turn-footer')).toHaveTextContent('1m 12s');
    expect(screen.getByTestId('pane-status')).toHaveTextContent('Idle');
    expect(screen.getByTestId('pane-usage')).toHaveTextContent(/\d+%/);
  });

  it('expands the explore group to show each call', async () => {
    (await renderFixture('claude', 'conversation'));
    expect(screen.queryAllByTestId('chat-tool-row')).toHaveLength(0);
    await act(async () => { fireEvent.click(within(screen.getByTestId('chat-explore-group')).getByRole('button')); });
    expect(screen.getAllByTestId('chat-tool-row')).toHaveLength(5);
  });

  it('shows cost only when the driver reports dollars', async () => {
    (await renderFixture('claude', 'conversation'));
    expect(screen.getByTestId('chat-turn-footer')).toHaveTextContent('≈ $0.31 at API rates');
  });

  it('shows cached input tokens for token-reporting drivers', async () => {
    (await renderFixture('codex', 'conversation'));
    const footer = screen.getByTestId('chat-turn-footer');
    expect(footer).toHaveTextContent('24.6k in (19.1k cached)');
    expect(footer).not.toHaveTextContent('$');
  });

  it('shows tokens without cost for the Copilot driver', async () => {
    (await renderFixture('copilot', 'conversation'));
    const footer = screen.getByTestId('chat-turn-footer');
    expect(footer).toHaveTextContent('26.1k in · 900 out');
    expect(footer).not.toHaveTextContent('$');
  });

  it('hides tokens and cost when the driver reports only context fill', async () => {
    const state = fold(chatFixture('copilot', 'conversation'));
    await renderState({ ...state, capabilities: { ...state.capabilities!, usage: 'context' } });
    const footer = screen.getByTestId('chat-turn-footer');
    expect(footer).not.toHaveTextContent(' in');
    expect(footer).not.toHaveTextContent('$');
  });

  it.each([['claude', 2], ['codex', 2], ['copilot', 0]] as const)('shows plan-limit meters by capability (%s)', async (p, n) => {
    (await renderFixture(p, 'conversation'));
    const label = screen.getByTestId('pane-usage').getAttribute('aria-label') ?? '';
    expect(label.split(', ').filter((l) => / limit:/.test(l))).toHaveLength(n);
  });

  it('streams text and thinking before the final events arrive', async () => {
    const events = chatFixture('claude', 'conversation');
    const firstChunk = events.findIndex((e) => e.type === 'agent_message_chunk');
    const thoughtChunk = events.findIndex((e) => e.type === 'agent_thought_chunk');
    const thinking = fold(events.slice(0, thoughtChunk + 1));
    const { unmount } = await renderState(thinking);
    expect(screen.getByTestId('chat-thought')).toHaveTextContent('Thinking…');
    expect(screen.getByTestId('pane-status')).toHaveTextContent('Working');
    unmount();

    await renderState(fold(events.slice(0, firstChunk + 2)));
    expect(screen.getByLabelText('Streaming')).toBeInTheDocument();
  });

  it('marks the command card running while output streams', async () => {
    const events = chatFixture('codex', 'conversation');
    const firstOutput = events.findIndex((e) => e.type === 'tool_call_update' && e.data.toolCallId === 'cmd-1');
    await renderState(fold(events.slice(0, firstOutput + 1)));
    expect(screen.getByTestId('chat-group-toggle')).toHaveTextContent('Making');
    await act(async () => { fireEvent.click(screen.getByTestId('chat-group-toggle')); });
    const card = screen.getByTestId('chat-command-card');
    expect(card).toHaveAttribute('data-status', 'in_progress');
    expect(card).toHaveTextContent('running');
    // A running command stays one row; its live output is one click away.
    expect(card).toHaveAttribute('data-open', 'false');
    await act(async () => { fireEvent.click(within(card).getByRole('button', { expanded: false })); });
    expect(card).toHaveTextContent('tsc --noEmit');
  });
});

describe('ChatView approvals', () => {
  it.each(['claude', 'codex', 'copilot'] as const)('pins the provider options above the composer (%s)', async (p) => {
    const { actions } = (await renderFixture(p, 'approval'));
    const card = screen.getByTestId('chat-permission');
    expect(screen.getByTestId('chat-composer')).toBeInTheDocument();
    expect(card).toHaveTextContent(PROFILES[p].installTitle);
    const buttons = within(card).getAllByRole('button');
    expect(buttons).toHaveLength(PROFILES[p].installOptions.length);
    // Each of the provider's options is there, numbered by its place in its list; Allow once and the rejection come last.
    PROFILES[p].installOptions.forEach((o, i) => expect(buttons.find((b) => b.textContent!.startsWith(String(i + 1)))!.textContent).toContain(o.label));
    const kinds = buttons.map((b) => b.getAttribute('data-option-kind'));
    expect(kinds.slice(-2)).toEqual(['allow_once', 'reject_once']);
    expect(screen.getByTestId('pane-status')).toHaveTextContent('Needs you');
    expect(screen.getByTestId('chat-command-card')).toHaveTextContent('waiting for approval');

    await act(async () => { fireEvent.click(buttons.find((b) => b.textContent!.startsWith('2'))!); });
    expect(actions.respondPermission).toHaveBeenCalledWith('perm-1', PROFILES[p].installOptions[1].optionId);
  });

  it('keeps an approval pinned as later events stream, and keeps its resolved history', async () => {
    const base = chatFixture('codex', 'approval');
    const events = extend(base, ...Array.from({ length: 80 }, (_, i) => ({
      type: 'agent_message' as const, data: { messageId: `later-${i}`, text: `Later message ${i}` },
    })));
    const { rerender, actions } = await renderState(fold(events));
    const pinned = screen.getByTestId('chat-pinned-approval');
    expect(pinned).toHaveTextContent('1 pending');
    expect(screen.getByTestId('chat-stream')).not.toContainElement(pinned);
    expect(pinned.compareDocumentPosition(screen.getByTestId('chat-composer')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(screen.getByTestId('chat-inline-approval')).toHaveTextContent('Waiting for approval');
    await act(async () => { fireEvent.click(within(pinned).getByText('Show in session')); });
    await act(async () => { rerender(<ChatViewBody agent={agent} state={fold(extend(events, { type: 'permission_resolved', data: { requestId: 'perm-1', decision: 'deny', by: 'user' } }))} actions={actions} />); });
    expect(screen.queryByTestId('chat-pinned-approval')).not.toBeInTheDocument();
    expect(screen.getByTestId('chat-inline-approval')).toHaveTextContent('deny');
    expect(actions.respondPermission).not.toHaveBeenCalled();
  });

  it('steps through mixed pending requests, oldest first, and falls back after resolution', async () => {
    const base = chatFixture('codex', 'approval');
    const events = extend(base, { type: 'question', data: { requestId: 'q-next', questions: [{ id: 'q', prompt: 'Choose next', options: [{ id: 'yes', label: 'Yes' }], allowFreeText: false }] } });
    const { rerender, actions } = await renderState(fold(events));
    const pinned = screen.getByTestId('chat-pinned-approval');
    expect(pinned).toHaveTextContent('2 pending');
    expect(within(pinned).getByTestId('chat-permission')).toBeInTheDocument();
    await act(async () => { fireEvent.click(within(pinned).getByText('Next request')); });
    expect(within(pinned).getByTestId('chat-question')).toHaveTextContent('Choose next');
    await act(async () => { fireEvent.click(within(pinned).getByText('Previous request')); });
    expect(within(pinned).getByTestId('chat-permission')).toBeInTheDocument();
    await act(async () => { rerender(<ChatViewBody agent={agent} state={fold(extend(events, { type: 'permission_resolved', data: { requestId: 'perm-1', decision: 'allow', by: 'user' } }))} actions={actions} />); });
    expect(pinned).toHaveTextContent('1 pending');
    expect(within(pinned).getByTestId('chat-question')).toHaveTextContent('Choose next');
  });

  it.each(['pinned', 'inline'] as const)('answers from the %s card once and disables both locations', async (location) => {
    const events = chatFixture('codex', 'approval');
    const { actions, rerender } = await renderState(fold(events));
    await act(async () => { fireEvent.click(within(screen.getByTestId('chat-inline-approval')).getByText('Answer here')); });
    const pinned = within(screen.getByTestId('chat-pinned-approval')).getByTestId('chat-permission');
    const inline = within(screen.getByTestId('chat-inline-approval')).getByTestId('chat-permission');
    await act(async () => { fireEvent.click(allowIn(location === 'pinned' ? pinned : inline)); });
    await act(async () => { await Promise.resolve(); });
    expect(allowIn(pinned)).toBeDisabled();
    expect(allowIn(inline)).toBeDisabled();
    await act(async () => { fireEvent.click(allowIn(location === 'pinned' ? inline : pinned)); });
    expect(actions.respondPermission).toHaveBeenCalledExactlyOnceWith('perm-1', 'accept');
    await act(async () => { rerender(<ChatViewBody agent={agent} state={fold(extend(events, { type: 'permission_resolved', data: { requestId: 'perm-1', decision: 'allow', by: 'user' } }))} actions={actions} />); });
    expect(screen.queryByTestId('chat-pinned-approval')).not.toBeInTheDocument();
    expect(screen.getByTestId('chat-inline-approval')).toHaveTextContent('allow');
    expect(within(screen.getByTestId('chat-inline-approval')).queryByText('Answer here')).not.toBeInTheDocument();
  });

  it('keeps composer focus when a permission arrives and a question becomes current after remote resolution', async () => {
    const actions = makeActions();
    const base = chatFixture('codex', 'approval');
    const before = base.filter((e) => e.type !== 'permission_request');
    const { rerender } = await renderState(fold(before), actions);
    const input = screen.getByLabelText('Message');
    typePrompt(input, 'Still writing');
    input.focus();
    expect(input).toHaveFocus();
    await act(async () => { rerender(<ChatViewBody agent={agent} state={fold(base)} actions={actions} />); });
    expect(screen.getByTestId('chat-permission')).toBeInTheDocument();
    expect(input).toHaveFocus();
    const withQuestion = extend(base, { type: 'question', data: { requestId: 'q-focus', questions: [{ id: 'q', prompt: 'Pick one', options: [{ id: 'a', label: 'A' }], allowFreeText: false }] } });
    await act(async () => { rerender(<ChatViewBody agent={agent} state={fold(withQuestion)} actions={actions} />); });
    expect(input).toHaveFocus();
    await act(async () => { rerender(<ChatViewBody agent={agent} state={fold(extend(withQuestion, { type: 'permission_resolved', data: { requestId: 'perm-1', decision: 'allow', by: 'user' } }))} actions={actions} />); });
    expect(screen.getByTestId('chat-question')).toHaveTextContent('Pick one');
    expect(input).toHaveFocus();
    await act(async () => { fireEvent.keyDown(input, { key: '1' }); });
    expect(actions.respondPermission).not.toHaveBeenCalled();
    expect(actions.answerQuestion).not.toHaveBeenCalled();
    expect(promptSource(input)).toBe('Still writing');
  });

  it('keeps one answer form, navigates from its history, and retries the same request after failure', async () => {
    const actions = makeActions();
    let finishAnswer!: (ok: boolean) => void;
    actions.answerQuestion.mockImplementationOnce(() => new Promise(resolve => { finishAnswer = resolve; }));
    const events = extend(chatFixture('codex', 'conversation'), { type: 'question', data: { requestId: 'q-retry', questions: [{ id: 'q', prompt: 'Pick one', options: [{ id: 'a', label: 'A' }], allowFreeText: false }] } });
    const { rerender } = await renderState(fold(events), actions);
    const inline = screen.getByTestId('chat-inline-approval');
    expect(within(inline).queryByText('Answer here')).not.toBeInTheDocument();
    await act(async () => { fireEvent.click(within(inline).getByText('Go to question')); });
    const card = screen.getByTestId('chat-question');
    expect(card).toHaveFocus();
    expect(screen.getAllByTestId('chat-question')).toHaveLength(1);
    expect(inline).not.toContainElement(card);
    expect(within(inline).getByText('Go to question')).toHaveAttribute('aria-controls', screen.getByTestId('chat-pinned-approval').id);
    expect(actions.answerQuestion).not.toHaveBeenCalled();
    const option = within(card).getByRole('button', { name: /^1\s*A$/ });
    await act(async () => { fireEvent.click(option); });
    expect(option).toBeDisabled();
    await act(async () => { finishAnswer(false); });
    await waitFor(() => expect(option).not.toBeDisabled());
    await act(async () => { fireEvent.click(within(inline).getByText('Go to question')); });
    expect(screen.getByTestId('chat-question')).toBe(card);
    await act(async () => { fireEvent.click(option); });
    await act(async () => {});
    await act(async () => { fireEvent.click(option, { detail: 2 }); });
    await act(async () => { fireEvent.keyDown(card, { key: '1', repeat: true }); });
    expect(actions.answerQuestion).toHaveBeenCalledTimes(2);
    expect(actions.answerQuestion).toHaveBeenLastCalledWith('q-retry', { q: 'a' });
    await act(async () => { rerender(<ChatViewBody agent={agent} state={fold(extend(events, { type: 'question_resolved', data: { requestId: 'q-retry', answers: { q: 'a' } } }))} actions={actions} />); });
    expect(screen.queryByTestId('chat-question')).not.toBeInTheDocument();
    expect(inline).toHaveTextContent('Answered');
    expect(within(inline).queryByText('Go to question')).not.toBeInTheDocument();
  });

  it('retains multi-select, free text, stepper and description drafts when navigating distinct requests with identical prompts', async () => {
    const question = (requestId: string) => ({ type: 'question' as const, data: { requestId, questions: [
      { id: 'many', prompt: 'Same prompt', multiSelect: true, options: [{ id: 'a', label: 'A', description: 'Long provider description. '.repeat(12) }, { id: 'b', label: 'B' }], allowFreeText: false },
      { id: 'free', prompt: 'Explain', options: [], allowFreeText: true },
    ] } });
    const events = extend(chatFixture('codex', 'conversation'), question('first'), question('second'));
    const { actions } = await renderState(fold(events));
    let card = screen.getByTestId('chat-question');
    await act(async () => { fireEvent.click(within(card).getByRole('button', { name: /^1\s*A/ })); });
    await act(async () => { fireEvent.click(within(card).getByText('Show more')); });
    await act(async () => { fireEvent.click(within(card).getByText('Next')); });
    await act(async () => { fireEvent.change(within(card).getByLabelText('Answer: Explain'), { target: { value: 'Keep this unsent answer' } }); });
    await act(async () => { fireEvent.click(screen.getByText('Next request')); });
    card = screen.getByTestId('chat-question');
    expect(screen.getByTestId('chat-pinned-approval')).toHaveTextContent('showing 2 of 2');
    expect(within(card).getByTestId('chat-question-step')).toHaveTextContent('1 of 2');
    expect(within(card).getByRole('button', { name: /^1\s*A/ })).toHaveAttribute('aria-pressed', 'false');
    // The first transcript entry selects its own request, not the equal prompt.
    const firstHistory = screen.getAllByTestId('chat-inline-approval')[0];
    await act(async () => { fireEvent.click(within(firstHistory).getByText('Go to question')); });
    card = screen.getByTestId('chat-question');
    expect(card).toHaveFocus();
    expect(within(card).getByTestId('chat-question-step')).toHaveTextContent('2 of 2');
    expect(within(card).getByLabelText('Answer: Explain')).toHaveValue('Keep this unsent answer');
    await act(async () => { fireEvent.click(within(card).getByText('Previous')); });
    expect(within(card).getByRole('button', { name: /^1\s*A/ })).toHaveAttribute('aria-pressed', 'true');
    expect(within(card).getByText('Show less')).toBeInTheDocument();
    expect(screen.getAllByTestId('chat-question')).toHaveLength(1);
    expect(actions.answerQuestion).not.toHaveBeenCalled();
  });

  it('consumes explicit question navigation so remote resolution does not steal composer focus later', async () => {
    const events = extend(chatFixture('codex', 'approval'), { type: 'question', data: { requestId: 'question-focus', questions: [{ id: 'q', prompt: 'Choose', allowFreeText: true }] } });
    const { rerender, actions } = await renderState(fold(events));
    await act(async () => { fireEvent.click(screen.getByText('Go to question')); });
    expect(screen.getByTestId('chat-question')).toHaveFocus();
    await act(async () => { fireEvent.click(screen.getByText('Previous request')); });
    const composer = screen.getByLabelText('Message');
    composer.focus();
    await act(async () => { rerender(<ChatViewBody agent={agent} state={fold(extend(events, { type: 'permission_resolved', data: { requestId: 'perm-1', decision: 'deny', by: 'user' } }))} actions={actions} />); });
    expect(screen.getByTestId('chat-question')).toBeInTheDocument();
    expect(composer).toHaveFocus();
    expect(actions.answerQuestion).not.toHaveBeenCalled();
  });

  it('retains the one form and its unsent text when a reloaded transcript replaces the same pending request', async () => {
    const events = extend(chatFixture('codex', 'conversation'), { type: 'question', data: { requestId: 'reload', questions: [{ id: 'q', prompt: 'Explain', allowFreeText: true }] } });
    const { rerender, actions } = await renderState(fold(events));
    await act(async () => { fireEvent.change(screen.getByLabelText('Answer: Explain'), { target: { value: 'Unsent draft' } }); });
    const reloaded = fold(JSON.parse(JSON.stringify(events)));
    await act(async () => { rerender(<ChatViewBody agent={agent} state={reloaded} actions={actions} />); });
    await act(async () => { fireEvent.click(screen.getByText('Go to question')); });
    expect(screen.getAllByTestId('chat-question')).toHaveLength(1);
    expect(screen.getByLabelText('Answer: Explain')).toHaveValue('Unsent draft');
    expect(actions.answerQuestion).not.toHaveBeenCalled();
  });

  it('shares the submission guard between views while keeping one question form in each view', async () => {
    const events = extend(chatFixture('codex', 'conversation'), { type: 'question', data: { requestId: 'shared', questions: [{ id: 'q', prompt: 'Choose', options: [{ id: 'a', label: 'A' }], allowFreeText: false }] } });
    const state = fold(events);
    await act(async () => { useChatStore.setState({ agents: { [agent.id]: state }, answering: {} }); });
    const { result } = renderHook(() => useChatActions(agent.id));
    let finish!: () => void;
    const answer = vi.spyOn(window.clubhouse.chat, 'answerQuestion').mockImplementation(() => new Promise(resolve => { finish = resolve; }));
    const { rerender } = await renderSettled(<><ChatViewBody agent={agent} state={state} actions={result.current} /><ChatViewBody agent={agent} state={state} actions={result.current} /></>);
    const cards = screen.getAllByTestId('chat-question');
    const buttons = cards.map(card => within(card).getByRole('button', { name: /^1\s*A/ }));
    await act(async () => { fireEvent.click(buttons[0]); });
    expect(buttons[1]).toBeDisabled();
    await act(async () => { fireEvent.click(buttons[1]); });
    expect(answer).toHaveBeenCalledExactlyOnceWith(agent.id, 'shared', { q: 'a' });
    await act(async () => finish());
    const resolved = fold(extend(events, { type: 'question_resolved', data: { requestId: 'shared', answers: { q: 'a' } } }));
    act(() => useChatStore.setState({ agents: { [agent.id]: resolved } }));
    await act(async () => { rerender(<><ChatViewBody agent={agent} state={resolved} actions={result.current} /><ChatViewBody agent={agent} state={resolved} actions={result.current} /></>); });
    expect(screen.queryByTestId('chat-question')).not.toBeInTheDocument();
    expect(screen.getAllByTestId('chat-question-row')).toHaveLength(2);
  });

  it.each(['cancelled', 'expired'] as const)('keeps %s question history without an answer form or navigation', async kind => {
    const events = extend(chatFixture('codex', 'conversation'), { type: 'question', data: { requestId: 'old', questions: [{ id: 'q', prompt: 'Keep this history', allowFreeText: true }] } });
    const state = fold(events);
    const items = state.items.map(item => item.kind === 'question' ? { ...item, [kind]: true } : item);
    await renderState({ ...state, items, pendingQuestions: [] });
    expect(screen.getByTestId('chat-question-row')).toHaveAttribute('data-state', kind);
    expect(screen.getByTestId('chat-question-row')).toHaveTextContent('Not answered');
    expect(screen.queryByTestId('chat-question')).not.toBeInTheDocument();
    expect(screen.queryByText('Go to question')).not.toBeInTheDocument();
  });

  it('does not let a late failed old-session answer unlock a new session with the same request id', async () => {
    const events = extend(chatFixture('codex', 'conversation'), { type: 'question', data: { requestId: 'reused', questions: [{ id: 'q', prompt: 'Choose', options: [{ id: 'a', label: 'A' }], allowFreeText: false }] } });
    const state = fold(events);
    const actions = makeActions();
    let fail!: (ok: boolean) => void;
    actions.answerQuestion.mockImplementationOnce(() => new Promise(resolve => { fail = resolve; }));
    let finishNew!: (ok: boolean) => void;
    actions.answerQuestion.mockImplementationOnce(() => new Promise(resolve => { finishNew = resolve; }));
    const { rerender } = await renderState(state, actions);
    await act(async () => { fireEvent.click(within(screen.getByTestId('chat-question')).getByRole('button', { name: /^1\s*A/ })); });
    await act(async () => { rerender(<ChatViewBody agent={agent} state={{ ...state, sessionId: 'replacement-session' }} actions={actions} />); });
    const option = within(screen.getByTestId('chat-question')).getByRole('button', { name: /^1\s*A/ });
    expect(option).not.toBeDisabled();
    await act(async () => { fireEvent.click(option); });
    await act(async () => fail(false));
    expect(option).toBeDisabled();
    await act(async () => { fireEvent.click(option); });
    expect(actions.answerQuestion).toHaveBeenCalledTimes(2);
    await act(async () => finishNew(true));
  });

  it('rejects an old rendered question if the authoritative session replaced its reused id before redraw', async () => {
    const events = extend(chatFixture('codex', 'conversation'), { type: 'question', data: { requestId: 'reused', questions: [{ id: 'q', prompt: 'Choose', options: [{ id: 'a', label: 'A' }], allowFreeText: false }] } });
    const state = fold(events);
    await act(async () => { useChatStore.setState({ agents: { [agent.id]: state }, answering: {} }); });
    const { result } = renderHook(() => useChatActions(agent.id));
    const answer = vi.spyOn(window.clubhouse.chat, 'answerQuestion').mockResolvedValue(undefined);
    await renderSettled(<ChatViewBody agent={agent} state={state} actions={result.current} />);
    act(() => useChatStore.setState({ agents: { [agent.id]: { ...state, sessionId: 'replacement-session' } } }));
    await act(async () => { fireEvent.click(within(screen.getByTestId('chat-question')).getByRole('button', { name: /^1\s*A/ })); });
    expect(answer).not.toHaveBeenCalled();
    await act(async () => {});
  });

  it('clears the selected request when the view switches agents', async () => {
    const events = extend(chatFixture('codex', 'approval'), { type: 'question', data: { requestId: 'q-next', questions: [{ id: 'q', prompt: 'Second request', options: [{ id: 'a', label: 'A' }], allowFreeText: false }] } });
    const state = fold(events);
    const { actions, rerender } = await renderState(state);
    await act(async () => { fireEvent.click(screen.getByText('Next request')); });
    expect(screen.getByTestId('chat-question')).toBeInTheDocument();
    const other = { ...agent, id: 'other-agent' };
    await act(async () => { rerender(<ChatViewBody agent={other} state={{ ...state, agentId: other.id }} actions={actions} />); });
    expect(screen.getByTestId('chat-permission')).toBeInTheDocument();
    expect(screen.queryByTestId('chat-question')).not.toBeInTheDocument();
    expect(screen.getByTestId('chat-pinned-approval')).toHaveTextContent('1 of 2');
  });

  it('keeps the level pill reachable while a permission waits, outside the card (live test)', async () => {
    const { actions } = (await renderFixture('claude', 'approval'));
    const footer = screen.getByTestId('chat-composer');
    const pill = within(footer).getByTestId('chat-level-pill');
    expect(within(screen.getByTestId('chat-permission')).queryByTestId('chat-level-pill')).toBeNull();
    await act(async () => { fireEvent.click(pill); });
    const looser = screen.getAllByRole('menuitemradio').find((m) => m.getAttribute('aria-checked') === 'false')!;
    await act(async () => { fireEvent.click(looser); });
    expect(actions.setLevel).toHaveBeenCalledTimes(1);
    expect(actions.respondPermission).not.toHaveBeenCalled();
  });

  it('never answers the request from keys pressed on the level pill', async () => {
    const { actions } = (await renderFixture('claude', 'approval'));
    const pill = within(screen.getByTestId('chat-composer')).getByTestId('chat-level-pill');
    await act(async () => { fireEvent.keyDown(pill, { key: 'Escape' }); });
    await act(async () => { fireEvent.keyDown(pill, { key: '1' }); });
    expect(actions.respondPermission).not.toHaveBeenCalled();
  });

  it('shows what an always-allow option covers', async () => {
    (await renderFixture('claude', 'approval'));
    expect(screen.getByTestId('chat-permission')).toHaveTextContent('Bash(npm install:*)');
  });

  it('answers with Enter, Esc and number keys', async () => {
    const a1 = makeActions();
    const { unmount } = (await renderFixture('codex', 'approval', a1));
    await act(async () => { fireEvent.keyDown(screen.getByTestId('chat-permission'), { key: 'Enter' }); });
    expect(a1.respondPermission).toHaveBeenCalledWith('perm-1', 'accept');
    unmount();

    const a2 = makeActions();
    const r2 = (await renderFixture('codex', 'approval', a2));
    await act(async () => { fireEvent.keyDown(screen.getByTestId('chat-permission'), { key: 'Escape' }); });
    expect(a2.respondPermission).toHaveBeenCalledWith('perm-1', 'decline');
    r2.unmount();

    const a3 = makeActions();
    (await renderFixture('codex', 'approval', a3));
    await act(async () => { fireEvent.keyDown(screen.getByTestId('chat-permission'), { key: '5' }); });
    expect(a3.respondPermission).toHaveBeenCalledWith('perm-1', 'cancel');
  });

  it('answers only once', async () => {
    const { actions } = (await renderFixture('claude', 'approval'));
    const card = screen.getByTestId('chat-permission');
    await act(async () => { fireEvent.keyDown(card, { key: 'Enter' }); });
    await act(async () => { fireEvent.keyDown(card, { key: 'Enter' }); });
    expect(actions.respondPermission).toHaveBeenCalledTimes(1);
  });

  it('returns to the composer once the request is resolved', async () => {
    const events = chatFixture('claude', 'approval');
    const resolved = fold([...events, { ...events[events.length - 1], seq: events.length + 1, type: 'permission_resolved', data: { requestId: 'perm-1', decision: 'allow', by: 'user' } } as ChatEvent]);
    await renderState(resolved);
    expect(screen.queryByTestId('chat-permission')).not.toBeInTheDocument();
    expect(screen.getByTestId('chat-composer')).toBeInTheDocument();
  });
});

describe('ChatView plans and questions', () => {
  it('shows a plan document with its structured approval (planApproval)', async () => {
    const { actions } = (await renderFixture('claude', 'plan'));
    expect(screen.getByTestId('chat-plan-document')).toHaveTextContent('Ready for review');
    expect(screen.getByTestId('chat-plan-document')).toHaveTextContent('Row layout.');
    const card = screen.getByTestId('chat-permission');
    expect(card).toHaveTextContent('Plan ready for review');
    expect(card).toHaveTextContent('acceptEdits mode');
    await act(async () => { fireEvent.click(within(card).getByText("Allow and don't ask again")); });
    expect(actions.respondPermission).toHaveBeenCalledWith('perm-plan', 'allow_always');
  });

  it('asks a question with options and free text', async () => {
    const { actions } = (await renderFixture('codex', 'plan'));
    expect(screen.getByTestId('chat-plan-document')).toHaveTextContent('Writing…');
    const q = screen.getByTestId('chat-question');
    const send = within(q).getByText('Send answer');
    expect(send).toBeDisabled();
    await act(async () => { fireEvent.click(within(q).getByText('Replace the tooltips')); });
    await act(async () => { fireEvent.click(send); });
    expect(actions.answerQuestion).toHaveBeenCalledWith('q-1', { tooltips: 'replace' });
  });

  it('submits a free-text answer', async () => {
    const { actions } = (await renderFixture('codex', 'plan'));
    await act(async () => { fireEvent.change(screen.getByLabelText(/^Answer:/), { target: { value: 'Neither, remove them' } }); });
    await act(async () => { fireEvent.click(screen.getByText('Send answer')); });
    expect(actions.answerQuestion).toHaveBeenCalledWith('q-1', { tooltips: 'Neither, remove them' });
  });

  it('offers Clubhouse\'s own hand-off when the driver has no plan approval', async () => {
    const { actions } = (await renderFixture('copilot', 'plan', makeActions(), FEWER_CAPABILITIES));
    expect(screen.getByTestId('chat-tasks')).toHaveTextContent('0/4');
    await act(async () => { fireEvent.click(screen.getByText('Use Ask first for this session and implement')); });
    await waitFor(() => expect(actions.send).toHaveBeenCalledWith('Implement the plan.', 'auto'));
    expect(actions.setLevel).toHaveBeenCalledWith('ask', expect.any(String));
  });
});

describe('ChatView composer', () => {
  function type(text: string) {
    typePrompt(screen.getByLabelText('Message'), text);
  }

  it('sends with Enter when idle', async () => {
    const { actions } = (await renderFixture('claude', 'conversation'));
    expect(screen.getByTestId('chat-send')).toBeDisabled();
    type('Yes, do that too');
    await act(async () => { fireEvent.keyDown(screen.getByLabelText('Message'), { key: 'Enter' }); });
    expect(actions.send).toHaveBeenCalledWith('Yes, do that too', 'auto');
    expect(promptSource(screen.getByLabelText('Message'))).toBe('');
  });

  it('keeps Shift+Enter as a newline when idle', async () => {
    const { actions } = (await renderFixture('claude', 'conversation'));
    type('line one');
    await act(async () => { fireEvent.keyDown(screen.getByLabelText('Message'), { key: 'Enter', shiftKey: true }); });
    expect(actions.send).not.toHaveBeenCalled();
  });

  it.each(['claude', 'codex'] as const)('steers with Enter and queues with Cmd/Ctrl+Enter during a turn (%s)', async (p) => {
    const { actions } = (await renderFixture(p, 'steer'));
    expect(screen.getByTestId('chat-send-primary')).toHaveTextContent('Steer');
    expect(screen.getByTestId('chat-send-secondary')).toHaveTextContent('Queue');
    type('Keep the hover delay at 300ms');
    await act(async () => { fireEvent.keyDown(screen.getByLabelText('Message'), { key: 'Enter' }); });
    expect(actions.send).toHaveBeenLastCalledWith('Keep the hover delay at 300ms', 'steer');
    await waitFor(() => expect(screen.queryByTestId('chat-send-pending')).not.toBeInTheDocument());
    type('Then rebase');
    await act(async () => { fireEvent.keyDown(screen.getByLabelText('Message'), window.clubhouse.platform === 'darwin' ? { key: 'Enter', metaKey: true } : { key: 'Enter', ctrlKey: true }); });
    expect(actions.send).toHaveBeenLastCalledWith('Then rebase', 'queued');
  });

  it('offers Stop & send when the driver cannot steer', async () => {
    const { actions } = (await renderFixture('copilot', 'steer', makeActions(), FEWER_CAPABILITIES));
    expect(screen.getByTestId('chat-send-primary')).toHaveTextContent('Stop & send');
    type('Actually, skip the tests');
    await act(async () => { fireEvent.click(screen.getByTestId('chat-send-primary')); });
    await waitFor(() => expect(actions.send).toHaveBeenCalledWith('Actually, skip the tests', 'auto'));
    expect(actions.interrupt).toHaveBeenCalled();
    expect(actions.interrupt.mock.invocationCallOrder[0]).toBeLessThan(actions.send.mock.invocationCallOrder[0]);
  });

  it('stops the turn with Esc or the Stop button', async () => {
    const { actions } = (await renderFixture('claude', 'steer'));
    await act(async () => { fireEvent.keyDown(screen.getByLabelText('Message'), { key: 'Escape' }); });
    await act(async () => { fireEvent.click(screen.getByTestId('chat-stop')); });
    expect(actions.interrupt).toHaveBeenCalledTimes(2);
  });

  it('hides Stop when the driver cannot interrupt', async () => {
    const state = fold(chatFixture('claude', 'steer'));
    await renderState({ ...state, capabilities: { ...state.capabilities!, interrupt: false } });
    expect(screen.queryByTestId('chat-stop')).not.toBeInTheDocument();
  });

  it('shows tasks and the queue above the composer', async () => {
    (await renderFixture('codex', 'steer'));
    expect(screen.getByTestId('chat-tasks')).toHaveTextContent('3/4');
    const queue = screen.getByTestId('chat-queue');
    expect(queue).toHaveTextContent('2 messages waiting for this turn to finish (oldest');
    expect(queue).toHaveTextContent('Then open a draft PR');
  });

  describe('queue editing (#2413)', () => {
    function queueOf(n: number): ChatViewState['queued'] {
      return Array.from({ length: n }, (_, i) => ({
        messageId: `q-${i}`, content: [{ type: 'text' as const, text: `helper ${i} reports` }], text: `helper ${i} reports`,
        source: 'mcp' as const, sessionId: 's', seq: 100 + i, ts: 0,
      }));
    }

    it('shows a live oldest age for Action messages in the existing composer queue', async () => {
      vi.useFakeTimers();
      try {
        vi.setSystemTime(12 * 60_000);
        const state = fold(chatFixture('copilot', 'steer'));
        const queued = queueOf(2).map((q, i) => ({ ...q, source: 'action' as const, ts: i * 60_000 }));
        const { rerender, actions, unmount } = await renderState({ ...state, queued });
        expect(screen.getByTestId('chat-queue')).toHaveTextContent('2 messages waiting for this turn to finish (oldest 12 min).');
        act(() => vi.advanceTimersByTime(60_000));
        expect(screen.getByTestId('chat-queue')).toHaveTextContent('2 messages waiting for this turn to finish (oldest 13 min).');
        await act(async () => { rerender(<ChatViewBody agent={agent} state={{ ...state, queued: queued.slice(1) }} actions={actions} providerName="Provider" />); });
        expect(screen.getByTestId('chat-queue')).toHaveTextContent('1 message waiting for this turn to finish (oldest 12 min).');
        await act(async () => { rerender(<ChatViewBody agent={agent} state={{ ...state, queued: [] }} actions={actions} providerName="Provider" />); });
        expect(screen.queryByTestId('chat-queue')).not.toBeInTheDocument();
        unmount();
        expect(vi.getTimerCount()).toBe(0);
      } finally {
        vi.useRealTimers();
      }
    });

    it('uses plain copy for a newly queued message instead of rounding its age up', async () => {
      const state = fold(chatFixture('copilot', 'steer'));
      await renderState({ ...state, queued: queueOf(1).map((q) => ({ ...q, ts: Date.now() })) });
      expect(screen.getByTestId('chat-queue')).toHaveTextContent('1 message waiting for this turn to finish (oldest less than 1 min).');
    });

    it('offers remove on a client queue without steering too', async () => {
      (await renderFixture('copilot', 'steer', makeActions(), FEWER_CAPABILITIES));
      expect(within(screen.getAllByTestId('chat-queue-item')[0]).getByRole('button', { name: /^Remove from queue/ })).toBeInTheDocument();
    });

    it('moves focus to the next row when a row is removed', async () => {
      (await renderFixture('codex', 'steer'));
      const buttons = screen.getAllByRole('button', { name: /^Remove from queue/ });
      await act(async () => { fireEvent.click(buttons[0]); });
      expect(buttons[1]).toHaveFocus();
    });

    it('removes one queued message, or clears them all', async () => {
      const { actions } = (await renderFixture('codex', 'steer'));
      const items = screen.getAllByTestId('chat-queue-item');
      await act(async () => { fireEvent.click(within(items[1]).getByRole('button', { name: /^Remove from queue/ })); });
      expect(actions.removeQueued).toHaveBeenLastCalledWith(['q-2']);
      await act(async () => { fireEvent.click(screen.getByTestId('chat-queue-clear')); });
      // Only the messages listed, so one queued since this render isn't cleared unseen.
      expect(actions.removeQueued).toHaveBeenLastCalledWith(['q-1', 'q-2']);
    });

    it('offers no editing for a queue the CLI holds itself (Claude)', async () => {
      (await renderFixture('claude', 'steer'));
      expect(screen.getByTestId('chat-queue')).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: /^Remove from queue/ })).not.toBeInTheDocument();
      expect(screen.queryByTestId('chat-queue-clear')).not.toBeInTheDocument();
    });

    it('keeps the composer with 50 queued messages: the list scrolls within its cap and folds to its header', async () => {
      const state = fold(chatFixture('copilot', 'steer'));
      await renderState({ ...state, queued: queueOf(50) });
      expect(screen.getByLabelText('Message')).toBeInTheDocument();
      const list = screen.getByTestId('chat-queue-list');
      expect(list.className).toMatch(/max-h-\[155px\]/);
      expect(list.className).toContain('overflow-y-auto');
      expect(screen.getByTestId('chat-queue')).toHaveTextContent('50 messages waiting for this turn to finish (oldest');

      const toggle = screen.getByTestId('chat-queue-toggle');
      expect(toggle).toHaveAttribute('aria-expanded', 'true');
      await act(async () => { fireEvent.click(toggle); });
      expect(toggle).toHaveAttribute('aria-expanded', 'false');
      expect(screen.queryByTestId('chat-queue-list')).not.toBeInTheDocument();
      expect(screen.getByTestId('chat-queue')).toHaveTextContent('50 messages waiting for this turn to finish (oldest');
      expect(screen.getByLabelText('Message')).toBeInTheDocument();
    });

    it('has no fold toggle for a short queue', async () => {
      (await renderFixture('codex', 'steer'));
      expect(screen.queryByTestId('chat-queue-toggle')).not.toBeInTheDocument();
    });
  });

  it('shows the model, effort and level', async () => {
    (await renderFixture('claude', 'conversation'));
    expect(screen.getByTestId('chat-model-pill')).toHaveTextContent('Opus 5.5');
    expect(screen.getByTestId('chat-effort-pill')).toHaveTextContent('High');
    expect(screen.getByTestId('chat-level-pill')).toHaveTextContent('Ask first');
  });

  it('lists only the levels the driver can switch to live', async () => {
    const { actions } = (await renderFixture('copilot', 'conversation', makeActions(), FEWER_CAPABILITIES));
    await act(async () => { fireEvent.click(screen.getByTestId('chat-level-pill')); });
    const items = screen.getAllByRole('menuitemradio');
    expect(items).toHaveLength(3);
    expect(items.map((i) => i.getAttribute('aria-checked'))).toEqual(['false', 'true', 'false']);
    expect(items[0]).toHaveTextContent('Plan');
    expect(items[1]).toHaveTextContent('Ask first');
    expect(items[2]).toHaveTextContent('Full access');
    await act(async () => { fireEvent.click(items.find((i) => i.textContent?.startsWith('Plan'))!); });
    expect(actions.setLevel).toHaveBeenCalledWith('plan', expect.any(String));
  });

  it('disables the level menu when the driver reports no live levels', async () => {
    const state = fold(chatFixture('claude', 'conversation'));
    await renderState({ ...state, capabilities: { ...state.capabilities!, liveLevels: [] } });
    expect(screen.getByTestId('chat-level-pill')).toBeDisabled();
  });

  it('suggests slash commands only when the driver supports them', async () => {
    const withCommands = (p: FixtureProvider) => {
      const f = chatFixture(p, 'conversation');
      const last = f[f.length - 1];
      return fold([...f, { ...last, seq: last.seq + 1, type: 'commands_available', data: { commands: [{ name: 'compact', description: 'Compact the context' }, { name: 'review' }] } } as ChatEvent]);
    };
    const { unmount } = await renderState(withCommands('claude'));
    type('/co');
    expect(screen.getByTestId('chat-slash-menu')).toHaveTextContent('/compact');
    await act(async () => { fireEvent.keyDown(screen.getByLabelText('Message'), { key: 'Tab' }); });
    expect(promptSource(screen.getByLabelText('Message'))).toBe('/compact ');
    unmount();

    await renderState(withCommands('codex'));
    type('/co');
    expect(screen.queryByTestId('chat-slash-menu')).not.toBeInTheDocument();
  });
});

describe('ChatView attachments', () => {
  const png = (name = 'shot.png') => new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], name, { type: 'image/png' });
  const paste = (files: File[]) => fireEvent.paste(screen.getByLabelText('Message'), { clipboardData: { files } });
  /** Main's staging, faked: images are images, pasted when named like a paste, everything else a file. */
  function stageLike(overrides: Partial<{ pasted: boolean; kind: 'image' | 'file' }> = {}) {
    const stage = vi.fn(async (_agentId: string, f: File) => ({
      id: `staged-${f.name}`, name: f.name, size: f.size,
      kind: overrides.kind ?? (f.type.startsWith('image/') ? 'image' as const : 'file' as const),
      pasted: overrides.pasted ?? f.name.startsWith('image'),
      ...(f.type.startsWith('image/') ? { mimeType: f.type } : {}),
    }));
    window.clubhouse.chat.stageAttachment = stage as typeof window.clubhouse.chat.stageAttachment;
    return stage;
  }

  it('stages a pasted image, shows a thumbnail and sends only its staged id', async () => {
    const stage = stageLike();
    const { actions } = (await renderFixture('claude', 'conversation'));
    paste([png('image.png')]);
    const chip = await screen.findByTestId('chat-attachment');
    expect(stage).toHaveBeenCalledWith(FIXTURE_AGENT_ID, expect.any(File), { imagesAllowed: true });
    expect(chip.querySelector('img')?.getAttribute('src')).toMatch(/^data:image\/png;base64,/);
    typePrompt(screen.getByLabelText('Message'), 'What is wrong here?');
    await act(async () => { fireEvent.keyDown(screen.getByLabelText('Message'), { key: 'Enter' }); });
    expect(actions.send).toHaveBeenCalledWith('What is wrong here?', 'auto', ['staged-image.png']);
    expect(screen.queryByTestId('chat-attachment')).not.toBeInTheDocument();
  });

  it('sends dropped files without text, with a drop hint while dragging', async () => {
    stageLike();
    const { actions } = (await renderFixture('claude', 'conversation'));
    const composer = screen.getByTestId('chat-composer');
    await act(async () => { fireEvent.dragOver(composer, { dataTransfer: { types: ['Files'] } }); });
    expect(screen.getByTestId('chat-drop-hint')).toHaveTextContent('Drop files to attach them');
    const notes = new File(['# notes'], 'notes.md', { type: 'text/markdown' });
    await act(async () => { fireEvent.drop(composer, { dataTransfer: { files: [notes, png()], types: ['Files'] } }); });
    expect(screen.queryByTestId('chat-drop-hint')).not.toBeInTheDocument();
    await waitFor(() => expect(screen.getAllByTestId('chat-attachment')).toHaveLength(2));
    await act(async () => { fireEvent.click(screen.getByTestId('chat-send')); });
    expect(actions.send).toHaveBeenCalledWith('', 'auto', ['staged-notes.md', 'staged-shot.png']);
  });

  it('keeps the drop hint while dragging over the composer\'s own children', async () => {
    stageLike();
    (await renderFixture('claude', 'conversation'));
    const composer = screen.getByTestId('chat-composer');
    await act(async () => { fireEvent.dragOver(composer, { dataTransfer: { types: ['Files'] } }); });
    // jsdom's DragEvent drops relatedTarget; a MouseEvent of the same type carries it.
    const leave = (relatedTarget: Element) => fireEvent(composer, new MouseEvent('dragleave', { bubbles: true, relatedTarget }));
    leave(screen.getByLabelText('Message'));
    expect(screen.getByTestId('chat-drop-hint')).toBeInTheDocument();
    leave(document.body);
    expect(screen.queryByTestId('chat-drop-hint')).not.toBeInTheDocument();
  });

  it('shows an image on disk as a file when the agent cannot take images', async () => {
    stageLike({ pasted: false });
    const state = fold(chatFixture('claude', 'conversation'));
    const { actions } = await renderState({ ...state, capabilities: { ...state.capabilities!, images: false } });
    await act(async () => { fireEvent.change(screen.getByTestId('chat-attach-input'), { target: { files: [png()] } }); });
    const chip = await screen.findByTestId('chat-attachment');
    expect(chip.querySelector('img')).toBeNull();
    await act(async () => { fireEvent.click(screen.getByTestId('chat-send')); });
    expect(actions.send).toHaveBeenCalledWith('', 'auto', ['staged-shot.png']);
  });

  it('explains why a pasted image cannot be attached when the agent cannot take images', async () => {
    const stage = stageLike({ pasted: true });
    const state = fold(chatFixture('claude', 'conversation'));
    await renderState({ ...state, capabilities: { ...state.capabilities!, images: false } });
    paste([png('image.png')]);
    expect(await screen.findByTestId('chat-attach-error')).toHaveTextContent("can't take pasted images");
    // Staging is told, so it refuses before saving anything.
    expect(stage).toHaveBeenCalledWith(FIXTURE_AGENT_ID, expect.any(File), { imagesAllowed: false });
    expect(screen.queryByTestId('chat-attachment')).not.toBeInTheDocument();
  });

  it('shows main\'s reason when a file is refused', async () => {
    window.clubhouse.chat.stageAttachment = vi.fn(async () => {
      throw new Error("Error invoking remote method 'chat:stage-attachment': Error: Can't attach huge.bin: files must be 20 MB or smaller");
    });
    (await renderFixture('claude', 'conversation'));
    await act(async () => { fireEvent.change(screen.getByTestId('chat-attach-input'), { target: { files: [new File(['x'], 'huge.bin')] } }); });
    expect(await screen.findByTestId('chat-attach-error')).toHaveTextContent(/^Can't attach huge.bin: files must be 20 MB or smaller$/);
  });

  it('holds the 10-attachment cap across adds that are still staging', async () => {
    stageLike();
    (await renderFixture('claude', 'conversation'));
    const input = screen.getByTestId('chat-attach-input');
    await act(async () => { fireEvent.change(input, { target: { files: Array.from({ length: 6 }, (_, i) => new File(['x'], `a${i}.txt`)) } }); });
    await act(async () => { fireEvent.change(input, { target: { files: Array.from({ length: 6 }, (_, i) => new File(['x'], `b${i}.txt`)) } }); });
    await waitFor(() => expect(screen.getAllByTestId('chat-attachment')).toHaveLength(10));
    expect(screen.getByTestId('chat-attach-error')).toHaveTextContent('Attach at most 10 files at a time');
  });

  it('removes an attachment', async () => {
    stageLike();
    (await renderFixture('claude', 'conversation'));
    paste([png()]);
    await act(async () => { fireEvent.click(await screen.findByRole('button', { name: 'Remove shot.png' })); });
    expect(screen.queryByTestId('chat-attachment')).not.toBeInTheDocument();
    expect(screen.getByTestId('chat-send')).toBeDisabled();
  });

  it('puts the text and attachments back when the message is not sent', async () => {
    stageLike();
    const actions = makeActions();
    actions.send.mockResolvedValueOnce(null as never);
    (await renderFixture('claude', 'conversation', actions));
    paste([png()]);
    await screen.findByTestId('chat-attachment');
    typePrompt(screen.getByLabelText('Message'), 'look');
    await act(async () => { fireEvent.keyDown(screen.getByLabelText('Message'), { key: 'Enter' }); });
    expect(await screen.findByTestId('chat-attachment')).toHaveTextContent('shot.png');
    expect(promptSource(screen.getByLabelText('Message'))).toBe('look');
  });

  it('shows attachments on sent messages', async () => {
    const events = extend(chatFixture('claude', 'conversation'), {
      type: 'user_message',
      data: {
        messageId: 'm-att', source: 'user', delivery: 'prompt',
        content: [{ type: 'image', mimeType: 'image/png', path: '/tmp/x/shot.png' }, { type: 'file', path: '/work/repo/notes.md' }],
      },
    });
    await renderState(fold(events));
    const chips = screen.getAllByTestId('chat-user-attachments').at(-1)!;
    // The image is a thumbnail named by its label while rich chat content is on, else a chip.
    expect(within(chips).getAllByTitle(/shot\.png/).length).toBeGreaterThan(0);
    expect(chips).toHaveTextContent('notes.md');
  });
});

describe('ChatView subagents', () => {
  it.each(['claude', 'codex'] as const)('renders a subagent card with its work folded in (%s)', async (p) => {
    (await renderFixture(p, 'subagents'));
    const card = screen.getByTestId('chat-subagent');
    expect(card).toHaveTextContent(p === 'claude' ? 'Explore' : 'worker-1');
    expect(card).toHaveTextContent('12 tools');
    expect(card).toHaveTextContent('Found 3 consumers');
    await act(async () => { fireEvent.click(within(card).getAllByRole('button', { expanded: false })[0]); });
    expect(within(card).getAllByTestId('chat-tool-row')).toHaveLength(2);
  });

  it('shows subagent work as ordinary rows when only ids are reported', async () => {
    (await renderFixture('copilot', 'subagents', makeActions(), FEWER_CAPABILITIES));
    expect(screen.queryByTestId('chat-subagent')).not.toBeInTheDocument();
    expect(screen.getByTestId('chat-explore-group')).toBeInTheDocument();
    expect(screen.getAllByTestId('chat-agent-message')).toHaveLength(2);
  });
});

describe('ChatView untested CLI version', () => {
  const versionNotice = { type: 'notice' as const, data: { level: 'info' as const, code: 'untested_cli_version', message: 'Claude Code 2.1.302 is newer than the version chat was tested with (2.1.301).' } };

  it('stays quiet when nothing went wrong', async () => {
    await renderState(fold(extend(chatFixture('claude', 'conversation'), versionNotice)));
    expect(screen.queryByTestId('chat-protocol-unknown')).not.toBeInTheDocument();
    expect(screen.queryByText(/newer than the version chat was tested with/)).not.toBeInTheDocument();
  });

  it('shows the version next to unrecognized messages', async () => {
    await renderState(fold(extend(chatFixture('claude', 'protocol_drift'), versionNotice)));
    const note = screen.getByTestId('chat-protocol-unknown');
    expect(note).toHaveTextContent('sent 2 messages Clubhouse doesn\'t recognize');
    expect(note).toHaveTextContent('Claude Code 2.1.302 is newer than the version chat was tested with (2.1.301).');
  });

  it('keeps the drift note to one line and lets it be dismissed until a new kind turns up (#2109)', async () => {
    const drift = fold(chatFixture('claude', 'protocol_drift'));
    const { rerender } = await renderState(drift);
    const note = screen.getByTestId('chat-protocol-unknown');
    expect(note.querySelector('.truncate')).not.toBeNull();
    expect(note).not.toHaveTextContent('some activity may be missing');
    await act(async () => { fireEvent.click(screen.getByTestId('chat-protocol-unknown-dismiss')); });
    expect(screen.queryByTestId('chat-protocol-unknown')).not.toBeInTheDocument();

    // More of the same kinds stay dismissed; a new kind brings it back.
    const kinds = Object.keys(drift.protocolUnknown);
    const more = { ...drift, protocolUnknown: { ...drift.protocolUnknown, [kinds[0]]: drift.protocolUnknown[kinds[0]] + 5 } };
    await act(async () => { rerender(<ChatViewBody agent={agent} state={more} actions={makeActions()} providerName="Provider" onSwitchToTerminal={vi.fn()} />); });
    expect(screen.queryByTestId('chat-protocol-unknown')).not.toBeInTheDocument();
    const newKind = { ...more, protocolUnknown: { ...more.protocolUnknown, 'field:system/next_thing': 1 } };
    await act(async () => { rerender(<ChatViewBody agent={agent} state={newKind} actions={makeActions()} providerName="Provider" onSwitchToTerminal={vi.fn()} />); });
    expect(screen.getByTestId('chat-protocol-unknown')).toBeInTheDocument();
  });

  it('uses a short drift note on canvas cards (#2109)', async () => {
    await renderSettled(<ChatViewBody agent={agent} state={fold(chatFixture('claude', 'protocol_drift'))} actions={makeActions()} providerName="Provider" context="canvas" />);
    const note = screen.getByTestId('chat-protocol-unknown');
    expect(note).toHaveTextContent('2 unrecognized CLI messages.');
    expect(note).not.toHaveTextContent('recognize yet');
  });

  it('shows the version after a fatal error', async () => {
    await renderState(fold(extend(chatFixture('claude', 'conversation'), versionNotice, { type: 'error', data: { code: 'process_exited', message: 'The CLI exited unexpectedly', fatal: true } })));
    const note = screen.getByTestId('chat-protocol-unknown');
    expect(note).toHaveTextContent('Claude Code 2.1.302 is newer');
    expect(note).not.toHaveTextContent('recognize');
  });
});

describe('ChatView failures', () => {
  it.each(['claude', 'codex', 'copilot'] as const)('shows a failed turn and keeps the composer (%s)', async (p) => {
    (await renderFixture(p, 'turn_error'));
    expect(screen.getByRole('alert')).toHaveTextContent('Usage limit reached');
    const footer = screen.getByTestId('chat-turn-footer');
    expect(footer).toHaveAttribute('data-stop-reason', 'error');
    expect(footer).toHaveTextContent('Turn failed');
    expect(screen.getByLabelText('Message')).toHaveAttribute('aria-disabled', 'false');
    expect(screen.queryByLabelText('Streaming')).not.toBeInTheDocument();
  });

  it.each(['claude', 'codex', 'copilot'] as const)('notes unrecognized protocol messages and a fatal exit (%s)', async (p) => {
    (await renderFixture(p, 'protocol_drift'));
    expect(screen.getByTestId('chat-protocol-unknown')).toHaveTextContent('sent 2 messages Clubhouse doesn\'t recognize');
    expect(screen.getByRole('alert')).toHaveTextContent('The CLI exited unexpectedly');
    expect(screen.getByLabelText('Message')).toHaveAttribute('aria-disabled', 'true');
    expect(screen.getByTestId('pane-status')).toHaveTextContent('Error');
  });
});

describe('ChatView (store-bound)', () => {
  const getAgentRuntime = window.clubhouse.chat.getAgentRuntime;
  beforeEach(() => {
    useChatStore.setState({ agents: {}, loading: {}, partial: {}, loaded: {}, answering: {} });
    // The agent runs in the chat runtime, so what its transcript waits on is still open.
    vi.mocked(window.clubhouse.chat).getAgentRuntime = vi.fn(async () => ({ chat: true, chatAvailable: true }));
  });
  afterEach(() => {
    cleanup();
    vi.mocked(window.clubhouse.chat).getAgentRuntime = getAgentRuntime;
  });

  it.each(['button', 'Escape'])('opens read-only saved history and returns via %s', async (exit) => {
    window.clubhouse.chat.readTranscript = vi.fn(async () => chatFixture('claude', 'conversation'));
    window.clubhouse.chat.listSessions = vi.fn(async () => []);
    await renderSettled(<ChatView agent={agent} />);
    await screen.findByTestId('chat-user-message');
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'History' })); });
    expect(await screen.findByText('No saved sessions.')).toBeInTheDocument();
    expect(screen.queryByLabelText('Message')).not.toBeInTheDocument();
    if (exit === 'Escape') await act(async () => { fireEvent.keyDown(screen.getByRole('region', { name: 'Chat history' }), { key: 'Escape' }); });
    else await act(async () => { fireEvent.click(screen.getByText('Back to current chat')); });
    expect(screen.getByTestId('chat-user-message')).toHaveTextContent('The agent list rows are too tall');
    expect(screen.getByLabelText('Message')).toBeInTheDocument();
  });

  it('reuses loaded state when a view remounts, as a canvas card does when zooming', async () => {
    const read = vi.fn(async () => chatFixture('claude', 'conversation'));
    vi.mocked(window.clubhouse.chat).readTranscript = read;
    const first = await renderSettled(<ChatView agent={agent} context="canvas" />);
    await screen.findByTestId('chat-turn-footer');
    expect(read).toHaveBeenCalledWith(FIXTURE_AGENT_ID, CHAT_TRANSCRIPT_TAIL);
    first.unmount();
    await renderSettled(<ChatView agent={agent} context="canvas" />);
    expect(screen.getByTestId('chat-turn-footer')).toBeInTheDocument();
    expect(screen.queryByText('Loading the session…')).not.toBeInTheDocument();
    expect(read).toHaveBeenCalledTimes(1);
  });

  it('says it is loading, not that the chat is empty, while a released transcript is read again', async () => {
    const events = chatFixture('claude', 'conversation');
    let finish!: (events: ChatEvent[]) => void;
    vi.mocked(window.clubhouse.chat).readTranscript = vi.fn(() => new Promise<ChatEvent[]>((resolve) => { finish = resolve; }));
    // What a release leaves: the session, without its items or the mark that says it was read.
    act(() => { useChatStore.setState({ agents: { [FIXTURE_AGENT_ID]: { ...fold(events), items: [] } } }); });
    await renderSettled(<ChatView agent={{ ...agent, projectId: DISPATCHER_PROJECT_ID }} />);
    expect(screen.getByLabelText('Message')).toHaveAttribute('aria-placeholder', 'Loading the session…');
    expect(screen.queryByTestId(/^dispatcher-intro/)).not.toBeInTheDocument();
    expect(screen.getByTestId('chat-stream')).toHaveTextContent('Loading the session…');
    expect(screen.queryByText(/No messages yet/)).not.toBeInTheDocument();
    await act(async () => finish(events));
    await screen.findAllByTestId('chat-user-message');
    expect(screen.getByLabelText('Message')).toHaveAttribute('aria-placeholder', expect.stringMatching(/^Message /));
  });

  it('keeps the composer open while an empty chat that was already read is read again', async () => {
    vi.mocked(window.clubhouse.chat).readTranscript = vi.fn(() => new Promise<ChatEvent[]>(() => { /* still reading */ }));
    const state = { ...fold(chatFixture('claude', 'conversation')), items: [] };
    act(() => { useChatStore.setState({ agents: { [FIXTURE_AGENT_ID]: state }, loaded: { [FIXTURE_AGENT_ID]: true } }); });
    await renderSettled(<ChatView agent={agent} />);
    await act(async () => { void useChatStore.getState().loadTranscript(FIXTURE_AGENT_ID, CHAT_TRANSCRIPT_TAIL); });
    expect(useChatStore.getState().loading[FIXTURE_AGENT_ID]).toBe(true);
    expect(screen.getByLabelText('Message')).toHaveAttribute('aria-placeholder', expect.stringMatching(/^Message /));
  });

  it('releases the local view and refreshes cached history on a scoped remount', async () => {
    const release = vi.fn();
    const mount = vi.spyOn(window.clubhouse.chat, 'mountView').mockImplementation((_id, refresh) => {
      refresh();
      return release;
    });
    const read = vi.fn(async () => chatFixture('claude', 'conversation'));
    window.clubhouse.chat.readTranscript = read;
    const first = await renderSettled(<ChatView agent={agent} />);
    await screen.findByTestId('chat-turn-footer');
    expect(mount).toHaveBeenCalledWith(agent.id, expect.any(Function), expect.any(Function));
    first.unmount();
    expect(release).toHaveBeenCalledTimes(1);
    await renderSettled(<ChatView agent={agent} context="canvas" />);
    await waitFor(() => expect(read).toHaveBeenCalledTimes(2));
  });

  it('loads history in a freshly opened window even when live events got there first (#2150)', async () => {
    const events = chatFixture('claude', 'conversation');
    const read = vi.fn(async () => events);
    vi.mocked(window.clubhouse.chat).readTranscript = read;
    // The agent is running: its latest event reaches this window before any view mounts.
    act(() => { useChatStore.getState().applyEvent(events[events.length - 1]); });
    await renderSettled(<ChatView agent={agent} />);
    await waitFor(() => expect(read).toHaveBeenCalledWith(FIXTURE_AGENT_ID, CHAT_TRANSCRIPT_TAIL));
    await screen.findByTestId('chat-turn-footer');
    expect(useChatStore.getState().agents[FIXTURE_AGENT_ID].items.length).toBe(foldChatEvents(undefined, FIXTURE_AGENT_ID, events).items.length);
  });

  describe('the Dispatcher debug view (#3188)', () => {
    const dispatcher: Agent = { ...agent, projectId: DISPATCHER_PROJECT_ID, name: 'Dispatcher' };
    const transcript = () => extend(chatFixture('claude', 'conversation'), {
      type: 'user_message',
      data: { messageId: 'u-news', content: [{ type: 'text', text: '[Clubhouse] webapp-lead needs_user: which date?' }], source: 'system', delivery: 'prompt' },
    });
    afterEach(() => { cleanup(); useDispatcherDebugStore.setState({ on: false }); });

    it('off, shows the chat as it always has: nothing hidden comes through, nothing is marked', async () => {
      vi.mocked(window.clubhouse.chat).readTranscript = vi.fn(async () => transcript());
      await renderSettled(<ChatView agent={dispatcher} />);
      await screen.findByTestId('chat-user-message');
      expect(screen.queryByTestId('chat-explore-group')).not.toBeInTheDocument();
      expect(screen.queryByTestId('chat-group-toggle')).not.toBeInTheDocument();
      expect(screen.queryByTestId('chat-turn-footer')).not.toBeInTheDocument();
      expect(screen.queryByText(/which date/)).not.toBeInTheDocument();
      expect(screen.queryByTestId('chat-debug-mark')).not.toBeInTheDocument();
    });

    it('on, shows tool calls, footers and Clubhouse updates, each marked as debug', async () => {
      await act(async () => { useDispatcherDebugStore.setState({ on: true }); });
      vi.mocked(window.clubhouse.chat).readTranscript = vi.fn(async () => transcript());
      await renderSettled(<ChatView agent={dispatcher} />);
      await screen.findByTestId('chat-explore-group');
      expect(screen.getByTestId('chat-group-toggle')).toHaveTextContent('Made 3 tool calls');
      expect(screen.getByTestId('chat-turn-footer')).toBeInTheDocument();
      expect(screen.getByText(/webapp-lead needs_user: which date\?/)).toBeInTheDocument();
      const marks = screen.getAllByTestId('chat-debug-mark');
      expect(marks.length).toBeGreaterThanOrEqual(4);
      expect(marks[0]).toHaveTextContent('Debug · hidden from the chat');
      // The person's own message isn't marked.
      const own = screen.getAllByTestId('chat-user-message')[0].closest('[data-testid="chat-stream-block"]')!;
      expect(within(own as HTMLElement).queryByTestId('chat-debug-mark')).not.toBeInTheDocument();
    });

    it('marks nothing in any other agent\'s chat', async () => {
      await act(async () => { useDispatcherDebugStore.setState({ on: true }); });
      vi.mocked(window.clubhouse.chat).readTranscript = vi.fn(async () => transcript());
      await renderSettled(<ChatView agent={agent} />);
      await screen.findByTestId('chat-explore-group');
      expect(screen.queryByTestId('chat-debug-mark')).not.toBeInTheDocument();
    });
  });

  it('marks the view context, and keeps canvas cards out of the screen-reader live region', async () => {
    vi.mocked(window.clubhouse.chat).readTranscript = vi.fn(async () => chatFixture('claude', 'conversation'));
    await renderSettled(<><ChatView agent={agent} /><ChatView agent={agent} context="canvas" /></>);
    const views = await screen.findAllByTestId('chat-view');
    expect(views.map((v) => v.getAttribute('data-view-context'))).toEqual(['main', 'canvas']);
    expect(screen.getAllByTestId('chat-live-region')).toHaveLength(1);
  });

  it('offers Show earlier when a tail cut history off, and loads all of it', async () => {
    const events = chatFixture('claude', 'conversation');
    const read = vi.fn(async (_id: string, tail?: number) => (tail ? events.slice(-tail) : events));
    vi.mocked(window.clubhouse.chat).readTranscript = read as typeof window.clubhouse.chat.readTranscript;
    // A tail as long as what comes back counts as cut off.
    await act(async () => { await useChatStore.getState().loadTranscript(FIXTURE_AGENT_ID, 3); });
    await renderSettled(<ChatView agent={agent} context="canvas" />);
    await act(async () => { fireEvent.click(screen.getByTestId('chat-show-earlier')); });
    await waitFor(() => expect(read).toHaveBeenLastCalledWith(FIXTURE_AGENT_ID, undefined));
    await waitFor(() => expect(screen.queryByTestId('chat-show-earlier')).not.toBeInTheDocument());
  });

  it('a main view keeps state that came from a tail, and Show earlier reads the whole history (#4463)', async () => {
    const read = vi.fn(async () => chatFixture('claude', 'conversation'));
    vi.mocked(window.clubhouse.chat).readTranscript = read;
    await act(async () => { await useChatStore.getState().loadTranscript(FIXTURE_AGENT_ID, 3); });
    expect(useChatStore.getState().partial[FIXTURE_AGENT_ID]).toBe(true);
    read.mockClear();
    await renderSettled(<ChatView agent={agent} />);
    fireEvent.click(await screen.findByTestId('chat-show-earlier'));
    await waitFor(() => expect(read).toHaveBeenCalledWith(FIXTURE_AGENT_ID, undefined));
    expect(read).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(screen.queryByTestId('chat-show-earlier')).not.toBeInTheDocument());
  });

  it('disables an approval in every view while one view\'s answer is in flight, and sends it once', async () => {
    const events = chatFixture('codex', 'approval');
    vi.mocked(window.clubhouse.chat).readTranscript = vi.fn(async () => events);
    let finish!: () => void;
    const respond = vi.fn(() => new Promise<void>((r) => { finish = r; }));
    vi.mocked(window.clubhouse.chat).respondPermission = respond;
    await renderSettled(<><ChatView agent={agent} /><ChatView agent={agent} context="canvas" /></>);
    const cards = await screen.findAllByTestId('chat-permission');
    expect(cards).toHaveLength(2);
    const [first, second] = cards.map((c) => allowIn(c));
    await act(async () => { fireEvent.click(first); });
    await waitFor(() => expect(second).toBeDisabled());
    await act(async () => { fireEvent.click(second); });
    expect(respond).toHaveBeenCalledTimes(1);
    await act(async () => { finish(); });
  });

  it('loads the transcript and applies live events on top', async () => {
    const events = chatFixture('codex', 'approval');
    const live = events.pop()!;
    vi.mocked(window.clubhouse.chat).readTranscript = vi.fn(async () => events);
    await renderSettled(<ChatView agent={agent} />);
    await screen.findByTestId('chat-permission');
    expect(window.clubhouse.chat.readTranscript).toHaveBeenCalledWith(FIXTURE_AGENT_ID, CHAT_TRANSCRIPT_TAIL);
    act(() => { useChatStore.getState().applyEvent(live); });
    expect(screen.getByTestId('pane-status')).toHaveTextContent('Needs you');
  });

  it('sends through the chat API', async () => {
    vi.mocked(window.clubhouse.chat).readTranscript = vi.fn(async () => chatFixture('claude', 'conversation'));
    const sendMessage = vi.fn(async () => ({ delivery: 'prompt' as const }));
    vi.mocked(window.clubhouse.chat).sendMessage = sendMessage;
    await renderSettled(<ChatView agent={agent} />);
    await screen.findByTestId('chat-turn-footer');
    typePrompt(screen.getByLabelText('Message'), 'hi');
    await act(async () => { fireEvent.keyDown(screen.getByLabelText('Message'), { key: 'Enter' }); });
    await waitFor(() => expect(sendMessage).toHaveBeenCalledWith(FIXTURE_AGENT_ID, 'hi', 'auto'));
  });
});

describe('ChatView review fixes', () => {
  it('keeps the draft while an approval is pinned above the composer', async () => {
    const actions = makeActions();
    const before = chatFixture('claude', 'approval').filter((e) => e.type !== 'permission_request' && !(e.type === 'session_state' && e.data.state === 'waiting_permission'));
    const { rerender } = await renderSettled(<ChatViewBody agent={agent} state={fold(before)} actions={actions} providerName="P" />);
    typePrompt(screen.getByLabelText('Message'), 'half-written thought');
    const pending = chatFixture('claude', 'approval');
    await act(async () => { rerender(<ChatViewBody agent={agent} state={fold(pending)} actions={actions} providerName="P" />); });
    expect(promptSource(screen.getByLabelText('Message'))).toBe('half-written thought');
    await act(async () => { rerender(<ChatViewBody agent={agent} state={fold(extend(pending, { type: 'permission_resolved', data: { requestId: 'perm-1', decision: 'allow', by: 'user' } }))} actions={actions} providerName="P" />); });
    expect(promptSource(screen.getByLabelText('Message'))).toBe('half-written thought');
  });

  it('puts the text back when a message fails to send', async () => {
    const actions = makeActions();
    actions.send.mockResolvedValueOnce(null);
    await renderState(fold(chatFixture('claude', 'conversation')), actions);
    typePrompt(screen.getByLabelText('Message'), 'try this');
    await act(async () => { fireEvent.keyDown(screen.getByLabelText('Message'), { key: 'Enter' }); });
    await waitFor(() => expect(promptSource(screen.getByLabelText('Message'))).toBe('try this'));
  });

  it('opens a second pending question unlocked', async () => {
    const actions = makeActions();
    const q = (id: string) => ({ type: 'question' as const, data: { requestId: id, questions: [{ id: 'x', prompt: `Question ${id}`, options: [{ id: 'a', label: 'A' }, { id: 'b', label: 'B' }], allowFreeText: false }] } });
    const base = chatFixture('codex', 'conversation');
    const two = extend(base, q('q-a'), q('q-b'));
    const { rerender } = await renderSettled(<ChatViewBody agent={agent} state={fold(two)} actions={actions} providerName="P" />);
    await act(async () => { fireEvent.click(screen.getByText('A')); });
    expect(actions.answerQuestion).toHaveBeenCalledWith('q-a', { x: 'a' });
    await act(async () => { rerender(<ChatViewBody agent={agent} state={fold(extend(two, { type: 'question_resolved', data: { requestId: 'q-a', answers: { x: 'a' } } }))} actions={actions} providerName="P" />); });
    expect(screen.getByTestId('chat-question')).toHaveTextContent('Question q-b');
    expect(screen.getByText('B').closest('button')).not.toBeDisabled();
    await act(async () => { fireEvent.click(screen.getByText('B')); });
    expect(actions.answerQuestion).toHaveBeenLastCalledWith('q-b', { x: 'b' });
  });

  it('caps the dock so a tall question request keeps the transcript in view (#2412)', async () => {
    const actions = makeActions();
    const long = 'A long option description that runs well past a single line at the dock width.'.repeat(3);
    const questions = Array.from({ length: 6 }, (_, i) => ({
      id: `q${i}`,
      prompt: `Question ${i}`,
      allowFreeText: false,
      options: ['a', 'b', 'c'].map((id) => ({ id, label: `${i}${id}`, description: long })),
    }));
    const state = fold(extend(chatFixture('codex', 'conversation'), { type: 'question', data: { requestId: 'q-tall', questions } }));
    await renderSettled(<ChatViewBody agent={agent} state={state} actions={actions} providerName="P" />);
    const dock = screen.getByTestId('chat-dock');
    expect(screen.getByTestId('chat-pinned-approval')).toHaveClass('max-h-[min(40vh,320px)]');
    // A question's card scrolls the region, so the region stays a plain block: a flex column would shrink the card instead.
    expect(screen.getByTestId('chat-pinned-approval')).not.toHaveClass('flex-col');
    expect(dock).toHaveClass('max-h-[70%]');
    expect(screen.getByTestId('chat-composer').parentElement?.parentElement).toHaveClass('flex-shrink-0');
    // The card shrinks inside the cap.
    expect(screen.getByTestId('chat-question')).toHaveClass('min-h-0');
    expect(dock).toContainElement(screen.getByText('Send answer'));
    expect(screen.getByTestId('chat-question-step')).toHaveTextContent('1 of 6');
  });

  it('lets a pinned permission take more of the column, so the chat shrinks before its request text does (#3606)', async () => {
    (await renderFixture('codex', 'approval'));
    const dock = screen.getByTestId('chat-dock');
    expect(dock).toHaveClass('max-h-[85%]');
    expect(dock).not.toHaveClass('max-h-[70%]');
    // The card's body is capped (and floored at 48px) inside the card; the region isn't capped on top of that.
    expect(screen.getByTestId('chat-pinned-approval')).not.toHaveClass('max-h-[min(40vh,320px)]');
    expect(screen.getByTestId('chat-pinned-approval')).toHaveClass('flex-col');
    expect(within(screen.getByTestId('chat-pinned-approval')).getByTestId('chat-permission-body').className).toMatch(/min-h-\[48px\].*max-h-\[calc\(min\(40vh,320px\)/);
  });

  it('leaves the composer uncapped so its toolbar and menus are never clipped', async () => {
    (await renderFixture('codex', 'conversation'));
    expect(screen.getByTestId('chat-dock')).not.toHaveClass('max-h-[60%]');
  });

  it('unlocks the approval card when the answer fails', async () => {
    const actions = makeActions();
    let finishAnswer!: (ok: boolean) => void;
    actions.respondPermission.mockImplementationOnce(() => new Promise(resolve => { finishAnswer = resolve; }));
    await renderState(fold(chatFixture('codex', 'approval')), actions);
    const card = screen.getByTestId('chat-permission');
    await act(async () => { fireEvent.keyDown(card, { key: 'Enter' }); });
    expect(allowIn(card)).toBeDisabled();
    await act(async () => { finishAnswer(false); });
    await waitFor(() => expect(allowIn(card)).not.toBeDisabled());
    await act(async () => { fireEvent.keyDown(card, { key: 'Enter' }); });
    expect(actions.respondPermission).toHaveBeenCalledTimes(2);
  });

  it('takes number keys and Esc while an option button has focus', async () => {
    const { actions } = (await renderFixture('codex', 'approval'));
    const button = allowIn(screen.getByTestId('chat-permission'));
    button.focus();
    await act(async () => { fireEvent.keyDown(button, { key: '2' }); });
    expect(actions.respondPermission).toHaveBeenCalledWith('perm-1', 'acceptForSession');
  });

  it('answers questions from the keyboard', async () => {
    const { actions } = (await renderFixture('codex', 'plan'));
    const card = screen.getByTestId('chat-question');
    await act(async () => { fireEvent.keyDown(card, { key: '2' }); });
    await act(async () => { fireEvent.keyDown(card, { key: 'Enter' }); });
    expect(actions.answerQuestion).toHaveBeenCalledWith('q-1', { tooltips: 'both' });
  });

  it('announces a finished reply in a polite live region', async () => {
    (await renderFixture('claude', 'conversation'));
    const region = screen.getByTestId('chat-live-region');
    expect(region).toHaveAttribute('aria-live', 'polite');
    expect(region).toHaveTextContent('Want me to move the orchestrator chip');
  });

  it('keeps the live region quiet while a reply streams', async () => {
    const events = chatFixture('claude', 'conversation');
    const firstChunk = events.findIndex((e) => e.type === 'agent_message_chunk');
    await renderState(fold(events.slice(0, firstChunk + 1)));
    expect(screen.getByTestId('chat-live-region')).toBeEmptyDOMElement();
  });
});

describe('ChatView agent details', () => {
  beforeEach(() => { useAgentDetailsStore.setState({ open: false, settingsOpen: false, focus: null }); });

  it('hides the details column below 640px of pane, and brings it back when there is room', async () => {
    const observers: Array<{ cb: ResizeObserverCallback; el?: Element }> = [];
    const Orig = globalThis.ResizeObserver;
    globalThis.ResizeObserver = class {
      private o: { cb: ResizeObserverCallback; el?: Element };
      constructor(cb: ResizeObserverCallback) { this.o = { cb }; observers.push(this.o); }
      observe(el: Element) { this.o.el = el; }
      disconnect() {}
      unobserve() {}
    } as unknown as typeof ResizeObserver;
    const resizePane = async (width: number) => act(async () => {
      for (const o of observers) {
        if (o.el?.getAttribute('data-testid') === 'chat-view') o.cb([{ contentRect: { width } } as ResizeObserverEntry], {} as ResizeObserver);
      }
    });
    try {
      await act(async () => { useAgentDetailsStore.setState({ open: true }); });
      (await renderFixture('claude', 'conversation'));
      expect(screen.getByTestId('agent-details')).toBeInTheDocument();
      await resizePane(560);
      expect(screen.queryByTestId('agent-details')).not.toBeInTheDocument();
      // Still "open": it comes back when the pane is wide again.
      expect(useAgentDetailsStore.getState().open).toBe(true);
      await resizePane(1100);
      expect(screen.getByTestId('agent-details')).toBeInTheDocument();
    } finally {
      globalThis.ResizeObserver = Orig;
    }
  });

  it('shows and hides the details column from the toolbar, with every available card collapsed', async () => {
    (await renderFixture('claude', 'conversation'));
    expect(screen.queryByTestId('agent-details')).not.toBeInTheDocument();
    await act(async () => { fireEvent.click(screen.getByTestId('agent-details-toggle')); });
    const column = screen.getByTestId('agent-details');
    for (const id of ['settings', 'changes', 'subagents', 'actions', 'skills-mcp', 'session']) {
      expect(within(column).getByTestId(`details-card-${id}`)).not.toHaveAttribute('data-open');
    }
    for (const id of ['canvases', 'context', 'helpers', 'mcp', 'provider-skills']) {
      expect(within(column).queryByTestId(`details-card-${id}`)).not.toBeInTheDocument();
    }
    // The column sits beside the conversation, not over it.
    expect(column.parentElement).toBe(screen.getByTestId('chat-stream').closest('[data-testid="chat-view"] > div:last-child'));
    await act(async () => { fireEvent.click(screen.getByTestId('agent-details-toggle')); });
    expect(screen.queryByTestId('agent-details')).not.toBeInTheDocument();
  });

  it('opens the last turn\'s changes in the Changes card', async () => {
    window.clubhouse.chat.listCheckpoints = vi.fn(async () => [{ sessionId: 's', turnId: 't1', startedAt: 1, start: 'a', end: 'b' }]);
    window.clubhouse.chat.getChanges = vi.fn(async () => ({ available: true, files: [{ path: 'src/a.ts', status: 'modified' as const, additions: 1, deletions: 0, binary: false }] }));
    (await renderFixture('claude', 'conversation'));
    await act(async () => { fireEvent.click(screen.getByTestId('agent-details-toggle')); });
    await act(async () => { fireEvent.click(screen.getByTestId('details-card-changes-toggle')); });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Last turn' })); });
    expect(await screen.findByText('a.ts')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Revert last turn…' })).toBeInTheDocument();
  });

  it('shows the session model and plan limits in the Session card', async () => {
    (await renderFixture('claude', 'conversation'));
    await act(async () => { fireEvent.click(screen.getByTestId('agent-details-toggle')); });
    await act(async () => { fireEvent.click(screen.getByTestId('details-card-session-toggle')); });
    const card = screen.getByTestId('details-card-session');
    expect(card).toHaveTextContent('Runs on');
    expect(card).toHaveTextContent('Plan limits');
  });

  it('opens the Changes review from Review changes and goes back to Chat', async () => {
    await act(async () => { useProjectStore.setState({ projects: [{ id: 'proj-1', name: 'p', path: '/proj' } as never] }); });
    window.clubhouse.git.branchChanges = vi.fn(async () => ({
      available: true, branch: 'gallant-swift/rows', base: 'main', ahead: 1, uncommitted: 0,
      files: [{ path: 'src/a.ts', status: 'modified' as const, additions: 3, deletions: 1, binary: false }],
    }));
    window.clubhouse.git.info = vi.fn(async () => ({ status: [] }));
    window.clubhouse.git.branchLog = vi.fn(async () => []);
    window.clubhouse.git.pullRequestInfo = vi.fn(async () => ({ available: true, hasRemote: false }));
    window.clubhouse.git.branchFilePatch = vi.fn(async () => ({ patch: '' }));
    try {
      (await renderFixture('claude', 'conversation'));
      await act(async () => { fireEvent.click(screen.getByTestId('agent-details-toggle')); });
      await act(async () => { fireEvent.click(screen.getByTestId('details-card-changes-toggle')); });
      await act(async () => { fireEvent.click(await screen.findByTestId('details-review-all')); });
      expect(await screen.findByTestId('changes-review')).toBeInTheDocument();
      expect(screen.getByTestId('view-changes')).toHaveAttribute('aria-pressed', 'true');
      await act(async () => { fireEvent.click(screen.getByRole('radio', { name: 'Chat' })); });
      expect(screen.queryByTestId('changes-review')).not.toBeInTheDocument();
    } finally {
      await act(async () => { useProjectStore.setState({ projects: [] }); });
      await act(async () => { useAgentDetailsStore.setState({ review: {} }); });
    }
  });

  it('says the agent needs you while the review is showing, with the way back', async () => {
    await act(async () => { useProjectStore.setState({ projects: [{ id: 'proj-1', name: 'p', path: '/proj' } as never] }); });
    window.clubhouse.git.branchChanges = vi.fn(async () => ({ available: true, base: 'main', files: [] }));
    window.clubhouse.git.info = vi.fn(async () => ({ status: [] }));
    window.clubhouse.git.branchLog = vi.fn(async () => []);
    window.clubhouse.git.pullRequestInfo = vi.fn(async () => ({ available: true, hasRemote: false }));
    await act(async () => { useAgentDetailsStore.setState({ review: { [agent.id]: true } }); });
    try {
      (await renderFixture('claude', 'approval'));
      expect(await screen.findByTestId('changes-review')).toBeInTheDocument();
      expect(screen.getByTestId('review-needs-you')).toHaveTextContent('Needs you');
      await act(async () => { fireEvent.click(screen.getByTestId('review-back-to-chat')); });
      expect(screen.queryByTestId('changes-review')).not.toBeInTheDocument();
      expect(screen.getByTestId('chat-permission-feedback')).toBeInTheDocument();
    } finally {
      await act(async () => { useProjectStore.setState({ projects: [] }); });
      await act(async () => { useAgentDetailsStore.setState({ review: {} }); });
    }
  });

  it('is not offered in popouts or canvas cards', async () => {
    const state = fold(chatFixture('claude', 'conversation'));
    const { rerender } = await renderSettled(<ChatViewBody agent={agent} state={state} actions={makeActions()} context="popout" />);
    expect(screen.queryByTestId('agent-details-toggle')).not.toBeInTheDocument();
    await act(async () => { rerender(<ChatViewBody agent={agent} state={state} actions={makeActions()} context="canvas" />); });
    expect(screen.queryByTestId('agent-details-toggle')).not.toBeInTheDocument();
  });
});

describe('ChatView permission extras', () => {
  it('sends a denial message when the driver carries one', async () => {
    const { actions } = (await renderFixture('claude', 'approval'));
    const input = screen.getByTestId('chat-permission-feedback');
    expect(input).toHaveAttribute('placeholder', 'Deny, and tell gallant-swift what to do instead…');
    await act(async () => { fireEvent.change(input, { target: { value: 'Use the existing validator instead' } }); });
    await act(async () => { fireEvent.keyDown(input, { key: 'Enter' }); });
    expect(actions.respondPermission).toHaveBeenCalledWith('perm-1', 'deny', { message: 'Use the existing validator instead' });
  });

  it('attaches the message when the reject option is clicked, and not to an approval', async () => {
    const a1 = makeActions();
    const r1 = (await renderFixture('claude', 'approval', a1));
    await act(async () => { fireEvent.change(screen.getByTestId('chat-permission-feedback'), { target: { value: 'No network' } }); });
    await act(async () => { fireEvent.click(screen.getByText('Deny')); });
    expect(a1.respondPermission).toHaveBeenCalledWith('perm-1', 'deny', { message: 'No network' });
    r1.unmount();

    const a2 = makeActions();
    (await renderFixture('claude', 'approval', a2));
    await act(async () => { fireEvent.change(screen.getByTestId('chat-permission-feedback'), { target: { value: 'ignored' } }); });
    await act(async () => { fireEvent.click(screen.getByText('Allow')); });
    expect(a2.respondPermission).toHaveBeenCalledWith('perm-1', 'allow');
  });

  it.each([['codex', {}], ['copilot', FEWER_CAPABILITIES]] as const)('offers no message field when the driver does not report it (%s)', async (p, caps) => {
    (await renderFixture(p, 'approval', makeActions(), caps));
    expect(screen.queryByTestId('chat-permission-feedback')).not.toBeInTheDocument();
  });

  it('approves an edited plan with updatedInput', async () => {
    const { actions } = (await renderFixture('claude', 'plan'));
    await act(async () => { fireEvent.click(screen.getByText('Edit plan')); });
    const editor = screen.getByLabelText('Edit the plan');
    await act(async () => { fireEvent.change(editor, { target: { value: '1. Only the row layout.' } }); });
    expect(screen.getByText('Approving sends your edited plan.')).toBeInTheDocument();
    await act(async () => { fireEvent.click(screen.getByText('Allow')); });
    expect(actions.respondPermission).toHaveBeenCalledWith('perm-plan', 'allow', {
      updatedInput: { plan: '1. Only the row layout.', permissionMode: 'acceptEdits' },
    });
  });

  it('approves an unedited plan without extras', async () => {
    const { actions } = (await renderFixture('claude', 'plan'));
    await act(async () => { fireEvent.click(screen.getByText('Edit plan')); });
    await act(async () => { fireEvent.click(screen.getByText('Allow')); });
    expect(actions.respondPermission).toHaveBeenCalledWith('perm-plan', 'allow');
  });

  it('sends plan feedback with the reject option', async () => {
    const { actions } = (await renderFixture('claude', 'plan'));
    const input = screen.getByTestId('chat-permission-feedback');
    expect(input).toHaveAttribute('placeholder', 'Deny, and tell gallant-swift what to change…');
    await act(async () => { fireEvent.change(input, { target: { value: 'Also cover the canvas view' } }); });
    await act(async () => { fireEvent.keyDown(input, { key: 'Enter' }); });
    expect(actions.respondPermission).toHaveBeenCalledWith('perm-plan', 'deny', { message: 'Also cover the canvas view' });
  });

  it('hides plan editing when the driver carries no updatedInput', async () => {
    const state = fold(chatFixture('claude', 'plan'));
    await renderState({ ...state, capabilities: { ...state.capabilities!, permissionExtras: { denyMessage: true, updatedInput: false } } });
    expect(screen.queryByText('Edit plan')).not.toBeInTheDocument();
    expect(screen.getByTestId('chat-permission-feedback')).toBeInTheDocument();
  });

  it('leaves typed digits in the message field', async () => {
    const { actions } = (await renderFixture('claude', 'approval'));
    const input = screen.getByTestId('chat-permission-feedback');
    await act(async () => { fireEvent.change(input, { target: { value: '3 reasons' } }); });
    await act(async () => { fireEvent.keyDown(input, { key: '3' }); });
    expect(actions.respondPermission).not.toHaveBeenCalled();
  });

  it.each(['1', 'Enter', 'Escape'])('pauses the %s shortcut while a message is typed, so it is not thrown away', async (key) => {
    const { actions } = (await renderFixture('claude', 'approval'));
    const card = screen.getByTestId('chat-permission');
    await act(async () => { fireEvent.change(screen.getByTestId('chat-permission-feedback'), { target: { value: 'Use pnpm' } }); });
    expect(screen.getByTestId('chat-permission-shortcuts-paused')).toBeInTheDocument();
    await act(async () => { fireEvent.keyDown(card, { key }); });
    expect(actions.respondPermission).not.toHaveBeenCalled();

    await act(async () => { fireEvent.change(screen.getByTestId('chat-permission-feedback'), { target: { value: '' } }); });
    await act(async () => { fireEvent.keyDown(card, { key: '1' }); });
    expect(actions.respondPermission).toHaveBeenCalledWith('perm-1', 'allow');
  });

  it('pauses shortcuts while the plan has unsent edits', async () => {
    const { actions } = (await renderFixture('claude', 'plan'));
    await act(async () => { fireEvent.click(screen.getByText('Edit plan')); });
    await act(async () => { fireEvent.change(screen.getByLabelText('Edit the plan'), { target: { value: '1. Smaller plan.' } }); });
    await act(async () => { fireEvent.keyDown(screen.getByTestId('chat-permission'), { key: 'Escape' }); });
    expect(actions.respondPermission).not.toHaveBeenCalled();
  });

  it('focuses the editor and reports it expanded when Edit plan opens it', async () => {
    (await renderFixture('claude', 'plan'));
    const toggle = screen.getByText('Edit plan');
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    await act(async () => { fireEvent.click(toggle); });
    expect(screen.getByText('Hide plan editor')).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByLabelText('Edit the plan')).toHaveFocus();
  });

  it('will not approve a cleared plan, and can restore it', async () => {
    const { actions } = (await renderFixture('claude', 'plan'));
    await act(async () => { fireEvent.click(screen.getByText('Edit plan')); });
    await act(async () => { fireEvent.change(screen.getByLabelText('Edit the plan'), { target: { value: '   ' } }); });
    expect(screen.getByText("The plan is empty, so it can't be approved.")).toBeInTheDocument();
    const allow = screen.getByText('Allow').closest('button')!;
    expect(allow).toBeDisabled();
    await act(async () => { fireEvent.keyDown(screen.getByTestId('chat-permission'), { key: 'Enter' }); });
    expect(actions.respondPermission).not.toHaveBeenCalled();
    // Rejecting still works with an empty editor.
    expect(screen.getByText('Deny').closest('button')).not.toBeDisabled();

    await act(async () => { fireEvent.click(screen.getByText('Restore original')); });
    expect(allow).not.toBeDisabled();
    await act(async () => { fireEvent.click(allow); });
    expect(actions.respondPermission).toHaveBeenCalledWith('perm-plan', 'allow');
  });
});

describe('ChatView login banner', () => {
  it('offers the terminal when the CLI reports it needs a login', async () => {
    const events = extend(chatFixture('codex', 'conversation'), { type: 'error', data: { code: 'auth_required', message: 'Not logged in', fatal: true } });
    const onSwitchToTerminal = vi.fn();
    await renderSettled(<ChatViewBody agent={agent} state={fold(events)} actions={makeActions()} providerName="Codex" onSwitchToTerminal={onSwitchToTerminal} />);
    expect(screen.getByTestId('chat-login-banner')).toHaveTextContent('This CLI needs you to log in.');
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Switch to CLI to log in' })); });
    expect(onSwitchToTerminal).toHaveBeenCalled();
  });
});

describe('compound actions stop when their first step fails (#2057)', () => {
  it('sends after a successful interrupt (Stop & send)', async () => {
    const { actions } = (await renderFixture('copilot', 'steer', makeActions(), FEWER_CAPABILITIES));
    typePrompt(screen.getByLabelText('Message'), 'Skip the tests');
    await act(async () => { fireEvent.click(screen.getByTestId('chat-send-primary')); });
    await waitFor(() => expect(actions.send).toHaveBeenCalledWith('Skip the tests', 'auto'));
    expect(actions.interrupt).toHaveBeenCalledTimes(1);
  });

  it('does not send when the interrupt fails, and puts the draft back', async () => {
    const actions = makeActions();
    actions.interrupt.mockResolvedValueOnce(false);
    (await renderFixture('copilot', 'steer', actions, FEWER_CAPABILITIES));
    typePrompt(screen.getByLabelText('Message'), 'Skip the tests');
    await act(async () => { fireEvent.click(screen.getByTestId('chat-send-primary')); });
    await waitFor(() => expect(actions.interrupt).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(promptSource(screen.getByLabelText('Message'))).toBe('Skip the tests'));
    expect(actions.send).not.toHaveBeenCalled();
  });

  it('implements the plan after a successful level change', async () => {
    const { actions } = (await renderFixture('copilot', 'plan', makeActions(), FEWER_CAPABILITIES));
    await act(async () => { fireEvent.click(screen.getByText('Use Ask first for this session and implement')); });
    await waitFor(() => expect(actions.send).toHaveBeenCalledWith('Implement the plan.', 'auto'));
    expect(actions.setLevel).toHaveBeenCalledWith('ask', expect.any(String));
  });

  it('does not implement the plan when the level change fails', async () => {
    const actions = makeActions();
    actions.setLevel.mockResolvedValueOnce(false);
    (await renderFixture('copilot', 'plan', actions, FEWER_CAPABILITIES));
    await act(async () => { fireEvent.click(screen.getByText('Use Ask first for this session and implement')); });
    await waitFor(() => expect(actions.setLevel).toHaveBeenCalledWith('ask', expect.any(String)));
    // Let the failed level change settle and the handler finish before checking it didn't send.
    await act(async () => {
      await actions.setLevel.mock.results[0].value;
      for (let i = 0; i < 12; i++) await Promise.resolve();
    });
    expect(actions.send).not.toHaveBeenCalled();
  });
});

describe('slash command output (#2179)', () => {
  const GRID = 'Context Usage\n\n· · · ·   ○ System Prompt           8.9k   (2%)\n· · · ·   ◌ System Tools            6.0k   (2%)';

  it('shows a command\'s laid-out reply as is, keeping its lines and spacing', async () => {
    const events = extend(chatFixture('copilot', 'conversation'),
      { type: 'commands_available', data: { commands: [{ name: 'context', description: 'Show context usage' }] } },
      { type: 'user_message', data: { messageId: 'u-ctx', content: [{ type: 'text', text: '/context' }], source: 'user', delivery: 'prompt' } },
      { type: 'agent_message', data: { messageId: 'm-ctx', text: GRID } },
    );
    await renderState(fold(events));
    const out = screen.getByTestId('chat-command-output');
    expect(out.tagName).toBe('PRE');
    expect(out.textContent).toBe(GRID);
    // Ordinary replies in the same conversation still render as markdown.
    expect(screen.getAllByTestId('chat-agent-message').length).toBeGreaterThan(1);
    expect(screen.getAllByTestId('chat-command-output')).toHaveLength(1);
  });
});

describe('context beside model and effort (#2790)', () => {
  afterEach(() => {
    cleanup(); useProjectStore.setState({ projects: [] }); });

  it('gives the composer what the session reports and the saved next-start choice', async () => {
    await act(async () => { useProjectStore.setState({ projects: [{ id: 'proj-1', name: 'p', path: '/work/p' }] as never }); });
    window.clubhouse.agent.getDurableConfig = vi.fn(async () => ({ id: FIXTURE_AGENT_ID, contextWindow: '500000' })) as never;
    const state = { ...fold(chatFixture('claude', 'conversation')), contextLimits: { effectiveTokens: 300000, compactAtTokens: null, reservedTokens: null } };
    await renderState(state);
    await waitFor(() => expect(screen.getByTestId('chat-model-pill').getAttribute('title')).toContain('Context 300K. Next start 500K'));
    expect(window.clubhouse.agent.getDurableConfig).toHaveBeenCalledWith('/work/p', FIXTURE_AGENT_ID);
    // Not managed: its Settings page locks context while it runs, so no link that leads nowhere.
    await act(async () => { fireEvent.click(screen.getByTestId('chat-model-pill')); });
    expect(screen.queryByTestId('chat-model-menu-context-open')).toBeNull();
  });

  it('links a managed agent to its Settings page from the main view only', async () => {
    await act(async () => { useProjectStore.setState({ projects: [{ id: 'proj-1', name: 'p', path: '/work/p' }] as never }); });
    window.clubhouse.agent.getDurableConfig = vi.fn(async () => ({ id: FIXTURE_AGENT_ID, managed: true, contextWindow: '500000' })) as never;
    const state = { ...fold(chatFixture('claude', 'conversation')), contextLimits: { effectiveTokens: 300000, compactAtTokens: null, reservedTokens: null } };
    const { unmount } = await renderState(state);
    await waitFor(() => expect(screen.getByTestId('chat-model-pill').getAttribute('title')).toContain('Next start 500K'));
    await act(async () => { fireEvent.click(screen.getByTestId('chat-model-pill')); });
    await waitFor(() => expect(screen.getByTestId('chat-model-menu-context-open')).toBeInTheDocument());
    unmount();
    await renderSettled(<ChatViewBody agent={agent} state={state} actions={makeActions()} providerName="Provider" context="canvas" />);
    await waitFor(() => expect(screen.getByTestId('chat-model-pill').getAttribute('title')).toContain('Next start 500K'));
    await act(async () => { fireEvent.click(screen.getByTestId('chat-model-pill')); });
    expect(screen.queryByTestId('chat-model-menu-context-open')).toBeNull();
  });
});

describe('a queue of approvals answers the request the user acted on (#3606)', () => {
  const SECOND = {
    requestId: 'perm-2',
    title: 'Run the tests',
    toolName: 'Bash',
    rawInput: { command: 'npm test' },
    options: [
      { optionId: 'run', name: 'Run', label: 'Run once', kind: 'allow_once' as const },
      { optionId: 'run-always', name: 'Always', label: 'Always allow tests', scope: 'npm test', kind: 'allow_always' as const },
      { optionId: 'skip', name: 'Skip', label: 'Skip', kind: 'reject_once' as const },
    ],
  };
  const queue = () => extend(chatFixture('codex', 'approval'), { type: 'permission_request', data: SECOND });
  const resolved = (events: ChatEvent[], requestId: string) =>
    extend(events, { type: 'permission_resolved', data: { requestId, decision: 'allow', by: 'user' } });
  const pinnedCard = () => within(screen.getByTestId('chat-pinned-approval')).getByTestId('chat-permission');
  const pinnedOption = (kind: string) => pinnedCard().querySelector<HTMLElement>(`[data-option-kind="${kind}"]`)!;

  it('a click aimed at the head request does not answer the one that takes its place', async () => {
    const events = queue();
    const { actions, rerender } = await renderState(fold(events));
    const oldButton = pinnedOption('allow_once');
    expect(screen.getByTestId('chat-permission')).toHaveAttribute('data-request-id', 'perm-1');
    await act(async () => { fireEvent.click(oldButton); });
    expect(actions.respondPermission).toHaveBeenCalledExactlyOnceWith('perm-1', 'accept');
    await act(async () => { rerender(<ChatViewBody agent={agent} state={fold(resolved(events, 'perm-1'))} actions={actions} />); });
    expect(screen.getByTestId('chat-permission')).toHaveAttribute('data-request-id', 'perm-2');
    // The second press of a double click lands on the old element's position, not on the old element.
    await act(async () => { fireEvent.click(oldButton); });
    expect(actions.respondPermission).toHaveBeenCalledTimes(1);
    // An activation of the new card answers the new request, once.
    await act(async () => { fireEvent.click(pinnedOption('allow_always')); });
    expect(actions.respondPermission).toHaveBeenCalledTimes(2);
    expect(actions.respondPermission).toHaveBeenLastCalledWith('perm-2', 'run-always');
  });

  it('a double click answers at most one request: the second press is not a click on the next card', async () => {
    const events = queue();
    const { actions, rerender } = await renderState(fold(events));
    await act(async () => { fireEvent.click(pinnedOption('allow_once'), { detail: 1 }); });
    await act(async () => { rerender(<ChatViewBody agent={agent} state={fold(resolved(events, 'perm-1'))} actions={actions} />); });
    expect(screen.getByTestId('chat-permission')).toHaveAttribute('data-request-id', 'perm-2');
    await act(async () => { fireEvent.click(pinnedOption('allow_once'), { detail: 2 }); });
    expect(actions.respondPermission).toHaveBeenCalledExactlyOnceWith('perm-1', 'accept');
    // A fresh click, and keyboard activation (detail 0), still answer it.
    await act(async () => { fireEvent.click(pinnedOption('allow_once'), { detail: 1 }); });
    expect(actions.respondPermission).toHaveBeenLastCalledWith('perm-2', 'run');
    expect(actions.respondPermission).toHaveBeenCalledTimes(2);
  });

  it('refuses an answer for a request that stopped waiting, before the view has redrawn', async () => {
    const events = chatFixture('codex', 'approval');
    await act(async () => { useChatStore.setState({ agents: {}, loading: {}, partial: {}, loaded: {}, answering: {} }); });
    vi.mocked(window.clubhouse.chat).getAgentRuntime = vi.fn(async () => ({ chat: true, chatAvailable: true }));
    vi.mocked(window.clubhouse.chat).readTranscript = vi.fn(async () => events);
    const respond = vi.fn(async () => {});
    vi.mocked(window.clubhouse.chat).respondPermission = respond;
    await renderSettled(<ChatView agent={agent} />);
    await screen.findByTestId('chat-permission');
    const stale = pinnedOption('allow_once');
    // The request resolved elsewhere; its card is still on screen until React redraws.
    await act(async () => {
      useChatStore.getState().applyEvent({ ...events[events.length - 1], seq: events.length + 1, type: 'permission_resolved', data: { requestId: 'perm-1', decision: 'deny', by: 'user' } } as ChatEvent);
      fireEvent.click(stale);
    });
    expect(respond).not.toHaveBeenCalled();
  });

  it('sends one answer per activation and the id of the card it came from, from the keyboard too', async () => {
    const events = queue();
    const { actions, rerender } = await renderState(fold(events));
    const card = screen.getByTestId('chat-permission');
    await act(async () => { fireEvent.keyDown(card, { key: 'Enter' }); });
    await act(async () => { fireEvent.keyDown(card, { key: 'Enter' }); });
    await act(async () => { fireEvent.keyDown(card, { key: '2' }); });
    expect(actions.respondPermission).toHaveBeenCalledExactlyOnceWith('perm-1', 'accept');
    await act(async () => { rerender(<ChatViewBody agent={agent} state={fold(resolved(events, 'perm-1'))} actions={actions} />); });
    // A key aimed at the gone card finds nothing; the next card answers only for itself.
    await act(async () => { fireEvent.keyDown(card, { key: 'Enter' }); });
    expect(actions.respondPermission).toHaveBeenCalledTimes(1);
    await act(async () => { fireEvent.keyDown(screen.getByTestId('chat-permission'), { key: 'Escape' }); });
    expect(actions.respondPermission).toHaveBeenLastCalledWith('perm-2', 'skip');
    expect(actions.respondPermission).toHaveBeenCalledTimes(2);
  });

  it('a failed answer unlocks the same request for a retry, which sends its own id', async () => {
    const events = queue();
    const actions = makeActions();
    actions.respondPermission.mockResolvedValueOnce(false);
    await renderState(fold(events), actions);
    const card = screen.getByTestId('chat-permission');
    await act(async () => { fireEvent.keyDown(card, { key: 'Enter' }); });
    await waitFor(() => expect(allowIn(card)).not.toBeDisabled());
    await act(async () => { fireEvent.click(allowIn(card)); });
    expect(actions.respondPermission.mock.calls).toEqual([['perm-1', 'accept'], ['perm-1', 'accept']]);
    expect(card).toHaveAttribute('data-request-id', 'perm-1');
  });
});

// Settle bridge reads triggered by mount before asserting on the resulting UI.
async function renderSettled(...args: Parameters<typeof render>) {
  let view!: ReturnType<typeof render>;
  await act(async () => { view = render(...args); });
  return view;
}

describe('ChatView paste on a long running session read from the end (#4550 regression)', () => {
  const png = () => new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], 'image.png', { type: 'image/png' });
  const paste = (files: File[]) => fireEvent.paste(screen.getByLabelText('Message'), { clipboardData: { files } });
  const getAgentRuntime = window.clubhouse.chat.getAgentRuntime;
  const readTranscript = window.clubhouse.chat.readTranscript;
  const stageAttachment = window.clubhouse.chat.stageAttachment;
  /** The tail main returns once the run outgrew it: no session_started. */
  const cutPage = (images: boolean) => {
    const events = chatFixture('claude', 'conversation');
    const start = events.find((e) => e.type === 'session_started')!;
    const caps = { ...(start.data as { capabilities: NonNullable<ChatViewState['capabilities']> }).capabilities, images };
    return { events: events.filter((e) => e.type !== 'session_started'), sessionId: start.sessionId, caps };
  };
  const stage = vi.fn(async (_agentId: string, f: File) => ({ id: `staged-${f.name}`, name: f.name, size: f.size, kind: 'image' as const, pasted: true, mimeType: f.type }));
  beforeEach(() => {
    useChatStore.setState({ agents: {}, loading: {}, partial: {}, loaded: {}, answering: {}, live: {} });
    stage.mockClear();
    window.clubhouse.chat.stageAttachment = stage as typeof window.clubhouse.chat.stageAttachment;
  });
  afterEach(() => {
    cleanup();
    window.clubhouse.chat.getAgentRuntime = getAgentRuntime;
    window.clubhouse.chat.readTranscript = readTranscript;
    window.clubhouse.chat.stageAttachment = stageAttachment;
  });
  const serve = (page: ReturnType<typeof cutPage>, sessionId = page.sessionId) => {
    window.clubhouse.chat.readTranscript = vi.fn(async () => page.events);
    window.clubhouse.chat.getAgentRuntime = vi.fn(async () => ({
      chat: true, live: true, chatAvailable: true,
      session: { sessionId, capabilities: page.caps, level: 'ask' as const, levelNames: {}, model: null, models: [], efforts: [], commands: [] },
    }));
  };

  it('takes a pasted image and knows the level when the runtime can take images', async () => {
    serve(cutPage(true));
    await renderSettled(<ChatView agent={agent} />);
    await screen.findByTestId('chat-user-message');
    expect(screen.getByTestId('chat-level-pill')).not.toHaveTextContent('Unknown');
    paste([png()]);
    await screen.findByTestId('chat-attachment');
    expect(stage).toHaveBeenCalledWith(FIXTURE_AGENT_ID, expect.any(File), { imagesAllowed: true });
    expect(screen.queryByTestId('chat-attach-error')).not.toBeInTheDocument();
  });

  it('still refuses a pasted image when the runtime cannot take images', async () => {
    serve(cutPage(false));
    window.clubhouse.chat.stageAttachment = vi.fn(async () => { throw new Error("This agent's chat can't take pasted images"); }) as typeof window.clubhouse.chat.stageAttachment;
    await renderSettled(<ChatView agent={agent} />);
    await screen.findByTestId('chat-user-message');
    paste([png()]);
    expect(await screen.findByTestId('chat-attach-error')).toHaveTextContent("can't take pasted images");
    expect(window.clubhouse.chat.stageAttachment).toHaveBeenCalledWith(FIXTURE_AGENT_ID, expect.any(File), { imagesAllowed: false });
  });

  it('does not allow images from runtime facts about another session', async () => {
    serve(cutPage(true), 'another-session');
    await renderSettled(<ChatView agent={agent} />);
    await screen.findByTestId('chat-user-message');
    expect(screen.getByTestId('chat-level-pill')).toHaveTextContent('Unknown');
    paste([png()]);
    await waitFor(() => expect(stage).toHaveBeenCalledWith(FIXTURE_AGENT_ID, expect.any(File), { imagesAllowed: false }));
  });
});
