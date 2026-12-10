/**
 * How a group call (#5189) takes over the live 1:1 call with this computer's
 * Dispatcher without hanging up. The voice session service registers itself
 * here, so the group call service never imports it (as voice-busy.ts does for
 * the phone broker).
 */
import type { VoiceTranscriptTurn } from '../../../shared/voice';
import type { VoiceBackendSession } from './backend';

/** A live 1:1 call handed over: its session, its words so far (redacted), and the voice slot it held. */
export interface VoiceSessionHandover {
  session: VoiceBackendSession;
  providerId: string;
  turns: VoiceTranscriptTurn[];
  release: () => void;
}

export interface VoiceHandoverSource {
  /** The live 1:1 call's session id, when one could be handed over now. */
  handoverableId(): string | null;
  /** Its words so far, redacted. */
  turns(sessionId: string): VoiceTranscriptTurn[];
  /** Hand it over; null when it ended or is ending. */
  handOver(sessionId: string): Promise<VoiceSessionHandover | null>;
}

let source: VoiceHandoverSource | null = null;

export function registerVoiceHandover(next: VoiceHandoverSource | null): void {
  source = next;
}

export function handoverableVoiceSessionId(): string | null {
  return source?.handoverableId() ?? null;
}

export function handoverTurns(sessionId: string): VoiceTranscriptTurn[] {
  return source?.turns(sessionId) ?? [];
}

export function handOverVoiceSession(sessionId: string): Promise<VoiceSessionHandover | null> {
  return source ? source.handOver(sessionId) : Promise.resolve(null);
}
