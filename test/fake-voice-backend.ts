/**
 * A scripted VoiceBackend for tests: no network, no audio, no key, nothing
 * billed. Each session records what it was asked to say and lets a test emit
 * the events a real backend (GPT-Live, Azure Voice Live, …) would.
 */
import type { VoiceBackendInfo, VoiceMediaOffer } from '../src/shared/voice';
import type {
  VoiceAnswerKind, VoiceAnswerOptions, VoiceBackend, VoiceBackendClosed, VoiceBackendSession, VoiceEvent, VoiceSessionSettings,
} from '../src/main/services/voice/backend';

export type FakeEvent = VoiceEvent & { utterance?: string };

export interface FakeSpoken { type: 'answer' | 'announce'; text: string; kind?: VoiceAnswerKind; delegationId?: string; offer?: true }

export class FakeVoiceSession implements VoiceBackendSession {
  readonly answerSdp: string;
  isClosed = false;
  attached = false;
  readonly spoken: FakeSpoken[] = [];
  cancels = 0;
  private readonly events = new Set<(e: VoiceEvent) => void>();
  private readonly closes = new Set<(c: VoiceBackendClosed) => void>();

  constructor(readonly id: string, readonly settings: VoiceSessionSettings, readonly media: VoiceMediaOffer, private readonly failAttach = false) {
    this.answerSdp = `v=0 fake-answer ${id}`;
  }

  async attach(): Promise<void> {
    if (this.failAttach) throw new Error('attach_failed');
    this.attached = true;
  }

  onEvent(listener: (event: VoiceEvent) => void): () => void {
    this.events.add(listener);
    return () => { this.events.delete(listener); };
  }

  onClosed(listener: (closed: VoiceBackendClosed) => void): () => void {
    this.closes.add(listener);
    return () => { this.closes.delete(listener); };
  }

  answer(delegationId: string, text: string, kind: VoiceAnswerKind, options?: VoiceAnswerOptions): void {
    if (this.isClosed) throw new Error('closed');
    this.spoken.push({ type: 'answer', delegationId, text, kind, ...(options?.offer && { offer: true as const }) });
  }

  announce(text: string): void {
    if (this.isClosed) throw new Error('closed');
    this.spoken.push({ type: 'announce', text });
  }

  cancelSpeech(): void { this.cancels++; }

  /** Phase 3 (#5640): what was relayed to this session, as sent. */
  readonly relayed: string[] = [];

  relayContext(text: string): boolean {
    if (this.isClosed) return false;
    this.relayed.push(text);
    return true;
  }

  /** #5640 D2 hand-off: the offer-the-floor cues this session took, as sent. */
  readonly cued: string[] = [];

  cueContext(text: string): boolean {
    if (this.isClosed) return false;
    this.cued.push(text);
    return true;
  }

  async close(): Promise<VoiceBackendClosed> {
    return this.end({ reason: 'requested' });
  }

  /** Emit what the backend would. */
  emit(event: FakeEvent): void {
    for (const l of [...this.events]) l(event);
  }

  /** End from the backend's side, e.g. a dropped connection. */
  end(closed: VoiceBackendClosed): VoiceBackendClosed {
    if (this.isClosed) return closed;
    this.isClosed = true;
    for (const l of [...this.closes]) l(closed);
    return closed;
  }
}

export function fakeInfo(id: string, label: string, overrides: Partial<VoiceBackendInfo> = {}): VoiceBackendInfo {
  return {
    id,
    label,
    voices: [{ id: `${id}-voice-a`, label: `${label} A` }, { id: `${id}-voice-b`, label: `${label} B` }],
    defaultVoice: `${id}-voice-a`,
    provider: `${label} Inc.`,
    audioRecipient: `${label} Inc.`,
    keySource: { source: 'env', name: 'FAKE_KEY' },
    pricingMode: 'per-minute',
    activePerMin: 0.1,
    standbyPerMin: null,
    pricingSource: 'test',
    standbyAfterS: 0,
    delegationInstruction: 'delegate',
    supportsAnnounce: true,
    supportsCancelSpeech: true,
    ...overrides,
  } as VoiceBackendInfo;
}

export class FakeVoiceBackend implements VoiceBackend {
  readonly sessions: FakeVoiceSession[] = [];
  failCreate = false;
  failAttach = false;
  /** Resolve create only when the test says so. */
  gate: Promise<void> | null = null;

  constructor(readonly info: VoiceBackendInfo) {}

  async create(media: VoiceMediaOffer, settings: VoiceSessionSettings): Promise<VoiceBackendSession> {
    if (this.gate) await this.gate;
    if (this.failCreate) throw new Error('create_failed');
    const session = new FakeVoiceSession(`${this.info.id}-s${this.sessions.length + 1}`, settings, media, this.failAttach);
    this.sessions.push(session);
    return session;
  }

  get last(): FakeVoiceSession { return this.sessions[this.sessions.length - 1]; }
}

export const fakeOffer = (tag: string): VoiceMediaOffer => ({ transport: 'webrtc', offerSdp: `v=0 offer ${tag}` });
