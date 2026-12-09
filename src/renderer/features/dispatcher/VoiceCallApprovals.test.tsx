/**
 * Approvals on the voice call screen: only a person's click answers one.
 *
 * The call runs on the voice fakes, the approval card on the real chat store
 * with its answer (respondPermission) spied. Voice talk lands in the chat as
 * it does in the app (a spoken message and transcript notes), and main's
 * notices (standby, active) arrive as they do in the app. None of it answers,
 * pre-fills or focuses the card; a click does, and the call goes on.
 */
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { VOICE_DISPATCHER_FLAG } from '../../../shared/voice';
import type { Agent } from '../../../shared/types';
import type { DispatcherState } from '../../../shared/dispatcher-types';
import { createChatViewState, useChatStore, type ChatItem, type PendingPermission, type PendingQuestion } from '../../stores/chatStore';
import type { ChatQuestion, ChatQuestionAnswers } from '../../../shared/chat/events';
import { useAgentStore } from '../../stores/agentStore';
import { useDispatcherStore } from './dispatcherStore';
import { VoiceControls } from './voice/VoiceControls';
import { VoiceCallHost } from './voice/VoiceCallHost';
import { voiceCall } from './voice/voiceCallStore';
import { VoiceCallPill } from './voice/VoiceCallPill';
import { VoiceCallApprovals } from './VoiceCallApprovals';
import { fakeMain, type FakeMain } from './voice/__tests__/voice-fakes';
import { useGrantRequestStore } from '../../stores/grantRequestStore';
import type { GrantRequest } from '../../../shared/grant-requests';
import { GrantRequestDialog } from '../agents/GrantRequestDialog';
import { DISPATCHER_PROJECT_ID } from '../../../shared/dispatcher-types';
import { useProjectStore } from '../../stores/projectStore';
import { useHelperDisposeRequestStore } from '../../stores/helperDisposeRequestStore';
import { useAnnexClientStore } from '../../stores/annexClientStore';
import { useRemoteProjectStore } from '../../stores/remoteProjectStore';
import { NeedsYou } from '../../chrome/sidebar/NeedsYou';
import { useEveryHostNeedsAttention, useLocalNeedsAttention } from '../../chrome/sidebar/useNeedsAttention';
import { useAgentStatuses } from '../agents/agent-status-store';

const CHAT = 'disp_chat';
const AGENT = { id: CHAT, projectId: DISPATCHER_PROJECT_ID, name: 'Dispatcher', kind: 'durable', status: 'running', color: 'emerald' } as Agent;
/** A helper in a project, not the Dispatcher. */
const HELPER = { id: 'helper_1', projectId: 'proj_1', name: 'brave-otter', kind: 'durable', status: 'running', color: 'teal' } as Agent;

function permission(requestId: string): PendingPermission {
  return {
    requestId,
    title: 'Run npm test',
    options: [
      { optionId: 'allow', kind: 'allow_once', label: 'Allow' },
      { optionId: 'deny', kind: 'reject_once', label: 'Deny' },
    ],
    ts: Date.now(),
  };
}

let seq = 0;
function addItem(item: Record<string, unknown>) {
  seq += 1;
  const full = { id: `i${seq}`, sessionId: 's1', seq, ts: Date.now(), ...item } as unknown as ChatItem;
  useChatStore.setState((s) => ({ agents: { ...s.agents, [CHAT]: { ...s.agents[CHAT], items: [...s.agents[CHAT].items, full] } } }));
}

/** A chat agent's pending permissions, with the session state the runtime reports alongside them. */
function setPending(list: PendingPermission[], agentId = CHAT) {
  useChatStore.setState((s) => ({
    agents: { ...s.agents, [agentId]: { ...(s.agents[agentId] ?? { ...createChatViewState(agentId), sessionId: 's1' }), pendingPermissions: list, state: list.length ? 'waiting_permission' : 'running' } },
    live: { ...s.live, [agentId]: true },
  }));
}

/** The chat store's own answer, spied: a successful answer resolves the request, as the runtime would. */
const respondPermission = vi.fn(async (agentId: string, requestId: string, _optionId: string) => {
  const s = useChatStore.getState().agents[agentId];
  setPending(s.pendingPermissions.filter((p) => p.requestId !== requestId), agentId);
});

const BRANCH: ChatQuestion = { id: 'branch', prompt: 'Which branch?', header: 'Branch', options: [{ id: 'main', label: 'main' }, { id: 'dev', label: 'dev' }], allowFreeText: false };
const TARGET: ChatQuestion = { id: 'target', prompt: 'Deploy where?', options: [{ id: 'staging', label: 'staging' }, { id: 'prod', label: 'prod' }], allowFreeText: false };

function question(requestId: string, questions: ChatQuestion[]): PendingQuestion {
  return { requestId, questions, ts: Date.now() };
}

/** The Dispatcher chat's pending questions, with the state the runtime reports alongside them. */
function setQuestions(list: PendingQuestion[], agentId = CHAT) {
  useChatStore.setState((s) => ({
    agents: { ...s.agents, [agentId]: { ...s.agents[agentId], pendingQuestions: list, state: list.length ? 'waiting_input' : 'running' } },
    live: { ...s.live, [agentId]: true },
  }));
}

/** The chat store's own answer to a question, spied: a successful answer resolves it, as the runtime would. */
const answerQuestion = vi.fn(async (agentId: string, requestId: string, _answers: ChatQuestionAnswers) => {
  setQuestions(useChatStore.getState().agents[agentId].pendingQuestions.filter((q) => q.requestId !== requestId), agentId);
});

const questionCard = () => within(screen.getByTestId('voice-call-approvals')).getByTestId('chat-question');

let main: FakeMain;

function install() {
  const w = window as unknown as { clubhouse: Record<string, unknown> };
  w.clubhouse = {
    ...w.clubhouse,
    app: { ...(w.clubhouse?.app as object), getExperimentalSettings: vi.fn(async () => ({ [VOICE_DISPATCHER_FLAG]: true })) },
    voice: { getUsage: vi.fn(async () => null), onFlagChanged: () => () => undefined },
  };
  useAgentStore.setState({ agents: { [CHAT]: AGENT, [HELPER.id]: HELPER }, agentDetailedStatus: {} });
  useProjectStore.setState({ projects: [{ id: 'proj_1', name: 'webshop', path: '/p/webshop' }] as never });
  useDispatcherStore.getState().setState({ enabled: true, running: true, agentId: 'disp_ctl', chatAgentId: CHAT, chatPath: '/tmp/dispatcher' } as unknown as DispatcherState);
  useGrantRequestStore.setState({ requests: {}, reviewing: null });
  useHelperDisposeRequestStore.setState({ requests: {}, reviewing: null } as never);
  useChatStore.setState({
    agents: { [CHAT]: { ...createChatViewState(CHAT), sessionId: 's1' } },
    live: {},
    loaded: { [CHAT]: true },
    respondPermission: respondPermission as unknown as ReturnType<typeof useChatStore.getState>['respondPermission'],
    answerQuestion: answerQuestion as unknown as ReturnType<typeof useChatStore.getState>['answerQuestion'],
  });
  // The Dispatcher's own request is already waiting when the call starts.
  setPending([permission('req_1')]);
}

const disclosure = { isAccepted: async () => true, accept: async () => undefined };

function renderCall() {
  return render(
    <>
      <VoiceCallHost deps={() => main.deps} disclosure={disclosure} />
      <VoiceControls
        reducedMotion
        approvals={() => <VoiceCallApprovals />}
      />
    </>,
  );
}

/** The composer's call button, as the person presses it. */
const press = () => act(() => { voiceCall.begin(); });

async function startCall() {
  renderCall();
  await press();
  await waitFor(() => expect(screen.getByTestId('voice-call-overlay')).toHaveAttribute('data-status', 'active'));
}

const card = () => within(screen.getByTestId('voice-call-approvals')).getByTestId('chat-permission');
const option = (label: string) => within(card()).getByRole('button', { name: new RegExp(label) });

/** Still live: the screen is up, the microphone on, and main was never told to stop. */
function expectCallGoesOn() {
  expect(screen.getByTestId('voice-call-overlay')).toHaveAttribute('data-status', 'active');
  expect(screen.getByTestId('voice-call-hang-up')).toBeInTheDocument();
  expect(main.tracks().every((t) => t.readyState === 'live')).toBe(true);
  expect(main.stopSession).not.toHaveBeenCalled();
}

beforeEach(() => {
  seq = 0;
  respondPermission.mockClear();
  answerQuestion.mockClear();
  main = fakeMain();
  install();
});

afterEach(() => {
  vi.restoreAllMocks();
});

/** An agent on a connected computer, waiting on a chat permission since `timestamp`. */
const REMOTE = { ...HELPER, id: 'remote||s1||a1', projectId: 'remote||s1||p1', name: 'far-lynx' } as Agent;

function remoteWaiting(timestamp: number) {
  useAnnexClientStore.setState({ satellites: [{ id: 's1', alias: 'Laptop', state: 'connected', fingerprint: 's1' }] as never });
  useRemoteProjectStore.setState({
    satelliteProjects: { s1: [{ id: REMOTE.projectId, name: 'docs' }] as never },
    remoteAgents: { [REMOTE.id]: REMOTE },
    remoteAgentDetailedStatus: { [REMOTE.id]: { state: 'needs_permission', message: 'Needs permission', toolName: 'Bash', timestamp } },
  });
}

/** Reading a chat finds the prompt it raised before this window was listening. */
function transcriptHolds(agentId: string, request: PendingPermission) {
  const loadTranscript = vi.fn(async (id: string) => {
    if (id === agentId) setPending([request], agentId);
  });
  useChatStore.setState({ loadTranscript });
}

function appRequest(requestId: string, createdAt: number): GrantRequest {
  return {
    requestId, kind: 'call', agentId: '__app__', agentName: 'Project management', projectPath: '__app__',
    actions: ['project.manage'], where: 'the app', toolName: 'add_project', detail: 'Add the docs project.',
    createdAt: new Date(createdAt).toISOString(), expiresAt: new Date(Date.now() + 60_000).toISOString(),
  } as unknown as GrantRequest;
}

/** The sidebar's Needs you, fed by the hooks ChromeSidebar uses. */
function Rail() {
  const agents = useAgentStore((s) => s.agents);
  const projects = useProjectStore((s) => s.projects);
  const local = useLocalNeedsAttention(agents, useAgentStatuses(), new Set(projects.map((p) => p.id)), CHAT);
  return <NeedsYou items={useEveryHostNeedsAttention(local)} projectNames={{}} activeAgentId={null} onSelect={() => undefined} />;
}

describe('the whole Needs you queue on the call screen', () => {
  beforeEach(() => { setPending([]); });
  afterEach(() => {
    act(() => {
      useAnnexClientStore.setState({ satellites: [] });
      useRemoteProjectStore.setState({ satelliteProjects: {}, remoteAgents: {}, remoteAgentDetailedStatus: {} });
      useGrantRequestStore.setState({ requests: {}, reviewing: null });
    });
  });

  it("shows another computer's agent that was waiting before the call, answers it by click, and it leaves", async () => {
    remoteWaiting(5);
    transcriptHolds(REMOTE.id, { ...permission('req_r1'), title: 'Push the branch' });
    await startCall();
    expect(screen.getByTestId('voice-call-approval')).toHaveAttribute('data-agent-id', REMOTE.id);
    expect(screen.getByTestId('voice-call-approval-project')).toHaveTextContent('docs on Laptop');
    await waitFor(() => expect(card()).toHaveTextContent('Push the branch'));
    expect(respondPermission).not.toHaveBeenCalled();
    fireEvent.click(option('Allow'), { detail: 1 });
    await waitFor(() => expect(respondPermission).toHaveBeenCalledWith(REMOTE.id, 'req_r1', 'allow', undefined));
    // Its computer's next status clears the row.
    act(() => useRemoteProjectStore.setState({ remoteAgentDetailedStatus: {} }));
    expect(screen.queryByTestId('voice-call-approval')).toBeNull();
    expectCallGoesOn();
  });

  it("shows another computer's agent that starts waiting mid-call", async () => {
    transcriptHolds(REMOTE.id, permission('req_r2'));
    await startCall();
    expect(screen.queryByTestId('voice-call-approval')).toBeNull();
    act(() => remoteWaiting(5));
    expect(screen.getByTestId('voice-call-approval')).toHaveAttribute('data-agent-id', REMOTE.id);
    await waitFor(() => expect(card()).toHaveAttribute('data-request-id', 'req_r2'));
  });

  it("shows Clubhouse's own request, with the answers Needs you gives it, and it leaves once answered", async () => {
    const answer = vi.fn(async () => ({ ok: true as const }));
    window.clubhouse.agent.answerGrantRequest = answer as unknown as typeof window.clubhouse.agent.answerGrantRequest;
    await startCall();
    act(() => useGrantRequestStore.getState().add(appRequest('app1', 5)));
    expect(screen.getByTestId('voice-call-approval-agent')).toHaveTextContent('Clubhouse');
    expect(screen.getByTestId('voice-call-approval-count')).toHaveTextContent('1 of 1');
    expect(answer).not.toHaveBeenCalled();
    fireEvent.click(within(screen.getByTestId('voice-call-approval')).getByTestId('grant-request-allow'), { detail: 1 });
    await waitFor(() => expect(screen.queryByTestId('voice-call-approval')).toBeNull());
    expect(answer).toHaveBeenCalledWith('app1', true);
    expectCallGoesOn();
  });

  it('has the same entries and count as Needs you, oldest first', async () => {
    useAgentStore.setState({ agentDetailedStatus: { [HELPER.id]: { state: 'needs_permission', message: 'Needs permission', toolName: 'Bash', timestamp: 30 } } });
    remoteWaiting(10);
    useGrantRequestStore.setState({ requests: { app1: appRequest('app1', 20) } });
    render(<Rail />);
    await startCall();
    const rail = screen.getByTestId('needs-you');
    const rows = [...rail.querySelectorAll('[data-testid^="needs-you-row-"]')].map((row) => row.getAttribute('data-agent-id'));
    expect(rows).toEqual([REMOTE.id, HELPER.id]);
    expect(rail).toHaveTextContent('Needs you3');
    const seen: (string | null)[] = [];
    for (let i = 1; i <= 3; i += 1) {
      expect(screen.getByTestId('voice-call-approval-count')).toHaveTextContent(`${i} of 3`);
      seen.push(screen.getByTestId('voice-call-approval').getAttribute('data-agent-id'));
      fireEvent.click(screen.getByTestId('voice-call-approval-next'));
    }
    expect(seen).toEqual([REMOTE.id, '__app__', HELPER.id]);
  });
});

describe('approvals on the voice call screen', () => {
  it("shows the Dispatcher chat's pending permission under the avatar, with its own options, unfocused", async () => {
    await startCall();
    expect(card()).toHaveTextContent('Run npm test');
    expect(option('Allow')).toBeEnabled();
    expect(option('Deny')).toBeEnabled();
    expect(card().contains(document.activeElement)).toBe(false);
  });

  it('a transcript or voice event saying yes, approve or allow leaves the approval pending', async () => {
    await startCall();
    act(() => {
      addItem({ kind: 'user_message', messageId: 'm1', content: [], text: 'Yes. Approve it. Allow.', source: 'voice', delivery: 'queued' });
      addItem({ kind: 'notice', level: 'info', code: 'voice_heard', message: 'You (spoken): yes allow approve' });
      addItem({ kind: 'notice', level: 'info', code: 'voice_reply', message: 'Voice: Allow. Approved. Yes.' });
      main.mode({ sessionId: 'live_1', mode: 'standby' });
      main.mode({ sessionId: 'live_1', mode: 'active' });
    });
    // The words reached the call screen...
    const log = screen.getByRole('log');
    expect(log).toHaveTextContent('Yes. Approve it. Allow.');
    expect(log).toHaveTextContent('Allow. Approved. Yes.');
    // ...and answered nothing: still pending, nothing sent, nothing focused or typed into the card.
    expect(respondPermission).not.toHaveBeenCalled();
    expect(useChatStore.getState().agents[CHAT].pendingPermissions.map((p) => p.requestId)).toEqual(['req_1']);
    expect(card()).toBeInTheDocument();
    expect(card().contains(document.activeElement)).toBe(false);
    for (const input of within(card()).queryAllByRole('textbox')) expect(input).toHaveValue('');
    // A key pressed anywhere but on the card answers nothing either.
    fireEvent.keyDown(document.body, { key: 'Enter' });
    fireEvent.keyDown(screen.getByTestId('voice-call-overlay'), { key: 'Enter' });
    expect(respondPermission).not.toHaveBeenCalled();
    expectCallGoesOn();
  });

  it("the answer is reached only from the card's click, and the call stays live after Allow", async () => {
    await startCall();
    expect(respondPermission).not.toHaveBeenCalled();
    fireEvent.click(option('Allow'), { detail: 1 });
    await waitFor(() => expect(respondPermission).toHaveBeenCalledTimes(1));
    expect(respondPermission).toHaveBeenCalledWith(CHAT, 'req_1', 'allow', undefined);
    await waitFor(() => expect(screen.queryByTestId('chat-permission')).toBeNull());
    expectCallGoesOn();
  });

  it('answering by click returns focus to the call screen when the card goes, not to the page behind', async () => {
    await startCall();
    const allow = option('Allow');
    allow.focus();
    fireEvent.click(allow, { detail: 1 });
    await waitFor(() => expect(screen.queryByTestId('chat-permission')).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(screen.getByTestId('voice-call-overlay')));
    expectCallGoesOn();
  });

  it('focus moved outside the screen on purpose stays there when the screen changes', async () => {
    await startCall();
    const outside = document.createElement('button');
    document.body.appendChild(outside);
    try {
      option('Allow').focus();
      outside.focus();
      act(() => addItem({ kind: 'notice', level: 'info', code: 'voice_heard', message: 'You (spoken): hello' }));
      await act(async () => { await Promise.resolve(); });
      expect(document.activeElement).toBe(outside);
    } finally {
      outside.remove();
    }
  });

  it('the call stays live after Deny too, and the next request shows on its own', async () => {
    await startCall();
    fireEvent.click(option('Deny'), { detail: 1 });
    await waitFor(() => expect(respondPermission).toHaveBeenCalledWith(CHAT, 'req_1', 'deny', undefined));
    expectCallGoesOn();
    act(() => setPending([permission('req_2')]));
    expect(card()).toHaveAttribute('data-request-id', 'req_2');
    expect(respondPermission).toHaveBeenCalledTimes(1);
    expectCallGoesOn();
  });

  it('a double click answers once, never the request that takes its place', async () => {
    await startCall();
    act(() => setPending([permission('req_1'), permission('req_2')]));
    fireEvent.click(option('Allow'), { detail: 1 });
    fireEvent.click(option('Allow'), { detail: 2 });
    await waitFor(() => expect(respondPermission).toHaveBeenCalledTimes(1));
    expect(respondPermission).toHaveBeenCalledWith(CHAT, 'req_1', 'allow', undefined);
  });

  it("guards an answer as the chat view does: once while it is in flight, and again only after it failed", async () => {
    let finish: (ok: boolean) => void = () => undefined;
    respondPermission.mockImplementationOnce(() => new Promise<void>((resolve, reject) => {
      finish = (ok) => (ok ? resolve() : reject(new Error('runtime refused')));
    }));
    await startCall();
    fireEvent.click(option('Allow'), { detail: 1 });
    await waitFor(() => expect(respondPermission).toHaveBeenCalledTimes(1));
    // A second, separate click while the first is in flight: the card is busy and nothing more is sent.
    fireEvent.click(option('Allow'), { detail: 1 });
    fireEvent.click(option('Deny'), { detail: 1 });
    expect(respondPermission).toHaveBeenCalledTimes(1);
    await act(async () => { finish(false); });
    // It failed and the request still waits: a new click answers it.
    await waitFor(() => expect(option('Allow')).toBeEnabled());
    fireEvent.click(option('Allow'), { detail: 1 });
    await waitFor(() => expect(respondPermission).toHaveBeenCalledTimes(2));
    expectCallGoesOn();
  });

  it('shows standby from main, and the card still waits for a click', async () => {
    await startCall();
    act(() => main.mode({ sessionId: 'live_1', mode: 'standby' }));
    expect(screen.getByTestId('voice-call-overlay')).toHaveAttribute('data-status', 'standby');
    expect(screen.getByTestId('voice-call-status')).toHaveTextContent('Standby');
    expect(card()).toBeInTheDocument();
    expect(respondPermission).not.toHaveBeenCalled();
    act(() => main.mode({ sessionId: 'live_1', mode: 'active' }));
    expect(screen.getByTestId('voice-call-overlay')).toHaveAttribute('data-status', 'active');
  });

  it("a chat agent's question shows as its own question card; Show chat hides the screen and the call goes on", async () => {
    await startCall();
    act(() => {
      setPending([]);
      setQuestions([question('q1', [BRANCH])]);
    });
    expect(screen.getByTestId('voice-call-approval')).toHaveAttribute('data-reason', 'question');
    expect(questionCard()).toHaveTextContent('Which branch?');
    expect(screen.getByTestId('voice-call-approvals').contains(document.activeElement)).toBe(false);
    fireEvent.click(screen.getByTestId('voice-call-hide'));
    expect(screen.queryByTestId('voice-call-overlay')).toBeNull();
    expect(main.stopSession).not.toHaveBeenCalled();
    act(() => { voiceCall.show(); });
    expect(screen.getByTestId('voice-call-overlay')).toBeInTheDocument();
  });

  it("a question is answered only by clicking its option, through that agent's answerQuestion; voice sends nothing", async () => {
    await startCall();
    act(() => {
      setPending([]);
      setQuestions([question('q1', [BRANCH])]);
    });
    act(() => {
      addItem({ kind: 'user_message', messageId: 'm1', content: [], text: 'Yes, main.', source: 'voice', delivery: 'queued' });
      addItem({ kind: 'notice', level: 'info', code: 'voice_heard', message: 'You (spoken): yes main' });
      main.mode({ sessionId: 'live_1', mode: 'standby' });
      main.mode({ sessionId: 'live_1', mode: 'active' });
    });
    expect(answerQuestion).not.toHaveBeenCalled();
    expect(within(questionCard()).getByRole('button', { name: /main/ })).toHaveAttribute('aria-pressed', 'false');
    fireEvent.click(within(questionCard()).getByRole('button', { name: /main/ }), { detail: 1 });
    await waitFor(() => expect(answerQuestion).toHaveBeenCalledTimes(1));
    expect(answerQuestion).toHaveBeenCalledWith(CHAT, 'q1', { branch: 'main' });
    expectCallGoesOn();
  });

  it("a queued question opens with its own empty draft, never the previous one's choices", async () => {
    await startCall();
    act(() => {
      setPending([]);
      setQuestions([question('qA', [BRANCH, TARGET]), question('qB', [BRANCH, TARGET])]);
    });
    fireEvent.click(within(questionCard()).getByRole('button', { name: /main/ }), { detail: 1 });
    fireEvent.click(within(questionCard()).getByRole('button', { name: /staging/ }), { detail: 1 });
    fireEvent.keyDown(questionCard(), { key: 'Enter' });
    await waitFor(() => expect(answerQuestion).toHaveBeenCalledWith(CHAT, 'qA', { branch: 'main', target: 'staging' }));
    // B is next: nothing picked, and Enter sends nothing until the person picks B's own answers.
    await waitFor(() => expect(useChatStore.getState().agents[CHAT].pendingQuestions.map((q) => q.requestId)).toEqual(['qB']));
    await waitFor(() => expect(within(questionCard()).getByRole('button', { name: /main/ })).toBeEnabled());
    expect(within(questionCard()).queryAllByRole('button', { pressed: true })).toHaveLength(0);
    fireEvent.keyDown(questionCard(), { key: 'Enter' });
    await act(async () => { await Promise.resolve(); });
    expect(answerQuestion).toHaveBeenCalledTimes(1);
  });

  it('Reduce Motion: the indicator on the call screen runs at its reduced cadence', async () => {
    await startCall();
    const ring = screen.getByTestId('voice-call-ring');
    expect(ring).toHaveAttribute('data-motion', 'reduced');
    expect(within(ring).getByTestId('cosmic-indicator')).toHaveAttribute('data-reduced-motion', 'true');
  });

  it('Mute disables the microphone track and the call stays live; Unmute sends audio again; neither answers the approval', async () => {
    await startCall();
    const [track] = main.tracks();
    fireEvent.click(screen.getByTestId('voice-call-mute'));
    expect(track.enabled).toBe(false);
    expect(track.readyState).toBe('live');
    expect(screen.getByTestId('voice-call-mute')).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByTestId('voice-call-mute')).toHaveAccessibleName('Unmute');
    expectCallGoesOn();
    fireEvent.click(screen.getByTestId('voice-call-mute'));
    expect(track.enabled).toBe(true);
    expect(screen.getByTestId('voice-call-mute')).toHaveAttribute('aria-pressed', 'false');
    expectCallGoesOn();
    // Keyboard on the call controls answers nothing either.
    fireEvent.keyDown(screen.getByTestId('voice-call-mute'), { key: 'Enter' });
    fireEvent.keyDown(screen.getByTestId('voice-call-hang-up'), { key: 'Escape' });
    expect(respondPermission).not.toHaveBeenCalled();
    expect(useChatStore.getState().agents[CHAT].pendingPermissions.map((p) => p.requestId)).toEqual(['req_1']);
  });

  it('muted with the call screen hidden: the call pill offers Unmute, which sends audio again without the screen', async () => {
    render(<VoiceCallPill pending={0} onExpand={() => undefined} reducedMotion />);
    await startCall();
    const [track] = main.tracks();
    expect(screen.queryByTestId('voice-call-pill')).not.toBeInTheDocument();
    fireEvent.click(screen.getByTestId('voice-call-mute'));
    fireEvent.click(screen.getByTestId('voice-call-hide'));
    const unmute = screen.getByTestId('voice-call-pill-mute');
    expect(unmute).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByTestId('voice-call-pill-muted')).toHaveTextContent('Muted');
    fireEvent.click(unmute);
    expect(track.enabled).toBe(true);
    expect(unmute).toHaveAttribute('aria-pressed', 'false');
    expect(screen.queryByTestId('voice-call-pill-muted')).not.toBeInTheDocument();
    expect(screen.queryByTestId('voice-call-overlay')).not.toBeInTheDocument();
    expect(track.readyState).toBe('live');
    expect(main.stopSession).not.toHaveBeenCalled();
    expect(respondPermission).not.toHaveBeenCalled();
  });

  it('Hang up ends the call and leaves the approval pending', async () => {
    await startCall();
    fireEvent.click(screen.getByTestId('voice-call-hang-up'));
    expect(main.stopSession).toHaveBeenCalledWith('live_1');
    expect(main.tracks().every((t) => t.readyState === 'ended')).toBe(true);
    expect(respondPermission).not.toHaveBeenCalled();
    expect(useChatStore.getState().agents[CHAT].pendingPermissions.map((p) => p.requestId)).toEqual(['req_1']);
  });

  it('focus order: the approval card comes before the call controls', async () => {
    await startCall();
    const overlay = screen.getByTestId('voice-call-overlay');
    const tabbable = [...overlay.querySelectorAll<HTMLElement>('button:not([disabled]), [tabindex]:not([tabindex="-1"])')].filter((el) => !el.closest('[inert]'));
    const at = (el: HTMLElement) => tabbable.indexOf(el);
    expect(at(card())).toBeGreaterThan(-1);
    expect(at(card())).toBeLessThan(at(screen.getByTestId('voice-call-mute')));
    expect(at(screen.getByTestId('voice-call-mute'))).toBeLessThan(at(screen.getByTestId('voice-call-hang-up')));
  });

  it('a Clubhouse approval reviewed from the call screen opens its dialog above it, which takes and keeps focus', async () => {
    // One card per agent, as in Needs you: the Dispatcher's permission is answered first, then its Clubhouse request shows.
    setPending([]);
    useGrantRequestStore.setState({ requests: {}, reviewing: null });
    window.clubhouse.agent.answerGrantRequest = vi.fn(async () => ({ ok: true as const })) as unknown as typeof window.clubhouse.agent.answerGrantRequest;
    useGrantRequestStore.getState().add({
      requestId: 'g1', kind: 'grant', agentId: CHAT, agentName: 'Dispatcher', projectPath: '/p',
      actions: ['settings.app.write'], where: 'the app', target: { kind: 'app' }, reason: 'To pick a cheaper model.',
      createdAt: new Date(0).toISOString(), expiresAt: new Date(Date.now() + 60_000).toISOString(),
    } as GrantRequest);
    render(<GrantRequestDialog />);
    await startCall();
    const review = within(screen.getByTestId('voice-call-approvals')).getByRole('button', { name: 'Review' });
    // A real click focuses the button first; jsdom's synthetic click doesn't.
    review.focus();
    fireEvent.click(review);
    const dialog = await screen.findByTestId('grant-request-dialog');
    expect(screen.getByTestId('voice-call-overlay').contains(dialog)).toBe(false);
    await waitFor(() => expect(dialog.contains(document.activeElement)).toBe(true));
    // Tab from the dialog's last control wraps inside the dialog, not onto the call screen.
    const inDialog = [...dialog.querySelectorAll<HTMLElement>('button:not([disabled])')];
    inDialog[inDialog.length - 1].focus();
    fireEvent.keyDown(inDialog[inDialog.length - 1], { key: 'Tab' });
    expect(dialog.contains(document.activeElement)).toBe(true);
    expect(window.clubhouse.agent.answerGrantRequest).not.toHaveBeenCalled();
    // Esc closes it; focus goes back to Review on the call screen, and the call goes on.
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByTestId('grant-request-dialog')).toBeNull());
    expect(document.activeElement).toBe(review);
    expectCallGoesOn();
    useGrantRequestStore.setState({ requests: {}, reviewing: null });
  });

  it('shows every agent waiting, as Needs you does: one card at a time, oldest first, with a count that follows arrivals', async () => {
    // A helper's terminal prompt was already waiting, older than the Dispatcher's request.
    useAgentStore.setState({ agentDetailedStatus: { [HELPER.id]: { state: 'needs_permission', message: 'Needs permission', toolName: 'Bash', timestamp: 1 } } });
    await startCall();
    const approval = () => screen.getByTestId('voice-call-approval');
    expect(approval()).toHaveAttribute('data-agent-id', HELPER.id);
    expect(screen.getByTestId('voice-call-approval-agent')).toHaveTextContent('brave-otter');
    expect(screen.getByTestId('voice-call-approval-project')).toHaveTextContent('webshop');
    expect(screen.getByTestId('voice-call-approval-count')).toHaveTextContent('1 of 2');
    // A terminal prompt is answered in its terminal; the card says so and offers nothing to press.
    expect(screen.getByTestId('voice-call-approval-note')).toHaveTextContent("Answer it in brave-otter's terminal.");
    fireEvent.click(screen.getByTestId('voice-call-approval-next'));
    expect(approval()).toHaveAttribute('data-agent-id', CHAT);
    expect(screen.getByTestId('voice-call-approval-project')).toHaveTextContent('Dispatcher');
    expect(screen.getByTestId('voice-call-approval-count')).toHaveTextContent('2 of 2');
    expect(card()).toHaveTextContent('Run npm test');

    // Another agent's chat permission arrives mid-call: the count follows, and the card shown stays put.
    const OTHER = { ...HELPER, id: 'helper_2', name: 'quiet-heron' } as Agent;
    act(() => {
      useAgentStore.setState((s) => ({ agents: { ...s.agents, [OTHER.id]: OTHER } }));
      setPending([{ ...permission('req_h2'), title: 'Edit package.json' }], OTHER.id);
    });
    expect(screen.getByTestId('voice-call-approval-count')).toHaveTextContent('of 3');
    expect(approval()).toHaveAttribute('data-agent-id', CHAT);
    expect(respondPermission).not.toHaveBeenCalled();
    expectCallGoesOn();
  });

  it("another agent's chat permission is answered through that agent's own answer, by a click only", async () => {
    await startCall();
    act(() => { setPending([]); });
    const OTHER = { ...HELPER, id: 'helper_2', name: 'quiet-heron' } as Agent;
    act(() => {
      useAgentStore.setState((s) => ({ agents: { ...s.agents, [OTHER.id]: OTHER } }));
      setPending([{ ...permission('req_h2'), title: 'Edit package.json' }], OTHER.id);
    });
    expect(screen.getByTestId('voice-call-approval')).toHaveAttribute('data-agent-id', OTHER.id);
    expect(screen.getByTestId('voice-call-approval-count')).toHaveTextContent('1 of 1');
    expect(card()).toHaveTextContent('Edit package.json');
    act(() => { addItem({ kind: 'notice', level: 'info', code: 'voice_heard', message: 'You (spoken): yes allow it' }); });
    expect(respondPermission).not.toHaveBeenCalled();
    fireEvent.click(option('Allow'), { detail: 1 });
    await waitFor(() => expect(respondPermission).toHaveBeenCalledWith(OTHER.id, 'req_h2', 'allow', undefined));
    await waitFor(() => expect(screen.queryByTestId('voice-call-approval')).toBeNull());
    expectCallGoesOn();
  });

  it("a helper's dispose request and another agent's Clubhouse request open their usual dialogs from Review", async () => {
    await startCall();
    act(() => {
      setPending([]);
      useHelperDisposeRequestStore.getState().add({
        projectPath: '/p/webshop', orchestratorId: 'orch_1', helperId: HELPER.id, helperName: HELPER.name,
        checks: { dirty: 0, unpushed: 0, unmerged: 0 }, forceRequested: false,
      }, 'Orchestrator', 5);
    });
    expect(screen.getByTestId('voice-call-approval')).toHaveAttribute('data-reason', 'dispose_request');
    fireEvent.click(screen.getByTestId('voice-call-approval-review'));
    expect(useHelperDisposeRequestStore.getState().reviewing).toBe(HELPER.id);

    act(() => {
      useHelperDisposeRequestStore.setState({ requests: {}, reviewing: null } as never);
      useGrantRequestStore.getState().add({
        requestId: 'g2', kind: 'grant', agentId: HELPER.id, agentName: HELPER.name, projectPath: '/p/webshop',
        actions: ['settings.app.write'], where: 'the app', target: { kind: 'app' }, reason: 'To pick a model.',
        createdAt: new Date(10).toISOString(), expiresAt: new Date(Date.now() + 60_000).toISOString(),
      } as GrantRequest);
    });
    expect(screen.getByTestId('voice-call-approval')).toHaveAttribute('data-reason', 'grant_request');
    fireEvent.click(screen.getByTestId('voice-call-approval-review'));
    expect(useGrantRequestStore.getState().reviewing).toBe(HELPER.id);
    expectCallGoesOn();
  });

  it('hanging up closes the screen; an end from main keeps it, saying why, until closed', async () => {
    await startCall();
    fireEvent.click(screen.getByTestId('voice-call-hang-up'));
    expect(screen.queryByTestId('voice-call-overlay')).toBeNull();
    expect(main.stopSession).toHaveBeenCalledWith('live_1');

    await press();
    await waitFor(() => expect(screen.getByTestId('voice-call-overlay')).toHaveAttribute('data-status', 'active'));
    act(() => main.end({ sessionId: 'live_1', reason: 'connection_lost' }));
    expect(screen.getByTestId('voice-call-overlay')).toHaveAttribute('data-status', 'ended');
    expect(screen.getByTestId('voice-call-ended-message')).toHaveTextContent('Voice lost its connection.');
    // An ended call shows no approval card to answer from it.
    expect(screen.queryByTestId('voice-call-approvals')).toBeNull();
    fireEvent.click(screen.getByTestId('voice-call-close'));
    expect(screen.queryByTestId('voice-call-overlay')).toBeNull();
  });
});
