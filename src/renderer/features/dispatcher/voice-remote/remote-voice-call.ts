/**
 * One voice call, from this window, with another paired computer's
 * Dispatcher: this computer's microphone, the WebRTC connection to OpenAI, and
 * the session the other computer brokers with its own key.
 *
 * - The microphone is asked for only when the person calls, after main has let
 *   this window ask once (voice:prepare: voice on, disclosure accepted here).
 * - Main gets this window's offer SDP and sends only that to the other
 *   computer; it answers the SDP answer and a session id. No key reaches here.
 * - Every way a call ends goes through end(), which stops every microphone
 *   track and closes the connection.
 * - Mute disables the microphone tracks here, so only silence is sent; the
 *   call and the other side's audio go on, and a resume keeps it (#5307).
 * - A dropped connection is first restarted (ICE restart, same session); if
 *   the host can't renegotiate, the call is resumed as a new session that
 *   replaces the old one, at most REMOTE_VOICE_RESUME_MAX times. Main checks
 *   the same guards.
 * - The host's events (transcript, mode, end, attention) only update what
 *   the screen shows. Nothing here answers anything: attention only says that
 *   something waits on the person on the other computer.
 */
import type { VoiceMediaOffer, VoiceMicStatus, VoiceMode, VoicePrepareResult } from '../../../../shared/voice';
import {
  REMOTE_VOICE_RESUME_MAX, REMOTE_VOICE_TRANSCRIPT_MAX_CHARS, remoteVoiceEndedMessage, remoteVoiceErrorMessage,
  type RemoteVoiceErrorCode, type RemoteVoiceEvent, type RemoteVoiceEventNotice, type RemoteVoicePeer,
  type RemoteVoiceRestartResult, type RemoteVoiceStartResult,
} from '../../../../shared/voice-remote';
import { watchPlaybackDrain, type PlaybackDrainDeps, type PlaybackDrainWatch } from '../voice/useAudioLevel';
import { micRefusedMessage } from '../voice/voice-call';
import { TRANSCRIPT_MAX_LINES, type TranscriptLine } from '../voice/voice-transcript';

export type RemoteVoicePhase = 'idle' | 'starting' | 'live' | 'reconnecting';

export interface RemoteVoiceCallState {
  phase: RemoteVoicePhase;
  /** A microphone track is live. */
  micLive: boolean;
  /** The person muted the call: the microphone stays open, but sends silence. */
  muted: boolean;
  /** Why the last call couldn't start or ended, in words for the person. */
  error: string | null;
  /** The code behind that error, so the view can offer its fix (the disclosure again). */
  code: RemoteVoiceErrorCode | null;
  mode: VoiceMode;
  /** The other Dispatcher's voice while live. */
  remote: MediaStream | null;
  transcript: TranscriptLine[];
  /** The host said something waits on the person there. Shown only; a tap answers it, on its own card. */
  attention: { agentId: string } | null;
}

export interface RemoteVoiceCallDeps {
  prepare(): Promise<VoicePrepareResult>;
  micStatus(): Promise<VoiceMicStatus>;
  getUserMedia(constraints: MediaStreamConstraints): Promise<MediaStream>;
  createPeer(): RTCPeerConnection;
  playRemote(stream: MediaStream | null): void;
  start(machine: string, media: VoiceMediaOffer, resumeOf?: string): Promise<RemoteVoiceStartResult>;
  stop(sessionId: string): Promise<void>;
  /** Tells main that goodbye playback on this session has drained. Optional: without it the host's cap ends the call. */
  playbackDrained?(sessionId: string): Promise<void>;
  /** Whether the call is on hold: on hold, never report playback drained. */
  isOnHold?(): boolean;
  restart(sessionId: string, media: VoiceMediaOffer): Promise<RemoteVoiceRestartResult>;
  onEvent(listener: (notice: RemoteVoiceEventNotice) => void): () => void;
  /** Tests only: the playback-drain meter's WebAudio, timer and clock. */
  drainDeps?: PlaybackDrainDeps;
}

const MIC_CONSTRAINTS: MediaStreamConstraints = { audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true }, video: false };

const IDLE: RemoteVoiceCallState = { phase: 'idle', micLive: false, muted: false, error: null, code: null, mode: 'active', remote: null, transcript: [], attention: null };

export class RemoteVoiceCall {
  private state: RemoteVoiceCallState = IDLE;
  private readonly listeners = new Set<() => void>();
  private stream: MediaStream | null = null;
  private peer: RTCPeerConnection | null = null;
  private sessionId: string | null = null;
  private generation = 0;
  private resumes = 0;
  private lineSeq = 0;
  private offEvents: (() => void) | null = null;
  private drainWatch: PlaybackDrainWatch | null = null;
  private endingSessionId: string | null = null;
  private drainedSessionId: string | null = null;
  private awaitingResume = false;
  /** Events for a session whose id hasn't come back yet. */
  private early: RemoteVoiceEvent[] = [];

  constructor(private readonly machine: string, private readonly who: () => RemoteVoicePeer, private readonly deps: RemoteVoiceCallDeps) {}

  getState = (): RemoteVoiceCallState => this.state;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };

  async start(): Promise<void> {
    if (this.state.phase !== 'idle') return;
    const generation = ++this.generation;
    this.resumes = 0;
    this.early = [];
    this.set({ ...IDLE, phase: 'starting' });
    const current = () => generation === this.generation;
    this.offEvents = this.deps.onEvent((notice) => {
      if (!current() || notice.machine.toLowerCase() !== this.machine.toLowerCase()) return;
      if (this.sessionId === null || this.awaitingResume) { this.early.push(notice.event); return; }
      if (notice.event.sessionId === this.sessionId) this.onHostEvent(notice.event);
    });
    try {
      const prepared = await this.deps.prepare();
      if (!current()) return;
      if (prepared.ok === false) {
        this.end({ tellHost: false, error: prepared.message, code: prepared.code === 'disclosure' ? 'disclosure' : 'off' });
        return;
      }
      const stream = await this.deps.getUserMedia(MIC_CONSTRAINTS);
      if (!current()) { stopTracks(stream); return; }
      this.stream = stream;
      // Muted while connecting: the track starts silent.
      this.applyMute();
      for (const track of stream.getTracks()) track.addEventListener('ended', this.refreshMic);
      this.refreshMic();

      const peer = this.newPeer(generation);
      await peer.setLocalDescription(await peer.createOffer());
      if (!current()) return;
      const offer = peer.localDescription?.sdp;
      if (!offer) throw new Error('no offer');

      const result = await this.deps.start(this.machine, { transport: 'webrtc', offerSdp: offer });
      if (result.ok === false) {
        if (current()) this.fail(result.code);
        return;
      }
      if (!current()) { this.tellHostToStop(result.sessionId); return; }
      this.sessionId = result.sessionId;
      await peer.setRemoteDescription({ type: 'answer', sdp: result.answerSdp });
      if (!current()) return;
      this.set({ phase: 'live' });
      this.replayEarly();
    } catch (err) {
      // telemetry-exempt: the person sees why on the call controls; nothing here is reportable beyond that.
      if (!current()) return;
      if (!isMicRefusal(err)) { this.end({ tellHost: true, error: errorName(err) === 'NotFoundError' ? 'No microphone was found.' : remoteVoiceErrorMessage('failed', this.who()), code: 'failed' }); return; }
      let status: VoiceMicStatus | null = null;
      try { status = await this.deps.micStatus(); } catch { /* telemetry-exempt: the message stays general. */ }
      if (current()) this.end({ tellHost: true, error: micRefusedMessage(errorName(err), status), code: 'failed' });
    }
  }

  /** The person's hang-up: DELETE on the host. */
  hangUp(): void {
    this.end({ tellHost: true, error: null, code: null });
  }

  /**
   * Mute or unmute while a call is on. Only the microphone tracks' `enabled`
   * changes: they stay live and the session goes on. The host isn't told.
   */
  setMuted(muted: boolean): void {
    if (this.state.phase === 'idle' || this.state.muted === muted) return;
    this.set({ muted });
    this.applyMute();
  }

  dispose(): void {
    this.end({ tellHost: true, error: null, code: null });
  }

  private applyMute(): void {
    for (const track of this.stream?.getAudioTracks() ?? []) track.enabled = !this.state.muted;
  }

  private newPeer(generation: number): RTCPeerConnection {
    const peer = this.deps.createPeer();
    this.peer = peer;
    peer.ontrack = (event) => {
      const remote = event.streams[0] ?? null;
      this.deps.playRemote(remote);
      if (generation === this.generation) {
        this.set({ remote });
        if (remote && this.sessionId !== null && this.endingSessionId === this.sessionId) {
          this.beginDrain(this.sessionId);
        }
      }
    };
    peer.onconnectionstatechange = () => {
      if (peer !== this.peer || generation !== this.generation) return;
      if (peer.connectionState === 'disconnected' || peer.connectionState === 'failed' || peer.connectionState === 'closed') {
        this.stopDrain();
      }
      if (peer.connectionState === 'failed') {
        if (this.endingSessionId !== null && this.endingSessionId === this.sessionId) {
          // Goodbye already began: the hang-up stands, so don't attempt a resume.
          this.end({ tellHost: true, error: remoteVoiceEndedMessage('hangup', this.who()), code: null });
          return;
        }
        if (this.state.phase === 'live') void this.reconnect(generation);
      }
    };
    for (const track of this.stream?.getAudioTracks() ?? []) peer.addTrack(track, this.stream!);
    return peer;
  }

  /** The connection to OpenAI failed: restart it on the same session, else resume as a new one. */
  private async reconnect(generation: number): Promise<void> {
    const current = () => generation === this.generation;
    const sessionId = this.sessionId;
    const peer = this.peer;
    if (!sessionId || !peer) return;
    this.stopDrain();
    this.endingSessionId = null;
    this.set({ phase: 'reconnecting' });
    try {
      await peer.setLocalDescription(await peer.createOffer({ iceRestart: true }));
      if (!current()) return;
      const offer = peer.localDescription?.sdp;
      if (!offer) throw new Error('no offer');
      const restarted = await this.deps.restart(sessionId, { transport: 'webrtc', offerSdp: offer });
      if (!current()) return;
      if (restarted.ok === true) {
        await peer.setRemoteDescription({ type: 'answer', sdp: restarted.answerSdp });
        if (current()) this.set({ phase: 'live' });
        return;
      }
      if (this.endingSessionId === sessionId) {
        this.end({ tellHost: true, error: remoteVoiceEndedMessage('hangup', this.who()), code: null });
        return;
      }
      if (restarted.code !== 'renegotiate_unsupported') { this.fail(restarted.code === 'session_gone' ? 'session_gone' : 'renegotiate_unsupported'); return; }
      await this.resume(generation, sessionId);
    } catch {
      // telemetry-exempt: the person is told the call lost its connection.
      if (!current()) return;
      if (this.endingSessionId === sessionId) {
        this.end({ tellHost: true, error: remoteVoiceEndedMessage('hangup', this.who()), code: null });
      } else {
        this.fail('renegotiate_unsupported');
      }
    }
  }

  /** A new session that replaces the dropped one, with a new connection and the same microphone. */
  private async resume(generation: number, previous: string): Promise<void> {
    const current = () => generation === this.generation;
    if (this.resumes >= REMOTE_VOICE_RESUME_MAX) { this.fail('renegotiate_unsupported'); return; }
    this.resumes++;
    this.closePeer();
    const peer = this.newPeer(generation);
    await peer.setLocalDescription(await peer.createOffer());
    if (!current()) return;
    const offer = peer.localDescription?.sdp;
    if (!offer) throw new Error('no offer');
    // Events for the new session may come before its id: held until it's known.
    // Retain the old id until replaced so an exception or hang-up still stops
    // its heartbeat in main and attempts the host's bounded DELETE.
    this.awaitingResume = true;
    this.early = [];
    const result = await this.deps.start(this.machine, { transport: 'webrtc', offerSdp: offer }, previous);
    if (!current()) { if (result.ok) this.tellHostToStop(result.sessionId); return; }
    this.awaitingResume = false;
    if (result.ok === false) {
      this.fail(result.code);
      return;
    }
    this.sessionId = result.sessionId;
    this.endingSessionId = null;
    this.drainedSessionId = null;
    await peer.setRemoteDescription({ type: 'answer', sdp: result.answerSdp });
    if (!current()) return;
    this.set({ phase: 'live' });
    this.replayEarly();
  }

  private replayEarly(): void {
    const events = this.early.filter((e) => e.sessionId === this.sessionId);
    this.early = [];
    for (const event of events) this.onHostEvent(event);
  }

  private onHostEvent(event: RemoteVoiceEvent): void {
    switch (event.type) {
      case 'voice.transcript':
        this.addLine(event);
        if (event.speaker === 'voice' && event.delta.length > 0) this.drainWatch?.noteOutputActivity();
        break;
      case 'voice.mode': if (event.mode !== this.state.mode) this.set({ mode: event.mode }); break;
      case 'voice.attention': this.set({ attention: event.kind === 'cleared' ? null : { agentId: event.agentId } }); break;
      case 'voice.ending': this.beginDrain(event.sessionId); break;
      case 'voice.ended': this.end({ tellHost: false, error: remoteVoiceEndedMessage(event.reason, this.who()), code: null }); break;
    }
  }

  /**
   * The host sends what was said in pieces. A piece from the same speaker as
   * the last line continues it; the other speaker starts a new line.
   */
  private addLine(event: Extract<RemoteVoiceEvent, { type: 'voice.transcript' }>): void {
    const speaker = event.speaker === 'voice' ? 'dispatcher' : 'person';
    const lines = [...this.state.transcript];
    const last = lines[lines.length - 1];
    if (last && last.speaker === speaker) {
      lines[lines.length - 1] = { ...last, text: (last.text + event.delta).slice(-REMOTE_VOICE_TRANSCRIPT_MAX_CHARS) };
    } else {
      const text = event.delta.trimStart();
      if (!text) return;
      lines.push({ id: `line:${++this.lineSeq}`, speaker, text });
    }
    this.set({ transcript: lines.slice(-TRANSCRIPT_MAX_LINES) });
  }

  private fail(code: RemoteVoiceErrorCode): void {
    this.end({ tellHost: true, error: remoteVoiceErrorMessage(code, this.who()), code });
  }

  private end({ tellHost, error, code }: { tellHost: boolean; error: string | null; code: RemoteVoiceErrorCode | null }): void {
    this.generation++;
    this.offEvents?.();
    this.offEvents = null;
    this.stopDrain();
    this.endingSessionId = null;
    this.drainedSessionId = null;
    if (this.stream) {
      for (const track of this.stream.getTracks()) track.removeEventListener('ended', this.refreshMic);
      stopTracks(this.stream);
    }
    this.stream = null;
    this.closePeer();
    this.deps.playRemote(null);
    if (tellHost && this.sessionId) this.tellHostToStop(this.sessionId);
    this.sessionId = null;
    this.awaitingResume = false;
    this.early = [];
    // The transcript stays for the ended screen; the next call clears it.
    this.set({ phase: 'idle', micLive: false, muted: false, mode: 'active', remote: null, attention: null, error, code });
  }

  private closePeer(): void {
    if (!this.peer) return;
    this.peer.ontrack = null;
    this.peer.onconnectionstatechange = null;
    try { this.peer.close(); } catch { /* telemetry-exempt: already closed. */ }
    this.peer = null;
  }

  /** Never throws, even if the bridge to main is gone. */
  private tellHostToStop(sessionId: string): void {
    try {
      void Promise.resolve(this.deps.stop(sessionId)).catch((): void => undefined);
    } catch {
      // telemetry-exempt: main hangs up a window's calls when its page goes.
    }
  }

  private beginDrain(sessionId: string): void {
    if (this.sessionId !== sessionId) return;
    this.endingSessionId = sessionId;
    if (this.drainedSessionId === sessionId || this.state.phase !== 'live' || this.isOnHold() || this.isPeerDropped()) return;
    if (!this.state.remote || this.drainWatch) return;
    this.drainWatch = watchPlaybackDrain(
      this.state.remote,
      () => { this.tellHostPlaybackDrained(sessionId); },
      this.deps.drainDeps,
    );
  }

  private stopDrain(): void {
    this.drainWatch?.stop();
    this.drainWatch = null;
  }

  private tellHostPlaybackDrained(sessionId: string): void {
    this.drainWatch = null;
    if (this.sessionId !== sessionId || this.drainedSessionId === sessionId) return;
    if (this.state.phase !== 'live' || this.isOnHold() || this.isPeerDropped()) return;
    this.drainedSessionId = sessionId;
    try {
      void Promise.resolve(this.deps.playbackDrained?.(sessionId)).catch((): void => undefined);
    } catch {
      // telemetry-exempt: host's safety cap still ends the call.
    }
  }

  private isOnHold(): boolean {
    if (this.deps.isOnHold?.()) return true;
    const tracks = this.state.remote?.getAudioTracks?.();
    if (tracks && tracks.length > 0 && tracks.every((t) => t.readyState !== 'live' || !t.enabled)) {
      return true;
    }
    return false;
  }

  private isPeerDropped(): boolean {
    const state = this.peer?.connectionState;
    return !this.peer || state === 'disconnected' || state === 'failed' || state === 'closed';
  }

  private refreshMic = (): void => {
    const live = !!this.stream?.getTracks().some((t) => t.readyState === 'live');
    if (live !== this.state.micLive) this.set({ micLive: live });
  };

  private set(patch: Partial<RemoteVoiceCallState>): void {
    this.state = { ...this.state, ...patch };
    for (const listener of this.listeners) listener();
  }
}

function stopTracks(stream: MediaStream): void {
  for (const track of stream.getTracks()) track.stop();
}

function errorName(err: unknown): string {
  const name = (err as { name?: unknown } | null)?.name;
  return typeof name === 'string' ? name : '';
}

function isMicRefusal(err: unknown): boolean {
  const name = errorName(err);
  return name === 'NotAllowedError' || name === 'SecurityError' || name === 'NotReadableError';
}
