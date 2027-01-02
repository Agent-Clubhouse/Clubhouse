import { describe, expect, it, vi } from 'vitest';
import type { VoiceSampleResult } from '../../../shared/voice';
import { browserSampleDeps, startVoiceSample, type VoiceSampleDeps } from './voice-sample';

function createFakePeer(overrides: Partial<{
  offerSdp: string | undefined;
  createOffer: () => Promise<RTCSessionDescriptionInit>;
  setLocalDescription: (desc: RTCSessionDescriptionInit) => Promise<void>;
  setRemoteDescription: (desc: RTCSessionDescriptionInit) => Promise<void>;
  close: () => void;
}> = {}) {
  const offerSdp = 'offerSdp' in overrides ? overrides.offerSdp : 'v=0\r\noffer';
  const peer = {
    addTrack: vi.fn(),
    close: overrides.close ?? vi.fn(),
    ontrack: null as null | ((event: RTCTrackEvent) => void),
    localDescription: offerSdp !== undefined ? { type: 'offer', sdp: offerSdp } : null,
    createOffer: overrides.createOffer ?? vi.fn(async () => ({ type: 'offer' as const, sdp: offerSdp })),
    setLocalDescription: overrides.setLocalDescription ?? vi.fn(async () => undefined),
    setRemoteDescription: overrides.setRemoteDescription ?? vi.fn(async () => undefined),
  };
  return peer;
}

function createDeps(overrides: {
  peer?: ReturnType<typeof createFakePeer>;
  playSample?: VoiceSampleDeps['playSample'];
  stopSample?: VoiceSampleDeps['stopSample'];
  playRemote?: VoiceSampleDeps['playRemote'];
  createSilence?: VoiceSampleDeps['createSilence'];
} = {}) {
  const peer = overrides.peer ?? createFakePeer();
  const silence = {
    track: { id: 'silent-track', stop: vi.fn() } as unknown as MediaStreamTrack,
    stream: { id: 'silent-stream' } as unknown as MediaStream,
    close: vi.fn(),
  };
  let scheduledFn: (() => void) | null = null;
  let scheduledMs: number | null = null;
  const timerHandle = { id: 'sample-timer' };
  const clearTimer = vi.fn();
  const setTimer = vi.fn((fn: () => void, ms: number) => {
    scheduledFn = fn;
    scheduledMs = ms;
    return timerHandle;
  });
  const playSample = vi.fn<VoiceSampleDeps['playSample']>(
    overrides.playSample ?? (async () => ({ ok: true, sampleId: 'sample_1', answerSdp: 'v=0\r\nanswer', maxMs: 4000 })),
  );
  const stopSample = vi.fn<VoiceSampleDeps['stopSample']>(overrides.stopSample ?? (async () => undefined));
  const playRemote = vi.fn<VoiceSampleDeps['playRemote']>(overrides.playRemote ?? (() => undefined));
  const createSilence = vi.fn<VoiceSampleDeps['createSilence']>(overrides.createSilence ?? (() => silence));

  const deps: VoiceSampleDeps = {
    createPeer: () => peer as unknown as RTCPeerConnection,
    createSilence,
    playSample,
    stopSample,
    playRemote,
    setTimer,
    clearTimer,
  };

  return {
    deps,
    peer,
    silence,
    playSample,
    stopSample,
    playRemote,
    createSilence,
    setTimer,
    clearTimer,
    timerHandle,
    getScheduledFn: () => scheduledFn,
    getScheduledMs: () => scheduledMs,
  };
}

describe('startVoiceSample', () => {
  it('negotiates WebRTC with generated silence, plays remote tracks, and resolves done only after stopSample settles', async () => {
    let resolveStop!: () => void;
    const stopPromise = new Promise<void>((resolve) => { resolveStop = resolve; });
    const env = createDeps({ stopSample: () => stopPromise });

    const playing = await startVoiceSample(env.deps);

    expect(env.peer.addTrack).toHaveBeenCalledWith(env.silence.track, env.silence.stream);
    expect(env.playSample).toHaveBeenCalledWith({ transport: 'webrtc', offerSdp: 'v=0\r\noffer' });
    expect(env.getScheduledMs()).toBe(4000);
    expect(env.peer.setRemoteDescription).toHaveBeenCalledWith({ type: 'answer', sdp: 'v=0\r\nanswer' });

    const remoteStream = { id: 'remote-audio' } as unknown as MediaStream;
    env.peer.ontrack?.({ streams: [remoteStream] } as unknown as RTCTrackEvent);
    await Promise.resolve();
    expect(env.playRemote).toHaveBeenCalledWith(remoteStream);

    // An ontrack event with no streams passes null.
    env.peer.ontrack?.({ streams: [] } as unknown as RTCTrackEvent);
    await Promise.resolve();
    expect(env.playRemote).toHaveBeenLastCalledWith(null);

    let doneResolved = false;
    const trackedDone = playing.done.then(() => { doneResolved = true; });

    playing.stop();
    // Repeated stop() is a no-op.
    playing.stop();

    expect(env.clearTimer).toHaveBeenCalledExactlyOnceWith(env.timerHandle);
    expect(env.playRemote).toHaveBeenLastCalledWith(null);
    expect(env.peer.close).toHaveBeenCalledTimes(1);
    expect(env.silence.close).toHaveBeenCalledTimes(1);
    expect(env.stopSample).toHaveBeenCalledExactlyOnceWith('sample_1');

    // Tracks arriving after stop are ignored.
    const callsBeforeLateTrack = env.playRemote.mock.calls.length;
    env.peer.ontrack?.({ streams: [remoteStream] } as unknown as RTCTrackEvent);
    await Promise.resolve();
    expect(env.playRemote).toHaveBeenCalledTimes(callsBeforeLateTrack);

    await Promise.resolve();
    expect(doneResolved).toBe(false);

    resolveStop();
    await trackedDone;
    expect(doneResolved).toBe(true);
  });

  it('stops automatically when the maxMs timer fires and tolerates stopSample or peer.close errors', async () => {
    const peer = createFakePeer({ close: vi.fn(() => { throw new Error('already closed'); }) });
    const env = createDeps({
      peer,
      stopSample: async () => { throw new Error('ipc closed'); },
    });

    const playing = await startVoiceSample(env.deps);
    env.getScheduledFn()?.();
    await expect(playing.done).resolves.toBeUndefined();

    expect(env.peer.close).toHaveBeenCalledTimes(1);
    expect(env.silence.close).toHaveBeenCalledTimes(1);
    expect(env.stopSample).toHaveBeenCalledExactlyOnceWith('sample_1');
  });

  it('rejects done and cleans up when remote audio playback rejects or throws', async () => {
    const env = createDeps({
      playRemote: (stream) => {
        if (stream) return Promise.reject(new Error('NotAllowedError'));
      },
    });

    const playing = await startVoiceSample(env.deps);
    env.peer.ontrack?.({ streams: [{ id: 's1' }] } as unknown as RTCTrackEvent);

    await expect(playing.done).rejects.toThrow("The voice sample couldn't play audio. Try again.");
    expect(env.clearTimer).toHaveBeenCalledWith(env.timerHandle);
    expect(env.peer.close).toHaveBeenCalledTimes(1);
    expect(env.silence.close).toHaveBeenCalledTimes(1);
    expect(env.stopSample).toHaveBeenCalledExactlyOnceWith('sample_1');
  });

  it('handles playback failure when ontrack fires before setRemoteDescription finishes', async () => {
    const peer = createFakePeer();
    peer.setRemoteDescription = vi.fn(async () => {
      peer.ontrack?.({ streams: [{ id: 'early' }] } as unknown as RTCTrackEvent);
      await Promise.resolve();
    });
    const env = createDeps({
      peer,
      playRemote: (stream) => {
        if (stream) throw new Error('sync play error');
      },
    });

    const playing = await startVoiceSample(env.deps);
    await expect(playing.done).rejects.toThrow("The voice sample couldn't play audio. Try again.");
    expect(env.stopSample).toHaveBeenCalledExactlyOnceWith('sample_1');
  });

  it('cleans up and throws when localDescription has no SDP', async () => {
    const env = createDeps({ peer: createFakePeer({ offerSdp: undefined }) });

    await expect(startVoiceSample(env.deps)).rejects.toThrow("The sample couldn't start.");
    expect(env.playSample).not.toHaveBeenCalled();
    expect(env.stopSample).not.toHaveBeenCalled();
    expect(env.peer.close).toHaveBeenCalledTimes(1);
    expect(env.silence.close).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['null', null],
    ['maxMs over limit', { ok: true, sampleId: 's', answerSdp: 'v=0', maxMs: 60_000 }],
    ['unknown error code', { ok: false, code: 'mystery', message: 'nope' }],
  ])('rejects malformed playSample response (%s) and cleans up', async (_label, response) => {
    const env = createDeps({ playSample: async () => response as unknown as VoiceSampleResult });

    await expect(startVoiceSample(env.deps)).rejects.toThrow("The sample couldn't start.");
    expect(env.stopSample).not.toHaveBeenCalled();
    expect(env.peer.close).toHaveBeenCalledTimes(1);
    expect(env.silence.close).toHaveBeenCalledTimes(1);
  });

  it('surfaces the server message when playSample returns ok: false', async () => {
    const env = createDeps({
      playSample: async () => ({ ok: false, code: 'no_key', message: 'Set OPENAI_API_KEY first.' }),
    });

    await expect(startVoiceSample(env.deps)).rejects.toThrow('Set OPENAI_API_KEY first.');
    expect(env.stopSample).not.toHaveBeenCalled();
    expect(env.peer.close).toHaveBeenCalledTimes(1);
    expect(env.silence.close).toHaveBeenCalledTimes(1);
  });

  it('wraps non-Error rejections and preserves Error rejections', async () => {
    const envString = createDeps({ playSample: async () => { throw 'raw failure'; } });
    await expect(startVoiceSample(envString.deps)).rejects.toThrow("The sample couldn't start.");
    expect(envString.peer.close).toHaveBeenCalledTimes(1);

    const envError = createDeps({ playSample: async () => { throw new Error('Bridge unreachable'); } });
    await expect(startVoiceSample(envError.deps)).rejects.toThrow('Bridge unreachable');
    expect(envError.peer.close).toHaveBeenCalledTimes(1);
  });

  it('calls stopSample and clears the timer if setRemoteDescription fails after playSample succeeded', async () => {
    const peer = createFakePeer({
      setRemoteDescription: vi.fn(async () => { throw new Error('bad sdp'); }),
    });
    const env = createDeps({ peer });

    await expect(startVoiceSample(env.deps)).rejects.toThrow('bad sdp');
    expect(env.clearTimer).toHaveBeenCalledExactlyOnceWith(env.timerHandle);
    expect(env.stopSample).toHaveBeenCalledExactlyOnceWith('sample_1');
    expect(env.peer.close).toHaveBeenCalledTimes(1);
    expect(env.silence.close).toHaveBeenCalledTimes(1);
  });

  it('closes peer cleanly if createSilence throws before silence is assigned', async () => {
    const env = createDeps({
      createSilence: () => { throw new Error('AudioContext blocked'); },
    });

    await expect(startVoiceSample(env.deps)).rejects.toThrow('AudioContext blocked');
    expect(env.peer.close).toHaveBeenCalledTimes(1);
    expect(env.playSample).not.toHaveBeenCalled();
    expect(env.stopSample).not.toHaveBeenCalled();
  });
});

describe('browserSampleDeps', () => {
  it('delegates playSample, stopSample, and playRemote to window.clubhouse.voice and the audio element', async () => {
    const playSample = vi.fn(async () => ({ ok: true as const, sampleId: 's1', answerSdp: 'a', maxMs: 1000 }));
    const stopSample = vi.fn(async () => undefined);
    window.clubhouse.voice.playSample = playSample;
    window.clubhouse.voice.stopSample = stopSample;

    const audio = document.createElement('audio');
    const playSpy = vi.spyOn(audio, 'play').mockResolvedValue(undefined);

    const deps = browserSampleDeps(audio);

    await deps.playSample({ transport: 'webrtc', offerSdp: 'v=0' });
    expect(playSample).toHaveBeenCalledWith({ transport: 'webrtc', offerSdp: 'v=0' });

    await deps.stopSample('s1');
    expect(stopSample).toHaveBeenCalledWith('s1');

    const stream = { id: 'remote' } as unknown as MediaStream;
    await deps.playRemote(stream);
    expect(audio.srcObject).toBe(stream);
    expect(playSpy).toHaveBeenCalledTimes(1);

    deps.playRemote(null);
    expect(audio.srcObject).toBeNull();
    expect(playSpy).toHaveBeenCalledTimes(1);
  });

  it('creates an RTCPeerConnection and silent AudioContext track whose close stops track and closes context', async () => {
    const origRTC = globalThis.RTCPeerConnection;
    const origAudioContext = globalThis.AudioContext;
    const trackStop = vi.fn();
    const fakeTrack = { stop: trackStop } as unknown as MediaStreamTrack;
    const fakeStream = { getAudioTracks: () => [fakeTrack] } as unknown as MediaStream;
    const resume = vi.fn(async () => { throw new Error('resume blocked'); });
    const close = vi.fn(async () => { throw new Error('close failed'); });
    const peerInstances: unknown[] = [];

    class FakeRTCPeerConnection {
      constructor() { peerInstances.push(this); }
    }
    class FakeAudioContext {
      createMediaStreamDestination() { return { stream: fakeStream }; }
      resume = resume;
      close = close;
    }

    globalThis.RTCPeerConnection = FakeRTCPeerConnection as unknown as typeof RTCPeerConnection;
    globalThis.AudioContext = FakeAudioContext as unknown as typeof AudioContext;
    try {
      const deps = browserSampleDeps(document.createElement('audio'));
      const peer = deps.createPeer();
      expect(peerInstances).toEqual([peer]);

      const silence = deps.createSilence();
      expect(silence.track).toBe(fakeTrack);
      expect(silence.stream).toBe(fakeStream);
      expect(resume).toHaveBeenCalledTimes(1);

      silence.close();
      expect(trackStop).toHaveBeenCalledTimes(1);
      expect(close).toHaveBeenCalledTimes(1);
      // Flush rejected resume/close catches cleanly.
      await Promise.resolve();
    } finally {
      globalThis.RTCPeerConnection = origRTC;
      globalThis.AudioContext = origAudioContext;
    }
  });

  it('schedules and clears timers via setTimer and clearTimer', () => {
    vi.useFakeTimers();
    try {
      const deps = browserSampleDeps(document.createElement('audio'));
      const fired = vi.fn();
      const cancelled = vi.fn();

      deps.setTimer(fired, 500);
      const handle = deps.setTimer(cancelled, 500);
      deps.clearTimer(handle);

      vi.advanceTimersByTime(499);
      expect(fired).not.toHaveBeenCalled();

      vi.advanceTimersByTime(1);
      expect(fired).toHaveBeenCalledTimes(1);
      expect(cancelled).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });
});
