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
import { createChatViewState, useChatStore, type ChatItem, type PendingPermission } from '../../stores/chatStore';
import { useAgentStore } from '../../stores/agentStore';
import { useDispatcherStore } from './dispatcherStore';
import { VoiceControls } from './voice/VoiceControls';
import { VoiceCallApprovals } from './VoiceCallApprovals';
import { fakeMain, type FakeMain } from './voice/__tests__/voice-fakes';
import { useGrantRequestStore } from '../../stores/grantRequestStore';
import type { GrantRequest } from '../../../shared/grant-requests';
import { GrantRequestDialog } from '../agents/GrantRequestDialog';

const CHAT = 'disp_chat';
const AGENT = { id: CHAT, projectId: 'dispatcher', name: 'Dispatcher', kind: 'durable', status: 'running', color: 'emerald' } as Agent;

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

function setPending(list: PendingPermission[]) {
  useChatStore.setState((s) => ({ agents: { ...s.agents, [CHAT]: { ...s.agents[CHAT], pendingPermissions: list } } }));
}

/** The chat store's own answer, spied: a successful answer resolves the request, as the runtime would. */
const respondPermission = vi.fn(async (_agentId: string, requestId: string, _optionId: string) => {
  const s = useChatStore.getState().agents[CHAT];
  setPending(s.pendingPermissions.filter((p) => p.requestId !== requestId));
});

let main: FakeMain;

function install() {
  const w = window as unknown as { clubhouse: Record<string, unknown> };
  w.clubhouse = {
    ...w.clubhouse,
    app: { ...(w.clubhouse?.app as object), getExperimentalSettings: vi.fn(async () => ({ [VOICE_DISPATCHER_FLAG]: true })) },
    voice: { getUsage: vi.fn(async () => null), onFlagChanged: () => () => undefined },
  };
  useAgentStore.setState({ agents: { ...useAgentStore.getState().agents, [CHAT]: AGENT } });
  useDispatcherStore.getState().setState({ enabled: true, running: true, agentId: 'disp_ctl', chatAgentId: CHAT, chatPath: '/tmp/dispatcher' } as unknown as DispatcherState);
  const state = { ...createChatViewState(CHAT), sessionId: 's1', pendingPermissions: [permission('req_1')] };
  useChatStore.setState((s) => ({
    agents: { ...s.agents, [CHAT]: state },
    loaded: { ...s.loaded, [CHAT]: true },
    respondPermission: respondPermission as unknown as typeof s.respondPermission,
  }));
}

const disclosure = { isAccepted: async () => true, accept: async () => undefined };

function renderCall() {
  return render(
    <VoiceControls
      deps={() => main.deps}
      disclosure={disclosure}
      reducedMotion
      approvals={(showChat) => <VoiceCallApprovals agentId={CHAT} onShowChat={showChat} />}
    />,
  );
}

async function startCall() {
  renderCall();
  fireEvent.click(await screen.findByTestId('voice-start'));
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
  main = fakeMain();
  install();
});

afterEach(() => {
  vi.restoreAllMocks();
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

  it('a question points to the chat; Show chat hides the screen and the call goes on', async () => {
    await startCall();
    act(() => {
      useChatStore.setState((s) => ({ agents: { ...s.agents, [CHAT]: { ...s.agents[CHAT], pendingQuestions: [{ requestId: 'q1', questions: [], ts: Date.now() }] } } }));
    });
    const note = screen.getByTestId('voice-call-question');
    fireEvent.click(within(note).getByRole('button', { name: 'Show chat' }));
    expect(screen.queryByTestId('voice-call-overlay')).toBeNull();
    expect(screen.getByTestId('voice-show-call')).toBeInTheDocument();
    expect(main.stopSession).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId('voice-show-call'));
    expect(screen.getByTestId('voice-call-overlay')).toBeInTheDocument();
  });

  it('Reduce Motion: the ring on the call screen is static', async () => {
    await startCall();
    const ring = screen.getByTestId('voice-call-ring');
    expect(ring).toHaveAttribute('data-motion', 'reduced');
    expect(screen.queryAllByTestId('voice-call-wave')).toHaveLength(0);
    expect(screen.getByTestId('voice-call-ring-stroke').style.transform).toBe('');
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

  it('Hang up ends the call and leaves the approval pending', async () => {
    await startCall();
    fireEvent.click(screen.getByTestId('voice-call-hang-up'));
    expect(main.stopSession).toHaveBeenCalledWith('live_1');
    expect(main.tracks().every((t) => t.readyState === 'ended')).toBe(true);
    expect(respondPermission).not.toHaveBeenCalled();
    expect(useChatStore.getState().agents[CHAT].pendingPermissions.map((p) => p.requestId)).toEqual(['req_1']);
  });

  it('focus order: the approval card comes before the call controls, and the bar behind the screen is inert', async () => {
    await startCall();
    const overlay = screen.getByTestId('voice-call-overlay');
    const tabbable = [...overlay.querySelectorAll<HTMLElement>('button:not([disabled]), [tabindex]:not([tabindex="-1"])')].filter((el) => !el.closest('[inert]'));
    const at = (el: HTMLElement) => tabbable.indexOf(el);
    expect(at(card())).toBeGreaterThan(-1);
    expect(at(card())).toBeLessThan(at(screen.getByTestId('voice-call-mute')));
    expect(at(screen.getByTestId('voice-call-mute'))).toBeLessThan(at(screen.getByTestId('voice-call-hang-up')));
    expect(screen.getByTestId('voice-bar')).toHaveAttribute('inert');
    expect(screen.getByTestId('voice-bar').contains(screen.getByTestId('voice-stop'))).toBe(true);
    // Shown chat: the bar is reachable again.
    fireEvent.click(screen.getByTestId('voice-call-hide'));
    expect(screen.getByTestId('voice-bar')).not.toHaveAttribute('inert');
  });

  it('a Clubhouse approval reviewed from the call screen opens its dialog above it, which takes and keeps focus', async () => {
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

  it('hanging up closes the screen; an end from main keeps it, saying why, until closed', async () => {
    await startCall();
    fireEvent.click(screen.getByTestId('voice-call-hang-up'));
    expect(screen.queryByTestId('voice-call-overlay')).toBeNull();
    expect(main.stopSession).toHaveBeenCalledWith('live_1');

    fireEvent.click(screen.getByTestId('voice-start'));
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
