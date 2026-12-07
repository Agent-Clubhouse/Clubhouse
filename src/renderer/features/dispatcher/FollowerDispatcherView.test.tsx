import { DISPATCHER_OFF } from '../../../shared/dispatcher-types';
import { RepositoryImports } from '../projects/RepositoryImports';
import { useChromeFlagStore } from '../../chrome/chromeFlag';
import { useUIStore } from '../../stores/uiStore';
import { useProjectStore } from '../../stores/projectStore';
import { useDispatcherStore } from './dispatcherStore';
import { useRemoteDispatcherSelection } from './remoteDispatcherSelection';
import { createHash, webcrypto } from 'node:crypto';
import { connectionApprovalView } from '../../../shared/approval-routing';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { Agent } from '../../../shared/types';
import type { DispatcherLeadState } from '../../../shared/dispatcher-lead';
import { _resetLeadStoreForTesting, useLeadStore, type FollowedLead } from './leadStore';
import { useAnnexClientStore } from '../../stores/annexClientStore';
import type { MobileGrantRequest } from '../../../shared/mobile-control';

vi.mock('../agents/chat/AgentRuntimePane', () => ({
  AgentRuntimePane: ({ agent }: { agent: Agent }) => <div data-testid="runtime-pane" data-agent-id={agent.id} />,
}));
vi.mock('../agents/chat/ChatStream', () => ({
  ChatStream: ({ state, emptyMessage }: { state: { agentId: string }; emptyMessage: string }) => (
    <div data-testid="chat-stream" data-agent-id={state.agentId}>{emptyMessage}</div>
  ),
}));
vi.mock('../agents/chat/useChatSession', () => ({
  CHAT_TRANSCRIPT_TAIL: 1500, useChatTranscript: vi.fn(), useChatState: () => undefined, useChatLoading: () => false,
  useEarlierHistory: () => ({ partial: false, loadAll: () => {} }), useHoldChatItems: () => {},
}));

import { FollowerDispatcherView, localNewsLine, outboxLines } from './FollowerDispatcherView';

const OUTBOX = { waiting: 0, oldestAt: null, expired: 0, failed: null };
const STATE: DispatcherLeadState = {
  available: true, role: 'follower', following: true, tookBack: false,
  lead: { machine: 'laptop', name: 'Laptop', self: false, online: true },
  choices: [], confirmedBy: [], waitingOn: [], clearedFor: null, changedByName: 'Desk', changedAt: '2026-11-13T10:00:00.000Z',
  leadLastSeen: '2026-11-13T09:00:00.000Z', outbox: OUTBOX, localNews: { count: 0, needsUser: false },
};
const LEAD_AGENT = { id: 'remote||sat-laptop||chat-1', projectId: 'remote||sat-laptop||__dispatcher__', name: 'Rosie', kind: 'durable', status: 'running', executionMode: 'chat' } as unknown as Agent;
const lead = (over: Partial<FollowedLead> = {}, state: Partial<DispatcherLeadState> = {}): FollowedLead => ({
  state: { ...STATE, ...state }, machineName: 'Laptop', agent: LEAD_AGENT, online: true, ...over,
});

beforeEach(() => {
  vi.stubGlobal('crypto', webcrypto);
  _resetLeadStoreForTesting();
  useAnnexClientStore.setState({ satellites: [] });
  window.clubhouse.dispatcher.getLead = vi.fn(async () => useLeadStore.getState().state!);
  Object.assign(window.clubhouse.dispatcher, {
    takeBack: vi.fn(async () => STATE),
    queueForLead: vi.fn(async () => ({ id: 'q1' })),
    dismissLeadNotice: vi.fn(async () => STATE),
  });
});

afterEach(() => { useChromeFlagStore.setState({ enabled: false }); useUIStore.setState({ dispatcherOpen: false, activeHostId: null }); });

describe('the follower’s Dispatcher pane (#3352, #3353)', () => {
  it('shows the lead’s live chat, named with its computer', () => {
    render(<FollowerDispatcherView lead={lead()} localChatId="local-chat" localName="Rex" />);
    expect(screen.getByTestId('follower-heading').textContent).toBe('Following Rosie on Laptop');
    expect(screen.getByTestId('runtime-pane').dataset.agentId).toBe(LEAD_AGENT.id);
    expect(screen.queryByTestId('follower-lead-offline')).toBeNull();
  });

  it('keeps this computer’s involved approvals answerable beside the followed chat (#3654)', async () => {
    const machine = Array(16).fill('ab').join(':');
    useLeadStore.setState({ state: { ...STATE, choices: [
      { machine, name: 'Desk', self: true, online: true, dispatcherOn: true },
      { machine: 'mini', name: 'Mini', self: false, online: true, dispatcherOn: true },
    ] } });
    const request = { requestId: 'gr_connection', kind: 'call', agent: { agentId: 'd', name: 'Dispatcher' }, actions: ['connection.manage'], toolName: 'connect_agents', arguments: JSON.stringify({ from: 'd', to: `a@${machine}` }), summary: 'Wants to connect agents.', requestedAt: '2026-11-17T10:00:00Z', answers: ['allow_once', 'decline'] } as MobileGrantRequest;
    useAnnexClientStore.setState({ satellites: [{ id: 'mini', alias: 'Mini', fingerprint: 'MINI', state: 'connected', snapshot: { grantRequests: [request] } }] } as never);
    window.clubhouse.dispatcher.answerRemoteApproval = vi.fn(async () => {});
    render(<FollowerDispatcherView lead={lead()} localChatId="local-chat" localName="Rex" />);
    expect(screen.getByTestId('runtime-pane')).toBeTruthy();
    expect(screen.getByTestId('dispatcher-remote-approval')).toHaveTextContent('Mini: Dispatcher wants to connect agents.');
    fireEvent.click(screen.getByTestId('dispatcher-remote-approval-allow_once'));
    await waitFor(() => expect(window.clubhouse.dispatcher.answerRemoteApproval).toHaveBeenCalledWith('mini', 'gr_connection', 'allow_once', createHash('sha256').update(connectionApprovalView(request)!.canonical!).digest('hex')));
  });

  it('keeps this computer’s earlier chat one click away, read-only, and comes back', () => {
    render(<FollowerDispatcherView lead={lead()} localChatId="local-chat" localName="Rex" />);
    fireEvent.click(screen.getByTestId('follower-earlier-toggle'));
    expect(screen.getByTestId('follower-heading').textContent).toBe('This computer’s earlier chat with Rex. Read only.');
    expect(screen.getByTestId('chat-stream').dataset.agentId).toBe('local-chat');
    expect(screen.queryByTestId('runtime-pane')).toBeNull();
    expect(screen.queryByTestId('follower-offline-input')).toBeNull();
    fireEvent.click(screen.getByTestId('follower-earlier-toggle'));
    expect(screen.getByTestId('runtime-pane')).toBeTruthy();
  });

  it('with the lead offline: says so, keeps its chat readable, and keeps messages for later', async () => {
    render(<FollowerDispatcherView lead={lead({ online: false })} localChatId="local-chat" localName="Rex" />);
    expect(screen.getByTestId('follower-lead-offline').textContent).toMatch(/^Lead \(Laptop\) is offline, last seen .+\. What you send waits until it’s back, for up to a day\./);
    expect(screen.getByTestId('chat-stream').dataset.agentId).toBe(LEAD_AGENT.id);
    fireEvent.change(screen.getByTestId('follower-offline-input'), { target: { value: 'Rebuild the docs' } });
    fireEvent.click(screen.getByTestId('follower-offline-send'));
    await waitFor(() => expect(window.clubhouse.dispatcher.queueForLead).toHaveBeenCalledWith('Rebuild the docs'));
    await waitFor(() => expect((screen.getByTestId('follower-offline-input') as HTMLTextAreaElement).value).toBe(''));
  });

  it('keeps offline Send later unobstructed with no remote Repository imports footer button (#4700, #4701)', async () => {
    useChromeFlagStore.setState({ enabled: true });
    useUIStore.setState({ dispatcherOpen: true, explorerTab: 'agents', activeHostId: null });
    useProjectStore.setState({ activeProjectId: null });
    useDispatcherStore.getState().setState({ ...DISPATCHER_OFF, enabled: true, flagOn: true, agentId: 'work', path: '/work', chatAgentId: 'local-chat', chatPath: '/chat', config: null });
    useRemoteDispatcherSelection.getState().select(null);
    useLeadStore.setState({ state: STATE });
    useAnnexClientStore.setState({ satellites: [{ id: 'sat-laptop', fingerprint: 'laptop', alias: 'Laptop', state: 'disconnected', snapshot: null }] } as never);
    window.clubhouse.annexClient.projectManagement = vi.fn().mockResolvedValue({ status: 'completed', imports: [] });
    render(<div className="h-screen flex flex-col">
      <div className="flex-1 min-h-0"><FollowerDispatcherView lead={lead({ online: false })} localChatId="local-chat" localName="Rex" /></div>
      <RepositoryImports />
    </div>);
    expect(screen.queryByTestId('repository-imports-bar')).not.toBeInTheDocument();
    expect(screen.queryByTestId('repository-imports-open')).not.toBeInTheDocument();
    fireEvent.change(screen.getByTestId('follower-offline-input'), { target: { value: 'Hello from Desk' } });
    fireEvent.click(screen.getByTestId('follower-offline-send'));
    await waitFor(() => expect(window.clubhouse.dispatcher.queueForLead).toHaveBeenCalledWith('Hello from Desk'));
  });

  it('keeps the draft and says why when a message can’t be kept', async () => {
    window.clubhouse.dispatcher.queueForLead = vi.fn(async () => { throw new Error('20 messages are already waiting for the lead.'); });
    render(<FollowerDispatcherView lead={lead({ online: false })} localChatId="local-chat" localName="Rex" />);
    fireEvent.change(screen.getByTestId('follower-offline-input'), { target: { value: 'one more' } });
    fireEvent.click(screen.getByTestId('follower-offline-send'));
    expect((await screen.findByTestId('follower-error')).textContent).toContain('20 messages are already waiting');
    expect((screen.getByTestId('follower-offline-input') as HTMLTextAreaElement).value).toBe('one more');
  });

  it('keeps one copy when Enter is pressed again while the message is being kept (#5063)', async () => {
    let kept!: () => void;
    window.clubhouse.dispatcher.queueForLead = vi.fn(() => new Promise<{ id: string }>((resolve) => { kept = () => resolve({ id: 'q1' }); }));
    render(<FollowerDispatcherView lead={lead({ online: false })} localChatId="local-chat" localName="Rex" />);
    const input = screen.getByTestId('follower-offline-input') as HTMLTextAreaElement;
    fireEvent.change(input, { target: { value: 'only once' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(window.clubhouse.dispatcher.queueForLead).toHaveBeenCalledTimes(1);
    kept();
    await waitFor(() => expect(input.value).toBe(''));
  });

  it('Take back is a person’s click', async () => {
    render(<FollowerDispatcherView lead={lead({ online: false })} localChatId="local-chat" localName="Rex" />);
    expect(window.clubhouse.dispatcher.takeBack).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId('follower-take-back'));
    await waitFor(() => expect(window.clubhouse.dispatcher.takeBack).toHaveBeenCalledTimes(1));
  });

  it('says what waits, what expired and what was refused, until dismissed', async () => {
    render(<FollowerDispatcherView lead={lead({}, { outbox: { waiting: 2, oldestAt: null, expired: 1, failed: null } })} localChatId="local-chat" localName="Rex" />);
    expect(screen.getByTestId('follower-waiting').textContent).toBe('2 messages waiting for Laptop.');
    expect(screen.getByTestId('follower-outbox-problem').textContent).toContain('1 message expired before Laptop came back, and wasn’t sent.');
    fireEvent.click(screen.getByTestId('follower-outbox-dismiss'));
    await waitFor(() => expect(window.clubhouse.dispatcher.dismissLeadNotice).toHaveBeenCalled());
    expect(outboxLines({ ...OUTBOX, failed: 'Refused.' }, 'Laptop')).toEqual({ waiting: null, problem: 'Refused.' });
  });

  it('sends each Dismiss what its own line shows, once while it is under way (#5064)', async () => {
    const done: Array<() => void> = [];
    window.clubhouse.dispatcher.dismissLeadNotice = vi.fn(() => new Promise<DispatcherLeadState>((resolve) => { done.push(() => resolve(STATE)); }));
    const notice = { category: 'uncertain' as const, ids: ['m1'], expired: 0 };
    render(<FollowerDispatcherView lead={lead({}, {
      outbox: { ...OUTBOX, failed: 'Refused.', notice }, localNews: { count: 1, needsUser: false, latest: 3 },
    })} localChatId="local-chat" localName="Rex" />);
    const outbox = screen.getByTestId('follower-outbox-dismiss') as HTMLButtonElement;
    const news = screen.getByTestId('follower-local-news-dismiss') as HTMLButtonElement;
    fireEvent.click(outbox);
    fireEvent.click(outbox);
    expect(outbox.disabled).toBe(true);
    fireEvent.click(news);
    fireEvent.click(news);
    expect(news.disabled).toBe(true);
    expect(vi.mocked(window.clubhouse.dispatcher.dismissLeadNotice).mock.calls).toEqual([[{ outbox: notice }], [{ localNews: 3 }]]);
    done.forEach((finish) => finish());
    await waitFor(() => expect(outbox.disabled || news.disabled).toBe(false));
  });

  it('shows messages held since the lead’s computer was paired again, with Send and Discard', async () => {
    window.clubhouse.dispatcher.sendHeldLeadMessage = vi.fn(async () => { throw new Error('That computer is not paired now.'); });
    window.clubhouse.dispatcher.discardHeldLeadMessage = vi.fn(async () => useLeadStore.getState().state!);
    render(<FollowerDispatcherView lead={lead({}, { outbox: { ...OUTBOX, held: [{ id: 'h1', machine: 'laptop', text: 'Old words', queuedAt: '2026-11-13T09:00:00.000Z' }] } })} localChatId="local-chat" localName="Rex" />);
    expect(screen.getByTestId('follower-held').textContent).toContain('kept here and not sent');
    expect(screen.getByTestId('follower-held-message').textContent).toContain('Old words');
    fireEvent.click(screen.getByTestId('follower-held-send'));
    await waitFor(() => expect(window.clubhouse.dispatcher.sendHeldLeadMessage).toHaveBeenCalledWith('h1'));
    await waitFor(() => expect(screen.getByText(/Couldn’t send it/)).toBeTruthy());
    fireEvent.click(screen.getByTestId('follower-held-discard'));
    await waitFor(() => expect(window.clubhouse.dispatcher.discardHeldLeadMessage).toHaveBeenCalledWith('h1'));
  });

  it('says when news stayed in this computer’s chat, and that a question there needs Take back', async () => {
    render(<FollowerDispatcherView lead={lead({}, { localNews: { count: 1, needsUser: true } })} localChatId="local-chat" localName="Rex" />);
    expect(screen.getByTestId('follower-local-news').textContent).toContain('An update from this computer’s Dispatcher is in its own chat, because the lead couldn’t take it. One needs your answer');
    fireEvent.click(screen.getByTestId('follower-local-news-show'));
    expect(screen.getByTestId('follower-earlier-chat')).toBeTruthy();
    fireEvent.click(screen.getByTestId('follower-local-news-dismiss'));
    await waitFor(() => expect(window.clubhouse.dispatcher.dismissLeadNotice).toHaveBeenCalled());
  });

  it('words a question kept here for following and for after Take back', () => {
    expect(localNewsLine({ count: 2, needsUser: true })).toBe('2 updates from this computer’s Dispatcher are in its own chat, because the lead couldn’t take them. One needs your answer. Read it in this computer’s earlier chat, and Take back to answer it there.');
    expect(localNewsLine({ count: 1, needsUser: true }, true)).toBe('An update from this computer’s Dispatcher is in its own chat, because the lead couldn’t take it. One needs your answer in this computer’s chat.');
    expect(localNewsLine({ count: 0, needsUser: false })).toBeNull();
  });

  it('with no chat from the lead yet, says why', () => {
    const { rerender } = render(<FollowerDispatcherView lead={lead({ agent: null })} localChatId="local-chat" localName="Rex" />);
    expect(screen.getByTestId('follower-no-lead-chat').textContent).toBe('Laptop’s Dispatcher is off. Its chat shows here when it’s on.');
    rerender(<FollowerDispatcherView lead={lead({ agent: null, online: false })} localChatId="local-chat" localName="Rex" />);
    expect(screen.getByTestId('follower-no-lead-chat').textContent).toBe('Waiting for Laptop to connect.');
  });
});
