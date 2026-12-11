/**
 * Adding an agent to a live call (#5189), through the real call screen: the
 * window's VoiceCallHost, the Dispatcher view's call slot and the composer's
 * call button, with a mocked microphone, peer connection and preload.
 */
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { VOICE_DISPATCHER_FLAG, type VoiceMediaOffer, type VoiceSessionEnded } from '../../../../../shared/voice';
import { VOICE_GROUP_CALLS_FLAG } from '../../../../../shared/voice-group';
import type { DispatcherState } from '../../../../../shared/dispatcher-types';
import type { Agent } from '../../../../../shared/types';
import { useAgentStore } from '../../../../stores/agentStore';
import { useDispatcherStore } from '../../dispatcherStore';
import { VoiceControls } from '../VoiceControls';
import { VoiceCallHost } from '../VoiceCallHost';
import { VoiceCallButton } from '../VoiceCallButton';
import { VoiceCallPill } from '../VoiceCallPill';
import { resetVoiceCallStoreForTests, useVoiceCallStore } from '../voiceCallStore';
import { FAKE_ANSWER, FakePeer, FakeStream } from '../__tests__/voice-fakes';
import type { GroupCallCandidate, GroupCallHosts, GroupCallSnapshot, GroupParticipantStatus } from '../../../../../shared/voice-group';
import { resetGroupCallStoreForTests, useGroupCallStore } from './groupCallStore';

/** Diagnostics lines from the group call (stray audio, #5640): a count only. */
const logged = vi.hoisted(() => vi.fn());
vi.mock('../../../../plugins/renderer-logger', () => ({ rendererLog: logged }));

const CHAT = 'disp_chat';
const streams: FakeStream[] = [];
const peers: FakePeer[] = [];
let flags: Record<string, boolean>;
const flagListeners = new Set<(enabled: boolean) => void>();
const ended = new Set<(e: VoiceSessionEnded) => void>();
const snapshots = new Set<(s: GroupCallSnapshot) => void>();

const candidate = (over: Partial<GroupCallCandidate>): GroupCallCandidate => ({
  hostId: 'peer:laptop', label: 'Nova', computerLabel: 'Laptop', providerId: 'gpt-live', providerLabel: 'GPT-Live', audioRecipient: 'OpenAI',
  voice: 'marin', voiceLabel: 'Marin', activePerMin: 0.12, requiresDataChannel: false, phoneJoinable: true, ...over,
});
const ATLAS = candidate({ hostId: 'this-computer', label: 'Atlas', computerLabel: undefined, audioRecipient: 'Microsoft Azure', providerLabel: 'Azure Voice Live', voiceLabel: 'Ava', activePerMin: null });
const NOVA = candidate({});

let hostList: GroupCallHosts;

function snapshot(seq: number, nova: GroupParticipantStatus = 'waiting', over: Partial<GroupCallSnapshot> = {}): GroupCallSnapshot {
  return {
    callId: 'live_1',
    seq,
    state: 'active',
    participants: [
      { id: 'leg-a', hostId: 'this-computer', label: 'Atlas', providerLabel: 'Azure Voice Live', voiceLabel: 'Ava', status: 'listening', queued: 0, primary: true, hearsMic: true },
      { id: 'leg-b', hostId: 'peer:laptop', label: 'Nova', providerLabel: 'GPT-Live', voiceLabel: 'Marin', status: nova, queued: 0, primary: false, hearsMic: ['listening', 'waiting', 'speaking', 'muted'].includes(nova) },
    ],
    addressedId: 'leg-a',
    audibleId: null,
    transcript: [{ id: 't1', participantId: null, speaker: 'You', text: 'What is left?', final: true }],
    notices: [],
    remainingS: 1200,
    ...over,
  };
}
const push = (s: GroupCallSnapshot) => act(() => { for (const l of [...snapshots]) l(s); });

type Control = { ok: true; value: null } | { ok: false; code: 'failed'; message: string };

const bridge = {
  hosts: vi.fn(async () => hostList),
  candidates: vi.fn(async () => hostList.eligible),
  prepareAdd: vi.fn(),
  cancelPrepared: vi.fn(async () => undefined),
  prepareMedia: vi.fn(),
  add: vi.fn(),
  legMediaLost: vi.fn(async (): Promise<Control> => ({ ok: true, value: null })),
  playbackDrained: vi.fn(async () => ({ ok: true, value: null })),
  interrupt: vi.fn(async () => ({ ok: true, value: null })),
  pick: vi.fn(async () => ({ ok: true, value: null })),
  mute: vi.fn(async () => ({ ok: true, value: null })),
  endLeg: vi.fn(async (): Promise<Control> => ({ ok: true, value: null })),
  endAll: vi.fn(async () => ({ ok: true, value: null })),
  getSnapshot: vi.fn(async (): Promise<GroupCallSnapshot | null> => snapshot(1)),
  onSnapshot: (l: (s: GroupCallSnapshot) => void) => { snapshots.add(l); return () => { snapshots.delete(l); }; },
};

const getUserMedia = vi.fn(async () => { const s = new FakeStream(); streams.push(s); return s; });
const startSession = vi.fn(async (_media: VoiceMediaOffer) => ({ ok: true as const, sessionId: 'live_1', answerSdp: FAKE_ANSWER }));
const stopSession = vi.fn(async () => undefined);

const started = (legB: Record<string, unknown> = { answerSdp: FAKE_ANSWER }) => ({
  ok: true as const,
  value: { callId: 'live_1', legs: [{ id: 'leg-a', hostId: 'this-computer', adopted: true as const }, { id: 'leg-b', hostId: 'peer:laptop', ...legB }] },
});

beforeEach(() => {
  resetGroupCallStoreForTests();
  resetVoiceCallStoreForTests();
  streams.length = 0;
  peers.length = 0;
  flagListeners.clear();
  ended.clear();
  snapshots.clear();
  vi.clearAllMocks();
  flags = { [VOICE_DISPATCHER_FLAG]: true, [VOICE_GROUP_CALLS_FLAG]: true };
  hostList = { eligible: [NOVA], unavailable: [] };
  bridge.prepareAdd.mockImplementation(async () => ({ ok: true, value: { id: 'k1', participants: [ATLAS, NOVA], capS: 1200, upgradeOf: 'live_1' } }));
  bridge.prepareMedia.mockImplementation(async () => ({ ok: true, value: {} }));
  bridge.add.mockImplementation(async () => started());
  bridge.getSnapshot.mockImplementation(async () => snapshot(1));
  Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: { getUserMedia } });
  vi.stubGlobal('RTCPeerConnection', class extends FakePeer { constructor() { super(); peers.push(this); } });
  vi.spyOn(HTMLMediaElement.prototype, 'play').mockImplementation(async () => undefined);
  vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => undefined);
  const w = window as unknown as { clubhouse: Record<string, unknown> };
  w.clubhouse = {
    ...w.clubhouse,
    app: { ...(w.clubhouse?.app as object), getExperimentalSettings: vi.fn(async () => ({ ...flags })) },
    voice: {
      startSession, stopSession,
      prepare: vi.fn(async () => ({ ok: true })),
      isDisclosureAccepted: vi.fn(async () => true),
      acceptDisclosure: vi.fn(async () => undefined),
      getUsage: vi.fn(async () => null),
      onSessionEnded: (l: (e: VoiceSessionEnded) => void) => { ended.add(l); return () => { ended.delete(l); }; },
      onFlagChanged: (l: (enabled: boolean) => void) => { flagListeners.add(l); return () => { flagListeners.delete(l); }; },
    },
    voiceGroup: bridge,
  };
  useDispatcherStore.setState({
    project: { id: 'dispatcher', name: 'Dispatcher', path: '/tmp/dispatcher' } as never,
    state: { enabled: true, running: true, agentId: 'disp_ctl', chatAgentId: CHAT, chatPath: '/tmp/dispatcher' } as unknown as DispatcherState,
  });
  useAgentStore.setState({ agents: { [CHAT]: { id: CHAT, projectId: 'dispatcher', name: 'Dispatcher', kind: 'durable', status: 'running', color: 'teal' } as Agent } });
});

afterEach(() => {
  resetGroupCallStoreForTests();
  resetVoiceCallStoreForTests();
});

function App() {
  const meter = { createContext: () => null, requestFrame: () => 0, cancelFrame: () => undefined };
  return (
    <>
      <VoiceCallHost>
        <VoiceCallPill pending={0} onExpand={() => undefined} levelDeps={meter} reducedMotion />
      </VoiceCallHost>
      <VoiceControls reducedMotion levelDeps={meter} />
      <VoiceCallButton agentId={CHAT} />
    </>
  );
}

const add = () => screen.queryByTestId('voice-call-add');
const group = () => screen.queryByTestId('group-call');
/** The 1:1 call's own microphone track and peer, and the added leg's. */
const ownTrack = () => streams[0].tracks[0];
const novaTrack = () => streams[1].tracks[0];

async function call() {
  render(<App />);
  fireEvent.click(await screen.findByTestId('voice-call-button'));
  await waitFor(() => expect(screen.getByTestId('voice-call-overlay')).toHaveAttribute('data-status', 'active'));
}

async function openConfirm() {
  fireEvent.click(await screen.findByTestId('voice-call-add'));
  fireEvent.click(await screen.findByTestId('group-call-candidate'));
  await screen.findByTestId('group-call-confirm');
}

async function upgrade() {
  await call();
  await openConfirm();
  fireEvent.click(screen.getByTestId('group-call-start'));
  await screen.findByTestId('group-call');
}

describe('group calls off', () => {
  it('shows no Add and asks main nothing', async () => {
    flags[VOICE_GROUP_CALLS_FLAG] = false;
    await call();
    await act(async () => undefined);
    expect(add()).toBeNull();
    expect(screen.queryByTestId('group-call-pick')).toBeNull();
    expect(bridge.hosts).not.toHaveBeenCalled();
    expect(bridge.candidates).not.toHaveBeenCalled();
  });

  it('follows the flag as it is saved, closing an open list', async () => {
    await call();
    fireEvent.click(await screen.findByTestId('voice-call-add'));
    await screen.findByTestId('group-call-pick');
    flags[VOICE_GROUP_CALLS_FLAG] = false;
    act(() => { for (const l of [...flagListeners]) l(true); });
    await waitFor(() => expect(add()).toBeNull());
    expect(screen.queryByTestId('group-call-pick')).toBeNull();
  });
});

describe('Add on a live call', () => {
  it('sits between Mute and Hang up', async () => {
    await call();
    await screen.findByTestId('voice-call-add');
    const labels = within(screen.getByTestId('voice-call-controls')).getAllByRole('button').map((b) => b.textContent);
    expect(labels).toEqual(['Mute', 'Add', 'Hang up']);
  });

  it('lists who can join, confirms every destination with no time limit (#5649), and sends nothing before the confirm', async () => {
    await call();
    await openConfirm();
    expect(bridge.prepareAdd).toHaveBeenCalledWith('peer:laptop');
    const rows = screen.getAllByTestId('group-call-destination');
    expect(rows[0]).toHaveTextContent('Atlas');
    expect(rows[0]).toHaveTextContent('Your audio goes to Microsoft Azure. Price not known.');
    expect(rows[1]).toHaveTextContent('Nova · Laptop');
    expect(rows[1]).toHaveTextContent('GPT-Live, voice Marin. Your audio goes to OpenAI. About $0.12 a minute.');
    expect(screen.getByTestId('group-call-confirm')).not.toHaveTextContent('20 minutes');
    expect(screen.getByTestId('group-call-confirm')).not.toHaveTextContent('ends after');
    expect(getUserMedia).toHaveBeenCalledTimes(1);
    expect(peers).toHaveLength(1);
    expect(bridge.prepareMedia).not.toHaveBeenCalled();
    expect(bridge.add).not.toHaveBeenCalled();
  });

  it('cancelling the confirmation leaves the 1:1 call as it was', async () => {
    await call();
    await openConfirm();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByTestId('group-call-confirm')).toBeNull();
    expect(bridge.cancelPrepared).toHaveBeenCalled();
    expect(bridge.add).not.toHaveBeenCalled();
    expect(screen.getByTestId('voice-call-overlay')).toHaveAttribute('data-status', 'active');
  });

  it('#5640 phase 3: a confirmation with a relay shows its line word for word, and confirming echoes its token', async () => {
    const line = "Atlas and Nova hear each other: what one says is sent, as text, to the other's provider.";
    bridge.prepareAdd.mockImplementation(async () => ({ ok: true, value: { id: 'k1', participants: [ATLAS, NOVA], capS: 1200, upgradeOf: 'live_1', relay: { token: 'rtok1', line } } }));
    await call();
    await openConfirm();
    expect(screen.getByTestId('group-call-relay-line')).toHaveTextContent(line);
    fireEvent.click(screen.getByTestId('group-call-start'));
    await screen.findByTestId('group-call');
    expect(bridge.add).toHaveBeenCalledWith('k1', expect.objectContaining({ transport: 'webrtc' }), 'rtok1');
  });

  it('#5640 phase 3: with no relay offered there is no line and no token', async () => {
    await call();
    await openConfirm();
    expect(screen.queryByTestId('group-call-relay-line')).toBeNull();
  });

  it('confirming turns it into a group call without hanging up', async () => {
    await upgrade();
    expect(bridge.add).toHaveBeenCalledWith('k1', expect.objectContaining({ transport: 'webrtc' }));
    expect(peers).toHaveLength(2);
    expect(peers[1].setRemoteDescription).toHaveBeenCalledWith({ type: 'answer', sdp: FAKE_ANSWER });
    // The 1:1 session's peer and microphone go on, and nothing stops it.
    expect(peers[0].close).not.toHaveBeenCalled();
    expect(ownTrack().readyState).toBe('live');
    expect(stopSession).not.toHaveBeenCalled();
    expect(screen.queryByTestId('voice-call-overlay')).toBeNull();
    expect(screen.getByTestId('voice-call-timer')).toBeInTheDocument();
    expect(screen.getAllByTestId('group-call-participant')).toHaveLength(2);
    expect(screen.getByTestId('group-call-notices')).toHaveTextContent('Nova joined');
    expect(screen.getByTestId('group-call-notices')).not.toHaveTextContent('Atlas joined');
    expect(screen.getByRole('region', { name: 'Call transcript' })).toHaveTextContent('What is left?');
    // Two on the call is the most: no Add.
    expect(add()).toBeNull();
    // The microphone goes to both, addressed or not.
    expect(ownTrack().enabled).toBe(true);
    expect(novaTrack().enabled).toBe(true);
    push(snapshot(2, 'listening', { addressedId: 'leg-b' }));
    expect(ownTrack().enabled).toBe(true);
    expect(novaTrack().enabled).toBe(true);
    // An agent the person muted is listen-only: it still gets the microphone.
    push(snapshot(3, 'muted'));
    expect(ownTrack().enabled).toBe(true);
    expect(novaTrack().enabled).toBe(true);
    expect(screen.getAllByTestId('group-call-participant')[1]).toHaveTextContent('Muted, still hears you');
  });

  it('a 1:1 ended notice for the adopted session does not end the group call', async () => {
    await upgrade();
    act(() => { for (const l of [...ended]) l({ sessionId: 'live_1', reason: 'stopped' } as VoiceSessionEnded); });
    expect(group()).toBeInTheDocument();
    expect(ownTrack().readyState).toBe('live');
  });
});

describe('in the group call', () => {
  it('mutes and removes one agent through main, and mutes the person on every leg', async () => {
    await upgrade();
    fireEvent.click(screen.getByRole('button', { name: 'Mute Nova' }));
    expect(bridge.mute).toHaveBeenCalledWith('leg-b', true);
    fireEvent.click(screen.getByRole('button', { name: 'Remove Nova' }));
    expect(bridge.endLeg).toHaveBeenCalledWith('leg-b');
    fireEvent.click(screen.getByTestId('voice-call-mute'));
    expect(ownTrack().enabled).toBe(false);
    expect(novaTrack().enabled).toBe(false);
    expect(screen.getByTestId('voice-call-mic-indicator')).toHaveTextContent('muted');
  });

  it('removing this computer\'s Dispatcher asks first', async () => {
    await upgrade();
    fireEvent.click(screen.getByRole('button', { name: 'Remove Atlas' }));
    expect(bridge.endLeg).not.toHaveBeenCalled();
    expect(screen.getByTestId('group-call-remove-confirm')).toHaveTextContent('ends the call for everyone');
    fireEvent.click(screen.getByRole('button', { name: 'End call' }));
    expect(bridge.endAll).toHaveBeenCalled();
    expect(group()).toBeNull();
    // The stray-audio count is logged when the call ends: the number only (no WebAudio here, so none).
    expect(logged).toHaveBeenCalledWith('voice:group', 'info', 'group call ended: stray audio', { meta: { drops: 0 } });
  });

  it('#5648: with the other agent removed, the call goes back to the normal call screen with one timer and Add', async () => {
    await upgrade();
    expect(screen.getAllByTestId('voice-call-timer')).toHaveLength(1);
    push(snapshot(2, 'ended'));
    // First the group screen says who left and why; the notice goes on its own after a while.
    expect(screen.getAllByTestId('group-call-participant')).toHaveLength(1);
    expect(screen.getByTestId('group-call-notices')).toHaveTextContent('Nova left');
    act(() => { useGroupCallStore.setState({ notices: [] }); });
    expect(group()).toBeNull();
    expect(screen.queryByTestId('group-call-participant')).toBeNull();
    expect(screen.getByTestId('voice-call-overlay')).toHaveAttribute('aria-label', 'Voice call with Atlas');
    expect(screen.getAllByTestId('voice-call-timer')).toHaveLength(1);
    expect(screen.queryByText(/\d+:\d\d left/)).toBeNull();
    expect(screen.getByTestId('voice-call-transcript')).toHaveTextContent('What is left?');
    expect(novaTrack().readyState).toBe('ended');
    expect(add()).toBeInTheDocument();
    // The call is still the group call: Hang up ends it for everyone.
    fireEvent.click(screen.getByTestId('voice-call-hang-up'));
    expect(bridge.endAll).toHaveBeenCalled();
  });

  it('the one Dispatcher left says when the call\'s status stops updating', async () => {
    await upgrade();
    push(snapshot(2, 'ended'));
    act(() => { useGroupCallStore.setState({ notices: [] }); });
    expect(screen.getByTestId('voice-call-overlay')).toBeInTheDocument();
    expect(screen.queryByTestId('voice-call-live-alert')).toBeNull();
    act(() => { useGroupCallStore.setState({ stale: true }); });
    expect(screen.getByTestId('voice-call-live-alert')).toHaveTextContent("The call's status isn't updating.");
  });

  it('the one Dispatcher left while paused keeps the group screen: never a Cancel in place of Hang up', async () => {
    await upgrade();
    const two = snapshot(2, 'ended');
    push({ ...two, participants: [{ ...two.participants[0], status: 'paused', hearsMic: false }, two.participants[1]] });
    // Even once "Nova left" has gone, a paused lone Dispatcher keeps the group screen.
    act(() => { useGroupCallStore.setState({ notices: [] }); });
    expect(group()).toBeInTheDocument();
    expect(screen.queryByTestId('voice-call-overlay')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Cancel' })).toBeNull();
    expect(screen.getByTestId('group-call-end-all')).toHaveTextContent('Hang up');
    // Back live: the normal call screen.
    push(snapshot(3, 'ended'));
    expect(screen.getByTestId('voice-call-overlay')).toBeInTheDocument();
    expect(screen.getByTestId('voice-call-hang-up')).toHaveTextContent('Hang up');
  });

  it('a removed agent who is still leaving keeps the group screen until it is gone', async () => {
    await upgrade();
    push(snapshot(2, 'paused'));
    expect(group()).toBeInTheDocument();
    expect(screen.getAllByTestId('group-call-participant')).toHaveLength(2);
  });

  it('a dropped connection shows, then the agent leaves saying why', async () => {
    await upgrade();
    push(snapshot(2, 'paused'));
    expect(screen.getAllByTestId('group-call-participant')[1]).toHaveTextContent('Connection lost');
    push(snapshot(3, 'left'));
    expect(screen.getAllByTestId('group-call-participant')).toHaveLength(1);
    expect(screen.getByTestId('group-call-notices')).toHaveTextContent('Nova left. The connection was lost.');
  });

  it('#5640: says nothing for a hand-off notice, even for a participant no longer on the call', async () => {
    await upgrade();
    push(snapshot(2, 'speaking', {
      audibleId: 'leg-b',
      notices: [
        { id: 'n10', kind: 'handoff', participantId: 'leg-b', label: 'Nova', at: 1, from: 'leg-a', to: 'leg-b' },
        { id: 'n11', kind: 'handoff', participantId: 'leg-c', label: 'Vega', at: 2, from: 'leg-a', to: 'leg-c' },
        // A real departure in the same snapshot is still said.
        { id: 'n12', kind: 'left', participantId: 'leg-d', label: 'Orion', at: 3 },
      ],
    }));
    const notices = screen.getByTestId('group-call-notices');
    expect(notices).toHaveTextContent('Orion left');
    expect(notices).not.toHaveTextContent('Vega');
    expect(notices).not.toHaveTextContent(/hands over|Nova left/);
  });

  it('tells main when a leg\'s connection fails here', async () => {
    await upgrade();
    act(() => { peers[1].fail(); });
    expect(bridge.legMediaLost).toHaveBeenCalledWith('leg-b');
    act(() => { peers[0].fail(); });
    expect(bridge.legMediaLost).toHaveBeenCalledWith('leg-a');
    expect(stopSession).not.toHaveBeenCalled();
    expect(group()).toBeInTheDocument();
  });

  it('shows in the pill after Show chat, and its hang up ends it for everyone', async () => {
    await upgrade();
    fireEvent.click(screen.getByTestId('voice-call-hide'));
    expect(screen.getByRole('region', { name: 'Group call' })).toBe(screen.getByTestId('voice-call-pill'));
    expect(screen.getByTestId('voice-call-button')).toHaveAccessibleName('Show voice call');
    fireEvent.click(screen.getByTestId('voice-call-pill-hang-up'));
    expect(bridge.endAll).toHaveBeenCalled();
    expect(streams.every((s) => s.tracks.every((t) => t.readyState === 'ended'))).toBe(true);
    expect(screen.queryByTestId('voice-call-pill')).toBeNull();
    expect(useVoiceCallStore.getState().grouped).toBe(false);
  });

  it('Hang up ends every leg and closes the screen', async () => {
    await upgrade();
    fireEvent.click(screen.getByTestId('group-call-end-all'));
    expect(bridge.endAll).toHaveBeenCalled();
    expect(peers.every((p) => p.close.mock.calls.length > 0)).toBe(true);
    expect(group()).toBeNull();
    expect(screen.queryByTestId('voice-call-overlay')).toBeNull();
    expect(stopSession).not.toHaveBeenCalled();
  });

  it('says why when main ends the call', async () => {
    await upgrade();
    push(snapshot(2, 'ended', { state: 'ended', endReason: 'cap' }));
    expect(group()).toBeNull();
    expect(screen.getByTestId('voice-call-ended-message')).toHaveTextContent('The call reached its time limit.');
    expect(streams.every((s) => s.tracks.every((t) => t.readyState === 'ended'))).toBe(true);
  });
});

describe('empty, refused and failed', () => {
  it('says nobody can be added, and why each listed computer can\'t', async () => {
    hostList = {
      eligible: [],
      unavailable: [
        { hostId: 'peer:mini', label: 'Mac Mini', reason: 'group_calls_off' },
        { hostId: 'peer:old', label: 'Studio', reason: 'host_offline' },
      ],
    };
    await call();
    fireEvent.click(await screen.findByTestId('voice-call-add'));
    expect(await screen.findByTestId('group-call-nobody')).toHaveTextContent('No one can be added right now.');
    const rows = screen.getAllByTestId('group-call-unavailable');
    expect(rows[0]).toHaveTextContent('Group voice calls are off there');
    expect(rows[1]).toHaveTextContent('Offline');
  });

  it('shows a refusal in its own words, never main\'s or a provider\'s, and keeps the call', async () => {
    bridge.add.mockImplementation(async () => ({ ok: false, code: 'group_calls_off', message: 'PROVIDER 403 secret detail' }));
    await call();
    await openConfirm();
    fireEvent.click(screen.getByTestId('group-call-start'));
    expect(await screen.findByRole('alert')).toHaveTextContent('Group voice calls are turned off on that computer.');
    expect(screen.queryByText(/PROVIDER 403/)).toBeNull();
    expect(screen.getByTestId('voice-call-overlay')).toHaveAttribute('data-status', 'active');
    expect(novaTrack().readyState).toBe('ended');
    expect(ownTrack().readyState).toBe('live');
    // Still a call of its own: its Hang up stops the session.
    fireEvent.click(screen.getByTestId('voice-call-hang-up'));
    expect(stopSession).toHaveBeenCalledWith('live_1');
  });

  it('says when the added agent\'s leg failed, and the call goes on', async () => {
    bridge.add.mockImplementation(async () => started({ failed: true }));
    bridge.getSnapshot.mockImplementation(async () => snapshot(1, 'ended'));
    await upgrade();
    expect(await screen.findByText("Nova couldn't join. The call goes on without them.")).toBeInTheDocument();
    expect(screen.getAllByTestId('group-call-participant')).toHaveLength(1);
    expect(screen.getAllByText(/Nova/, { selector: '[data-testid="group-call-notices"] span' })).toHaveLength(1);
    expect(novaTrack().readyState).toBe('ended');
  });

  it('says when the microphone can\'t open for the add', async () => {
    await call();
    await openConfirm();
    getUserMedia.mockRejectedValueOnce(new Error('NotReadableError: raw'));
    fireEvent.click(screen.getByTestId('group-call-start'));
    expect(await screen.findByRole('alert')).toHaveTextContent("The microphone couldn't start, so no one was added.");
    expect(bridge.add).not.toHaveBeenCalled();
  });

  /** Confirms an add whose answer main holds back; call the result to give it. */
  async function addInFlight() {
    let answer: (v: unknown) => void = () => undefined;
    bridge.add.mockImplementation(() => new Promise((resolve) => { answer = resolve; }));
    await call();
    await openConfirm();
    fireEvent.click(screen.getByTestId('group-call-start'));
    await waitFor(() => expect(bridge.add).toHaveBeenCalled());
    return (value: unknown = started()) => act(async () => { answer(value); });
  }

  it.each([
    ['Cancel', () => fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))],
    ['Escape', () => fireEvent.keyDown(screen.getByTestId('group-call-confirm'), { key: 'Escape' })],
    ['Add pressed again', () => fireEvent.click(screen.getByTestId('voice-call-add'))],
  ])('%s while the add is in flight waits for the answer, then ends only the new one', async (_name, backOut) => {
    const answer = await addInFlight();
    backOut();
    expect(screen.getByTestId('group-call-start')).toHaveTextContent('Cancelling');
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeDisabled();
    expect(bridge.endLeg).not.toHaveBeenCalled();
    expect(bridge.cancelPrepared).not.toHaveBeenCalled();
    await answer();
    expect(bridge.endLeg).toHaveBeenCalledTimes(1);
    expect(bridge.endLeg).toHaveBeenCalledWith('leg-b');
    expect(bridge.endAll).not.toHaveBeenCalled();
    // A one-leg group: this call goes on, and the one backed out of got no audio and no notice.
    expect(group()).toBeInTheDocument();
    expect(ownTrack().readyState).toBe('live');
    expect(peers[0].close).not.toHaveBeenCalled();
    expect(novaTrack().readyState).toBe('ended');
    expect(peers[1].close).toHaveBeenCalled();
    expect(peers[1].setRemoteDescription).not.toHaveBeenCalled();
    // While main still has it, it is not shown: nothing to talk to, mute or remove.
    push(snapshot(2, 'listening'));
    expect(screen.getAllByTestId('group-call-participant')).toHaveLength(1);
    expect(screen.queryByRole('button', { name: /Answer next|Mute Nova|Remove Nova/ })).toBeNull();
    expect(add()).toBeNull();
    // #5648: once main has ended it, one Dispatcher is left: the normal call screen, with no notice about Nova.
    push(snapshot(3, 'ended'));
    expect(group()).toBeNull();
    expect(screen.getByTestId('voice-call-overlay')).toBeInTheDocument();
    expect(screen.queryByText(/Nova (joined|left|couldn)/)).toBeNull();
    expect(add()).toBeInTheDocument();
  });

  it('cancelling an add to a one-leg group ends only the new one too', async () => {
    await upgrade();
    push(snapshot(2, 'ended'));
    let answer: (v: unknown) => void = () => undefined;
    bridge.add.mockImplementation(() => new Promise((resolve) => { answer = resolve; }));
    await openConfirm();
    fireEvent.click(screen.getByTestId('group-call-start'));
    await waitFor(() => expect(bridge.add).toHaveBeenCalledTimes(2));
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    await act(async () => { answer({ ok: true, value: { callId: 'live_1', legs: [{ id: 'leg-c', hostId: 'peer:laptop', answerSdp: FAKE_ANSWER }] } }); });
    expect(bridge.endLeg).toHaveBeenCalledWith('leg-c');
    expect(bridge.endAll).not.toHaveBeenCalled();
    expect(ownTrack().readyState).toBe('live');
    expect(streams.at(-1)!.tracks[0].readyState).toBe('ended');
    // One Dispatcher is left: once "Nova left" has gone (it expires on its own), the normal call screen (#5648).
    act(() => { useGroupCallStore.setState({ notices: [] }); });
    expect(group()).toBeNull();
    expect(screen.getByTestId('voice-call-overlay')).toBeInTheDocument();
  });

  const refused = { ok: false as const, code: 'failed' as const, message: '' };
  const threw = (): Promise<never> => Promise.reject(new Error('gone'));

  it.each([
    ['refused', async () => refused],
    ['thrown', threw],
  ])('asks once more when ending the backed-out leg is %s', async (_name, first) => {
    bridge.endLeg.mockImplementationOnce(first);
    const answer = await addInFlight();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    await answer();
    await waitFor(() => expect(bridge.endLeg).toHaveBeenCalledTimes(2));
    await act(async () => undefined);
    expect(bridge.endLeg).toHaveBeenLastCalledWith('leg-b');
    expect(bridge.legMediaLost).not.toHaveBeenCalled();
  });

  it('reports the backed-out leg lost when main will not end it', async () => {
    bridge.endLeg.mockImplementationOnce(async () => refused).mockImplementationOnce(threw);
    const answer = await addInFlight();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    await answer();
    await waitFor(() => expect(bridge.legMediaLost).toHaveBeenCalledWith('leg-b'));
    await act(async () => undefined);
    expect(bridge.endLeg).toHaveBeenCalledTimes(2);
    expect(bridge.endAll).not.toHaveBeenCalled();
    push(snapshot(2, 'paused'));
    expect(screen.getAllByTestId('group-call-participant')).toHaveLength(1);
  });

  it('shows the backed-out leg again when main takes neither, so it can be removed', async () => {
    bridge.endLeg.mockImplementationOnce(async () => refused).mockImplementationOnce(async () => refused);
    bridge.legMediaLost.mockImplementationOnce(async () => refused);
    const answer = await addInFlight();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    await answer();
    expect(await screen.findByText('Nova is still on the call. Use Remove to end it.')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Remove Nova' }));
    expect(bridge.endLeg).toHaveBeenCalledTimes(3);
  });

  it('N1: a backed-out leg shown again as still on the call is not also announced as joined', async () => {
    bridge.endLeg.mockImplementationOnce(async () => refused).mockImplementationOnce(async () => refused);
    bridge.legMediaLost.mockImplementationOnce(async () => refused);
    const answer = await addInFlight();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    await answer();
    expect(await screen.findByText('Nova is still on the call. Use Remove to end it.')).toBeInTheDocument();
    push(snapshot(5, 'listening'));
    push(snapshot(6, 'waiting'));
    expect(screen.queryByText('Nova joined')).toBeNull();
  });

  /** Holds the step before the add is sent; call the result to let it finish. */
  function holdSetup(step: 'prepareMedia' | 'getUserMedia') {
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => { release = resolve; });
    if (step === 'prepareMedia') bridge.prepareMedia.mockImplementationOnce(async () => { await held; return { ok: true, value: {} }; });
    else getUserMedia.mockImplementationOnce(async () => { await held; const s = new FakeStream(); streams.push(s); return s; });
    return () => act(async () => { release(); });
  }

  it.each(['prepareMedia', 'getUserMedia'] as const)('a Cancel during %s never cancels the confirmation picked after it', async (step) => {
    await call();
    await openConfirm();
    const finishOld = holdSetup(step);
    fireEvent.click(screen.getByTestId('group-call-start'));
    if (step === 'getUserMedia') await waitFor(() => expect(getUserMedia).toHaveBeenCalledTimes(2));
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(bridge.cancelPrepared).toHaveBeenCalledTimes(1);
    // Picked again, and main has not answered yet when the old setup finishes.
    let picked: () => void = () => undefined;
    const answered = new Promise<void>((resolve) => { picked = resolve; });
    bridge.prepareAdd.mockImplementationOnce(async () => { await answered; return { ok: true, value: { id: 'k2', participants: [ATLAS, NOVA], capS: 1200, upgradeOf: 'live_1' } }; });
    fireEvent.click(screen.getByTestId('voice-call-add'));
    fireEvent.click(await screen.findByTestId('group-call-candidate'));
    expect(bridge.prepareAdd).toHaveBeenCalledTimes(2);
    await finishOld();
    await act(async () => { picked(); });
    expect(bridge.cancelPrepared).toHaveBeenCalledTimes(1);
    expect(bridge.add).not.toHaveBeenCalled();
    // The newer confirmation still adds.
    fireEvent.click(screen.getByTestId('group-call-start'));
    expect(await screen.findByTestId('group-call')).toBeInTheDocument();
  });

  it.each(['prepareMedia', 'getUserMedia'] as const)('a group call ending during %s still has main forget the confirmation', async (step) => {
    await upgrade();
    push(snapshot(2, 'ended'));
    await openConfirm();
    const finishOld = holdSetup(step);
    fireEvent.click(screen.getByTestId('group-call-start'));
    if (step === 'getUserMedia') await waitFor(() => expect(getUserMedia).toHaveBeenCalledTimes(3));
    push(snapshot(3, 'ended', { state: 'ended', endReason: 'cap' }));
    expect(group()).toBeNull();
    expect(bridge.cancelPrepared).not.toHaveBeenCalled();
    await finishOld();
    expect(bridge.cancelPrepared).toHaveBeenCalledTimes(1);
    expect(bridge.add).toHaveBeenCalledTimes(1);
    expect(streams.every((s) => s.tracks.every((t) => t.readyState === 'ended'))).toBe(true);
  });

  it('a cancelled add that main refuses leaves the 1:1 call as it was', async () => {
    const answer = await addInFlight();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    await answer({ ok: false, code: 'busy', message: '' });
    expect(screen.queryByTestId('group-call-confirm')).toBeNull();
    expect(screen.queryByTestId('group-call-pick')).toBeNull();
    expect(screen.getByTestId('voice-call-overlay')).toHaveAttribute('data-status', 'active');
    expect(ownTrack().readyState).toBe('live');
    expect(novaTrack().readyState).toBe('ended');
    expect(bridge.endLeg).not.toHaveBeenCalled();
    expect(bridge.endAll).not.toHaveBeenCalled();
    expect(stopSession).not.toHaveBeenCalled();
  });

  it('Cancel before anything is sent stops there', async () => {
    let prepared: (v: unknown) => void = () => undefined;
    bridge.prepareMedia.mockImplementation(() => new Promise((resolve) => { prepared = resolve; }));
    await call();
    await openConfirm();
    fireEvent.click(screen.getByTestId('group-call-start'));
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByTestId('group-call-confirm')).toBeNull();
    await act(async () => { prepared({ ok: true, value: {} }); });
    expect(getUserMedia).toHaveBeenCalledTimes(1);
    expect(bridge.add).not.toHaveBeenCalled();
    expect(bridge.cancelPrepared).toHaveBeenCalled();
    expect(ownTrack().readyState).toBe('live');
  });

  it.each([
    ['on the call screen', false],
    ['after Cancel', true],
  ])('ends this call when the add answers that it has gone (%s)', async (_name, cancelled) => {
    const answer = await addInFlight();
    if (cancelled) fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    // No 1:1 ended notice comes: main had taken the session over before it dropped.
    await answer({ ok: false, code: 'not_active', message: '' });
    expect(screen.getByTestId('voice-call-ended-message')).toHaveTextContent('Your call dropped while they were being added, so it was ended.');
    expect(ownTrack().readyState).toBe('ended');
    expect(novaTrack().readyState).toBe('ended');
    expect(peers.every((p) => p.close.mock.calls.length > 0)).toBe(true);
    expect(stopSession).toHaveBeenCalledWith('live_1');
    expect(group()).toBeNull();
    expect(screen.queryByTestId('group-call-confirm')).toBeNull();
  });

  const CALL_AGAIN = 'This call uses a different voice provider than this computer is set to now. End it and call again to add a Dispatcher.';

  it.each([
    ['picking', CALL_AGAIN, CALL_AGAIN],
    ['picking', '', "This call can't take another Dispatcher."],
    ['confirming', CALL_AGAIN, CALL_AGAIN],
  ])('says what main says when the call can\'t be added to (%s, "%s")', async (step, message, shown) => {
    const refusal = async () => ({ ok: false as const, code: 'not_upgradable' as const, message });
    if (step === 'picking') bridge.prepareAdd.mockImplementation(refusal);
    else bridge.add.mockImplementation(refusal);
    await call();
    fireEvent.click(await screen.findByTestId('voice-call-add'));
    fireEvent.click(await screen.findByTestId('group-call-candidate'));
    if (step === 'confirming') fireEvent.click(await screen.findByTestId('group-call-start'));
    expect(await screen.findByRole('alert')).toHaveTextContent(shown);
    expect(screen.getByTestId('voice-call-overlay')).toHaveAttribute('data-status', 'active');
  });

  it('Add pressed again closes the list', async () => {
    await call();
    fireEvent.click(await screen.findByTestId('voice-call-add'));
    await screen.findByTestId('group-call-pick');
    fireEvent.click(screen.getByTestId('voice-call-add'));
    expect(screen.queryByTestId('group-call-pick')).toBeNull();
    expect(screen.getByTestId('voice-call-overlay')).toHaveAttribute('data-status', 'active');
  });

  it('names the setup step that failed, and blames the microphone only when it did', async () => {
    await call();
    await openConfirm();
    getUserMedia.mockRejectedValueOnce(new Error('raw detail'));
    fireEvent.click(screen.getByTestId('group-call-start'));
    expect(await screen.findByRole('alert')).toHaveTextContent("The microphone couldn't start");
    bridge.prepareMedia.mockImplementationOnce(async () => ({ ok: true, value: { dataChannel: { portId: 'p1', label: 'events' } } }));
    fireEvent.click(await screen.findByTestId('group-call-candidate'));
    fireEvent.click(await screen.findByTestId('group-call-start'));
    expect(await screen.findByText(/couldn't open the voice data channel/)).toBeInTheDocument();
    vi.stubGlobal('RTCPeerConnection', class extends FakePeer {
      constructor() { super(); peers.push(this); this.createOffer.mockRejectedValue(new Error('raw detail')); }
    });
    fireEvent.click(await screen.findByTestId('group-call-candidate'));
    fireEvent.click(await screen.findByTestId('group-call-start'));
    expect(await screen.findByText(/The voice connection couldn't be set up/)).toBeInTheDocument();
    expect(screen.queryByText(/microphone couldn't start|raw detail/)).toBeNull();
    expect(bridge.add).not.toHaveBeenCalled();
  });

  it('ends everything when main answers an add without naming the leg that was this call', async () => {
    bridge.add.mockImplementation(async () => ({
      ok: true as const,
      value: { callId: 'live_1', legs: [{ id: 'leg-a', hostId: 'this-computer' }, { id: 'leg-b', hostId: 'peer:laptop', answerSdp: FAKE_ANSWER }] },
    }));
    await call();
    await openConfirm();
    fireEvent.click(screen.getByTestId('group-call-start'));
    await waitFor(() => expect(screen.getByTestId('voice-call-ended-message')).toHaveTextContent("Adding them didn't work, so the call was ended."));
    expect(group()).toBeNull();
    expect(bridge.endAll).toHaveBeenCalled();
    expect(stopSession).toHaveBeenCalledWith('live_1');
    expect(streams).toHaveLength(2);
    expect(streams.every((s) => s.tracks.every((t) => t.readyState === 'ended'))).toBe(true);
    expect(peers.every((p) => p.close.mock.calls.length > 0)).toBe(true);
    expect(useVoiceCallStore.getState().grouped).toBe(false);
  });

  it('opens the new leg\'s microphone silent, and it stays so until main\'s picture routes it', async () => {
    let atOffer: boolean | undefined;
    bridge.add.mockImplementation(async () => { atOffer = novaTrack().enabled; return started(); });
    bridge.getSnapshot.mockImplementation(async () => null);
    await call();
    await openConfirm();
    fireEvent.click(screen.getByTestId('group-call-start'));
    await waitFor(() => expect(peers[1]?.setRemoteDescription).toHaveBeenCalled());
    expect(atOffer).toBe(false);
    expect(novaTrack().enabled).toBe(false);
    push(snapshot(1, 'listening', { addressedId: 'leg-b' }));
    expect(novaTrack().enabled).toBe(true);
  });

  it('silences a leg the picture no longer lists', async () => {
    await upgrade();
    push(snapshot(2, 'listening', { addressedId: 'leg-b' }));
    expect(novaTrack().enabled).toBe(true);
    push(snapshot(3, 'waiting', { participants: [snapshot(3).participants[0]], addressedId: 'leg-b' }));
    expect(novaTrack().enabled).toBe(false);
  });

  it('silences this computer\'s own leg when the picture no longer lists it', async () => {
    await upgrade();
    push(snapshot(2, 'waiting', { audibleId: 'leg-a' }));
    expect(ownTrack().enabled).toBe(true);
    const player = document.querySelector('audio')!;
    expect(player.muted).toBe(false);
    push(snapshot(3, 'waiting', { participants: [snapshot(3).participants[1]], audibleId: 'leg-a' }));
    expect(ownTrack().enabled).toBe(false);
    expect(player.muted).toBe(true);
  });

  it('hanging up while the add is in flight ends both what was and what main made', async () => {
    let answer: (v: ReturnType<typeof started>) => void = () => undefined;
    bridge.add.mockImplementation(() => new Promise((resolve) => { answer = resolve; }));
    await call();
    await openConfirm();
    fireEvent.click(screen.getByTestId('group-call-start'));
    await waitFor(() => expect(bridge.add).toHaveBeenCalled());
    fireEvent.click(screen.getByTestId('voice-call-hang-up'));
    expect(stopSession).toHaveBeenCalledWith('live_1');
    await act(async () => { answer(started()); });
    expect(bridge.endAll).toHaveBeenCalled();
    expect(group()).toBeNull();
    expect(streams.every((s) => s.tracks.every((t) => t.readyState === 'ended'))).toBe(true);
  });
});

describe('the Dispatcher stopping', () => {
  const stopDispatcher = () => act(() => {
    useAgentStore.setState((s) => ({ agents: { ...s.agents, [CHAT]: { ...s.agents[CHAT], status: 'sleeping' } } }));
  });
  const allMicsEnded = () => streams.every((s) => s.tracks.every((t) => t.readyState === 'ended'));

  it('mid group call ends it for everyone, with every microphone', async () => {
    await upgrade();
    stopDispatcher();
    expect(bridge.endAll).toHaveBeenCalledTimes(1);
    expect(allMicsEnded()).toBe(true);
    expect(peers.every((p) => p.close.mock.calls.length > 0)).toBe(true);
    expect(group()).toBeNull();
    expect(screen.getByTestId('voice-call-ended-message')).toHaveTextContent('Voice ended because the Dispatcher stopped.');
    // Main ending it too, later, changes nothing.
    push(snapshot(2, 'ended', { state: 'ended', endReason: 'turned_off' }));
    expect(screen.getByTestId('voice-call-ended-message')).toHaveTextContent('Voice ended because the Dispatcher stopped.');
    expect(bridge.endAll).toHaveBeenCalledTimes(1);
  });

  it('after main already ended the group call is nothing to do', async () => {
    await upgrade();
    push(snapshot(2, 'ended', { state: 'ended', endReason: 'turned_off' }));
    stopDispatcher();
    expect(screen.getByTestId('voice-call-ended-message')).toHaveTextContent('voice, group calls or the Dispatcher was turned off');
    expect(bridge.endAll).not.toHaveBeenCalled();
    expect(allMicsEnded()).toBe(true);
  });

  it('still ends it when this computer\'s own leg has already left', async () => {
    await upgrade();
    act(() => { peers[0].fail(); });
    stopDispatcher();
    expect(bridge.endAll).toHaveBeenCalled();
    expect(allMicsEnded()).toBe(true);
  });

  it('while an agent is being added stops the session and what main made', async () => {
    let answer: (v: ReturnType<typeof started>) => void = () => undefined;
    bridge.add.mockImplementation(() => new Promise((resolve) => { answer = resolve; }));
    await call();
    await openConfirm();
    fireEvent.click(screen.getByTestId('group-call-start'));
    await waitFor(() => expect(bridge.add).toHaveBeenCalled());
    stopDispatcher();
    expect(stopSession).toHaveBeenCalledWith('live_1');
    await act(async () => { answer(started()); });
    expect(bridge.endAll).toHaveBeenCalled();
    expect(allMicsEnded()).toBe(true);
  });

  it('voice being turned off ends the group call here too', async () => {
    await upgrade();
    flags[VOICE_DISPATCHER_FLAG] = false;
    act(() => { for (const l of [...flagListeners]) l(false); });
    expect(bridge.endAll).toHaveBeenCalled();
    expect(allMicsEnded()).toBe(true);
  });
});
