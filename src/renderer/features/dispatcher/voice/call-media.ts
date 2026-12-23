/** What every voice call does with the microphone and the voice it plays. */
import type { VoiceMicStatus, VoicePrepareResult } from '../../../../shared/voice';
import type { PlaybackDrainWatch } from './useAudioLevel';

export interface CallMediaDeps {
  /** Asks main to let this window ask for the microphone once. */
  prepare(): Promise<VoicePrepareResult>;
  /** After a refused microphone: which gate refused it. */
  micStatus(): Promise<VoiceMicStatus>;
  getUserMedia(constraints: MediaStreamConstraints): Promise<MediaStream>;
  createPeer(): RTCPeerConnection;
  /** Plays the Dispatcher's voice. */
  playRemote(stream: MediaStream | null): void;
}

export const VOICE_MIC_CONSTRAINTS: MediaStreamConstraints = { audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true }, video: false };

/** The browser and preload pieces of a call's media, on this computer's Dispatcher or a paired computer's. */
export function browserCallMedia(audio: () => HTMLAudioElement | null): CallMediaDeps {
  return {
    prepare: () => window.clubhouse.voice.prepare(),
    micStatus: () => window.clubhouse.voice.micStatus(),
    getUserMedia: (constraints) => navigator.mediaDevices.getUserMedia(constraints),
    createPeer: () => new RTCPeerConnection(),
    playRemote: (stream) => {
      const el = audio();
      if (!el) return;
      // Ending: stop playing before letting the stream go.
      if (!stream) el.pause();
      el.srcObject = stream;
      // telemetry-exempt: autoplay is allowed in the app; a refused play leaves the call silent, which the person hears.
      if (stream) void Promise.resolve(el.play()).catch((): void => undefined);
    },
  };
}

export function stopTracks(stream: MediaStream): void {
  for (const track of stream.getTracks()) track.stop();
}

export function errorName(err: unknown): string {
  const name = (err as { name?: unknown } | null)?.name;
  return typeof name === 'string' ? name : '';
}

/** getUserMedia refused or couldn't open the microphone: a gate may be why. */
export function isMicRefusal(err: unknown): boolean {
  const name = errorName(err);
  return name === 'NotAllowedError' || name === 'SecurityError' || name === 'NotReadableError';
}

/**
 * Says which gate refused the microphone: Clubhouse's own permission, macOS
 * privacy settings or the Windows microphone privacy setting. Linux has no
 * system gate to name.
 */
export function micRefusedMessage(name: string, status: VoiceMicStatus | null): string {
  const systemBlocks = status?.system === 'denied' || status?.system === 'restricted';
  if (systemBlocks && status?.platform === 'darwin') {
    return 'macOS is blocking Clubhouse from the microphone. Allow Clubhouse in System Settings > Privacy & Security > Microphone, then start again.';
  }
  if (systemBlocks && status?.platform === 'win32') {
    return 'Windows is blocking the microphone. In Settings > Privacy & security > Microphone, turn on microphone access and access for desktop apps, then start again.';
  }
  if (status?.clubhouse === 'refused') {
    return "Clubhouse didn't allow the microphone for this call, which can happen if starting took too long. Start again.";
  }
  if (name === 'NotReadableError') return "The microphone couldn't start. Another app may be using it.";
  if (status?.platform === 'linux') return 'The microphone was refused. Check that your system has a working input and that nothing blocks it.';
  return "The microphone was refused. Check your system's microphone settings, then start again.";
}

/** The state, microphone and connection every voice call holds, on this computer's Dispatcher or a paired computer's. */
export abstract class CallBase<State extends { micLive: boolean }, Deps extends CallMediaDeps> {
  private readonly listeners = new Set<() => void>();
  protected stream: MediaStream | null = null;
  protected peer: RTCPeerConnection | null = null;
  protected sessionId: string | null = null;
  /** Bumped by every end, so a start that is still awaiting sees it was ended. */
  protected generation = 0;
  protected drainWatch: PlaybackDrainWatch | null = null;
  protected endingSessionId: string | null = null;

  constructor(protected state: State, protected readonly deps: Deps) {}

  getState = (): State => this.state;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };

  /** Stops every microphone track, closes the connection and stops playing. */
  protected releaseMedia(): void {
    if (this.stream) {
      for (const track of this.stream.getTracks()) track.removeEventListener('ended', this.refreshMic);
      stopTracks(this.stream);
    }
    this.stream = null;
    this.closePeer();
    this.deps.playRemote(null);
  }

  protected closePeer(): void {
    if (!this.peer) return;
    this.peer.ontrack = null;
    this.peer.onconnectionstatechange = null;
    try { this.peer.close(); } catch { /* telemetry-exempt: already closed. */ }
    this.peer = null;
  }

  protected stopDrain(): void {
    this.drainWatch?.stop();
    this.drainWatch = null;
  }

  protected refreshMic = (): void => {
    const live = !!this.stream?.getTracks().some((t) => t.readyState === 'live');
    if (live !== this.state.micLive) this.set({ micLive: live } as Partial<State>);
  };

  protected set(patch: Partial<State>): void {
    this.state = { ...this.state, ...patch };
    for (const listener of this.listeners) listener();
  }
}
