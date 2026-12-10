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
import {
  VOICE_CLIENT_MAX_DC_BUFFERED_BYTES, VOICE_CLIENT_MAX_INFLIGHT_FRAMES, closeVoiceDataChannel, relayVoiceDataChannel,
} from './voice-data-channel';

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
  /** In a group call (#5189): silence the Dispatcher's voice while it doesn't hold the floor. */
  setRemoteMuted?(muted: boolean): void;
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

export const VOICE_MIC_CONSTRAINTS: MediaStreamConstraints = { audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true }, video: false };

export { VOICE_CLIENT_MAX_DC_BUFFERED_BYTES, VOICE_CLIENT_MAX_INFLIGHT_FRAMES };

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
  private offDataPort: (() => void) | null = null;
  private offWords: (() => void) | null = null;
  private drainWatch: PlaybackDrainWatch | null = null;
  private endingSessionId: string | null = null;
  private lastVoiceSignature = '';

  private finalWordsSessionId: string | null = null;
  private offFinalWords: (() => void) | null = null;

  /**
   * Becoming one leg of a group call (#5189). While 'joining', main's notice
   * that this session ended is held, not acted on; once 'joined', main's group
   * call owns the session and this object only holds its media.
   */
  private group: 'none' | 'joining' | 'joined' = 'none';
  private heldEnd: (() => void) | null = null;
  /** Told when a group leg's connection fails here, which only this window sees. */
  private groupLost: (() => void) | null = null;
  /** Whether a group call's floor sends the microphone here. Always true on a call of its own. */
  private routed = true;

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
    this.deps.setRemoteMuted?.(false);
    // A session can end before its id has come back to this window: remember those.
    const endedEarly = new Map<string, VoiceSessionEnded>();
    const endingEarly = new Set<string>();
    const onEnded = (ended: VoiceSessionEnded) => {
      const finish = () => this.end({ tellMain: false, error: ENDED_MESSAGES[ended.reason] ?? null });
      if (this.group === 'none') finish();
      else if (this.group === 'joining') this.heldEnd = finish;
    };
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
      const stream = await this.deps.getUserMedia(VOICE_MIC_CONSTRAINTS);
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
    const relay = relayVoiceDataChannel(peer, portId, label, dataPort, {
      current: () => current() && this.dataPortId === portId,
      fail: () => {
        if (current()) this.end({ tellMain: true, error: 'Voice lost its connection.', closePortFirst: true });
      },
      closedByMain: () => this.end({ tellMain: false, error: 'Voice lost its connection.' }),
    });
    this.dataChannel = relay.channel;
    this.offDataPort = relay.off;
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
    for (const track of this.stream?.getAudioTracks() ?? []) track.enabled = this.routed && !muted;
    this.set({ muted });
  }

  /** This window's session id while the call is live, for handing it to a group call. */
  get liveSessionId(): string | null {
    return this.state.phase === 'live' ? this.sessionId : null;
  }

  /** The person confirmed adding someone: main may take this session into a group call at any moment. */
  joiningGroup(): void {
    if (this.state.phase === 'live' && this.group === 'none') this.group = 'joining';
  }

  /** Main made this session a leg of a group call: it goes on, and the group call owns it. */
  joinedGroup(onLost: () => void): void {
    if (this.group !== 'joining') return;
    this.group = 'joined';
    this.groupLost = onLost;
    this.heldEnd = null;
  }

  /** The add didn't happen: this is a call of its own again, including an end that arrived meanwhile. */
  notJoiningGroup(): void {
    if (this.group !== 'joining') return;
    this.group = 'none';
    const finish = this.heldEnd;
    this.heldEnd = null;
    finish?.();
  }

  /** The group call's routing for this leg: whether it is sent the microphone and whether it is heard. */
  setGroupRoute(sendMic: boolean, play: boolean): void {
    if (this.group !== 'joined') return;
    this.routed = sendMic;
    for (const track of this.stream?.getAudioTracks() ?? []) track.enabled = sendMic && !this.state.muted;
    this.deps.setRemoteMuted?.(!play);
  }

  /** This leg left the group call (removed, or the call ended): let its media go. Main is not told; the group call did that. */
  leaveGroup(): void {
    if (this.group !== 'joined') return;
    this.groupLost = null;
    this.end({ tellMain: false, error: null });
  }

  /** The view is going away: end the call. The object can start again later. */
  dispose(): void {
    this.end({ tellMain: true, error: null });
  }

  private end({ tellMain, error, closePortFirst = false }: { tellMain: boolean; error: string | null; closePortFirst?: boolean }): void {
    const wasActive = this.state.phase !== 'idle' || this.stream !== null || this.peer !== null || this.dataPortId !== null;
    const portId = this.dataPortId;
    // A leg of a group call is ended through the group call, never by stopping a session of its own.
    if (this.group === 'joined') tellMain = false;
    // Ended here with a reason: the connection failed.
    const lost = error !== null ? this.groupLost : null;
    this.groupLost = null;
    this.group = 'none';
    this.heldEnd = null;
    this.routed = true;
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
    this.offDataPort?.();
    this.offDataPort = null;
    this.dataPortId = null;
    if (this.dataChannel) closeVoiceDataChannel(this.dataChannel);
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
    lost?.();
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
    if (this.group !== 'none') return;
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
