/**
 * One voice call with the Dispatcher, in this window: the microphone, the
 * WebRTC connection to the selected voice backend and the session in main.
 *
 * - The microphone is asked for only when the person starts a call, after
 *   main has let this window ask once (voice:prepare).
 * - Main gets this window's offer SDP (and main-issued per-call dataPortId
 *   when Azure Voice Live is selected) and answers the SDP answer and a
 *   session id. No key or token ever reaches the renderer.
 * - When main returns a per-call dataChannel from voice:prepare (Azure),
 *   the renderer creates that RTCDataChannel BEFORE createOffer() and relays
 *   frames strictly in order with size (1 MiB) and backpressure bounds.
 * - Every way a call ends goes through end(), which tears down the data
 *   channel, stops every microphone track and closes the peer connection.
 * - micLive is true exactly while a microphone track is live, so the
 *   indicator can't be off while the microphone is on.
 */
import {
  VOICE_BACKEND,
  VOICE_DATA_PORT_MAX_FRAME_BYTES,
  type VoiceDataPortClosePayload,
  type VoiceDataPortSendPayload,
  type VoiceMediaOffer,
  type VoiceMicStatus,
  type VoiceMode,
  type VoiceModeChanged,
  type VoicePrepareResult,
  type VoiceSessionEnded,
  type VoiceSessionEnding,
  type VoiceStartResult,
  type VoiceTranscriptChanged,
  type VoiceTranscriptTurn,
} from '../../../../shared/voice';
import { watchPlaybackDrain, type PlaybackDrainDeps, type PlaybackDrainWatch } from './useAudioLevel';

export type VoicePhase = 'idle' | 'starting' | 'live';

export interface VoiceCallState {
  phase: VoicePhase;
  /** A microphone track is live. */
  micLive: boolean;
  /** The person muted the call: the microphone stays open, but sends silence. */
  muted: boolean;
  /** Why the last call couldn't start or ended badly, in words for the person. */
  error: string | null;
  /** While live: talking, or waiting quietly in the backend's standby. Active otherwise. */
  mode: VoiceMode;
  /** The Dispatcher's voice while live, for playing and for the overlay's level meter. Nothing else reads it. */
  remote: MediaStream | null;
  /** This call's latest words, both sides, for the call screen only. Kept after it ends, until the next start. */
  heard: VoiceTranscriptTurn[];
}

/** Bounded per-call data-port IPC bridge (used when prepare returns a dataChannel). */
export interface VoiceCallDataPortDeps {
  open(portId: string): Promise<boolean>;
  sendFrame(portId: string, seq: number, frame: string): Promise<boolean>;
  ack(portId: string, seq: number): Promise<boolean>;
  close(portId: string): Promise<boolean>;
  onSend(listener: (payload: VoiceDataPortSendPayload) => void): () => void;
  onClose(listener: (payload: VoiceDataPortClosePayload) => void): () => void;
}

export interface VoiceCallDeps {
  /** Asks main to let this window ask for the microphone once. */
  prepare(): Promise<VoicePrepareResult>;
  /** After a refused microphone: which gate refused it. */
  micStatus(): Promise<VoiceMicStatus>;
  getUserMedia(constraints: MediaStreamConstraints): Promise<MediaStream>;
  createPeer(): RTCPeerConnection;
  /** Plays the Dispatcher's voice. */
  playRemote(stream: MediaStream | null): void;
  startSession(media: VoiceMediaOffer): Promise<VoiceStartResult>;
  /** Ends this window's session: that one only, when its id is given; without one, a start still in progress. */
  stopSession(sessionId?: string): Promise<void>;
  /** Tells main that goodbye playback on this window's session has drained. Optional: without it main's safety cap ends the call. */
  playbackDrained?(sessionId: string): Promise<void>;
  onSessionEnded(listener: (ended: VoiceSessionEnded) => void): () => void;
  /** Main's notice that a voice-initiated hang-up began its goodbye and is waiting for playback to drain. */
  onSessionEnding?(listener: (ending: VoiceSessionEnding) => void): () => void;
  /** Main's notice that this window's session moved between active and standby. Optional: without it a call shows as active. */
  onModeChanged?(listener: (changed: VoiceModeChanged) => void): () => void;
  /** Per-call data-port IPC for backends that require a WebRTC data channel (Azure Voice Live). */
  dataPort?: VoiceCallDataPortDeps;
  /** Main's latest words of this window's call. Optional: without it the screen shows only what reaches the chat. */
  onTranscriptChanged?(listener: (changed: VoiceTranscriptChanged) => void): () => void;
  /** Tests only: the playback-drain meter's WebAudio, timer and clock. */
  drainDeps?: PlaybackDrainDeps;
}

const MIC_CONSTRAINTS: MediaStreamConstraints = { audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true }, video: false };

/** Client-side backpressure bounds on the per-call WebRTC data channel relay. */
export const VOICE_CLIENT_MAX_INFLIGHT_FRAMES = 64;
export const VOICE_CLIENT_MAX_DC_BUFFERED_BYTES = 256 * 1024;

function utf8ByteLength(text: string): number {
  if (typeof TextEncoder === 'function') return new TextEncoder().encode(text).byteLength;
  return text.length * 3;
}

/** What a person is told when main ends a call. A Stop, a closed window or an asked-for close needs no message. */
export const ENDED_MESSAGES: Partial<Record<VoiceSessionEnded['reason'], string>> = {
  turned_off: 'Voice ended because it or the Dispatcher was turned off.',
  expired: 'Voice ended because the session reached its time limit.',
  provider_ended: `${VOICE_BACKEND.provider} ended the call.`,
  connection_lost: 'Voice lost its connection.',
  idle: 'Voice ended after a few quiet minutes.',
};

export class VoiceCall {
  private state: VoiceCallState = { phase: 'idle', micLive: false, muted: false, error: null, mode: 'active', remote: null, heard: [] };
  private readonly listeners = new Set<() => void>();
  private stream: MediaStream | null = null;
  private peer: RTCPeerConnection | null = null;
  private dataChannel: RTCDataChannel | null = null;
  private dataPortId: string | null = null;
  private sessionId: string | null = null;
  /** Bumped by every end, so a start that is still awaiting sees it was ended. */
  private generation = 0;
  /** Listening for main's notice that the session ended, only while a call is on. */
  private offEnded: (() => void) | null = null;
  private offEnding: (() => void) | null = null;
  private offMode: (() => void) | null = null;
  private offDataPortSend: (() => void) | null = null;
  private offDataPortClose: (() => void) | null = null;
  private offWords: (() => void) | null = null;
  private drainWatch: PlaybackDrainWatch | null = null;
  private endingSessionId: string | null = null;
  private lastVoiceSignature = '';

  private finalWordsSessionId: string | null = null;
  private offFinalWords: (() => void) | null = null;

  constructor(private readonly deps: VoiceCallDeps) {}

  getState = (): VoiceCallState => this.state;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };

  async start(): Promise<void> {
    if (this.state.phase !== 'idle') return;
    this.offFinalWords?.();
    this.offFinalWords = null;
    const generation = ++this.generation;
    this.set({ phase: 'starting', error: null, muted: false, heard: [] });
    // A session can end before its id has come back to this window: remember those.
    const endedEarly = new Map<string, VoiceSessionEnded>();
    const endingEarly = new Set<string>();
    const onEnded = (ended: VoiceSessionEnded) => this.end({ tellMain: false, error: ENDED_MESSAGES[ended.reason] ?? null });
    this.offEnded = this.deps.onSessionEnded((ended) => {
      if (this.sessionId === null) endedEarly.set(ended.sessionId, ended);
      else if (ended.sessionId === this.sessionId) onEnded(ended);
    });
    this.offEnding = this.deps.onSessionEnding?.((ending) => {
      if (!current()) return;
      if (this.sessionId === null) endingEarly.add(ending.sessionId);
      else if (ending.sessionId === this.sessionId) this.beginDrain(ending.sessionId);
    }) ?? null;
    // Only this call's own session, once its id is known; a notice for any other is ignored.
    this.offMode = this.deps.onModeChanged?.((changed) => {
      if (current() && this.sessionId !== null && changed.sessionId === this.sessionId && changed.mode !== this.state.mode) this.set({ mode: changed.mode });
    }) ?? null;
    // Words can arrive before the session's id has come back, too.
    const heardEarly = new Map<string, VoiceTranscriptTurn[]>();
    this.offWords = this.deps.onTranscriptChanged?.((changed) => {
      if (!current()) {
        if (changed.sessionId === this.finalWordsSessionId) this.set({ heard: changed.turns });
        return;
      }
      if (this.sessionId === null) heardEarly.set(changed.sessionId, changed.turns);
      else if (changed.sessionId === this.sessionId) {
        this.noteVoiceTranscript(changed.turns);
        this.set({ heard: changed.turns });
      }
    }) ?? null;
    const current = () => generation === this.generation;
    try {
      // Main lets this window ask for the microphone once, only with voice on and its disclosure accepted.
      const prepared = await this.deps.prepare();
      if (!current()) return;
      if (prepared.ok === false) { this.end({ tellMain: false, error: prepared.message }); return; }
      const portSpec = prepared.dataChannel;
      if (portSpec) {
        this.dataPortId = portSpec.portId;
        if (!this.deps.dataPort) {
          this.end({ tellMain: false, error: "Voice couldn't open its data channel in this window." });
          return;
        }
      }
      const stream = await this.deps.getUserMedia(MIC_CONSTRAINTS);
      if (!current()) { stopTracks(stream); return; }
      this.stream = stream;
      // Muted while connecting: the track starts silent.
      for (const track of stream.getAudioTracks()) track.enabled = !this.state.muted;
      for (const track of stream.getTracks()) track.addEventListener('ended', this.refreshMic);
      this.refreshMic();

      const peer = this.deps.createPeer();
      this.peer = peer;
      peer.ontrack = (event) => {
        const remote = event.streams[0] ?? null;
        this.deps.playRemote(remote);
        if (current()) {
          this.set({ remote });
          if (remote && this.sessionId !== null && this.endingSessionId === this.sessionId) {
            this.beginDrain(this.sessionId);
          }
        }
      };
      peer.onconnectionstatechange = () => {
        if (peer.connectionState === 'failed') this.end({ tellMain: true, error: 'Voice lost its connection.', closePortFirst: true });
      };
      for (const track of stream.getAudioTracks()) peer.addTrack(track, stream);

      // Per-call data channel MUST be created BEFORE createOffer so the SDP negotiates it.
      if (portSpec && this.deps.dataPort) {
        this.attachDataChannel(peer, portSpec.portId, portSpec.label, this.deps.dataPort, current);
      }

      await peer.setLocalDescription(await peer.createOffer());
      if (!current()) return;
      const offer = peer.localDescription?.sdp;
      if (!offer) throw new Error('no offer');

      const media: VoiceMediaOffer = portSpec
        ? { transport: 'webrtc', offerSdp: offer, dataPortId: portSpec.portId }
        : { transport: 'webrtc', offerSdp: offer };
      const result = await this.deps.startSession(media);
      if (result.ok === false) {
        if (current()) this.end({ tellMain: false, error: result.message });
        return;
      }
      if (!current()) {
        // Ended while main was starting it: end that session too.
        this.tellMainToStop(result.sessionId);
        return;
      }
      this.sessionId = result.sessionId;
      const heard = heardEarly.get(result.sessionId);
      if (heard) {
        this.noteVoiceTranscript(heard);
        this.set({ heard });
      }
      const early = endedEarly.get(result.sessionId);
      if (early) { onEnded(early); return; }
      if (endingEarly.has(result.sessionId)) this.beginDrain(result.sessionId);
      await peer.setRemoteDescription({ type: 'answer', sdp: result.answerSdp });
      if (current()) this.set({ phase: 'live' });
    } catch (err) {
      // telemetry-exempt: the person sees why in the view; nothing here is reportable beyond that.
      if (!current()) return;
      const tellMain = this.sessionId !== null;
      if (!isMicRefusal(err)) { this.end({ tellMain, error: startError(err) }); return; }
      // Ask main which gate refused, so the message says where to fix it.
      let status: VoiceMicStatus | null = null;
      try { status = await this.deps.micStatus(); } catch { /* telemetry-exempt: the message stays general. */ }
      if (current()) this.end({ tellMain, error: micRefusedMessage(errorName(err), status) });
    }
  }

  private attachDataChannel(
    peer: RTCPeerConnection,
    portId: string,
    label: string,
    dataPort: VoiceCallDataPortDeps,
    current: () => boolean,
  ): void {
    const dc = peer.createDataChannel(label);
    this.dataChannel = dc;
    let inboundSeq = 0;
    let inboundInFlight = 0;

    const failPort = () => {
      if (!current()) return;
      this.end({ tellMain: true, error: 'Voice lost its connection.', closePortFirst: true });
    };

    dc.onopen = () => {
      if (!current() || this.dataPortId !== portId) return;
      void Promise.resolve(dataPort.open(portId)).then((ok) => {
        if (!ok && current()) failPort();
      }, failPort);
    };

    dc.onmessage = (event: MessageEvent) => {
      if (!current() || this.dataPortId !== portId) return;
      const data = event.data;
      if (typeof data !== 'string' || utf8ByteLength(data) > VOICE_DATA_PORT_MAX_FRAME_BYTES) {
        failPort();
        return;
      }
      if (inboundInFlight >= VOICE_CLIENT_MAX_INFLIGHT_FRAMES) {
        // Bounded relay: close fail-closed rather than dropping silently or queuing unboundedly.
        failPort();
        return;
      }
      const seq = inboundSeq++;
      inboundInFlight++;
      void Promise.resolve(dataPort.sendFrame(portId, seq, data)).then((ok) => {
        inboundInFlight = Math.max(0, inboundInFlight - 1);
        if (!ok && current()) failPort();
      }, () => {
        inboundInFlight = Math.max(0, inboundInFlight - 1);
        failPort();
      });
    };

    dc.onclose = () => {
      if (!current() || this.dataPortId !== portId) return;
      failPort();
    };

    dc.onerror = () => {
      if (!current() || this.dataPortId !== portId) return;
      failPort();
    };

    this.offDataPortSend = dataPort.onSend((payload) => {
      if (!current() || this.dataPortId !== portId || payload.portId !== portId) return;
      if (dc.readyState !== 'open') { failPort(); return; }
      const bytes = utf8ByteLength(payload.frame);
      if (bytes > VOICE_DATA_PORT_MAX_FRAME_BYTES || dc.bufferedAmount + bytes > VOICE_CLIENT_MAX_DC_BUFFERED_BYTES) {
        failPort();
        return;
      }
      try {
        dc.send(payload.frame);
      } catch {
        // telemetry-exempt: fail-closed teardown on data channel send error.
        failPort();
        return;
      }
      void Promise.resolve(dataPort.ack(portId, payload.seq)).catch((): void => undefined);
    });

    this.offDataPortClose = dataPort.onClose((payload) => {
      if (!current() || this.dataPortId !== portId || payload.portId !== portId) return;
      this.end({ tellMain: false, error: 'Voice lost its connection.' });
    });
  }

  /** The person's Stop, or the app ending the call with a reason to show. */
  stop(error: string | null = null): void {
    this.end({ tellMain: true, error });
  }

  /**
   * Mute or unmute while a call is on. Only the microphone tracks' `enabled`
   * changes: they stay live, the session goes on, and unmuting sends audio
   * again. Nothing else is told. Muted while connecting, the track starts
   * silent. Nothing to do when no call is on.
   */
  setMuted(muted: boolean): void {
    if (this.state.phase === 'idle' || this.state.muted === muted) return;
    for (const track of this.stream?.getAudioTracks() ?? []) track.enabled = !muted;
    this.set({ muted });
  }

  /** The view is going away: end the call. The object can start again later. */
  dispose(): void {
    this.end({ tellMain: true, error: null });
  }

  private end({ tellMain, error, closePortFirst = false }: { tellMain: boolean; error: string | null; closePortFirst?: boolean }): void {
    const wasActive = this.state.phase !== 'idle' || this.stream !== null || this.peer !== null || this.dataPortId !== null;
    const portId = this.dataPortId;
    this.generation++;
    this.offEnded?.();
    this.offEnded = null;
    this.offEnding?.();
    this.offEnding = null;
    this.drainWatch?.stop();
    this.drainWatch = null;
    this.endingSessionId = null;
    this.lastVoiceSignature = '';
    this.offMode?.();
    this.offMode = null;
    this.offDataPortSend?.();
    this.offDataPortSend = null;
    this.offDataPortClose?.();
    this.offDataPortClose = null;
    this.dataPortId = null;
    if (this.dataChannel) {
      this.dataChannel.onopen = null;
      this.dataChannel.onmessage = null;
      this.dataChannel.onclose = null;
      this.dataChannel.onerror = null;
      try { this.dataChannel.close(); } catch { /* telemetry-exempt: already closed. */ }
    }
    this.dataChannel = null;
    const closePort = () => {
      if (!portId || !this.deps.dataPort) return;
      try {
        void Promise.resolve(this.deps.dataPort.close(portId)).catch((): void => undefined);
      } catch {
        // telemetry-exempt: bridge to main may already be gone with the window.
      }
    };
    const finalWords = tellMain && wasActive && this.sessionId !== null ? this.offWords : null;
    if (!finalWords) this.offWords?.();
    this.offWords = null;
    if (this.stream) {
      for (const track of this.stream.getTracks()) track.removeEventListener('ended', this.refreshMic);
      stopTracks(this.stream);
    }
    this.stream = null;
    if (this.peer) {
      this.peer.ontrack = null;
      this.peer.onconnectionstatechange = null;
      try { this.peer.close(); } catch { /* telemetry-exempt: already closed. */ }
    }
    this.peer = null;
    this.deps.playRemote(null);
    if (tellMain && wasActive) {
      const sessionId = this.sessionId;
      // Window-detected connection loss (peer failed, data channel closed or errored) closes the
      // data port FIRST so an Azure call logs 'connection_lost' rather than 'stopped' (#5274).
      // Person hang-up keeps stop-first so main records 'stopped' and flushes final words before closing the port.
      const off = finalWords;
      this.finalWordsSessionId = sessionId;
      this.offFinalWords = off;
      if (closePortFirst) closePort();
      void this.tellMainToStop(sessionId ?? undefined).finally(() => {
        if (!closePortFirst) closePort();
        off?.();
        if (this.offFinalWords === off) this.offFinalWords = null;
      });
    } else {
      closePort();
    }
    this.sessionId = null;
    this.set({ phase: 'idle', micLive: false, muted: false, error, mode: 'active', remote: null });
  }

  /** Never throws, even if the bridge to main is already gone. */
  private tellMainToStop(sessionId?: string): Promise<void> {
    try {
      return Promise.resolve(this.deps.stopSession(sessionId)).catch((): void => undefined);
    } catch {
      // telemetry-exempt: the bridge to main is gone with the window; main ends the session on window close.
      return Promise.resolve();
    }
  }

  private beginDrain(sessionId: string): void {
    this.endingSessionId = sessionId;
    if (!this.state.remote || this.drainWatch) return;
    this.drainWatch = watchPlaybackDrain(
      this.state.remote,
      () => { this.tellMainPlaybackDrained(sessionId); },
      this.deps.drainDeps,
    );
  }

  private tellMainPlaybackDrained(sessionId: string): void {
    if (this.sessionId !== sessionId) return;
    try {
      void Promise.resolve(this.deps.playbackDrained?.(sessionId)).catch((): void => undefined);
    } catch {
      // telemetry-exempt: main's safety cap still ends the call.
    }
  }

  private noteVoiceTranscript(turns: VoiceTranscriptTurn[]): void {
    let sig = '';
    for (let i = turns.length - 1; i >= 0; i--) {
      if (turns[i].speaker === 'voice') { sig = `${turns[i].seq}:${turns[i].text.length}`; break; }
    }
    if (sig !== this.lastVoiceSignature) {
      this.lastVoiceSignature = sig;
      if (sig) this.drainWatch?.noteOutputActivity();
    }
  }

  private refreshMic = (): void => {
    const live = !!this.stream?.getTracks().some((t) => t.readyState === 'live');
    if (live !== this.state.micLive) this.set({ micLive: live });
  };

  private set(patch: Partial<VoiceCallState>): void {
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

/** getUserMedia refused or couldn't open the microphone: a gate may be why. */
function isMicRefusal(err: unknown): boolean {
  const name = errorName(err);
  return name === 'NotAllowedError' || name === 'SecurityError' || name === 'NotReadableError';
}

function startError(err: unknown): string {
  if (errorName(err) === 'NotFoundError') return 'No microphone was found.';
  return "Voice couldn't start.";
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
