/**
 * A voice backend that is not GPT-Live, for tests. It speaks only the neutral
 * VoiceBackend interface (backend.ts): no LiveServerEvent, no commentary, no
 * OpenAI anything. The bridge and session-service suites run on it, which
 * shows they depend on the interface alone. Tests only.
 */
import type { VoiceBackendEnd, VoiceBackendInfo, VoiceMediaOffer } from '../../../../shared/voice';
import type {
  VoiceAnswerKind, VoiceAnswerOptions, VoiceBackend, VoiceBackendClosed, VoiceBackendSession, VoiceEvent, VoiceSessionSettings,
} from '../backend';

export const FAKE_VOICE_INFO: VoiceBackendInfo = Object.freeze({
  id: 'test-voice',
  label: 'Test Voice',
  voices: Object.freeze([{ id: 'plain' }, { id: 'bright', detail: 'Test · bright' }]),
  defaultVoice: 'plain',
  provider: 'Test Voice Co',
  audioRecipient: 'Test Voice Co',
  keySource: Object.freeze({ source: 'env' as const, name: 'TEST_VOICE_KEY' }),
  activePerMin: 0.01,
  standbyPerMin: 0.001,
  pricingSource: 'test fixture',
  standbyAfterS: 30,
  delegationInstruction: 'When they ask about their work, hand the request to Clubhouse and read back what it answers.',
  supportsAnnounce: false,
  supportsCancelSpeech: false,
  supportsVoiceApprovals: true,
});

/** The same test backend, able to speak with no delegation open. */
export const FAKE_ANNOUNCING_VOICE_INFO: VoiceBackendInfo = Object.freeze({ ...FAKE_VOICE_INFO, supportsAnnounce: true });

/** The same test backend, able to trigger a one-shot opening prompt after attach. */
export const FAKE_OPENING_PROMPT_VOICE_INFO: VoiceBackendInfo = Object.freeze({ ...FAKE_VOICE_INFO, supportsOpeningPrompt: true });

/** The same test backend, able to stop mid-sentence. */
export const FAKE_CANCELLING_VOICE_INFO: VoiceBackendInfo = Object.freeze({ ...FAKE_VOICE_INFO, supportsCancelSpeech: true });

export class FakeVoiceSession implements VoiceBackendSession {
  readonly answers: Array<{ delegationId: string; text: string; kind: VoiceAnswerKind; offer?: true }> = [];
  /** What was said with no delegation open (announce), in order. */
  readonly announced: string[] = [];
  /** One-shot opening prompts sent right after attach (promptStart), in order. */
  readonly startPrompts: string[] = [];
  private startPrompted = false;
  isClosed = false;
  closeCalls = 0;
  /** Times cancelSpeech was called. */
  cancelled = 0;
  private readonly events = new Set<(event: VoiceEvent) => void>();
  private readonly closes = new Set<(closed: VoiceBackendClosed) => void>();

  constructor(
    readonly id = 'test_1',
    readonly answerSdp = 'v=0\r\ntest-answer',
    public attachImpl: () => Promise<void> = async () => undefined,
  ) {}

  attach(): Promise<void> { return this.attachImpl(); }

  onEvent(listener: (event: VoiceEvent) => void): () => void {
    this.events.add(listener);
    return () => { this.events.delete(listener); };
  }

  onClosed(listener: (closed: VoiceBackendClosed) => void): () => void {
    this.closes.add(listener);
    return () => { this.closes.delete(listener); };
  }

  answer(delegationId: string, text: string, kind: VoiceAnswerKind, options?: VoiceAnswerOptions): void {
    if (this.isClosed) throw new Error('This test voice session has ended.');
    // #5640 D2 hand-off: an answer that carries an offer of the floor says so; others are as before.
    this.answers.push({ delegationId, text, kind, ...(options?.offer && { offer: true as const }) });
  }

  /** Present on every test session; the bridge uses it only when told the backend supports it. */
  announce(text: string): void {
    if (this.isClosed) throw new Error('This test voice session has ended.');
    this.announced.push(text);
  }

  /** Present on every test session; used only when the backend info enables supportsOpeningPrompt. */
  promptStart(instruction: string): void {
    if (this.startPrompted || this.isClosed) return;
    this.startPrompted = true;
    this.startPrompts.push(instruction);
  }

  /** Present on every test session; the bridge uses it only when told the backend supports it. */
  cancelSpeech(): void {
    if (this.isClosed) throw new Error('This test voice session has ended.');
    this.cancelled++;
  }

  /** Phase 3 (#5640): what was relayed to this session as background, as sent. */
  readonly relayed: string[] = [];

  /** Present on every test session: the other Dispatcher's fenced words (group relay). */
  relayContext(text: string): boolean {
    if (this.isClosed) return false;
    this.relayed.push(text);
    return true;
  }

  /** #5640 D2 hand-off: the offer-the-floor cues this session took, as sent. */
  readonly cued: string[] = [];

  /** Present on every test session: the fixed, fenced offer-the-floor cue. */
  cueContext(text: string): boolean {
    if (this.isClosed) return false;
    this.cued.push(text);
    return true;
  }

  async close(): Promise<VoiceBackendClosed> {
    this.closeCalls++;
    this.end('requested');
    return { reason: 'requested' };
  }

  // What the backend would report, in neutral terms.
  emit(event: VoiceEvent): void { for (const l of [...this.events]) l(event); }
  hear(delta: string): void { this.emit({ type: 'transcript', speaker: 'person', delta }); }
  /** The person starts talking (over the voice, perhaps). */
  speechStarted(): void { this.emit({ type: 'speech_started' }); }
  say(delta: string): void { this.emit({ type: 'transcript', speaker: 'voice', delta }); }
  delegate(id: string): void { this.emit({ type: 'delegation', id }); }
  mode(mode: 'active' | 'standby'): void { this.emit({ type: 'mode', mode }); }

  /** The backend ends the session. Only the first end counts. */
  end(reason: VoiceBackendEnd = 'requested'): void {
    if (this.isClosed) return;
    this.isClosed = true;
    for (const l of [...this.closes]) l({ reason });
  }

  /** What was spoken for one delegation, in order. */
  linesFor(delegationId: string): string[] {
    return this.answers.filter((a) => a.delegationId === delegationId).map((a) => a.text);
  }
}

/** A backend whose create() is `create`, by default a new FakeVoiceSession each time. */
export function fakeVoiceBackend(
  create: (media: VoiceMediaOffer, settings: VoiceSessionSettings) => Promise<VoiceBackendSession> = async () => new FakeVoiceSession(),
  info: VoiceBackendInfo = FAKE_VOICE_INFO,
): VoiceBackend {
  return { info, create };
}
