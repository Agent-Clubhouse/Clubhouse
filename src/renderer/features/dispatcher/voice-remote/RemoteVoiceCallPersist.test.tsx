/**
 * Regression tests for #5259: app-level ownership of remote voice calls.
 *
 * Verifies:
 * - Both local and remote calls survive a view unmount (navigating away).
 * - While the remote view is unmounted, the floating pill shows with Return
 *   (to the chat it came from) and End (which tells the host and stops the mic).
 * - Both local and remote calls still end on window pagehide/beforeunload.
 * - Unpairing or revoking a remote host still ends the call and stops the mic.
 * - Only one live call (local or remote) runs at a time.
 */
import { webcrypto } from 'node:crypto';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DispatcherLeadState } from '../../../../shared/dispatcher-lead';
import { VOICE_DISCLOSURE_VERSION, VOICE_DISPATCHER_FLAG, type VoiceMediaOffer } from '../../../../shared/voice';
import type { RemoteVoiceEvent, RemoteVoiceEventNotice, RemoteVoiceStartResult } from '../../../../shared/voice-remote';
import { useAgentStore } from '../../../stores/agentStore';
import { useAnnexClientStore } from '../../../stores/annexClientStore';
import { _resetLeadStoreForTesting, useLeadStore } from '../leadStore';
import { useDispatcherStore } from '../dispatcherStore';
import { RemoteDispatcherCall } from '../RemoteDispatcherCall';
import { VoiceCallButton } from '../voice/VoiceCallButton';
import { VoiceCallHost } from '../voice/VoiceCallHost';
import { VoiceCallPill } from '../voice/VoiceCallPill';
import { VoiceControls } from '../voice/VoiceControls';
import { resetVoiceCallStoreForTests, useVoiceCallStore, voiceCall } from '../voice/voiceCallStore';
import { FAKE_ANSWER, FakePeer, FakeStream } from '../voice/__tests__/voice-fakes';
import { RemoteVoiceCallHost } from './RemoteVoiceCallHost';
import { RemoteVoiceCallPill } from './RemoteVoiceCallPill';
import { resetRemoteVoiceCallStoreForTests, useRemoteVoiceCallStore } from './remoteVoiceCallStore';

vi.mock('../../../plugins/renderer-logger', () => ({ rendererLog: vi.fn() }));

const MACHINE = 'MACMINI';
const LEAD: DispatcherLeadState = {
  available: true, canChoose: true, role: 'peer', following: false, tookBack: false, lead: null, choices: [],
  confirmedBy: [], waitingOn: [], clearedFor: null, changedByName: null, changedAt: null,
  leadLastSeen: null, outbox: { waiting: 0, oldestAt: null, expired: 0, failed: null },
} as unknown as DispatcherLeadState;

function satellite({ needsPairing = false } = {}) {
  return {
    id: 'sat-mini', alias: 'Mac Mini', icon: 'computer', color: 'indigo', fingerprint: MACHINE, state: 'connected', host: 'h', mainPort: 1, pairingPort: 2, lastError: null,
    needsPairing,
    snapshot: { grantRequests: [], dispatcher: { agent: { id: 'disp', name: 'Tael', color: 'emerald', projectId: 'dispatcher', kind: 'durable', status: 'running' } } },
  };
}

let flag = true;
const flagListeners = new Set<(on: boolean) => void>();
const eventListeners = new Set<(n: RemoteVoiceEventNotice) => void>();
const streams: FakeStream[] = [];
const remoteStart = vi.fn(async (_m: string, _o: VoiceMediaOffer, _r?: string): Promise<RemoteVoiceStartResult> => ({
  ok: true, sessionId: 'vs_1', answerSdp: FAKE_ANSWER, expiresAt: '2099-01-01T00:00:00.000Z',
}));
const remoteStop = vi.fn(async () => undefined);
const localStartSession = vi.fn(async () => ({ ok: true as const, sessionId: 'local_1', answerSdp: FAKE_ANSWER }));
const localStopSession = vi.fn(async () => undefined);
const availability = vi.fn(async () => ({
  ok: true as const,
  availability: { dispatcherId: 'disp', voice: { enabled: true, provider: 'GPT-Live', providerAvailable: true, allowPairedCalls: true, disclosureVersion: VOICE_DISCLOSURE_VERSION, reasons: [] } },
}));

function emitRemote(event: RemoteVoiceEvent) {
  act(() => { for (const l of [...eventListeners]) l({ machine: MACHINE.toLowerCase(), event }); });
}

const liveTracks = () => streams.flatMap((s) => s.tracks).filter((t) => t.readyState === 'live');

beforeEach(() => {
  resetVoiceCallStoreForTests();
  resetRemoteVoiceCallStoreForTests();
  flag = true;
  flagListeners.clear();
  eventListeners.clear();
  streams.length = 0;
  remoteStart.mockClear();
  remoteStop.mockClear();
  localStartSession.mockClear();
  localStopSession.mockClear();
  availability.mockClear();
  vi.stubGlobal('crypto', webcrypto);
  Object.defineProperty(navigator, 'mediaDevices', {
    configurable: true,
    value: { getUserMedia: vi.fn(async () => { const s = new FakeStream(); streams.push(s); return s; }) },
  });
  vi.stubGlobal('RTCPeerConnection', FakePeer);
  vi.spyOn(HTMLMediaElement.prototype, 'play').mockImplementation(async () => undefined);

  const w = window as unknown as { clubhouse: Record<string, Record<string, unknown>> };
  w.clubhouse.app = { ...w.clubhouse.app, getExperimentalSettings: vi.fn(async () => ({ [VOICE_DISPATCHER_FLAG]: flag })) };
  w.clubhouse.voice = {
    ...w.clubhouse.voice,
    prepare: vi.fn(async () => ({ ok: true })),
    startSession: localStartSession,
    stopSession: localStopSession,
    micStatus: vi.fn(async () => 'granted'),
    getDisclosurePrompt: undefined,
    isDisclosureAccepted: vi.fn(async () => true),
    acceptDisclosure: vi.fn(async () => undefined),
    onFlagChanged: (l: (on: boolean) => void) => { flagListeners.add(l); return () => { flagListeners.delete(l); }; },
    onSessionEnded: () => () => undefined,
    onModeChanged: () => () => undefined,
    onTranscriptChanged: () => () => undefined,
  };
  w.clubhouse.voiceRemote = {
    start: remoteStart,
    stop: remoteStop,
    playbackDrained: vi.fn(async () => undefined),
    availability,
    restart: vi.fn(async () => ({ ok: false, code: 'renegotiate_unsupported' })),
    onEvent: (l: (n: RemoteVoiceEventNotice) => void) => { eventListeners.add(l); return () => { eventListeners.delete(l); }; },
  };
  w.clubhouse.dispatcher = { ...w.clubhouse.dispatcher, getLead: vi.fn(async () => LEAD) };
  _resetLeadStoreForTesting();
  useLeadStore.setState({ state: LEAD });
  useAnnexClientStore.setState({ satellites: [satellite()] } as never);
  useDispatcherStore.setState({ project: { id: 'dispatcher', name: 'Dispatcher', path: '/tmp/d' } as never, state: { agentId: 'disp_local', chatAgentId: 'disp_local', config: { name: 'Local' } } as never });
  useAgentStore.setState({ agents: { disp_local: { id: 'disp_local', name: 'Local', projectId: 'dispatcher', kind: 'durable', status: 'running', color: 'cyan' } as never } });
});

afterEach(() => {
  act(() => {
    resetVoiceCallStoreForTests();
    resetRemoteVoiceCallStoreForTests();
  });
});

describe('remote and local voice call persistence (#5259)', () => {
  it('remote call survives view unmount, shows floating pill with Return and End, and End tells the host', async () => {
    const onReturn = vi.fn();
    const { rerender } = render(
      <>
        <RemoteVoiceCallHost>
          <RemoteVoiceCallPill onReturn={onReturn} />
        </RemoteVoiceCallHost>
        <RemoteDispatcherCall machine={MACHINE} />
      </>,
    );

    fireEvent.click(await screen.findByTestId('remote-voice-call'));
    await waitFor(() => expect(screen.getByTestId('voice-call-overlay')).toHaveAttribute('data-status', 'active'));
    expect(screen.queryByTestId('remote-voice-call-pill')).toBeNull();
    expect(liveTracks()).toHaveLength(1);

    // Navigate away: unmount RemoteDispatcherCall (keep Fragment so RemoteVoiceCallHost stays mounted).
    rerender(
      <>
        <RemoteVoiceCallHost>
          <RemoteVoiceCallPill onReturn={onReturn} />
        </RemoteVoiceCallHost>
        {false}
      </>,
    );
    expect(remoteStop).not.toHaveBeenCalled();
    expect(useRemoteVoiceCallStore.getState().call.phase).toBe('live');
    expect(liveTracks()).toHaveLength(1);

    const pill = await screen.findByTestId('remote-voice-call-pill');
    expect(pill).toHaveAttribute('data-machine', 'macmini');
    expect(pill).toHaveTextContent('Tael · Mac Mini');

    // Return opens the remote chat it came from.
    fireEvent.click(screen.getByTestId('remote-voice-pill-expand'));
    expect(onReturn).toHaveBeenCalledWith('macmini');

    // End tells the host and stops the microphone.
    fireEvent.click(screen.getByTestId('remote-voice-pill-hang-up'));
    expect(remoteStop).toHaveBeenCalledWith('vs_1');
    expect(liveTracks()).toHaveLength(0);
    expect(useRemoteVoiceCallStore.getState().call.phase).toBe('idle');
    expect(screen.queryByTestId('remote-voice-call-pill')).toBeNull();
  });

  it('local call survives view unmount and still ends on window pagehide', async () => {
    const { rerender } = render(
      <>
        <VoiceCallHost>
          <VoiceCallPill pending={0} onExpand={vi.fn()} />
        </VoiceCallHost>
        <VoiceControls />
      </>,
    );

    await act(async () => { voiceCall.begin(); });
    await waitFor(() => expect(useVoiceCallStore.getState().call.phase).toBe('live'));
    expect(screen.getByTestId('voice-call-overlay')).toBeInTheDocument();

    // Navigate away: unmount VoiceControls (keep Fragment so VoiceCallHost stays mounted).
    rerender(
      <>
        <VoiceCallHost>
          <VoiceCallPill pending={0} onExpand={vi.fn()} />
        </VoiceCallHost>
        {false}
      </>,
    );
    expect(useVoiceCallStore.getState().call.phase).toBe('live');
    expect(screen.getByTestId('voice-call-pill')).toBeInTheDocument();
    expect(localStopSession).not.toHaveBeenCalled();

    // Window unload hangs up.
    act(() => { window.dispatchEvent(new Event('pagehide')); });
    expect(localStopSession).toHaveBeenCalledWith('local_1');
    expect(useVoiceCallStore.getState().call.phase).toBe('idle');
    expect(liveTracks()).toHaveLength(0);
  });

  it.each(['pagehide', 'beforeunload'] as const)('remote call still ends on window %s and tells the host', async (evt) => {
    render(
      <>
        <RemoteVoiceCallHost>
          <RemoteVoiceCallPill onReturn={vi.fn()} />
        </RemoteVoiceCallHost>
        <RemoteDispatcherCall machine={MACHINE} />
      </>,
    );

    fireEvent.click(await screen.findByTestId('remote-voice-call'));
    await waitFor(() => expect(useRemoteVoiceCallStore.getState().call.phase).toBe('live'));

    act(() => { window.dispatchEvent(new Event(evt)); });
    expect(remoteStop).toHaveBeenCalledWith('vs_1');
    expect(liveTracks()).toHaveLength(0);
    expect(useRemoteVoiceCallStore.getState().call.phase).toBe('idle');
  });

  it('remote call still ends on unpair or host revoke', async () => {
    render(
      <>
        <RemoteVoiceCallHost>
          <RemoteVoiceCallPill onReturn={vi.fn()} />
        </RemoteVoiceCallHost>
        <RemoteDispatcherCall machine={MACHINE} />
      </>,
    );

    // 1) Unpair ends the call and tells the host.
    fireEvent.click(await screen.findByTestId('remote-voice-call'));
    await waitFor(() => expect(useRemoteVoiceCallStore.getState().call.phase).toBe('live'));
    act(() => { useAnnexClientStore.setState({ satellites: [satellite({ needsPairing: true })] } as never); });
    await waitFor(() => expect(useRemoteVoiceCallStore.getState().call.phase).toBe('idle'));
    expect(remoteStop).toHaveBeenCalledWith('vs_1');
    expect(liveTracks()).toHaveLength(0);

    // 2) Re-pair, call again, then host revokes.
    remoteStop.mockClear();
    act(() => { useAnnexClientStore.setState({ satellites: [satellite({ needsPairing: false })] } as never); });
    fireEvent.click(await screen.findByTestId('remote-voice-call'));
    await waitFor(() => expect(useRemoteVoiceCallStore.getState().call.phase).toBe('live'));
    emitRemote({ type: 'voice.ended', sessionId: 'vs_1', reason: 'revoked' });
    await waitFor(() => expect(useRemoteVoiceCallStore.getState().call.phase).toBe('idle'));
    expect(liveTracks()).toHaveLength(0);
    expect(screen.getByTestId('voice-call-ended-message')).toHaveTextContent('Mac Mini stopped allowing calls from this computer.');
  });

  it('enforces one live call at a time across local and remote calls', async () => {
    render(
      <>
        <VoiceCallHost>
          <VoiceCallPill pending={0} onExpand={vi.fn()} />
        </VoiceCallHost>
        <RemoteVoiceCallHost>
          <RemoteVoiceCallPill onReturn={vi.fn()} />
        </RemoteVoiceCallHost>
        <RemoteDispatcherCall machine={MACHINE} />
      </>,
    );

    // Start remote call; attempting a local call while remote is live does nothing.
    fireEvent.click(await screen.findByTestId('remote-voice-call'));
    await waitFor(() => expect(useRemoteVoiceCallStore.getState().call.phase).toBe('live'));
    await act(async () => { voiceCall.begin(); });
    expect(localStartSession).not.toHaveBeenCalled();
    expect(useVoiceCallStore.getState().call.phase).toBe('idle');
  });

  it('keeps Show chat hidden on transcript/mode events after an attention notice, and reopens only on a new attention notice', async () => {
    render(
      <>
        <RemoteVoiceCallHost>
          <RemoteVoiceCallPill onReturn={vi.fn()} />
        </RemoteVoiceCallHost>
        <RemoteDispatcherCall machine={MACHINE} />
      </>,
    );

    fireEvent.click(await screen.findByTestId('remote-voice-call'));
    await waitFor(() => expect(screen.getByTestId('voice-call-overlay')).toHaveAttribute('data-status', 'active'));

    // First attention notice arrives, then user clicks Show chat to hide the overlay.
    emitRemote({ type: 'voice.attention', sessionId: 'vs_1', kind: 'approval', agentId: 'docs' });
    fireEvent.click(screen.getByTestId('voice-call-hide'));
    expect(screen.queryByTestId('voice-call-overlay')).toBeNull();

    // Subsequent transcript and mode events must NOT reopen the hidden overlay.
    emitRemote({ type: 'voice.transcript', sessionId: 'vs_1', speaker: 'voice', delta: 'Still here.' });
    emitRemote({ type: 'voice.mode', sessionId: 'vs_1', mode: 'standby' });
    expect(screen.queryByTestId('voice-call-overlay')).toBeNull();

    // A NEW attention notice reopens the overlay.
    emitRemote({ type: 'voice.attention', sessionId: 'vs_1', kind: 'approval', agentId: 'docs' });
    expect(await screen.findByTestId('voice-call-overlay')).toBeInTheDocument();
  });

  it('disables other call buttons with a tooltip while a call is live', async () => {
    const otherSat = { ...satellite(), id: 'sat-other', alias: 'Laptop', fingerprint: 'LAPTOP' };
    useAnnexClientStore.setState({ satellites: [satellite(), otherSat] } as never);
    render(
      <>
        <VoiceCallHost>
          <VoiceCallPill pending={0} onExpand={vi.fn()} />
        </VoiceCallHost>
        <RemoteVoiceCallHost>
          <RemoteVoiceCallPill onReturn={vi.fn()} />
        </RemoteVoiceCallHost>
        <VoiceCallButton agentId="disp_local" />
        <RemoteDispatcherCall machine={MACHINE} />
        <RemoteDispatcherCall machine="LAPTOP" />
      </>,
    );

    const remoteButtons = await screen.findAllByTestId('remote-voice-call');
    const localBtn = await screen.findByTestId('voice-call-button');
    expect(localBtn).toBeEnabled();
    expect(remoteButtons[1]).toBeEnabled();

    // Start remote call on MACMINI -> local button and LAPTOP remote button disable with tooltip.
    fireEvent.click(remoteButtons[0]);
    await waitFor(() => expect(useRemoteVoiceCallStore.getState().call.phase).toBe('live'));
    expect(localBtn).toBeDisabled();
    expect(localBtn).toHaveAttribute('title', 'Another call is in progress');
    const remainingRemoteBtn = screen.getByTestId('remote-voice-call');
    expect(remainingRemoteBtn).toBeDisabled();
    expect(remainingRemoteBtn).toHaveAttribute('title', 'Another call is in progress');
  });

  it('shows at most one pill: a live local call pill wins over an ended remote pill', async () => {
    render(
      <>
        <VoiceCallHost>
          <VoiceCallPill pending={0} onExpand={vi.fn()} />
        </VoiceCallHost>
        <RemoteVoiceCallHost>
          <RemoteVoiceCallPill onReturn={vi.fn()} />
        </RemoteVoiceCallHost>
      </>,
    );

    // Put remote call into an ended-pill state (no view mounted, screen === 'ended').
    act(() => {
      useRemoteVoiceCallStore.setState({
        machine: 'macmini',
        peer: { name: 'Tael', computer: 'Mac Mini' },
        screen: 'ended',
        call: { ...useRemoteVoiceCallStore.getState().call, phase: 'idle', error: 'Mac Mini ended the call.' },
      });
    });
    expect(await screen.findByTestId('remote-voice-call-pill')).toBeInTheDocument();

    // Start a live local call (with no local view mounted -> local pill shows); ended remote pill must hide.
    await act(async () => { voiceCall.begin(); });
    await waitFor(() => expect(useVoiceCallStore.getState().call.phase).toBe('live'));
    expect(screen.getByTestId('voice-call-pill')).toBeInTheDocument();
    expect(screen.queryByTestId('remote-voice-call-pill')).toBeNull();
  });

  it('always checks and records GPT-Live consent through RemoteVoiceCallHost even when Azure is the local provider', async () => {
    const isDisclosureAccepted = vi.fn(async (provider?: string) => provider === 'azure-voice-live');
    const acceptDisclosure = vi.fn(async () => undefined);
    const getSettings = vi.fn(async () => ({ provider: 'azure-voice-live', voice: 'marin' }));
    Object.assign(window.clubhouse.voice, { isDisclosureAccepted, acceptDisclosure, getSettings });

    render(
      <>
        <RemoteVoiceCallHost>
          <RemoteVoiceCallPill onReturn={vi.fn()} />
        </RemoteVoiceCallHost>
        <RemoteDispatcherCall machine={MACHINE} />
      </>,
    );

    fireEvent.click(await screen.findByTestId('remote-voice-call'));
    expect(await screen.findByTestId('voice-disclosure')).toBeInTheDocument();
    expect(isDisclosureAccepted).toHaveBeenCalledWith('gpt-live');
    expect(remoteStart).not.toHaveBeenCalled();

    fireEvent.click(screen.getByTestId('voice-disclosure-accept'));
    await waitFor(() => expect(remoteStart).toHaveBeenCalled());
    expect(acceptDisclosure).toHaveBeenCalledWith('gpt-live');
  });
});
