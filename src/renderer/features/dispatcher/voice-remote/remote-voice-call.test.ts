/**
 * A call to another computer's Dispatcher with fake media and a fake host:
 * hang-up tells the host, refusals are worded, the host's events feed the
 * screen, and a dropped call resumes within its guards.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RemoteVoiceCaller, type RemoteVoiceRequest } from '../../../../main/services/annex-voice-remote';
import type { VoiceMediaOffer } from '../../../../shared/voice';
import {
  REMOTE_VOICE_REFUSAL_CODES, REMOTE_VOICE_RESUME_MAX, remoteVoiceErrorMessage,
  type RemoteVoiceEvent, type RemoteVoiceEventNotice, type RemoteVoiceRestartResult, type RemoteVoiceStartResult,
} from '../../../../shared/voice-remote';
import { FAKE_ANSWER, FAKE_OFFER, FakePeer, FakeStream } from '../voice/__tests__/voice-fakes';
import { RemoteVoiceCall, type RemoteVoiceCallDeps } from './remote-voice-call';

const PEER = { name: 'Tael', computer: 'Mac Mini' };
const MACHINE = 'macmini';

function fakeHost(results: RemoteVoiceStartResult[] = []) {
  const streams: FakeStream[] = [];
  const peers: FakePeer[] = [];
  const listeners = new Set<(n: RemoteVoiceEventNotice) => void>();
  let n = 0;
  const start = vi.fn(async (_m: string, _media: VoiceMediaOffer, _resumeOf?: string): Promise<RemoteVoiceStartResult> =>
    results.shift() ?? { ok: true, sessionId: `vs_${++n}`, answerSdp: FAKE_ANSWER, expiresAt: '2099-01-01T00:00:00.000Z' });
  const stop = vi.fn(async () => undefined);
  const restart = vi.fn(async (): Promise<RemoteVoiceRestartResult> => ({ ok: false, code: 'renegotiate_unsupported' }));
  const deps: RemoteVoiceCallDeps = {
    prepare: vi.fn(async () => ({ ok: true as const })),
    micStatus: vi.fn(async () => ({ clubhouse: 'granted' as const, system: 'granted' as const, platform: 'darwin' as const })),
    getUserMedia: vi.fn(async () => { const s = new FakeStream(); streams.push(s); return s as unknown as MediaStream; }),
    createPeer: () => { const p = new FakePeer(); peers.push(p); return p as unknown as RTCPeerConnection; },
    playRemote: vi.fn(),
    start, stop, restart,
    onEvent: (l) => { listeners.add(l); return () => { listeners.delete(l); }; },
  };
  const call = new RemoteVoiceCall(MACHINE, () => PEER, deps);
  const emit = (event: RemoteVoiceEvent, machine = MACHINE) => { for (const l of [...listeners]) l({ machine, event }); };
  const live = () => streams.flatMap((s) => s.tracks).filter((t) => t.readyState === 'live');
  return { call, deps, start, stop, restart, peers, emit, live, listeners };
}

async function connected(host: ReturnType<typeof fakeHost>) {
  await host.call.start();
  expect(host.call.getState().phase).toBe('live');
}

describe('a remote voice call', () => {
  it('sends only its offer to the host and plays the answer', async () => {
    const host = fakeHost();
    await connected(host);
    expect(host.start).toHaveBeenCalledWith(MACHINE, { transport: 'webrtc', offerSdp: FAKE_OFFER });
    expect(host.peers[0].setRemoteDescription).toHaveBeenCalledWith({ type: 'answer', sdp: FAKE_ANSWER });
    expect(host.call.getState().micLive).toBe(true);
  });

  it('hang-up tells the host to end that session and stops the microphone', async () => {
    const host = fakeHost();
    await connected(host);
    host.call.hangUp();
    expect(host.stop).toHaveBeenCalledWith('vs_1');
    expect(host.live()).toHaveLength(0);
    expect(host.peers[0].close).toHaveBeenCalled();
    expect(host.call.getState()).toMatchObject({ phase: 'idle', micLive: false, error: null });
    expect(host.listeners.size).toBe(0);
  });

  it('a hang-up while the host is still answering ends that session when it arrives', async () => {
    const host = fakeHost();
    let answer!: (r: RemoteVoiceStartResult) => void;
    host.start.mockImplementationOnce(() => new Promise((r) => { answer = r; }));
    const starting = host.call.start();
    await vi.waitFor(() => expect(host.start).toHaveBeenCalled());
    host.call.hangUp();
    answer({ ok: true, sessionId: 'vs_late', answerSdp: FAKE_ANSWER, expiresAt: '2099-01-01T00:00:00.000Z' });
    await starting;
    expect(host.stop).toHaveBeenCalledWith('vs_late');
    expect(host.live()).toHaveLength(0);
  });

  it.each(REMOTE_VOICE_REFUSAL_CODES)('a %s refusal says why in plain words and frees the microphone', async (code) => {
    const host = fakeHost([{ ok: false, code }]);
    await host.call.start();
    expect(host.call.getState()).toMatchObject({ phase: 'idle', code, error: remoteVoiceErrorMessage(code, PEER) });
    expect(host.live()).toHaveLength(0);
    expect(host.stop).not.toHaveBeenCalled();
  });

  it('a refused prepare stops before the microphone', async () => {
    const host = fakeHost();
    vi.mocked(host.deps.prepare).mockResolvedValueOnce({ ok: false, code: 'disclosure', message: 'Read and accept how voice works before starting it.' });
    await host.call.start();
    expect(host.deps.getUserMedia).not.toHaveBeenCalled();
    expect(host.call.getState().code).toBe('disclosure');
  });

  it('shows the host\'s transcript, mode and attention; an end says why', async () => {
    const host = fakeHost();
    await connected(host);
    host.emit({ type: 'voice.transcript', sessionId: 'vs_1', speaker: 'person', delta: 'What is ' });
    host.emit({ type: 'voice.transcript', sessionId: 'vs_1', speaker: 'person', delta: 'running?' });
    host.emit({ type: 'voice.transcript', sessionId: 'vs_1', speaker: 'voice', delta: 'Two agents.' });
    host.emit({ type: 'voice.transcript', sessionId: 'vs_other', speaker: 'voice', delta: 'Not this call.' });
    host.emit({ type: 'voice.transcript', sessionId: 'vs_1', speaker: 'voice', delta: 'Wrong computer.' }, 'laptop');
    host.emit({ type: 'voice.mode', sessionId: 'vs_1', mode: 'standby' });
    host.emit({ type: 'voice.attention', sessionId: 'vs_1', kind: 'approval', agentId: 'agent_1' });
    const state = host.call.getState();
    expect(state.transcript.map((l) => [l.speaker, l.text])).toEqual([['person', 'What is running?'], ['dispatcher', 'Two agents.']]);
    expect(state.mode).toBe('standby');
    expect(state.attention).toEqual({ agentId: 'agent_1' });
    host.emit({ type: 'voice.ended', sessionId: 'vs_1', reason: 'lifetime_cap' });
    expect(host.call.getState()).toMatchObject({ phase: 'idle', error: 'The call reached its time limit.', attention: null });
    expect(host.call.getState().transcript).toHaveLength(2);
    expect(host.stop).not.toHaveBeenCalled();
    expect(host.live()).toHaveLength(0);
  });

  it('clears the whole caller attention banner on voice.attention kind: cleared while the call stays live (#5270)', async () => {
    const host = fakeHost();
    await connected(host);
    host.emit({ type: 'voice.attention', sessionId: 'vs_1', kind: 'approval', agentId: 'disp-chat' });
    expect(host.call.getState().attention).toEqual({ agentId: 'disp-chat' });
    // Even if cleared carries another agentId (last-resolved agent), it drops the whole banner.
    host.emit({ type: 'voice.attention', sessionId: 'vs_1', kind: 'cleared', agentId: 'disp-ctl' });
    expect(host.call.getState()).toMatchObject({ phase: 'live', attention: null });
  });

  it('a dropped connection that can\'t be restarted resumes with resumeOf, on the same microphone', async () => {
    const host = fakeHost();
    await connected(host);
    host.peers[0].fail();
    await vi.waitFor(() => expect(host.call.getState().phase).toBe('live'));
    expect(host.restart).toHaveBeenCalledWith('vs_1', { transport: 'webrtc', offerSdp: FAKE_OFFER });
    expect(host.start).toHaveBeenLastCalledWith(MACHINE, { transport: 'webrtc', offerSdp: FAKE_OFFER }, 'vs_1');
    expect(host.peers).toHaveLength(2);
    expect(host.peers[0].close).toHaveBeenCalled();
    expect(host.deps.getUserMedia).toHaveBeenCalledTimes(1);
    host.call.hangUp();
    expect(host.stop).toHaveBeenCalledWith('vs_2');
  });

  it(`gives up after ${REMOTE_VOICE_RESUME_MAX} resumes`, async () => {
    const host = fakeHost();
    await connected(host);
    for (let i = 0; i < REMOTE_VOICE_RESUME_MAX; i++) {
      host.peers[host.peers.length - 1].fail();
      await vi.waitFor(() => expect(host.start).toHaveBeenCalledTimes(i + 2));
      await vi.waitFor(() => expect(host.call.getState().phase).toBe('live'));
    }
    host.peers[host.peers.length - 1].fail();
    await vi.waitFor(() => expect(host.call.getState().phase).toBe('idle'));
    expect(host.start).toHaveBeenCalledTimes(REMOTE_VOICE_RESUME_MAX + 1);
    expect(host.call.getState().error).toBe('The call with Tael lost its connection.');
    expect(host.stop).toHaveBeenCalledExactlyOnceWith(`vs_${REMOTE_VOICE_RESUME_MAX + 1}`);
    expect(host.live()).toHaveLength(0);
  });

  it('a refused resume ends the call, says why and hangs up the old session', async () => {
    const host = fakeHost();
    await connected(host);
    host.start.mockResolvedValueOnce({ ok: false, code: 'resume_refused' });
    host.peers[0].fail();
    await vi.waitFor(() => expect(host.call.getState().phase).toBe('idle'));
    expect(host.call.getState().error).toBe("Tael couldn't pick the call back up. Call again.");
    expect(host.stop).toHaveBeenCalledWith('vs_1');
  });

  it('an ICE restart the host takes keeps the same session', async () => {
    const host = fakeHost();
    await connected(host);
    host.restart.mockResolvedValueOnce({ ok: true, answerSdp: FAKE_ANSWER });
    host.peers[0].fail();
    await vi.waitFor(() => expect(host.call.getState().phase).toBe('live'));
    expect(host.peers[0].createOffer).toHaveBeenLastCalledWith({ iceRestart: true });
    expect(host.start).toHaveBeenCalledTimes(1);
  });

  it('hang-up during a resume stops the old session and the replacement if it arrives later', async () => {
    const host = fakeHost();
    await connected(host);
    let answer!: (r: RemoteVoiceStartResult) => void;
    host.start.mockImplementationOnce(() => new Promise((r) => { answer = r; }));
    host.peers[0].fail();
    await vi.waitFor(() => expect(host.start).toHaveBeenCalledTimes(2));
    host.call.hangUp();
    expect(host.stop).toHaveBeenCalledExactlyOnceWith('vs_1');
    answer({ ok: true, sessionId: 'vs_late', answerSdp: FAKE_ANSWER, expiresAt: '2099-01-01T00:00:00.000Z' });
    await vi.waitFor(() => expect(host.stop).toHaveBeenCalledWith('vs_late'));
    expect(host.call.getState().phase).toBe('idle');
    expect(host.live()).toHaveLength(0);
  });
});

describe('terminal failures with the main caller', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it.each([
    'resume limit', 'restart refusal', 'restart exception', 'offer exception',
    'resume exception', 'resume refusal', 'replacement answer exception',
  ])('%s attempts bounded DELETE and stops the heartbeat even if DELETE fails', async (failure) => {
    const host = fakeHost();
    const requests: RemoteVoiceRequest[] = [];
    const sendFrame = vi.fn();
    let session = 0;
    const main = new RemoteVoiceCaller({
      request: async (_machine, input) => {
        requests.push(input);
        if (input.method === 'DELETE') throw new Error('offline');
        return { status: 200, body: Buffer.from(JSON.stringify({
          sessionId: `vb_${String(++session).padStart(32, '0')}`,
          answerSdp: FAKE_ANSWER, expiresAt: '2099-01-01T00:00:00.000Z',
        })) };
      },
      peerState: () => 'connected', isVoiceEnabled: () => true,
      isDisclosureAccepted: () => true, supportsPut: false, log: vi.fn(), sendFrame,
    });
    host.deps.start = (machine, media, resumeOf) => main.start(7, machine, media.offerSdp, resumeOf);
    host.deps.stop = (id) => main.stop(7, id);
    host.deps.restart = (id, media) => main.restart(7, id, media.offerSdp);
    await connected(host);
    await vi.advanceTimersByTimeAsync(15_000);
    expect(sendFrame).toHaveBeenCalledTimes(2);

    if (failure === 'resume limit') {
      for (let i = 0; i < REMOTE_VOICE_RESUME_MAX; i++) {
        host.peers.at(-1)!.fail();
        await vi.advanceTimersByTimeAsync(0);
        expect(host.call.getState().phase).toBe('live');
      }
    } else if (failure === 'restart refusal') {
      host.deps.restart = async () => ({ ok: false, code: 'unreachable' });
    } else if (failure === 'restart exception') {
      host.deps.restart = async () => { throw new Error('bridge unavailable'); };
    } else if (failure === 'offer exception') {
      host.peers[0].createOffer.mockRejectedValueOnce(new Error('no offer'));
    } else if (failure === 'resume exception') {
      host.deps.start = async () => { throw new Error('bridge unavailable'); };
    } else if (failure === 'resume refusal') {
      host.deps.start = async () => ({ ok: false, code: 'resume_refused' });
    } else {
      const createPeer = host.deps.createPeer;
      host.deps.createPeer = () => {
        const peer = createPeer();
        host.peers.at(-1)!.setRemoteDescription.mockRejectedValueOnce(new Error('bad answer'));
        return peer;
      };
    }
    host.peers.at(-1)!.fail();
    await vi.advanceTimersByTimeAsync(0);
    expect(host.call.getState()).toMatchObject({ phase: 'idle', micLive: false });
    expect(host.live()).toHaveLength(0);
    expect(main._sessionCount()).toBe(0);
    expect(requests.filter((r) => r.method === 'DELETE')).toEqual([
      expect.objectContaining({
        path: `/api/v1/mobile/voice/session/vb_${String(session).padStart(32, '0')}`,
        timeoutMs: 10_000,
      }),
    ]);
    const beats = sendFrame.mock.calls.length;
    await vi.advanceTimersByTimeAsync(120_000);
    expect(sendFrame).toHaveBeenCalledTimes(beats);
    expect(vi.getTimerCount()).toBe(0);
  });
});
