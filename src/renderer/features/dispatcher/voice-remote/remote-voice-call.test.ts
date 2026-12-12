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
import { FAKE_ANSWER, FAKE_OFFER, FakePeer, FakeStream, FakeTrack } from '../voice/__tests__/voice-fakes';
import { DRAIN_POLL_MS, DRAIN_SILENCE_MS, type LevelContext, type PlaybackDrainDeps } from '../voice/useAudioLevel';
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
    expect(host.call.getState()).toMatchObject({ phase: 'idle', error: 'The call ended after a quiet stretch, or the voice provider ended the session.', attention: null });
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

describe('goodbye playback drain on paired desktop calls (#5281)', () => {
  const SID = `vb_${'1'.padStart(32, '0')}`;
  const STALE_SID = `vb_${'9'.padStart(32, '0')}`;

  function fakeDrainMeter() {
    let amplitude = 0;
    let clock = 0;
    let nextId = 1;
    const intervals = new Map<number, { cb: () => void; ms: number; next: number }>();
    const close = vi.fn();
    const disconnect = vi.fn();
    const drainDeps: PlaybackDrainDeps = {
      createContext: (): LevelContext => ({
        createMediaStreamSource: () => ({ connect: vi.fn(), disconnect }),
        createAnalyser: () => ({
          fftSize: 512,
          getFloatTimeDomainData: (buf: Float32Array) => { buf.fill(amplitude); },
        }),
        close,
      }),
      setInterval: (cb, ms) => {
        const id = nextId++;
        intervals.set(id, { cb, ms, next: clock + ms });
        return id;
      },
      clearInterval: (id) => { intervals.delete(id as number); },
      now: () => clock,
    };
    const step = (ms: number) => {
      const target = clock + ms;
      while (true) {
        let soonest: { id: number; entry: { cb: () => void; ms: number; next: number } } | null = null;
        for (const [id, entry] of intervals) {
          if (entry.next <= target && (!soonest || entry.next < soonest.entry.next)) soonest = { id, entry };
        }
        if (!soonest) break;
        clock = soonest.entry.next;
        soonest.entry.next += soonest.entry.ms;
        soonest.entry.cb();
      }
      clock = target;
    };
    return { drainDeps, setAmplitude: (a: number) => { amplitude = a; }, step, close, disconnect };
  }

  function wiredCaller(opts: { onHold?: () => boolean; peerState?: () => 'connected' | 'offline' | 'unpaired' } = {}) {
    const meter = fakeDrainMeter();
    const frames: Array<{ machine: string; frame: unknown }> = [];
    const requests: RemoteVoiceRequest[] = [];
    const sendFrame = vi.fn((machine: string, frame: unknown) => { frames.push({ machine, frame }); });
    const main = new RemoteVoiceCaller({
      request: async (_machine, input) => {
        requests.push(input);
        const body = input.method === 'POST'
          ? { sessionId: SID, answerSdp: FAKE_ANSWER, expiresAt: '2099-01-01T00:00:00.000Z' }
          : { ended: true };
        return { status: 200, body: Buffer.from(JSON.stringify(body)) };
      },
      peerState: opts.peerState ?? (() => 'connected'),
      isVoiceEnabled: () => true,
      isDisclosureAccepted: () => true,
      supportsPut: false,
      log: vi.fn(),
      sendFrame,
    });
    const host = fakeHost();
    host.deps.start = (machine, media, resumeOf) => main.start(7, machine, media.offerSdp, resumeOf);
    host.deps.stop = (id) => main.stop(7, id);
    host.deps.restart = (id, media) => main.restart(7, id, media.offerSdp);
    host.deps.playbackDrained = async (id) => { main.playbackDrained(7, id); };
    host.deps.drainDeps = meter.drainDeps;
    if (opts.onHold) host.deps.isOnHold = opts.onHold;
    main.onEvent((owner, machine, event) => {
      if (owner === 7) host.emit(event, machine);
    });
    return { host, main, meter, frames, requests, sendFrame };
  }

  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('goodbye heard after sustained quiet, then 400 ms quiet with no transcript delta -> sends exactly one drained beat with next seq', async () => {
    const { host, main, meter, frames } = wiredCaller();
    await connected(host);
    host.peers[0].ontrack?.({ streams: [new FakeStream()] });
    await vi.advanceTimersByTimeAsync(15_000);
    expect(frames).toEqual([
      { machine: MACHINE, frame: { type: 'voice.heartbeat', sessionId: SID, seq: 1 } },
      { machine: MACHINE, frame: { type: 'voice.heartbeat', sessionId: SID, seq: 2 } },
    ]);

    main.receive(MACHINE, 'voice.ending', { type: 'voice.ending', sessionId: SID });
    // Sustained quiet (200 ms+) before goodbye speech does not fire.
    meter.setAmplitude(0);
    meter.step(DRAIN_SILENCE_MS * 2);
    expect(frames).toHaveLength(2);

    // Goodbye audio plays.
    meter.setAmplitude(0.2);
    meter.step(300);
    expect(frames).toHaveLength(2);

    // Quiet starts, then a voice transcript delta arrives mid-window and resets the 400 ms countdown.
    meter.setAmplitude(0);
    meter.step(DRAIN_SILENCE_MS - DRAIN_POLL_MS);
    expect(frames).toHaveLength(2);
    main.receive(MACHINE, 'voice.transcript', { type: 'voice.transcript', sessionId: SID, speaker: 'voice', delta: 'Goodbye!' });
    meter.step(DRAIN_SILENCE_MS - DRAIN_POLL_MS);
    expect(frames).toHaveLength(2);

    // Full quiet holds -> sends exactly one drained beat immediately with seq 3.
    meter.step(DRAIN_POLL_MS * 2);
    expect(frames).toEqual([
      { machine: MACHINE, frame: { type: 'voice.heartbeat', sessionId: SID, seq: 1 } },
      { machine: MACHINE, frame: { type: 'voice.heartbeat', sessionId: SID, seq: 2 } },
      { machine: MACHINE, frame: { type: 'voice.heartbeat', sessionId: SID, seq: 3, playbackDrained: true } },
    ]);
    expect(meter.disconnect).toHaveBeenCalledTimes(1);
    expect(meter.close).toHaveBeenCalledTimes(1);

    // Further ticks or duplicate voice.ending never send a second drained beat.
    main.receive(MACHINE, 'voice.ending', { type: 'voice.ending', sessionId: SID });
    meter.step(DRAIN_SILENCE_MS * 3);
    expect(frames).toHaveLength(3);
  });

  it('nothing heard after voice.ending -> sends no drained beat', async () => {
    const { host, main, meter, frames } = wiredCaller();
    await connected(host);
    host.peers[0].ontrack?.({ streams: [new FakeStream()] });
    expect(frames).toHaveLength(1);

    main.receive(MACHINE, 'voice.ending', { type: 'voice.ending', sessionId: SID });
    meter.setAmplitude(0);
    meter.step(10_000);
    expect(frames).toHaveLength(1);
    expect(frames.some((f) => (f.frame as { playbackDrained?: unknown }).playbackDrained)).toBe(false);
  });

  it('transcript activity alone never arms the drain watcher', async () => {
    const { host, main, meter, frames } = wiredCaller();
    await connected(host);
    host.peers[0].ontrack?.({ streams: [new FakeStream()] });
    expect(frames).toHaveLength(1);

    main.receive(MACHINE, 'voice.ending', { type: 'voice.ending', sessionId: SID });
    meter.setAmplitude(0);
    meter.step(300);
    main.receive(MACHINE, 'voice.transcript', { type: 'voice.transcript', sessionId: SID, speaker: 'voice', delta: 'Goodbye, talk soon.' });
    meter.step(DRAIN_SILENCE_MS * 4);
    expect(frames).toHaveLength(1);
    expect(frames.some((f) => (f.frame as { playbackDrained?: unknown }).playbackDrained)).toBe(false);
  });

  it('on hold -> sends no drained beat (both before voice.ending and when put on hold mid-goodbye)', async () => {
    let held = true;
    const { host, main, meter, frames } = wiredCaller({ onHold: () => held });
    await connected(host);
    host.peers[0].ontrack?.({ streams: [new FakeStream()] });
    expect(frames).toHaveLength(1);

    main.receive(MACHINE, 'voice.ending', { type: 'voice.ending', sessionId: SID });
    meter.setAmplitude(0);
    meter.step(300);
    meter.setAmplitude(0.2);
    meter.step(300);
    meter.setAmplitude(0);
    meter.step(DRAIN_SILENCE_MS * 2);
    expect(frames).toHaveLength(1);

    // Also test putting a call on hold mid-goodbye after speech already armed the watcher.
    held = false;
    const second = wiredCaller({ onHold: () => held });
    await connected(second.host);
    second.host.peers[0].ontrack?.({ streams: [new FakeStream()] });
    second.main.receive(MACHINE, 'voice.ending', { type: 'voice.ending', sessionId: SID });
    second.meter.setAmplitude(0);
    second.meter.step(300);
    second.meter.setAmplitude(0.2);
    second.meter.step(300);
    // Call goes on hold (silence follows) -> must NOT send drained beat.
    held = true;
    second.meter.setAmplitude(0);
    second.meter.step(DRAIN_SILENCE_MS * 2);
    expect(second.frames).toHaveLength(1);

    // Disabled remote track (muted/held output track) also sends nothing.
    const disabledTrack = new FakeTrack();
    disabledTrack.enabled = false;
    const third = wiredCaller();
    await connected(third.host);
    third.host.peers[0].ontrack?.({ streams: [new FakeStream([disabledTrack])] });
    third.main.receive(MACHINE, 'voice.ending', { type: 'voice.ending', sessionId: SID });
    third.meter.setAmplitude(0);
    third.meter.step(300);
    third.meter.setAmplitude(0.2);
    third.meter.step(300);
    third.meter.setAmplitude(0);
    third.meter.step(DRAIN_SILENCE_MS * 2);
    expect(third.frames).toHaveLength(1);
  });

  it('End (hangUp), DELETE, or transport drop before drain -> sends no drained beat', async () => {
    // 1. User pressed End (hangUp) during goodbye.
    const endCase = wiredCaller();
    await connected(endCase.host);
    endCase.host.peers[0].ontrack?.({ streams: [new FakeStream()] });
    endCase.main.receive(MACHINE, 'voice.ending', { type: 'voice.ending', sessionId: SID });
    endCase.meter.setAmplitude(0);
    endCase.meter.step(300);
    endCase.meter.setAmplitude(0.2);
    endCase.meter.step(200);
    endCase.host.call.hangUp();
    await vi.advanceTimersByTimeAsync(0);
    endCase.meter.setAmplitude(0);
    endCase.meter.step(DRAIN_SILENCE_MS * 3);
    expect(endCase.requests.some((r) => r.method === 'DELETE')).toBe(true);
    expect(endCase.frames).toHaveLength(1);

    // 2. Main DELETE (stop) happened before drain callback fires.
    const delCase = wiredCaller();
    await connected(delCase.host);
    delCase.host.peers[0].ontrack?.({ streams: [new FakeStream()] });
    delCase.main.receive(MACHINE, 'voice.ending', { type: 'voice.ending', sessionId: SID });
    delCase.meter.setAmplitude(0);
    delCase.meter.step(300);
    delCase.meter.setAmplitude(0.2);
    delCase.meter.step(200);
    await delCase.main.stop(7, SID);
    delCase.meter.setAmplitude(0);
    delCase.meter.step(DRAIN_SILENCE_MS * 3);
    expect(delCase.frames).toHaveLength(1);

    // 3. WebRTC transport dropped (peer failed) before drain.
    const peerDrop = wiredCaller();
    await connected(peerDrop.host);
    peerDrop.host.peers[0].ontrack?.({ streams: [new FakeStream()] });
    peerDrop.main.receive(MACHINE, 'voice.ending', { type: 'voice.ending', sessionId: SID });
    peerDrop.meter.setAmplitude(0);
    peerDrop.meter.step(300);
    peerDrop.meter.setAmplitude(0.2);
    peerDrop.meter.step(200);
    peerDrop.host.peers[0].fail();
    await vi.advanceTimersByTimeAsync(0);
    peerDrop.meter.setAmplitude(0);
    peerDrop.meter.step(DRAIN_SILENCE_MS * 3);
    expect(peerDrop.frames).toHaveLength(1);

    // 4. Annex transport dropped (peerState offline) before drain.
    let state: 'connected' | 'offline' | 'unpaired' = 'connected';
    const annexDrop = wiredCaller({ peerState: () => state });
    await connected(annexDrop.host);
    annexDrop.host.peers[0].ontrack?.({ streams: [new FakeStream()] });
    annexDrop.main.receive(MACHINE, 'voice.ending', { type: 'voice.ending', sessionId: SID });
    annexDrop.meter.setAmplitude(0);
    annexDrop.meter.step(300);
    annexDrop.meter.setAmplitude(0.2);
    annexDrop.meter.step(200);
    state = 'offline';
    annexDrop.meter.setAmplitude(0);
    annexDrop.meter.step(DRAIN_SILENCE_MS * 3);
    expect(annexDrop.frames).toHaveLength(1);
  });

  it('stale sessionId on voice.ending is ignored', async () => {
    const { host, main, meter, frames } = wiredCaller();
    await connected(host);
    host.peers[0].ontrack?.({ streams: [new FakeStream()] });
    expect(frames).toHaveLength(1);

    // Both via main and directly via renderer event stream with a stale sessionId.
    main.receive(MACHINE, 'voice.ending', { type: 'voice.ending', sessionId: STALE_SID });
    host.emit({ type: 'voice.ending', sessionId: STALE_SID });
    meter.setAmplitude(0);
    meter.step(300);
    meter.setAmplitude(0.2);
    meter.step(300);
    meter.setAmplitude(0);
    meter.step(DRAIN_SILENCE_MS * 3);
    expect(frames).toHaveLength(1);
  });

  it('voice.ending while peer is disconnected or reconnecting followed by failed shows ended, attempts no resume, and sends no drained beat', async () => {
    // Case 1: peer is 'disconnected' when voice.ending arrives, then transitions to 'failed'.
    const disc = wiredCaller();
    const discStartSpy = vi.spyOn(disc.host.deps, 'start');
    const discRestartSpy = vi.spyOn(disc.host.deps, 'restart');
    await connected(disc.host);
    disc.host.peers[0].ontrack?.({ streams: [new FakeStream()] });
    disc.host.peers[0].connectionState = 'disconnected';
    disc.host.peers[0].onconnectionstatechange?.();

    disc.main.receive(MACHINE, 'voice.ending', { type: 'voice.ending', sessionId: SID });
    disc.host.peers[0].fail();
    await vi.advanceTimersByTimeAsync(0);

    expect(disc.host.call.getState()).toMatchObject({ phase: 'idle', error: 'Tael ended the call.', code: null });
    expect(discStartSpy).toHaveBeenCalledTimes(1);
    expect(discRestartSpy).not.toHaveBeenCalled();
    disc.meter.setAmplitude(0);
    disc.meter.step(DRAIN_SILENCE_MS * 3);
    expect(disc.frames).toHaveLength(1);
    expect(disc.frames.some((f) => (f.frame as { playbackDrained?: unknown }).playbackDrained)).toBe(false);

    // Case 2: call is in 'reconnecting' (ICE restart in flight) when voice.ending arrives, then 'failed' fires.
    const reconn = wiredCaller();
    const reconnStartSpy = vi.spyOn(reconn.host.deps, 'start');
    let resolveRestart!: (r: RemoteVoiceRestartResult) => void;
    reconn.host.deps.restart = vi.fn(() => new Promise<RemoteVoiceRestartResult>((r) => { resolveRestart = r; }));
    await connected(reconn.host);
    reconn.host.peers[0].ontrack?.({ streams: [new FakeStream()] });

    // Enter 'reconnecting' via an initial failure before voice.ending.
    reconn.host.peers[0].fail();
    await vi.advanceTimersByTimeAsync(0);
    expect(reconn.host.call.getState().phase).toBe('reconnecting');
    expect(reconnStartSpy).toHaveBeenCalledTimes(1);

    // voice.ending arrives while reconnecting, then 'failed' fires on the peer.
    reconn.main.receive(MACHINE, 'voice.ending', { type: 'voice.ending', sessionId: SID });
    reconn.host.peers[0].fail();
    resolveRestart({ ok: false, code: 'renegotiate_unsupported' });
    await vi.advanceTimersByTimeAsync(0);

    expect(reconn.host.call.getState()).toMatchObject({ phase: 'idle', error: 'Tael ended the call.', code: null });
    expect(reconnStartSpy).toHaveBeenCalledTimes(1);
    reconn.meter.setAmplitude(0);
    reconn.meter.step(DRAIN_SILENCE_MS * 3);
    expect(reconn.frames).toHaveLength(1);
    expect(reconn.frames.some((f) => (f.frame as { playbackDrained?: unknown }).playbackDrained)).toBe(false);

    // Case 3: call is in 'reconnecting' when voice.ending arrives, and ICE restart answers renegotiate_unsupported.
    const reconnRefused = wiredCaller();
    const reconnRefusedStartSpy = vi.spyOn(reconnRefused.host.deps, 'start');
    let resolveRefusedRestart!: (r: RemoteVoiceRestartResult) => void;
    reconnRefused.host.deps.restart = vi.fn(() => new Promise<RemoteVoiceRestartResult>((r) => { resolveRefusedRestart = r; }));
    await connected(reconnRefused.host);
    reconnRefused.host.peers[0].ontrack?.({ streams: [new FakeStream()] });
    reconnRefused.host.peers[0].fail();
    await vi.advanceTimersByTimeAsync(0);
    expect(reconnRefused.host.call.getState().phase).toBe('reconnecting');

    reconnRefused.main.receive(MACHINE, 'voice.ending', { type: 'voice.ending', sessionId: SID });
    resolveRefusedRestart({ ok: false, code: 'renegotiate_unsupported' });
    await vi.advanceTimersByTimeAsync(0);

    expect(reconnRefused.host.call.getState()).toMatchObject({ phase: 'idle', error: 'Tael ended the call.', code: null });
    expect(reconnRefusedStartSpy).toHaveBeenCalledTimes(1);
    reconnRefused.meter.setAmplitude(0);
    reconnRefused.meter.step(DRAIN_SILENCE_MS * 3);
    expect(reconnRefused.frames).toHaveLength(1);
    expect(reconnRefused.frames.some((f) => (f.frame as { playbackDrained?: unknown }).playbackDrained)).toBe(false);
  });
});
