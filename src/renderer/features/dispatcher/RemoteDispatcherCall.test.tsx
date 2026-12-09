/**
 * Call on another paired computer's Dispatcher, in jsdom with fake media and
 * a fake host: hidden with the flag off or the host unpaired, the disclosure
 * first, the call screen named "<Name> · <Computer>", hang-up tells the host,
 * and the host's approvals answered only by a tap.
 */
import { webcrypto } from 'node:crypto';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { DispatcherLeadState } from '../../../shared/dispatcher-lead';
import type { MobileGrantRequest } from '../../../shared/mobile-control';
import { VOICE_DISCLOSURE_VERSION, VOICE_DISPATCHER_FLAG, type VoiceMediaOffer } from '../../../shared/voice';
import type { RemoteVoiceEvent, RemoteVoiceEventNotice, RemoteVoiceStartResult } from '../../../shared/voice-remote';
import { useAnnexClientStore } from '../../stores/annexClientStore';
import { _resetLeadStoreForTesting, useLeadStore } from './leadStore';
import { RemoteDispatcherCall } from './RemoteDispatcherCall';
import { FAKE_ANSWER, FAKE_OFFER, FakePeer, FakeStream } from './voice/__tests__/voice-fakes';

vi.mock('../../plugins/renderer-logger', () => ({ rendererLog: vi.fn() }));

const MACHINE = 'MACMINI';
const LEAD: DispatcherLeadState = {
  available: true, canChoose: true, role: 'peer', following: false, tookBack: false, lead: null, choices: [],
  confirmedBy: [], waitingOn: [], clearedFor: null, changedByName: null, changedAt: null,
  leadLastSeen: null, outbox: { waiting: 0, oldestAt: null, expired: 0, failed: null },
} as unknown as DispatcherLeadState;
const REQUEST = {
  requestId: 'gr_1', kind: 'call', projectId: 'p1', agent: { agentId: 'docs', name: 'docs-agent' }, actions: ['settings.app.write'], actionLabels: ['Change app settings'],
  where: 'the app', toolName: 'set_app_setting', target: null, summary: 'Wants to change app settings.', detail: null,
  arguments: null, reason: null, allowEffect: null, requestedAt: '2026-12-07T10:00:00.000Z', expiresAt: '2099-01-01T00:00:00.000Z', answers: ['allow_once', 'decline'],
} as unknown as MobileGrantRequest;

function satellite({ needsPairing = false, grantRequests = [] as MobileGrantRequest[] } = {}) {
  return {
    id: 'sat-mini', alias: 'Mac Mini', icon: 'computer', color: 'indigo', fingerprint: MACHINE, state: 'connected', host: 'h', mainPort: 1, pairingPort: 2, lastError: null,
    needsPairing,
    snapshot: { grantRequests, dispatcher: { agent: { id: 'disp', name: 'Tael', color: 'emerald', projectId: 'dispatcher', kind: 'durable', status: 'running' } } },
  };
}

let flag = true;
let accepted = true;
const flagListeners = new Set<(on: boolean) => void>();
const eventListeners = new Set<(n: RemoteVoiceEventNotice) => void>();
const streams: FakeStream[] = [];
const start = vi.fn(async (_m: string, _o: VoiceMediaOffer, _r?: string): Promise<RemoteVoiceStartResult> => ({ ok: true, sessionId: 'vs_1', answerSdp: FAKE_ANSWER, expiresAt: '2099-01-01T00:00:00.000Z' }));
const stop = vi.fn(async () => undefined);
const answerRemoteApproval = vi.fn(async () => undefined);
type Availability = Awaited<ReturnType<typeof window.clubhouse.voiceRemote.availability>>;
const AVAILABLE: Availability = { ok: true, availability: { dispatcherId: 'disp', voice: { enabled: true, provider: 'GPT-Live', providerAvailable: true, allowPairedCalls: true, disclosureVersion: VOICE_DISCLOSURE_VERSION, reasons: [] } } };
const availability = vi.fn(async (_machine: string): Promise<Availability> => AVAILABLE);

function emit(event: RemoteVoiceEvent) {
  act(() => { for (const l of [...eventListeners]) l({ machine: MACHINE.toLowerCase(), event }); });
}

beforeEach(() => {
  flag = true;
  accepted = true;
  flagListeners.clear();
  eventListeners.clear();
  streams.length = 0;
  start.mockClear();
  stop.mockClear();
  answerRemoteApproval.mockClear();
  availability.mockReset();
  availability.mockImplementation(async () => AVAILABLE);
  vi.stubGlobal('crypto', webcrypto);
  Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: { getUserMedia: vi.fn(async () => { const s = new FakeStream(); streams.push(s); return s; }) } });
  vi.stubGlobal('RTCPeerConnection', FakePeer);
  vi.spyOn(HTMLMediaElement.prototype, 'play').mockImplementation(async () => undefined);
  const w = window as unknown as { clubhouse: Record<string, Record<string, unknown>> };
  w.clubhouse.app = { ...w.clubhouse.app, getExperimentalSettings: vi.fn(async () => ({ [VOICE_DISPATCHER_FLAG]: flag })) };
  w.clubhouse.voice = {
    ...w.clubhouse.voice,
    prepare: vi.fn(async () => ({ ok: true })),
    micStatus: vi.fn(),
    isDisclosureAccepted: vi.fn(async () => accepted),
    acceptDisclosure: vi.fn(async () => { accepted = true; }),
    onFlagChanged: (l: (on: boolean) => void) => { flagListeners.add(l); return () => { flagListeners.delete(l); }; },
  };
  w.clubhouse.voiceRemote = {
    start, stop, playbackDrained: vi.fn(async () => undefined), availability, restart: vi.fn(async () => ({ ok: false, code: 'renegotiate_unsupported' })),
    onEvent: (l: (n: RemoteVoiceEventNotice) => void) => { eventListeners.add(l); return () => { eventListeners.delete(l); }; },
  };
  w.clubhouse.dispatcher = { ...w.clubhouse.dispatcher, answerRemoteApproval, getLead: vi.fn(async () => LEAD) };
  _resetLeadStoreForTesting();
  useLeadStore.setState({ state: LEAD });
  useAnnexClientStore.setState({ satellites: [satellite()] } as never);
});

const liveTracks = () => streams.flatMap((s) => s.tracks).filter((t) => t.readyState === 'live');

async function call() {
  fireEvent.click(await screen.findByTestId('remote-voice-call'));
  await screen.findByTestId('voice-call-overlay');
  await waitFor(() => expect(screen.getByTestId('voice-call-overlay')).toHaveAttribute('data-status', 'active'));
}

describe('calling another computer\'s Dispatcher', () => {
  it('is hidden with the voice flag off', async () => {
    flag = false;
    render(<RemoteDispatcherCall machine={MACHINE} />);
    await act(async () => {});
    expect(screen.queryByTestId('remote-voice-controls')).toBeNull();
  });

  it('is hidden for a computer that isn\'t paired', async () => {
    useAnnexClientStore.setState({ satellites: [satellite({ needsPairing: true })] } as never);
    render(<RemoteDispatcherCall machine={MACHINE} />);
    await act(async () => {});
    expect(screen.queryByTestId('remote-voice-call')).toBeNull();
  });

  it('turning the flag off hangs up and hides it', async () => {
    render(<RemoteDispatcherCall machine={MACHINE} />);
    await call();
    act(() => { for (const l of [...flagListeners]) l(false); });
    expect(screen.queryByTestId('remote-voice-controls')).toBeNull();
    expect(stop).toHaveBeenCalledWith('vs_1');
    expect(liveTracks()).toHaveLength(0);
  });

  it('asks for the disclosure on this computer before the first call, naming the host', async () => {
    accepted = false;
    render(<RemoteDispatcherCall machine={MACHINE} />);
    fireEvent.click(await screen.findByTestId('remote-voice-call'));
    const dialog = await screen.findByTestId('voice-disclosure');
    expect(dialog).toHaveTextContent('Before you call Tael');
    expect(dialog).toHaveTextContent('The key stays on Mac Mini');
    expect(start).not.toHaveBeenCalled();
    expect(navigator.mediaDevices.getUserMedia).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId('voice-disclosure-accept'));
    await waitFor(() => expect(start).toHaveBeenCalledWith('macmini', { transport: 'webrtc', offerSdp: FAKE_OFFER }, undefined));
    expect(window.clubhouse.voice.isDisclosureAccepted).toHaveBeenCalledWith('gpt-live');
    expect(window.clubhouse.voice.acceptDisclosure).toHaveBeenCalledWith('gpt-live');
  });

  it('shows the call screen as "Tael · Mac Mini" with the host\'s transcript, and hang-up tells the host', async () => {
    render(<RemoteDispatcherCall machine={MACHINE} />);
    await call();
    const overlay = screen.getByTestId('voice-call-overlay');
    expect(overlay).toHaveAttribute('aria-label', 'Voice call with Tael · Mac Mini');
    emit({ type: 'voice.transcript', sessionId: 'vs_1', speaker: 'voice', delta: 'Hello from the Mac Mini.' });
    emit({ type: 'voice.mode', sessionId: 'vs_1', mode: 'standby' });
    expect(within(screen.getByTestId('voice-call-transcript')).getByText('Hello from the Mac Mini.')).toBeInTheDocument();
    expect(overlay).toHaveAttribute('data-status', 'standby');
    fireEvent.click(screen.getByTestId('voice-call-hang-up'));
    expect(stop).toHaveBeenCalledWith('vs_1');
    expect(liveTracks()).toHaveLength(0);
    expect(screen.queryByTestId('voice-call-overlay')).toBeNull();
  });

  it('a refusal after the call screen opens shows its plain message on that screen', async () => {
    // The host answers only after the screen is up, as it does over a real connection.
    let answer: (r: RemoteVoiceStartResult) => void = () => undefined;
    start.mockImplementationOnce(() => new Promise<RemoteVoiceStartResult>((r) => { answer = r; }));
    render(<RemoteDispatcherCall machine={MACHINE} />);
    fireEvent.click(await screen.findByTestId('remote-voice-call'));
    const overlay = await screen.findByTestId('voice-call-overlay');
    await waitFor(() => expect(start).toHaveBeenCalledTimes(1));
    expect(overlay).toHaveAttribute('data-status', 'connecting');
    await act(async () => { answer({ ok: false, code: 'voice_off' }); });
    expect(overlay).toHaveAttribute('data-status', 'ended');
    expect(screen.getByTestId('voice-call-ended-message')).toHaveTextContent("Tael's computer doesn't allow calls from paired devices. Turn it on in that computer's settings.");
    expect(screen.queryByTestId('remote-voice-error')).toBeNull();
  });

  it('a refusal stays beside the call button once its ended screen is closed', async () => {
    // Same inline branch as a refusal that settles before the screen's first render (not forceable in jsdom).
    let answer: (r: RemoteVoiceStartResult) => void = () => undefined;
    start.mockImplementationOnce(() => new Promise<RemoteVoiceStartResult>((r) => { answer = r; }));
    render(<RemoteDispatcherCall machine={MACHINE} />);
    fireEvent.click(await screen.findByTestId('remote-voice-call'));
    await screen.findByTestId('voice-call-overlay');
    await waitFor(() => expect(start).toHaveBeenCalledTimes(1));
    await act(async () => { answer({ ok: false, code: 'voice_off' }); });
    fireEvent.click(screen.getByTestId('voice-call-close'));
    expect(screen.queryByTestId('voice-call-overlay')).toBeNull();
    expect(screen.getByTestId('remote-voice-error')).toHaveTextContent("Tael's computer doesn't allow calls from paired devices. Turn it on in that computer's settings.");
  });

  it('the host\'s ended event says why on the screen', async () => {
    render(<RemoteDispatcherCall machine={MACHINE} />);
    await call();
    emit({ type: 'voice.ended', sessionId: 'vs_1', reason: 'revoked' });
    expect(screen.getByTestId('voice-call-overlay')).toHaveAttribute('data-status', 'ended');
    expect(screen.getByTestId('voice-call-ended-message')).toHaveTextContent('Mac Mini stopped allowing calls from this computer.');
    expect(stop).not.toHaveBeenCalled();
  });
});

describe('why the host can\'t take a call', () => {
  const unavailable = (reasons: string[], disclosureVersion = VOICE_DISCLOSURE_VERSION): Availability => ({
    ok: true,
    availability: { dispatcherId: 'disp', voice: { enabled: reasons.length === 0, provider: 'GPT-Live', providerAvailable: !reasons.includes('key_missing'), allowPairedCalls: !reasons.includes('calls_from_devices_off'), disclosureVersion, reasons: reasons as never } },
  });

  it('shows the host\'s own reasons and holds the call, from a fresh read', async () => {
    availability.mockResolvedValue(unavailable(['calls_from_devices_off', 'key_missing']));
    render(<RemoteDispatcherCall machine={MACHINE} />);
    const why = await screen.findByTestId('remote-voice-why-not');
    expect(why).toHaveTextContent("Tael's computer doesn't allow calls from paired devices. Turn it on in that computer's settings.");
    expect(why).toHaveTextContent('Mac Mini has no OpenAI key for voice.');
    expect(screen.getByTestId('remote-voice-call')).toBeDisabled();
    expect(availability).toHaveBeenCalledWith('macmini');

    // Fixed on the host: the next read (window focus) clears it. Nothing is kept from before.
    availability.mockResolvedValue(AVAILABLE);
    act(() => { window.dispatchEvent(new Event('focus')); });
    await waitFor(() => expect(screen.queryByTestId('remote-voice-why-not')).toBeNull());
    expect(screen.getByTestId('remote-voice-call')).toBeEnabled();
  });

  it('a host showing different voice terms says so', async () => {
    availability.mockResolvedValue(unavailable([], VOICE_DISCLOSURE_VERSION + 1));
    render(<RemoteDispatcherCall machine={MACHINE} />);
    expect(await screen.findByTestId('remote-voice-why-not')).toHaveTextContent('show different voice terms');
  });

  it('an unreadable catalog infers nothing: the call is offered and the host decides', async () => {
    availability.mockResolvedValue({ ok: false, code: 'unreachable' });
    render(<RemoteDispatcherCall machine={MACHINE} />);
    await waitFor(() => expect(availability).toHaveBeenCalled());
    await act(async () => {});
    expect(screen.queryByTestId('remote-voice-why-not')).toBeNull();
    expect(screen.getByTestId('remote-voice-call')).toBeEnabled();
  });
});

describe('the host\'s approvals on the call screen', () => {
  it('attention raises the host\'s pending approval; only a tap answers it', async () => {
    useAnnexClientStore.setState({ satellites: [satellite({ grantRequests: [REQUEST] })] } as never);
    render(<RemoteDispatcherCall machine={MACHINE} />);
    await call();
    fireEvent.click(screen.getByTestId('voice-call-hide'));
    expect(screen.queryByTestId('voice-call-overlay')).toBeNull();

    emit({ type: 'voice.attention', sessionId: 'vs_1', kind: 'approval', agentId: 'docs' });
    const slot = await screen.findByTestId('remote-voice-call-approvals');
    expect(screen.getByTestId('voice-call-overlay')).toBeInTheDocument();
    expect(within(slot).getByTestId('remote-voice-call-attention')).toHaveTextContent('Mac Mini is waiting on your answer.');
    expect(within(slot).getByTestId('dispatcher-remote-approval')).toHaveAttribute('data-machine', 'macmini');

    // Nothing the call says answers it.
    emit({ type: 'voice.transcript', sessionId: 'vs_1', speaker: 'person', delta: 'Yes, allow it.' });
    emit({ type: 'voice.attention', sessionId: 'vs_1', kind: 'approval', agentId: 'docs' });
    await act(async () => {});
    expect(answerRemoteApproval).not.toHaveBeenCalled();

    fireEvent.click(within(slot).getByTestId('dispatcher-remote-approval-allow_once'));
    await waitFor(() => expect(answerRemoteApproval).toHaveBeenCalledWith('macmini', 'gr_1', 'allow_once'));
    expect(answerRemoteApproval).toHaveBeenCalledTimes(1);
  });

  it('shows only that computer\'s approvals', async () => {
    const other = { ...satellite({ grantRequests: [{ ...REQUEST, requestId: 'gr_laptop' }] }), id: 'sat-laptop', alias: 'Laptop', fingerprint: 'LAPTOP' };
    useAnnexClientStore.setState({ satellites: [satellite(), other] } as never);
    render(<RemoteDispatcherCall machine={MACHINE} />);
    await call();
    expect(screen.queryByTestId('dispatcher-remote-approval')).toBeNull();
  });
});
