/**
 * The seam between Clubhouse voice and whatever speaks with the person.
 *
 * A VoiceBackend takes the renderer's media offer and makes a session that
 * hears the person, speaks, and hands a request to Clubhouse when it needs
 * the Dispatcher (a delegation). The bridge and the session service use only
 * this interface, so a backend from another family (or one running offline)
 * can stand in for GPT-Live without either changing. The Dispatcher on the
 * other side can be any CLI; the backend never learns which.
 *
 * Every event is in neutral terms. A backend maps its own protocol into them
 * and drops anything else; nothing here carries audio, a key or a backend's
 * error text.
 */
import type { VoiceBackendEnd, VoiceBackendInfo, VoiceMediaOffer } from '../../../shared/voice';

/** What a backend session tells Clubhouse. */
export type VoiceEvent =
  /**
   * Words as they are recognized: the person's, or what the voice says.
   * `utterance` names the person's utterance the words belong to, the same id
   * its `speech_started` carries, so the transcript can place late words by
   * when the person started speaking.
   */
  | { type: 'transcript'; speaker: 'person' | 'voice'; delta: string; utterance?: string }
  /**
   * The person started speaking: once per utterance, before its words. The
   * voice should yield (barge-in). It says nothing about the Dispatcher's work,
   * which goes on.
   */
  | { type: 'speech_started'; utterance?: string }
  /**
   * The voice's audio for a response started: once per response, before or
   * with its first words, and never for a response that only calls a tool.
   * Optional: a backend that can't tell sends none, and the voice's first
   * transcript words stand for it (#5720).
   */
  | { type: 'voice_started' }
  /** The voice hands the person's request to Clubhouse. Answer it with answer(id, …). */
  | { type: 'delegation'; id: string }
  /** The backend paused the session after a quiet spell, or resumed it. Billing follows. */
  | { type: 'mode'; mode: 'active' | 'standby' }
  /** Billed seconds so far, when the backend reports them. */
  | { type: 'usage'; seconds: number }
  /** The backend reported an error. Only a short code; never its text. */
  | { type: 'error'; code?: string };

export interface VoiceBackendClosed {
  reason: VoiceBackendEnd;
  /** Billed seconds, when the backend reports them. */
  seconds?: number;
}

/**
 * How an answer to a delegation is meant: `interim` is a progress line (the
 * delegation stays open), `final` ends it.
 */
/** The most text one answer carries: GPT-Live's adapter cuts anything longer. */
export const VOICE_ANSWER_MAX_CHARS = 2_000;

/** Cut to at most `max` UTF-16 units without splitting a surrogate pair. */
export function cutText(text: string, max: number): string {
  if (text.length <= max) return text;
  const high = text.charCodeAt(max - 1);
  return text.slice(0, high >= 0xd800 && high <= 0xdbff ? max - 1 : max);
}

export type VoiceAnswerKind = 'interim' | 'final';

/**
 * #5640 D2 hand-off (voice-group-v1 §21): this final answer is the one the
 * Dispatcher offered the floor after (voice_offer_floor). Only a group leg's
 * session reads it; every other session ignores it.
 */
export interface VoiceAnswerOptions {
  offer?: true;
}

export interface VoiceBackendSession {
  readonly id: string;
  /** The media answer for the renderer: for WebRTC, its SDP answer. */
  readonly answerSdp: string;
  /** True once the session has ended, however it ended. */
  readonly isClosed: boolean;
  /** Connect the control channel. Resolves once events can flow and answers can be sent. */
  attach(): Promise<void>;
  onEvent(listener: (event: VoiceEvent) => void): () => void;
  onClosed(listener: (closed: VoiceBackendClosed) => void): () => void;
  /** Speak for a delegation. Throws when the session can't take it (not attached, or ended). */
  answer(delegationId: string, text: string, kind: VoiceAnswerKind, options?: VoiceAnswerOptions): void;
  /**
   * Speak with no delegation open. Present only on a backend whose info has
   * supportsAnnounce; only a group leg uses it. Throws when the session can't
   * take it.
   */
  announce?(text: string): void;
  /**
   * Trigger a one-shot opening utterance right after attach (for the initial
   * call greeting or a voice preview), with no delegation open. Present only
   * on a backend whose info has supportsOpeningPrompt. A second call on the
   * same session is a no-op. `instruction` asks the model to speak; a backend
   * that can only play exact text (Azure Voice Live) says `spoken` instead.
   */
  promptStart?(instruction: string, spoken?: string): void;
  /**
   * Stop what the voice is saying now, and drop what it was about to say.
   * Audio only: a delegation stays open and the Dispatcher's work goes on.
   * Present only on a backend whose info has supportsCancelSpeech; only a
   * group leg uses it.
   */
  cancelSpeech?(): void;
  /**
   * Replace the session's instructions while it runs, where the provider
   * allows it (Azure Voice Live's session.update). Absent where it doesn't
   * (GPT-Live's are fixed at create). False when it couldn't be sent.
   */
  updateInstructions?(instructions: string): boolean;
  /**
   * Phase 3 (#5640): another Dispatcher's finished words, already fenced as
   * background (groupRelayInstruction). Present only on a backend whose info
   * has supportsRelay. False when it couldn't be sent.
   */
  relayContext?(text: string): boolean;
  /**
   * #5640 D2 hand-off: the fixed offer-the-floor cue, already fenced
   * (groupCueInstruction), as session instructions. Present only on a backend
   * whose info has supportsCue. False when it couldn't be sent.
   */
  cueContext?(text: string): boolean;
  /** End the session. A second call waits for the same end. */
  close(): Promise<VoiceBackendClosed>;
}

export interface VoiceSessionSettings {
  /** What the voice model is told: Clubhouse's rules plus the backend's delegation wording. */
  instructions: string;
  /** Seconds of quiet before standby. */
  idleTimeoutS: number;
  /**
   * One of the backend's info.voices, already resolved (an unknown choice is
   * its default). Fixed for the session: a new choice applies from the next.
   */
  voice?: string;
}

export interface VoiceBackend {
  /** What the person is told about this backend, and its prices. */
  readonly info: VoiceBackendInfo;
  /**
   * Make a session from the renderer's media offer. The offer is all that
   * comes from the renderer; where the backend connects and with which key
   * are its own.
   */
  create(media: VoiceMediaOffer, settings: VoiceSessionSettings): Promise<VoiceBackendSession>;
}
