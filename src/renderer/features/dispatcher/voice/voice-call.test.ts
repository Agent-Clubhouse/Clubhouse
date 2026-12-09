import { describe, it, expect, vi } from 'vitest';
import { VOICE_BACKEND, VOICE_END_REASONS } from '../../../../shared/voice';
import { ENDED_MESSAGES, VoiceCall } from './voice-call';
import { DRAIN_POLL_MS, DRAIN_SILENCE_MS, type PlaybackDrainDeps } from './useAudioLevel';
import { attachVoiceCall, resetVoiceCallStoreForTests, useVoiceCallStore, voiceCall } from './voiceCallStore';
import { FAKE_ANSWER, FAKE_OFFER, FakePeer, FakeStream, fakeMain, type FakeMain } from './__tests__/voice-fakes';

/** The microphone is off: every track stopped, the indicator off, the connection closed and nothing playing. */
function expectAllOff(main: FakeMain, call: VoiceCall): void {
  for (const track of main.tracks()) expect(track.readyState).toBe('ended');
  for (const peer of main.peers) expect(peer.close).toHaveBeenCalled();
  expect(call.getState().micLive).toBe(false);
  expect(call.getState().phase).toBe('idle');
  expect(main.playRemote).toHaveBeenLastCalledWith(null);
}

async function liveCall(main = fakeMain()) {
  const call = new VoiceCall(main.deps);
  await call.start();
  expect(call.getState()).toEqual({ phase: 'live', micLive: true, muted: false, error: null, mode: 'active', remote: null, heard: [] });
  return { call, main };
}

describe('starting a call', () => {
  it('asks for the microphone only on start, audio only', async () => {
    const main = fakeMain();
    const call = new VoiceCall(main.deps);
    expect(main.getUserMedia).not.toHaveBeenCalled();
    await call.start();
    expect(main.getUserMedia).toHaveBeenCalledTimes(1);
    expect(main.getUserMedia.mock.calls[0][0]).toMatchObject({ video: false, audio: expect.any(Object) });
  });

  it('sends main the offer SDP alone and applies the answer', async () => {
    const { main } = await liveCall();
    expect(main.startSession).toHaveBeenCalledTimes(1);
    expect(main.startSession.mock.calls[0]).toEqual([{ transport: 'webrtc', offerSdp: FAKE_OFFER }]);
    expect(main.peers[0].setRemoteDescription).toHaveBeenCalledWith({ type: 'answer', sdp: FAKE_ANSWER });
    expect(main.peers[0].addTrack).toHaveBeenCalledWith(main.tracks()[0], main.streams[0]);
  });

  it('plays the Dispatcher\'s voice from the remote track', async () => {
    const { call, main } = await liveCall();
    const remote = { id: 'remote' };
    main.peers[0].ontrack?.({ streams: [remote] });
    expect(main.playRemote).toHaveBeenLastCalledWith(remote);
    // The call screen's level meter reads the same stream; it goes when the call does.
    expect(call.getState().remote).toBe(remote);
    call.stop();
    expect(call.getState().remote).toBeNull();
  });

  it('mute disables the microphone track without stopping it or the session; unmute sends audio again', async () => {
    const { call, main } = await liveCall();
    const [track] = main.tracks();
    call.setMuted(true);
    expect(track.enabled).toBe(false);
    expect(track.readyState).toBe('live');
    expect(track.stop).not.toHaveBeenCalled();
    expect(call.getState()).toMatchObject({ phase: 'live', micLive: true, muted: true });
    expect(main.stopSession).not.toHaveBeenCalled();
    expect(main.peers[0].close).not.toHaveBeenCalled();
    call.setMuted(false);
    expect(track.enabled).toBe(true);
    expect(call.getState()).toMatchObject({ phase: 'live', micLive: true, muted: false });
  });

  it('an end clears mute, and mute does nothing with no call', async () => {
    const { call, main } = await liveCall();
    call.setMuted(true);
    call.stop();
    expect(call.getState().muted).toBe(false);
    call.setMuted(true);
    expect(call.getState().muted).toBe(false);
    expect(main.tracks().every((t) => t.readyState === 'ended')).toBe(true);
  });

  it('follows active and standby for its own session only, and is active again after it ends', async () => {
    const { call, main } = await liveCall();
    main.mode({ sessionId: 'live_other', mode: 'standby' });
    expect(call.getState().mode).toBe('active');
    main.mode({ sessionId: 'live_1', mode: 'standby' });
    expect(call.getState().mode).toBe('standby');
    main.mode({ sessionId: 'live_1', mode: 'active' });
    expect(call.getState().mode).toBe('active');
    main.mode({ sessionId: 'live_1', mode: 'standby' });
    call.stop();
    expect(call.getState()).toMatchObject({ phase: 'idle', mode: 'active', remote: null });
    expect(main.modeListeners.size).toBe(0);
  });

  it("keeps its own session's words, past its end and until the next start, even those that came before its id", async () => {
    const turns = (text: string) => [{ seq: 0, speaker: 'voice' as const, at: 1, text }];
    const main = fakeMain();
    main.startSession.mockImplementationOnce(async () => {
      main.words({ sessionId: 'live_1', turns: turns('Hello.') });
      return { ok: true, sessionId: 'live_1', answerSdp: FAKE_ANSWER };
    });
    const call = new VoiceCall(main.deps);
    await call.start();
    expect(call.getState().heard).toEqual(turns('Hello.'));
    main.words({ sessionId: 'live_other', turns: turns('Not this call.') });
    main.words({ sessionId: 'live_1', turns: turns('Hello again.') });
    expect(call.getState().heard).toEqual(turns('Hello again.'));
    call.stop();
    expect(call.getState().heard).toEqual(turns('Hello again.'));
    await vi.waitFor(() => expect(main.wordsListeners.size).toBe(0));
    void call.start();
    expect(call.getState().heard).toEqual([]);
    call.stop();
  });

  it('keeps the final pending transcript after a renderer end until main acknowledges stop', async () => {
    const { call, main } = await liveCall();
    const turns = [{ seq: 0, speaker: 'person' as const, at: 1, text: 'The final short turn.' }];
    let acknowledge: () => void = () => undefined;
    main.stopSession.mockImplementationOnce(() => new Promise<void>((resolve) => { acknowledge = resolve; }));
    main.peers[0].fail();
    expectAllOff(main, call);
    main.words({ sessionId: 'live_other', turns });
    expect(call.getState().heard).toEqual([]);
    main.words({ sessionId: 'live_1', turns });
    expect(call.getState().heard).toEqual(turns);
    acknowledge();
    await vi.waitFor(() => expect(main.wordsListeners.size).toBe(0));
    main.words({ sessionId: 'live_1', turns: [] });
    expect(call.getState().heard).toEqual(turns);
  });

  it('ignores a previous call flush and acknowledgment after starting another call', async () => {
    const { call, main } = await liveCall();
    let acknowledge: () => void = () => undefined;
    main.stopSession.mockImplementationOnce(() => new Promise<void>((resolve) => { acknowledge = resolve; }));
    call.stop();
    main.startSession.mockResolvedValueOnce({ ok: true, sessionId: 'live_2', answerSdp: FAKE_ANSWER });
    await call.start();
    main.words({ sessionId: 'live_1', turns: [{ seq: 0, speaker: 'person', at: 1, text: 'Old words' }] });
    expect(call.getState().heard).toEqual([]);
    acknowledge();
    await Promise.resolve();
    expect(main.wordsListeners.size).toBe(1);
    main.words({ sessionId: 'live_2', turns: [{ seq: 0, speaker: 'person', at: 2, text: 'New words' }] });
    expect(call.getState().heard[0].text).toBe('New words');
    call.stop();
  });

  it('does nothing on a second start while one is on', async () => {
    const { call, main } = await liveCall();
    await call.start();
    expect(main.getUserMedia).toHaveBeenCalledTimes(1);
  });
});

describe('every end turns the microphone off', () => {
  it('Stop, and main is told', async () => {
    const { call, main } = await liveCall();
    call.stop();
    expectAllOff(main, call);
    expect(main.stopSession).toHaveBeenCalledTimes(1);
  });

  it.each(VOICE_END_REASONS)('main ending the session (%s)', async (reason) => {
    const { call, main } = await liveCall();
    main.end({ sessionId: 'live_1', reason });
    expectAllOff(main, call);
    expect(main.stopSession).not.toHaveBeenCalled();
  });

  it.each([
    ['provider_ended', `${VOICE_BACKEND.provider} ended the call.`],
    ['expired', 'Voice ended because the session reached its time limit.'],
    ['connection_lost', 'Voice lost its connection.'],
    ['idle', 'Voice ended after a few quiet minutes.'],
    ['requested', null],
    ['stopped', null],
    ['other', null],
  ] as const)('main ending the session (%s) says %j', async (reason, message) => {
    const { call, main } = await liveCall();
    main.end({ sessionId: 'live_1', reason });
    expect(call.getState().error).toBe(message);
  });

  it("the provider's name in the end message comes from the backend descriptor", () => {
    expect(ENDED_MESSAGES.provider_ended).toBe(`${VOICE_BACKEND.provider} ended the call.`);
    // Every other end message is the same for any backend.
    for (const [reason, text] of Object.entries(ENDED_MESSAGES)) {
      if (reason !== 'provider_ended') expect(text).not.toContain(VOICE_BACKEND.provider);
    }
  });

  it('main ending another session changes nothing', async () => {
    const { call, main } = await liveCall();
    main.end({ sessionId: 'live_other', reason: 'expired' });
    expect(call.getState().micLive).toBe(true);
  });

  it('main ending the session before its id came back', async () => {
    const main = fakeMain();
    main.startSession.mockImplementation(async () => {
      main.end({ sessionId: 'live_1', reason: 'expired' });
      return { ok: true, sessionId: 'live_1', answerSdp: FAKE_ANSWER };
    });
    const call = new VoiceCall(main.deps);
    await call.start();
    expectAllOff(main, call);
  });

  it('the connection failing', async () => {
    const { call, main } = await liveCall();
    main.peers[0].fail();
    expectAllOff(main, call);
    expect(main.stopSession).toHaveBeenCalled();
    expect(call.getState().error).toBe('Voice lost its connection.');
  });

  it('main refusing to start, with its message shown', async () => {
    const main = fakeMain({ ok: false, code: 'no_key', message: 'OPENAI_API_KEY was not found.' });
    const call = new VoiceCall(main.deps);
    await call.start();
    expectAllOff(main, call);
    expect(call.getState().error).toBe('OPENAI_API_KEY was not found.');
  });

  it('an error while making the offer', async () => {
    const main = fakeMain();
    const createPeer = main.deps.createPeer;
    main.deps.createPeer = () => {
      const peer = createPeer();
      (peer as unknown as FakePeer).setLocalDescription.mockRejectedValueOnce(new Error('sdp'));
      return peer;
    };
    const call = new VoiceCall(main.deps);
    await call.start();
    expectAllOff(main, call);
    expect(main.startSession).not.toHaveBeenCalled();
    expect(call.getState().error).toBe("Voice couldn't start.");
  });

  it('the microphone refused, with a plain reason', async () => {
    const main = fakeMain();
    main.getUserMedia.mockRejectedValueOnce(Object.assign(new Error('denied'), { name: 'NotAllowedError' }));
    const call = new VoiceCall(main.deps);
    await call.start();
    expect(call.getState()).toMatchObject({ phase: 'idle', micLive: false });
    expect(call.getState().error).toMatch(/microphone/);
    expect(main.startSession).not.toHaveBeenCalled();
  });

  it.each([
    ['macOS privacy settings', { clubhouse: 'granted', system: 'denied', platform: 'darwin' }, 'NotAllowedError', /^macOS is blocking Clubhouse.*System Settings > Privacy & Security > Microphone/],
    ['macOS, restricted by a profile', { clubhouse: 'granted', system: 'restricted', platform: 'darwin' }, 'NotAllowedError', /^macOS is blocking/],
    ['the Windows microphone privacy setting', { clubhouse: 'granted', system: 'denied', platform: 'win32' }, 'NotAllowedError', /^Windows is blocking the microphone.*Settings > Privacy & security > Microphone/],
    ['Windows, reported as an unreadable device', { clubhouse: 'granted', system: 'denied', platform: 'win32' }, 'NotReadableError', /^Windows is blocking/],
    ["Clubhouse's own permission", { clubhouse: 'refused', system: 'granted', platform: 'darwin' }, 'NotAllowedError', /^Clubhouse didn't allow the microphone/],
    ["Clubhouse's own permission on Linux", { clubhouse: 'refused', system: 'unknown', platform: 'linux' }, 'NotAllowedError', /^Clubhouse didn't allow the microphone/],
    ['Linux, with no system gate to name', { clubhouse: 'granted', system: 'unknown', platform: 'linux' }, 'NotAllowedError', /^The microphone was refused\. Check that your system has a working input/],
    ['a device in use', { clubhouse: 'granted', system: 'granted', platform: 'win32' }, 'NotReadableError', /^The microphone couldn't start\. Another app/],
  ] as const)('the microphone refused by %s says which gate', async (_name, status, errorName, message) => {
    const main = fakeMain();
    main.micStatus.mockResolvedValueOnce(status);
    main.getUserMedia.mockRejectedValueOnce(Object.assign(new Error('denied'), { name: errorName }));
    const call = new VoiceCall(main.deps);
    await call.start();
    expect(main.micStatus).toHaveBeenCalledTimes(1);
    expect(call.getState()).toMatchObject({ phase: 'idle', micLive: false });
    expect(call.getState().error).toMatch(message);
    expect(main.startSession).not.toHaveBeenCalled();
  });

  it('a refusal whose status can\'t be read still says so, generally', async () => {
    const main = fakeMain();
    main.micStatus.mockRejectedValueOnce(new Error('gone'));
    main.getUserMedia.mockRejectedValueOnce(Object.assign(new Error('denied'), { name: 'NotAllowedError' }));
    const call = new VoiceCall(main.deps);
    await call.start();
    expect(call.getState().error).toBe("The microphone was refused. Check your system's microphone settings, then start again.");
  });

  it('Stop while asking which gate refused leaves the call ended by Stop, without a message', async () => {
    const main = fakeMain();
    let answer: () => void = () => undefined;
    main.micStatus.mockImplementationOnce(() => new Promise((resolve) => { answer = () => resolve({ clubhouse: 'refused', system: 'granted', platform: 'darwin' }); }));
    main.getUserMedia.mockRejectedValueOnce(Object.assign(new Error('denied'), { name: 'NotAllowedError' }));
    const call = new VoiceCall(main.deps);
    const start = call.start();
    await vi.waitFor(() => expect(main.micStatus).toHaveBeenCalled());
    call.stop();
    answer();
    await start;
    expect(call.getState()).toEqual({ phase: 'idle', micLive: false, muted: false, error: null, mode: 'active', remote: null, heard: [] });
  });

  it('Stop while main is still preparing asks for no microphone', async () => {
    const main = fakeMain();
    let ready: () => void = () => undefined;
    main.prepare.mockImplementationOnce(() => new Promise((resolve) => { ready = () => resolve({ ok: true }); }));
    const call = new VoiceCall(main.deps);
    const start = call.start();
    call.stop();
    ready();
    await start;
    expect(main.getUserMedia).not.toHaveBeenCalled();
    expect(main.startSession).not.toHaveBeenCalled();
    expect(call.getState()).toMatchObject({ phase: 'idle', micLive: false });
  });

  it('asks for no microphone when main refuses to prepare, and says why', async () => {
    const main = fakeMain();
    main.prepare.mockResolvedValueOnce({ ok: false, code: 'disclosure', message: 'Read and accept how voice works before starting it.' });
    const call = new VoiceCall(main.deps);
    await call.start();
    expect(main.getUserMedia).not.toHaveBeenCalled();
    expect(call.getState()).toEqual({ phase: 'idle', micLive: false, muted: false, error: 'Read and accept how voice works before starting it.', mode: 'active', remote: null, heard: [] });
  });

  it('Stop while the microphone is still being granted', async () => {
    const main = fakeMain();
    const stream = new FakeStream();
    let grant: () => void = () => undefined;
    main.getUserMedia.mockImplementationOnce(() => new Promise((resolve) => { grant = () => resolve(stream); }));
    const call = new VoiceCall(main.deps);
    const start = call.start();
    await vi.waitFor(() => expect(main.getUserMedia).toHaveBeenCalled());
    call.stop();
    grant();
    await start;
    expect(stream.tracks[0].stop).toHaveBeenCalled();
    expect(stream.tracks[0].readyState).toBe('ended');
    expect(main.peers).toHaveLength(0);
    expect(main.startSession).not.toHaveBeenCalled();
    expect(call.getState()).toMatchObject({ phase: 'idle', micLive: false });
  });

  it('Stop while main is starting the session: that session is ended too', async () => {
    const main = fakeMain();
    let answer: () => void = () => undefined;
    main.startSession.mockImplementationOnce(() => new Promise((resolve) => { answer = () => resolve({ ok: true, sessionId: 'live_1', answerSdp: FAKE_ANSWER }); }));
    const call = new VoiceCall(main.deps);
    const start = call.start();
    await vi.waitFor(() => expect(main.startSession).toHaveBeenCalled());
    call.stop();
    expectAllOff(main, call);
    main.stopSession.mockClear();
    answer();
    await start;
    expect(main.stopSession).toHaveBeenCalledTimes(1);
    expect(main.peers[0].setRemoteDescription).not.toHaveBeenCalled();
    expectAllOff(main, call);
  });

  it('dispose (the view or window going away), and the call can start again after', async () => {
    const { call, main } = await liveCall();
    call.dispose();
    expectAllOff(main, call);
    expect(main.stopSession).toHaveBeenCalledTimes(1);
    expect(main.endedListeners.size).toBe(0);
    await call.start();
    expect(call.getState().phase).toBe('live');
  });
});

describe('mute', () => {
  it('silences the microphone track without stopping it, and unmutes it again', async () => {
    const { call, main } = await liveCall();
    call.setMuted(true);
    expect(call.getState()).toMatchObject({ muted: true, micLive: true, phase: 'live' });
    expect(main.tracks()[0].enabled).toBe(false);
    expect(main.tracks()[0].readyState).toBe('live');
    call.setMuted(false);
    expect(call.getState().muted).toBe(false);
    expect(main.tracks()[0].enabled).toBe(true);
    expect(main.stopSession).not.toHaveBeenCalled();
  });

  it('muted while connecting, the track starts silent', async () => {
    const main = fakeMain();
    const call = new VoiceCall(main.deps);
    const started = call.start();
    call.setMuted(true);
    await started;
    expect(call.getState()).toMatchObject({ phase: 'live', muted: true });
    expect(main.tracks()[0].enabled).toBe(false);
  });

  it('does nothing with no call on, and an ended call is unmuted', async () => {
    const { call } = await liveCall();
    call.setMuted(true);
    call.stop();
    expect(call.getState().muted).toBe(false);
    call.setMuted(true);
    expect(call.getState().muted).toBe(false);
  });
});

describe('graceful teardown (#5158)', () => {
  it('a hang-up stops every track, closes the peer once, stops playing and tells main once, whatever follows', async () => {
    const { call, main } = await liveCall();
    call.stop();
    call.stop();
    call.dispose();
    expectAllOff(main, call);
    expect(main.peers[0].close).toHaveBeenCalledTimes(1);
    for (const track of main.tracks()) expect(track.stop).toHaveBeenCalledTimes(1);
    expect(main.stopSession.mock.calls).toEqual([['live_1']]);
    expect(main.endedListeners.size).toBe(0);
    expect(main.modeListeners.size).toBe(0);
  });

  it('a stop with a reason ends it the same way and keeps the reason to show', async () => {
    const { call, main } = await liveCall();
    call.stop('Voice ended because it or the Dispatcher was turned off.');
    expectAllOff(main, call);
    expect(main.stopSession).toHaveBeenCalledTimes(1);
    expect(call.getState().error).toBe('Voice ended because it or the Dispatcher was turned off.');
  });

  it('main ending it after a hang-up changes nothing and throws nothing', async () => {
    const { call, main } = await liveCall();
    call.stop();
    expect(() => main.end({ sessionId: 'live_1', reason: 'stopped' })).not.toThrow();
    expect(call.getState()).toMatchObject({ phase: 'idle', error: null });
    expect(main.stopSession).toHaveBeenCalledTimes(1);
  });
});

describe('the indicator follows the microphone', () => {
  it('is on exactly while a track is live', async () => {
    const main = fakeMain();
    const call = new VoiceCall(main.deps);
    const seen: Array<[boolean, boolean]> = [];
    call.subscribe(() => seen.push([call.getState().micLive, main.tracks().some((t) => t.readyState === 'live')]));
    await call.start();
    call.stop();
    for (const [indicator, live] of seen) expect(indicator).toBe(live);
  });

  it('goes off when the device goes away', async () => {
    const { call, main } = await liveCall();
    main.tracks()[0].lose();
    expect(call.getState().micLive).toBe(false);
  });
});

describe('goodbye playback drain (#5254)', () => {
  function fakeDrainMeter() {
    let now = 0;
    let amplitude = 0;
    let tick: (() => void) | null = null;
    const close = vi.fn();
    const disconnect = vi.fn();
    const drainDeps: PlaybackDrainDeps = {
      createContext: () => ({
        createMediaStreamSource: () => ({ connect: vi.fn(), disconnect }),
        createAnalyser: () => ({
          fftSize: 16,
          getFloatTimeDomainData: (arr: Float32Array) => { arr.fill(amplitude); },
        }),
        close,
      }),
      setInterval: (cb) => { tick = cb; return 1; },
      clearInterval: () => { tick = null; },
      now: () => now,
    };
    const step = (ms: number) => {
      const steps = Math.ceil(ms / DRAIN_POLL_MS);
      for (let i = 0; i < steps; i++) {
        now += DRAIN_POLL_MS;
        tick?.();
      }
    };
    return { drainDeps, setAmplitude: (a: number) => { amplitude = a; }, step, close, disconnect };
  }

  it('waits for goodbye speech to play and stay near-silent for DRAIN_SILENCE_MS before reporting drain once', async () => {
    const meter = fakeDrainMeter();
    const main = fakeMain();
    main.deps.drainDeps = meter.drainDeps;
    const call = new VoiceCall(main.deps);
    await call.start();
    main.peers[0].ontrack?.({ streams: [new FakeStream()] });

    main.ending({ sessionId: 'live_1' });
    // Pre-speech silence before the model starts speaking must not trigger drain.
    meter.setAmplitude(0);
    meter.step(DRAIN_SILENCE_MS * 3);
    expect(main.playbackDrained).not.toHaveBeenCalled();

    // Goodbye starts playing (above SPEAKING_LEVEL).
    meter.setAmplitude(0.2);
    meter.step(300);
    expect(main.playbackDrained).not.toHaveBeenCalled();

    // Audio goes silent, but voice transcript activity arrives mid-window: resets quiet countdown.
    meter.setAmplitude(0);
    meter.step(DRAIN_SILENCE_MS - DRAIN_POLL_MS);
    expect(main.playbackDrained).not.toHaveBeenCalled();
    main.words({ sessionId: 'live_1', turns: [{ seq: 1, speaker: 'voice', at: 1, text: "Okay, I'll hang up now. Goodbye." }] });
    meter.step(DRAIN_SILENCE_MS - DRAIN_POLL_MS);
    expect(main.playbackDrained).not.toHaveBeenCalled();

    // Once quiet holds for the full DRAIN_SILENCE_MS, playbackDrained fires once and cleans up.
    meter.step(DRAIN_POLL_MS * 2);
    expect(main.playbackDrained).toHaveBeenCalledTimes(1);
    expect(main.playbackDrained).toHaveBeenCalledWith('live_1');
    expect(meter.disconnect).toHaveBeenCalledTimes(1);
    expect(meter.close).toHaveBeenCalledTimes(1);

    // Further ticks never fire again.
    meter.step(DRAIN_SILENCE_MS * 2);
    expect(main.playbackDrained).toHaveBeenCalledTimes(1);
  });

  it('ignores an earlier in-flight phrase and drains after the goodbye (continuous earlier 0-300 ms, gap 300-1000 ms, goodbye 1000-3200 ms -> drains ~3650 ms)', async () => {
    const meter = fakeDrainMeter();
    const main = fakeMain();
    main.deps.drainDeps = meter.drainDeps;
    const call = new VoiceCall(main.deps);
    await call.start();
    main.peers[0].ontrack?.({ streams: [new FakeStream()] });

    // Earlier phrase plays continuously 0-300 ms when session-ending arrives.
    meter.setAmplitude(0.2);
    main.ending({ sessionId: 'live_1' });
    meter.step(300);

    // Gap before the goodbye (300-1000 ms): must NOT trip drain at 750 ms or 1000 ms.
    meter.setAmplitude(0);
    meter.step(450); // t = 750 ms
    expect(main.playbackDrained).not.toHaveBeenCalled();
    meter.step(250); // t = 1000 ms
    expect(main.playbackDrained).not.toHaveBeenCalled();

    // Goodbye plays (1000-3200 ms): loud sample after sustained quiet arms the watcher.
    meter.setAmplitude(0.2);
    meter.step(2200); // t = 3200 ms
    expect(main.playbackDrained).not.toHaveBeenCalled();

    // Quiet after goodbye: not yet drained at 3600 ms (silentSince set at 3250 ms), drains at 3650 ms.
    meter.setAmplitude(0);
    meter.step(400); // t = 3600 ms
    expect(main.playbackDrained).not.toHaveBeenCalled();
    meter.step(50); // t = 3650 ms
    expect(main.playbackDrained).toHaveBeenCalledTimes(1);
    expect(main.playbackDrained).toHaveBeenCalledWith('live_1');
  });

  it('does not arm on a 50 ms intra-phrase dip in the earlier phrase (probe case a: goodbye 1000-3200 ms)', async () => {
    const meter = fakeDrainMeter();
    const main = fakeMain();
    main.deps.drainDeps = meter.drainDeps;
    const call = new VoiceCall(main.deps);
    await call.start();
    main.peers[0].ontrack?.({ streams: [new FakeStream()] });

    // Earlier phrase 0-100 ms, 50 ms dip between words at 150 ms, resumes 200-300 ms.
    meter.setAmplitude(0.2);
    main.ending({ sessionId: 'live_1' });
    meter.step(100);
    meter.setAmplitude(0);
    meter.step(50);
    meter.setAmplitude(0.2);
    meter.step(150); // t = 300 ms

    // Gap 300-1000 ms: must NOT trip drain at 750 ms.
    meter.setAmplitude(0);
    meter.step(450); // t = 750 ms
    expect(main.playbackDrained).not.toHaveBeenCalled();
    meter.step(250); // t = 1000 ms
    expect(main.playbackDrained).not.toHaveBeenCalled();

    // Goodbye 1000-3200 ms -> drains at 3650 ms.
    meter.setAmplitude(0.2);
    meter.step(2200);
    meter.setAmplitude(0);
    meter.step(450);
    expect(main.playbackDrained).toHaveBeenCalledTimes(1);
  });

  it('does not arm on a late transcript delta from the earlier phrase (probe case b: goodbye 1000-3200 ms)', async () => {
    const meter = fakeDrainMeter();
    const main = fakeMain();
    main.deps.drainDeps = meter.drainDeps;
    const call = new VoiceCall(main.deps);
    await call.start();
    main.peers[0].ontrack?.({ streams: [new FakeStream()] });

    // Earlier phrase 0-300 ms with a late transcript delta arriving at 200 ms.
    meter.setAmplitude(0.2);
    main.ending({ sessionId: 'live_1' });
    meter.step(200);
    main.words({ sessionId: 'live_1', turns: [{ seq: 2, speaker: 'voice', at: 2, text: 'Hold on, I will hang-' }] });
    meter.step(100); // t = 300 ms

    // Gap 300-1000 ms: transcript delta must NOT have armed it; no drain at 750 ms.
    meter.setAmplitude(0);
    meter.step(450); // t = 750 ms
    expect(main.playbackDrained).not.toHaveBeenCalled();
    meter.step(250); // t = 1000 ms
    expect(main.playbackDrained).not.toHaveBeenCalled();

    // Goodbye 1000-3200 ms -> drains at 3650 ms.
    meter.setAmplitude(0.2);
    meter.step(2200);
    meter.setAmplitude(0);
    meter.step(450);
    expect(main.playbackDrained).toHaveBeenCalledTimes(1);
  });

  it('user-pressed Stop during goodbye is immediate and tears down the drain meter', async () => {
    const meter = fakeDrainMeter();
    const main = fakeMain();
    main.deps.drainDeps = meter.drainDeps;
    const call = new VoiceCall(main.deps);
    await call.start();
    main.peers[0].ontrack?.({ streams: [new FakeStream()] });

    main.ending({ sessionId: 'live_1' });
    meter.setAmplitude(0.2);
    meter.step(100);
    call.stop();
    expect(main.stopSession).toHaveBeenCalledWith('live_1');
    expect(call.getState().phase).toBe('idle');
    expect(meter.disconnect).toHaveBeenCalledTimes(1);
    expect(meter.close).toHaveBeenCalledTimes(1);
    meter.setAmplitude(0);
    meter.step(DRAIN_SILENCE_MS * 3);
    expect(main.playbackDrained).not.toHaveBeenCalled();
  });
});

describe('per-call data-port relay (Azure Voice Live)', () => {
  const PORT_ID = 'vdp_0123456789abcdef0123456789abcdef';

  function azureHarness() {
    const main = fakeMain();
    const sendListeners = new Set<(p: { portId: string; seq: number; frame: string }) => void>();
    const closeListeners = new Set<(p: { portId: string }) => void>();
    const dataPort = {
      open: vi.fn(async () => true),
      sendFrame: vi.fn(async () => true),
      ack: vi.fn(async () => true),
      close: vi.fn(async () => true),
      onSend: (l: (p: { portId: string; seq: number; frame: string }) => void) => { sendListeners.add(l); return () => { sendListeners.delete(l); }; },
      onClose: (l: (p: { portId: string }) => void) => { closeListeners.add(l); return () => { closeListeners.delete(l); }; },
    };
    main.prepare.mockResolvedValue({ ok: true, dataChannel: { portId: PORT_ID, label: 'voice-live-events' } });
    main.deps.dataPort = dataPort;
    return {
      main,
      dataPort,
      emitSend: (p: { portId: string; seq: number; frame: string }) => { for (const l of [...sendListeners]) l(p); },
      emitClose: (p: { portId: string }) => { for (const l of [...closeListeners]) l(p); },
      listenerCount: () => sendListeners.size + closeListeners.size,
    };
  }

  it('creates the data channel BEFORE createOffer, relays ordered frames, and tears down mic, peer, and port on hang-up', async () => {
    const { main, dataPort, emitSend, listenerCount } = azureHarness();
    const call = new VoiceCall(main.deps);
    await call.start();

    const peer = main.peers[0];
    expect(peer.callOrder).toEqual(['createDataChannel:voice-live-events', 'createOffer']);
    expect(main.startSession).toHaveBeenCalledWith(expect.objectContaining({ transport: 'webrtc', dataPortId: PORT_ID }));

    const dc = peer.dataChannels[0];
    dc.fireOpen();
    expect(dataPort.open).toHaveBeenCalledWith(PORT_ID);

    dc.fireMessage('{"type":"transcript"}');
    expect(dataPort.sendFrame).toHaveBeenCalledWith(PORT_ID, 0, '{"type":"transcript"}');

    emitSend({ portId: PORT_ID, seq: 0, frame: '{"type":"response.create"}' });
    expect(dc.sent).toEqual(['{"type":"response.create"}']);
    expect(dataPort.ack).toHaveBeenCalledWith(PORT_ID, 0);

    // Wrong portId is ignored.
    emitSend({ portId: 'vdp_ffffffffffffffffffffffffffffffff', seq: 1, frame: '{"type":"foreign"}' });
    expect(dc.sent).toEqual(['{"type":"response.create"}']);

    // Hang up tears down mic/peer/channel, tells main to stop FIRST (so final words flush and 'stopped' is recorded), then closes main port.
    const order: string[] = [];
    let releaseStop!: () => void;
    main.stopSession.mockImplementationOnce(() => {
      order.push('stopSession');
      return new Promise<void>((resolve) => { releaseStop = resolve; });
    });
    dataPort.close.mockImplementationOnce(async () => { order.push('dataPort.close'); return true; });

    call.stop();
    expect(dc.close).toHaveBeenCalledTimes(1);
    expect(order).toEqual(['stopSession']);
    // Final words arriving while main finishes stopping are preserved.
    main.words({ sessionId: 'live_1', turns: [{ seq: 0, speaker: 'person', at: 1, text: 'last words' }] });
    expect(call.getState().heard).toEqual([{ seq: 0, speaker: 'person', at: 1, text: 'last words' }]);
    releaseStop();
    await vi.waitFor(() => expect(dataPort.close).toHaveBeenCalledWith(PORT_ID));
    expect(order).toEqual(['stopSession', 'dataPort.close']);
    expect(listenerCount()).toBe(0);
    expectAllOff(main, call);
  });

  it('fails closed and tears down mic and peer on oversized frame or data-channel bufferedAmount backpressure', async () => {
    const { main, dataPort, emitSend } = azureHarness();
    const call = new VoiceCall(main.deps);
    await call.start();
    const dc = main.peers[0].dataChannels[0];
    dc.fireOpen();

    // Exceed bufferedAmount backpressure bound -> tears down without sending.
    dc.bufferedAmount = 256 * 1024;
    emitSend({ portId: PORT_ID, seq: 0, frame: '{"over":"bound"}' });
    expect(dc.sent).toEqual([]);
    expect(dc.close).toHaveBeenCalledTimes(1);
    await vi.waitFor(() => expect(dataPort.close).toHaveBeenCalledWith(PORT_ID));
    expectAllOff(main, call);
  });

  it.each([
    ['peer failed', (peer: FakePeer) => peer.fail()],
    ['data channel closed', (peer: FakePeer) => peer.dataChannels[0].fireClose()],
    ['data channel errored', (peer: FakePeer) => peer.dataChannels[0].onerror?.()],
  ])('closes dataPort BEFORE stopSession when the window detects connection loss (%s) (#5274)', async (_label, triggerLoss) => {
    const { main, dataPort } = azureHarness();
    const call = new VoiceCall(main.deps);
    await call.start();
    const peer = main.peers[0];
    peer.dataChannels[0].fireOpen();

    const order: string[] = [];
    dataPort.close.mockImplementationOnce(async () => { order.push('dataPort.close'); return true; });
    main.stopSession.mockImplementationOnce(async () => { order.push('stopSession'); });

    triggerLoss(peer);
    await vi.waitFor(() => expect(order).toEqual(['dataPort.close', 'stopSession']));
    expect(call.getState().error).toBe('Voice lost its connection.');
    expectAllOff(main, call);
  });
});

describe('voiceCallStore disclosure error and unconfigured Azure state', () => {
  it('shows an error and never opens the default notice when getPrompt rejects', async () => {
    resetVoiceCallStoreForTests();
    const main = fakeMain();
    const accept = vi.fn(async () => undefined);
    const detach = attachVoiceCall(main.deps, {
      isAccepted: async () => false,
      getPrompt: async () => { throw new Error('ipc down'); },
      accept,
    });
    voiceCall.begin();
    await vi.waitFor(() => expect(useVoiceCallStore.getState().disclosureError).toMatch(/couldn't load the disclosure/i));
    expect(useVoiceCallStore.getState().asking).toBe(false);
    expect(useVoiceCallStore.getState().disclosurePrompt).toBeNull();
    expect(accept).not.toHaveBeenCalled();
    detach();
    resetVoiceCallStoreForTests();
  });

  it('shows a clear endpoint-required error before opening any disclosure dialog when Azure has no endpoint', async () => {
    resetVoiceCallStoreForTests();
    const main = fakeMain();
    const detach = attachVoiceCall(main.deps, {
      isAccepted: async () => false,
      getPrompt: async () => ({
        accepted: false,
        provider: 'azure-voice-live',
        providerLabel: 'Azure Voice Live',
        audioRecipient: 'Microsoft Azure',
        version: 1,
        noticeHash: '0'.repeat(64),
        intendedHost: '',
        session: 'vdc_unconfigured',
        bullets: [],
        needsConfig: true,
      }),
      accept: async () => undefined,
    });
    voiceCall.begin();
    await vi.waitFor(() => expect(useVoiceCallStore.getState().disclosureError).toMatch(/Set your Azure resource endpoint/i));
    expect(useVoiceCallStore.getState().asking).toBe(false);
    detach();
    resetVoiceCallStoreForTests();
  });
});
