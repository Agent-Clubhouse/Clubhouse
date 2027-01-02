/**
 * A streamed reply re-renders the stream, not the rest of the pane (#4463):
 * 100 agent_message_chunk events leave the header, composer and details
 * panel as they were.
 */
import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from 'vitest';
import { AgentDetails } from '../details/LazyAgentDetails';
import { act, render, screen, waitFor } from '@testing-library/react';
import type { Agent } from '../../../../shared/types';
import type { ChatEvent } from '../../../../shared/chat';
import { useChatStore } from '../../../stores/chatStore';
import { useAgentDetailsStore } from '../details/detailsStore';
import { chatFixture, FIXTURE_AGENT_ID } from './fixtures';
import { ChatView } from './ChatView';
import * as chatSession from './useChatSession';
import * as effortWordMod from './effort-word';
import * as sharedChat from '../../../../shared/chat';
import * as viewModel from './view-model';

const renders = vi.hoisted(() => ({ header: 0, composer: 0, details: 0, inlineApproval: 0 }));

vi.mock('./ChatHeader', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./ChatHeader')>();
  return { ...actual, ChatHeader: (props: Parameters<typeof actual.ChatHeader>[0]) => { renders.header++; return actual.ChatHeader(props); } };
});
vi.mock('./Composer', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./Composer')>();
  return { ...actual, Composer: (props: Parameters<typeof actual.Composer>[0]) => { renders.composer++; return actual.Composer(props); } };
});
vi.mock('../details/AgentDetails', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../details/AgentDetails')>();
  return { ...actual, AgentDetails: (props: Parameters<typeof actual.AgentDetails>[0]) => { renders.details++; return actual.AgentDetails(props); } };
});
vi.mock('./InlineApproval', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./InlineApproval')>();
  return { ...actual, InlineApproval: (props: Parameters<typeof actual.InlineApproval>[0]) => { renders.inlineApproval++; return actual.InlineApproval(props); } };
});
// jsdom has no layout, so a pane would measure as narrow and hide details.
vi.mock('../pane/useNarrow', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../pane/useNarrow')>()),
  useNarrow: () => false,
  useShortWindow: () => false,
}));

const agent: Agent = { id: FIXTURE_AGENT_ID, projectId: 'proj-1', name: 'gallant-swift', kind: 'durable', status: 'running', color: 'emerald' };

const readTranscript = window.clubhouse.chat.readTranscript;

beforeAll(() => AgentDetails.preload());

beforeEach(() => {
  useChatStore.setState({ agents: {}, loading: {}, loaded: {}, partial: {}, live: {}, remoteReadReceipts: {} });
  chatSession.useChatDraftStore.setState({ drafts: {}, attachments: {}, pendingSends: {}, failedSends: {}, uncertainDrafts: {} });
  useAgentDetailsStore.setState({ open: true });
});

afterEach(() => {
  window.clubhouse.chat.readTranscript = readTranscript;
});

describe('streaming into the chat pane', () => {
  it('re-renders the stream for 100 chunks and not the header, composer or details', async () => {
    const history = chatFixture('claude', 'conversation');
    window.clubhouse.chat.readTranscript = vi.fn(async () => history);
    render(<ChatView agent={agent} context="main" />);
    await screen.findByTestId('chat-turn-footer');
    expect(screen.getByTestId('chat-view')).toBeInTheDocument();
    const last = history[history.length - 1];
    let seq = last.seq;
    const next = (type: ChatEvent['type'], data: unknown): ChatEvent => ({ ...last, seq: ++seq, ts: last.ts + seq, type, data, turnId: 'streaming-turn' }) as ChatEvent;
    act(() => { useChatStore.getState().applyEvent(next('turn_started', { trigger: 'prompt' })); });
    // Settle what the turn starting changes (the header's working state).
    await act(async () => {});
    const before = { ...renders };
    expect(before.header).toBeGreaterThan(0);
    expect(before.composer).toBeGreaterThan(0);
    expect(before.details).toBeGreaterThan(0);

    for (let i = 0; i < 100; i++) {
      act(() => { useChatStore.getState().applyEvent(next('agent_message_chunk', { messageId: 'streamed', text: `word${i} ` })); });
    }

    // The stream draws once per animation frame.
    await waitFor(() => expect(screen.getByTestId('chat-stream').textContent).toContain('word99'));
    expect(renders.header - before.header).toBe(0);
    expect(renders.composer - before.composer).toBe(0);
    expect(renders.details - before.details).toBe(0);
  });

  it('skips buildAgentMap on non-subagent streamed chunks and rebuilds when subagent work arrives', async () => {
    const history = chatFixture('claude', 'conversation');
    window.clubhouse.chat.readTranscript = vi.fn(async () => history);
    const mapSpy = vi.spyOn(viewModel, 'buildAgentMap');
    try {
      render(<ChatView agent={agent} context="main" />);
      await screen.findByTestId('chat-turn-footer');
      const last = history[history.length - 1];
      let seq = last.seq;
      const next = (type: ChatEvent['type'], data: unknown): ChatEvent =>
        ({ ...last, seq: ++seq, ts: last.ts + seq, type, data, turnId: 'streaming-turn' }) as ChatEvent;
      act(() => { useChatStore.getState().applyEvent(next('turn_started', { trigger: 'prompt' })); });
      await act(async () => {});
      mapSpy.mockClear();

      for (let i = 0; i < 20; i++) {
        act(() => { useChatStore.getState().applyEvent(next('agent_message_chunk', { messageId: 'streamed', text: `chunk${i} ` })); });
      }
      await waitFor(() => expect(screen.getByTestId('chat-stream').textContent).toContain('chunk19'));
      expect(mapSpy).toHaveBeenCalledTimes(0);

      // A subagent item invalidates the cache and triggers buildAgentMap.
      act(() => {
        useChatStore.getState().applyEvent(next('agent_message_chunk', { messageId: 'sub-msg', text: 'hello', subagentId: 'sub-1' }));
      });
      expect(mapSpy).toHaveBeenCalledTimes(1);
    } finally {
      mapSpy.mockRestore();
    }
  });

  it('does not re-render historical inline permissions or questions while streaming chunks', async () => {
    const base = chatFixture('claude', 'conversation');
    const lastBase = base[base.length - 1];
    let seq = lastBase.seq;
    const make = (type: ChatEvent['type'], data: unknown, turnId?: string): ChatEvent =>
      ({ ...lastBase, seq: ++seq, ts: lastBase.ts + seq, type, data, ...(turnId ? { turnId } : {}) }) as ChatEvent;
    const history: ChatEvent[] = [
      ...base,
      make('permission_request', { requestId: 'p-1', title: 'Run git status', options: [{ optionId: 'allow', label: 'Allow', kind: 'allow_once' }] }),
      make('permission_resolved', { requestId: 'p-1', decision: 'allow' }),
      make('question', { requestId: 'q-1', questions: [{ id: 'k', header: 'Choice', prompt: 'Pick one', options: [{ label: 'A' }] }] }),
      make('question_resolved', { requestId: 'q-1', answers: { k: 'A' } }),
    ];
    window.clubhouse.chat.readTranscript = vi.fn(async () => history);
    render(<ChatView agent={agent} context="main" />);
    await screen.findByText('Run git status');

    act(() => { useChatStore.getState().applyEvent(make('turn_started', { trigger: 'prompt' }, 'streaming-turn')); });
    await act(async () => {});
    const beforeInline = renders.inlineApproval;
    expect(beforeInline).toBeGreaterThanOrEqual(2);

    for (let i = 0; i < 20; i++) {
      act(() => { useChatStore.getState().applyEvent(make('agent_message_chunk', { messageId: 'streamed', text: `tok${i} ` }, 'streaming-turn')); });
    }
    await waitFor(() => expect(screen.getByTestId('chat-stream').textContent).toContain('tok19'));
    expect(renders.inlineApproval - beforeInline).toBe(0);
  });

  it('does not re-render ChatViewBody, header, details, or composer pills across draft keystrokes', async () => {
    const history = chatFixture('claude', 'conversation');
    window.clubhouse.chat.readTranscript = vi.fn(async () => history);
    const sessionViewSpy = vi.spyOn(chatSession, 'useChatSessionView');
    const modelLabelSpy = vi.spyOn(viewModel, 'modelLabel');
    const effortWordSpy = vi.spyOn(effortWordMod, 'effortWord');
    const summarySpy = vi.spyOn(sharedChat, 'messageSummary');
    try {
      render(<ChatView agent={agent} context="main" />);
      await screen.findByTestId('chat-turn-footer');
      const current = useChatStore.getState().agents[FIXTURE_AGENT_ID]!;
      act(() => {
        useChatStore.setState((s) => ({
          agents: {
            ...s.agents,
            [FIXTURE_AGENT_ID]: {
              ...current,
              model: 'claude-sonnet-4-5',
              effort: 'high',
              models: [{ id: 'claude-sonnet-4-5', label: 'Sonnet 4.5' }],
              efforts: ['low', 'medium', 'high'],
              queued: [{
                messageId: 'q1',
                text: 'queued follow-up',
                source: 'user',
                sessionId: current.sessionId ?? 's1',
                seq: 999,
                ts: Date.now() - 60_000,
                content: [],
              }],
            },
          },
        }));
      });
      await act(async () => {});

      const before = { ...renders };
      sessionViewSpy.mockClear();
      modelLabelSpy.mockClear();
      effortWordSpy.mockClear();
      summarySpy.mockClear();

      for (let i = 1; i <= 20; i++) {
        act(() => { chatSession.useChatDraftStore.getState().setDraft(FIXTURE_AGENT_ID, 'typing a prompt here!'.slice(0, i)); });
      }

      expect(sessionViewSpy).toHaveBeenCalledTimes(0);
      expect(renders.header - before.header).toBe(0);
      expect(renders.details - before.details).toBe(0);
      expect(modelLabelSpy).toHaveBeenCalledTimes(0);
      expect(effortWordSpy).toHaveBeenCalledTimes(0);
      expect(summarySpy).toHaveBeenCalledTimes(0);
      expect(renders.composer - before.composer).toBe(20);
    } finally {
      sessionViewSpy.mockRestore();
      modelLabelSpy.mockRestore();
      effortWordSpy.mockRestore();
      summarySpy.mockRestore();
    }
  });
});
