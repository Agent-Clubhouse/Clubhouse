/**
 * Test this voice in Dispatcher settings > Voice. A click starts a short session
 * that main ends within its maxMs; this side plays its audio and stops at the
 * same time. No microphone: what it sends is generated silence, because
 * GPT-Live's session needs input audio running before it speaks first
 * (live-conversations guide, read 2026-12-08). Nothing is recorded or kept.
 */
import { isVoiceSampleResult, type VoiceMediaOffer, type VoiceSampleResult } from '../../../shared/voice';

export interface VoiceSampleDeps {
  createPeer(): RTCPeerConnection;
  /** A silent audio track to send, never from a microphone. */
  createSilence(): { track: MediaStreamTrack; stream: MediaStream; close(): void };
  playSample(media: VoiceMediaOffer): Promise<VoiceSampleResult>;
  stopSample(sampleId: string): Promise<void>;
  /** Plays the remote audio, or stops it with null. */
  playRemote(stream: MediaStream | null): void | Promise<void>;
  setTimer(fn: () => void, ms: number): unknown;
  clearTimer(handle: unknown): void;
}

export function browserSampleDeps(audio: HTMLAudioElement): VoiceSampleDeps {
  return {
    createPeer: () => new RTCPeerConnection(),
    createSilence: () => {
      // A destination node with nothing connected to it carries silence.
      const context = new AudioContext();
      const { stream } = context.createMediaStreamDestination();
      // telemetry-exempt: a context that can't resume leaves the sample without input, as before.
      void context.resume().catch((): void => undefined);
      const [track] = stream.getAudioTracks();
      return { track, stream, close: () => { track.stop(); void context.close().catch((): void => undefined); } };
    },
    playSample: (media) => window.clubhouse.voice.playSample(media),
    stopSample: (id) => window.clubhouse.voice.stopSample(id),
    playRemote: (stream) => {
      audio.srcObject = stream;
      if (stream) return audio.play();
    },
    setTimer: (fn, ms) => setTimeout(fn, ms),
    clearTimer: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
  };
}

export interface PlayingSample {
  /** Resolves when the sample has ended, however it ended. */
  done: Promise<void>;
  stop(): void;
}

/**
 * Start a sample. Resolves once it plays, or rejects with a message for the
 * person. Call it only from a click: it opens a billed session.
 */
export async function startVoiceSample(deps: VoiceSampleDeps): Promise<PlayingSample> {
  const peer = deps.createPeer();
  let sampleId: string | null = null;
  let timer: unknown = null;
  let silence: ReturnType<VoiceSampleDeps['createSilence']> | null = null;
  let finished = false;
  let resolveDone: () => void = () => undefined;
  let rejectDone: (error: Error) => void = () => undefined;
  const done = new Promise<void>((resolve, reject) => { resolveDone = resolve; rejectDone = reject; });
  // A track can fail before setup returns; the caller still receives this rejection through done.
  void done.catch((): void => undefined);
  const stop = (): void => {
    if (finished) return;
    finished = true;
    deps.clearTimer(timer);
    deps.playRemote(null);
    try { peer.close(); } catch { /* telemetry-exempt: already closed. */ }
    silence?.close();
    // Done once main has heard the stop, so a read of today's usage after it includes this test.
    // telemetry-exempt: main ends the sample on its own timer anyway.
    if (sampleId) void deps.stopSample(sampleId).catch((): void => undefined).finally(resolveDone);
    else resolveDone();
  };
  try {
    silence = deps.createSilence();
    peer.addTrack(silence.track, silence.stream);
    peer.ontrack = (event) => {
      if (finished) return;
      void Promise.resolve().then(() => deps.playRemote(event.streams[0] ?? null)).catch(() => {
        rejectDone(new Error("The voice sample couldn't play audio. Try again."));
        stop();
      });
    };
    await peer.setLocalDescription(await peer.createOffer());
    const offerSdp = peer.localDescription?.sdp;
    if (!offerSdp) throw new Error("The sample couldn't start.");
    const result = await deps.playSample({ transport: 'webrtc', offerSdp });
    if (!isVoiceSampleResult(result)) throw new Error("The sample couldn't start.");
    if (result.ok === false) throw new Error(result.message);
    sampleId = result.sampleId;
    timer = deps.setTimer(stop, result.maxMs);
    await peer.setRemoteDescription({ type: 'answer', sdp: result.answerSdp });
    return { done, stop };
  } catch (err) {
    stop();
    throw err instanceof Error ? err : new Error("The sample couldn't start.");
  }
}
