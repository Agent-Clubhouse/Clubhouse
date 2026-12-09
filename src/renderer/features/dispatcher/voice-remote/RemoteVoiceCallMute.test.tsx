/**
 * #5307: Mute on a call to another computer's Dispatcher. A synthetic sender
 * stands in for the connection: it carries a track's audio only while that
 * track is live and enabled, as WebRTC does. No microphone, no audio data and
 * no real call.
 */
import { webcrypto } from 'node:crypto';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { VOICE_DISCLOSURE_VERSION, VOICE_DISPATCHER_FLAG, type VoiceMediaOffer } from '../../../../shared/voice';
import type { RemoteVoiceStartResult } from '../../../../shared/voice-remote';
import { useAnnexClientStore } from '../../../stores/annexClientStore';
import { RemoteDispatcherCall } from '../RemoteDispatcherCall';
import { FAKE_ANSWER, FakePeer, FakeStream, FakeTrack } from '../voice/__tests__/voice-fakes';
import { RemoteVoiceCallHost } from './RemoteVoiceCallHost';
import { RemoteVoiceCallPill } from './RemoteVoiceCallPill';
import { remoteVoiceCall, resetRemoteVoiceCallStoreForTests, useRemoteVoiceCallStore } from './remoteVoiceCallStore';

vi.mock('../../../plugins/renderer-logger', () => ({ rendererLog: vi.fn() }));

const peers: FakePeer[] = [];
const streams: FakeStream[] = [];
class SendingPeer extends FakePeer {
  constructor() { super(); peers.push(this); }
}

/** One tick of the open connection: how many of its tracks put audio on the wire. */
function framesSent(): number {
  const peer = peers[peers.length - 1];
  if (!peer || peer.connectionState === 'closed') return 0;
  return peer.addTrack.mock.calls.filter(([track]) => (track as FakeTrack).enabled && (track as FakeTrack).readyState === 'live').length;
}

let sessions = 0;
const remoteStart = vi.fn(async (_m: string, _o: VoiceMediaOffer, _r?: string): Promise<RemoteVoiceStartResult> => ({
  ok: true, sessionId: `vs_${++sessions}`, answerSdp: FAKE_ANSWER, expiresAt: '2099-01-01T00:00:00.000Z',
}));
const remoteStop = vi.fn(async () => undefined);

beforeEach(() => {
  resetRemoteVoiceCallStoreForTests();
  peers.length = 0;
  streams.length = 0;
  sessions = 0;
  remoteStart.mockClear();
  remoteStop.mockClear();
  vi.stubGlobal('crypto', webcrypto);
  Object.defineProperty(navigator, 'mediaDevices', {
    configurable: true,
    value: { getUserMedia: vi.fn(async () => { const s = new FakeStream(); streams.push(s); return s; }) },
  });
  vi.stubGlobal('RTCPeerConnection', SendingPeer);
  vi.spyOn(HTMLMediaElement.prototype, 'play').mockImplementation(async () => undefined);
  const w = window as unknown as { clubhouse: Record<string, Record<string, unknown>> };
  w.clubhouse.app = { ...w.clubhouse.app, getExperimentalSettings: vi.fn(async () => ({ [VOICE_DISPATCHER_FLAG]: true })) };
  w.clubhouse.voice = {
    ...w.clubhouse.voice,
    prepare: vi.fn(async () => ({ ok: true })),
    micStatus: vi.fn(async () => 'granted'),
    isDisclosureAccepted: vi.fn(async () => true),
    getDisclosurePrompt: undefined,
    onFlagChanged: () => () => undefined,
  };
  w.clubhouse.voiceRemote = {
    start: remoteStart,
    stop: remoteStop,
    playbackDrained: vi.fn(async () => undefined),
    availability: vi.fn(async () => ({
      ok: true,
      availability: { dispatcherId: 'disp', voice: { enabled: true, provider: 'GPT-Live', providerAvailable: true, allowPairedCalls: true, disclosureVersion: VOICE_DISCLOSURE_VERSION, reasons: [] } },
    })),
    restart: vi.fn(async () => ({ ok: false, code: 'renegotiate_unsupported' })),
    onEvent: () => () => undefined,
  };
  useAnnexClientStore.setState({
    satellites: [{
      id: 'sat-mini', alias: 'Mac Mini', icon: 'computer', color: 'indigo', fingerprint: 'MACMINI', state: 'connected', host: 'h', mainPort: 1, pairingPort: 2, lastError: null, needsPairing: false,
      snapshot: { grantRequests: [], dispatcher: { agent: { id: 'disp', name: 'Tael', color: 'emerald', projectId: 'dispatcher', kind: 'durable', status: 'running' } } },
    }],
  } as never);
});

afterEach(() => { act(() => { resetRemoteVoiceCallStoreForTests(); }); });

function tree(view: boolean) {
  return (
    <>
      <RemoteVoiceCallHost>
        <RemoteVoiceCallPill onReturn={vi.fn()} />
      </RemoteVoiceCallHost>
      {view && <RemoteDispatcherCall machine="MACMINI" />}
    </>
  );
}

async function connected() {
  const view = render(tree(true));
  fireEvent.click(await screen.findByTestId('remote-voice-call'));
  await waitFor(() => expect(screen.getByTestId('voice-call-overlay')).toHaveAttribute('data-status', 'active'));
  return view;
}

const click = (testId: string) => fireEvent.click(screen.getByTestId(testId));

describe('mute on a call to another computer (#5307)', () => {
  it('sends no audio while muted, keeps the same call, and sends again after unmute', async () => {
    await connected();
    expect(framesSent()).toBe(1);

    click('voice-call-mute');
    expect(framesSent()).toBe(0);
    expect(screen.getByTestId('voice-call-mute')).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByTestId('voice-call-mic-indicator')).toHaveTextContent('Microphone on, muted');
    expect(screen.getByTestId('remote-voice-mic-indicator')).toHaveTextContent('Microphone on, muted');
    // The same call: nothing ended, restarted or reopened, so what comes in is untouched.
    expect(useRemoteVoiceCallStore.getState().call.phase).toBe('live');
    expect(remoteStop).not.toHaveBeenCalled();
    expect(remoteStart).toHaveBeenCalledTimes(1);
    expect(peers).toHaveLength(1);
    expect(peers[0].close).not.toHaveBeenCalled();
    expect(streams).toHaveLength(1);

    click('voice-call-mute');
    expect(framesSent()).toBe(1);
    expect(screen.getByTestId('voice-call-mute')).toHaveAttribute('aria-pressed', 'false');
  });

  it('stays muted through minimize, the view unmounting and coming back, and unmutes from the pill', async () => {
    const view = await connected();
    click('voice-call-mute');

    click('voice-call-hide');
    expect(framesSent()).toBe(0);

    view.rerender(tree(false));
    expect(framesSent()).toBe(0);
    expect(screen.getByTestId('remote-voice-pill-mute')).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByTestId('remote-voice-call-pill-muted')).toBeInTheDocument();

    view.rerender(tree(true));
    act(() => { remoteVoiceCall.show(); });
    expect(framesSent()).toBe(0);
    expect(await screen.findByTestId('voice-call-mute')).toHaveAttribute('aria-pressed', 'true');

    view.rerender(tree(false));
    click('remote-voice-pill-mute');
    expect(framesSent()).toBe(1);
    click('remote-voice-pill-mute');
    expect(framesSent()).toBe(0);
  });

  it('keeps a resumed connection muted', async () => {
    await connected();
    click('voice-call-mute');
    await act(async () => { peers[0].fail(); });
    await waitFor(() => expect(peers).toHaveLength(2));
    await waitFor(() => expect(useRemoteVoiceCallStore.getState().call.phase).toBe('live'));
    expect(peers[1].addTrack).toHaveBeenCalled();
    expect(framesSent()).toBe(0);
    click('voice-call-mute');
    expect(framesSent()).toBe(1);
  });

  it('starts the next call unmuted', async () => {
    await connected();
    click('voice-call-mute');
    click('voice-call-hang-up');
    click('remote-voice-call');
    await waitFor(() => expect(useRemoteVoiceCallStore.getState().call.phase).toBe('live'));
    expect(framesSent()).toBe(1);
  });
});
