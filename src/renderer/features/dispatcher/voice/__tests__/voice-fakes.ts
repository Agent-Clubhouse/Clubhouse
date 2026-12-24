/** Test doubles for a voice call: microphone tracks, a stream, a peer connection and main. Tests only. */
import { vi } from 'vitest';
import { VOICE_BACKEND, buildVoiceDisclosureBullets, voiceNoticeInput, type VoiceDisclosurePrompt } from '../../../../../shared/voice';
import type { VoiceMediaOffer, VoiceMicStatus, VoiceModeChanged, VoicePrepareResult, VoiceSessionEnded, VoiceSessionEnding, VoiceStartResult, VoiceTranscriptChanged } from '../../../../../shared/voice';
import type { VoiceCallDeps } from '../voice-call';

export const FAKE_OFFER = 'v=0\r\no=- 1 2 IN IP4 127.0.0.1\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n';
export const FAKE_ANSWER = 'v=0\r\no=- 3 4 IN IP4 127.0.0.1\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n';

/** Main's disclosure prompt for GPT-Live. */
export function fakeDisclosurePrompt(accepted: boolean): VoiceDisclosurePrompt {
  return {
    accepted, provider: 'gpt-live', providerLabel: 'GPT-Live', audioRecipient: 'OpenAI', version: 3, noticeHash: '0'.repeat(64),
    intendedHost: 'api.openai.com', session: 'vdc_test_session', bullets: buildVoiceDisclosureBullets(voiceNoticeInput(VOICE_BACKEND, 'api.openai.com')),
  };
}

export class FakeTrack extends EventTarget {
  readonly kind = 'audio';
  readyState: 'live' | 'ended' = 'live';
  /** False while the call is muted. */
  enabled = true;
  stop = vi.fn(() => { this.readyState = 'ended'; });
  /** The device went away (unplugged): the browser ends the track. */
  lose(): void { this.readyState = 'ended'; this.dispatchEvent(new Event('ended')); }
}

export class FakeStream {
  constructor(readonly tracks: FakeTrack[] = [new FakeTrack()]) {}
  getTracks() { return this.tracks; }
  getAudioTracks() { return this.tracks; }
}

export class FakeDataChannel {
  readyState: 'connecting' | 'open' | 'closed' = 'connecting';
  bufferedAmount = 0;
  onopen: (() => void) | null = null;
  onmessage: ((e: { data: unknown }) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  sent: string[] = [];
  send = vi.fn((frame: string) => { this.sent.push(frame); });
  close = vi.fn(() => { this.readyState = 'closed'; });
  constructor(readonly label: string) {}
  fireOpen(): void { this.readyState = 'open'; this.onopen?.(); }
  fireMessage(data: unknown): void { this.onmessage?.({ data }); }
  fireClose(): void { this.readyState = 'closed'; this.onclose?.(); }
}

export class FakePeer {
  connectionState = 'new';
  localDescription: { type: string; sdp: string } | null = null;
  ontrack: ((e: { streams: unknown[] }) => void) | null = null;
  onconnectionstatechange: (() => void) | null = null;
  dataChannels: FakeDataChannel[] = [];
  callOrder: string[] = [];
  addTrack = vi.fn();
  createDataChannel = vi.fn((label: string) => {
    this.callOrder.push(`createDataChannel:${label}`);
    const dc = new FakeDataChannel(label);
    this.dataChannels.push(dc);
    return dc as unknown as RTCDataChannel;
  });
  createOffer = vi.fn(async () => {
    this.callOrder.push('createOffer');
    return { type: 'offer', sdp: FAKE_OFFER };
  });
  setLocalDescription = vi.fn(async (d: { type: string; sdp: string }) => { this.localDescription = d; });
  setRemoteDescription = vi.fn(async () => undefined);
  close = vi.fn(() => { this.connectionState = 'closed'; });
  fail(): void { this.connectionState = 'failed'; this.onconnectionstatechange?.(); }
}

export interface FakeMain {
  deps: VoiceCallDeps;
  streams: FakeStream[];
  peers: FakePeer[];
  prepare: ReturnType<typeof vi.fn>;
  micStatus: ReturnType<typeof vi.fn>;
  getUserMedia: ReturnType<typeof vi.fn>;
  startSession: ReturnType<typeof vi.fn>;
  stopSession: ReturnType<typeof vi.fn>;
  playbackDrained: ReturnType<typeof vi.fn>;
  playRemote: ReturnType<typeof vi.fn>;
  endedListeners: Set<(e: VoiceSessionEnded) => void>;
  end(e: VoiceSessionEnded): void;
  endingListeners: Set<(e: VoiceSessionEnding) => void>;
  ending(e: VoiceSessionEnding): void;
  modeListeners: Set<(e: VoiceModeChanged) => void>;
  /** Main's notice that a session moved between active and standby. */
  mode(e: VoiceModeChanged): void;
  wordsListeners: Set<(e: VoiceTranscriptChanged) => void>;
  /** Main's latest words of a session. */
  words(e: VoiceTranscriptChanged): void;
  /** Every track any stream ever had. */
  tracks(): FakeTrack[];
}

export function fakeMain(result: VoiceStartResult = { ok: true, sessionId: 'live_1', answerSdp: FAKE_ANSWER }): FakeMain {
  const streams: FakeStream[] = [];
  const peers: FakePeer[] = [];
  const endedListeners = new Set<(e: VoiceSessionEnded) => void>();
  const endingListeners = new Set<(e: VoiceSessionEnding) => void>();
  const modeListeners = new Set<(e: VoiceModeChanged) => void>();
  const wordsListeners = new Set<(e: VoiceTranscriptChanged) => void>();
  const getUserMedia = vi.fn(async () => { const s = new FakeStream(); streams.push(s); return s; });
  const startSession = vi.fn(async (_media: VoiceMediaOffer) => result);
  const stopSession = vi.fn(async () => undefined);
  const playbackDrained = vi.fn(async () => undefined);
  const playRemote = vi.fn();
  const prepare = vi.fn(async (): Promise<VoicePrepareResult> => ({ ok: true }));
  const micStatus = vi.fn(async (): Promise<VoiceMicStatus> => ({ clubhouse: 'granted', system: 'granted', platform: 'darwin' }));
  const deps: VoiceCallDeps = {
    prepare,
    micStatus,
    getUserMedia: getUserMedia as unknown as VoiceCallDeps['getUserMedia'],
    createPeer: () => { const p = new FakePeer(); peers.push(p); return p as unknown as RTCPeerConnection; },
    playRemote,
    startSession,
    stopSession,
    playbackDrained,
    onSessionEnded: (l) => { endedListeners.add(l); return () => { endedListeners.delete(l); }; },
    onSessionEnding: (l) => { endingListeners.add(l); return () => { endingListeners.delete(l); }; },
    onModeChanged: (l) => { modeListeners.add(l); return () => { modeListeners.delete(l); }; },
    onTranscriptChanged: (l) => { wordsListeners.add(l); return () => { wordsListeners.delete(l); }; },
  };
  return {
    deps, streams, peers, prepare, micStatus, getUserMedia, startSession, stopSession, playbackDrained, playRemote, endedListeners, endingListeners, modeListeners,
    end: (e) => { for (const l of [...endedListeners]) l(e); },
    ending: (e) => { for (const l of [...endingListeners]) l(e); },
    mode: (e) => { for (const l of [...modeListeners]) l(e); },
    wordsListeners,
    words: (e) => { for (const l of [...wordsListeners]) l(e); },
    tracks: () => streams.flatMap((s) => s.tracks),
  };
}
