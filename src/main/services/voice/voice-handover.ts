/**
 * How a group call (#5189) takes over the live 1:1 call with this computer's
 * Dispatcher without hanging up. The voice session service registers itself
 * here, so the group call service never imports it (as voice-busy.ts does for
 * the phone broker).
 */
import type { VoiceTranscriptTurn } from '../../../shared/voice';
import type { GroupCallEndReason } from '../../../shared/voice-group';
import type { VoiceBackendSession } from './backend';

/** A live 1:1 call handed over: its session, its words so far (redacted), and the voice slot it held. */
export interface VoiceSessionHandover {
  session: VoiceBackendSession;
  providerId: string;
  turns: VoiceTranscriptTurn[];
  /** The Dispatcher's call background the 1:1 call was started with ('' when none): its new instructions keep it. */
  background: string;
  /** The group call it became ended, and why ('cap': its time limit). */
  release: (reason?: GroupCallEndReason) => void;
}

export interface VoiceHandoverSource {
  /** The live 1:1 call's session id, when one could be handed over now. */
  handoverableId(): string | null;
  /** Its words so far, redacted. */
  turns(sessionId: string): VoiceTranscriptTurn[];
  /** The voice provider it runs on, or null when it isn't live. */
  providerId(sessionId: string): string | null;
  /** Hand it over; null when it ended or is ending. */
  handOver(sessionId: string): Promise<VoiceSessionHandover | null>;
  /** Seconds before its own time limit ends it (a phone call's 30 minutes); absent or null: none. */
  remainingS?(sessionId: string): number | null;
}

/**
 * Who can hand a live 1:1 call over: the desktop voice session service, and
 * the phone broker (a phone's call with this computer's Dispatcher). At most
 * one call is live at a time (one voice slot), so at most one has a call.
 */
const sources = new Map<string, VoiceHandoverSource>();

/** Register (or with null, remove) a source under its name. The desktop session service is 'desktop'. */
export function registerVoiceHandover(next: VoiceHandoverSource | null, name = 'desktop'): void {
  if (next) sources.set(name, next);
  else sources.delete(name);
}

function holding(sessionId: string): VoiceHandoverSource | null {
  for (const source of sources.values()) if (source.handoverableId() === sessionId) return source;
  return null;
}

export function handoverableVoiceSessionId(): string | null {
  for (const source of sources.values()) {
    const id = source.handoverableId();
    if (id !== null) return id;
  }
  return null;
}

export function handoverTurns(sessionId: string): VoiceTranscriptTurn[] {
  return holding(sessionId)?.turns(sessionId) ?? [];
}

export function handoverProviderId(sessionId: string): string | null {
  return holding(sessionId)?.providerId(sessionId) ?? null;
}

export function handoverRemainingS(sessionId: string): number | null {
  return holding(sessionId)?.remainingS?.(sessionId) ?? null;
}

export function handOverVoiceSession(sessionId: string): Promise<VoiceSessionHandover | null> {
  const source = holding(sessionId);
  return source ? source.handOver(sessionId) : Promise.resolve(null);
}

const handedOverListeners = new Set<(sessionId: string) => void>();

/**
 * Told when a 1:1 call was handed over to a group call: its window stops
 * treating it as its own 1:1 call (no ended event comes for it) and passes on
 * what the session still needs, such as its data port.
 */
export function onVoiceSessionHandedOver(listener: (sessionId: string) => void): () => void {
  handedOverListeners.add(listener);
  return () => { handedOverListeners.delete(listener); };
}

/** The voice session service: this session was just handed over. */
export function notifyVoiceSessionHandedOver(sessionId: string): void {
  for (const listener of [...handedOverListeners]) {
    try { listener(sessionId); } catch { /* telemetry-exempt: one listener failing must not stop the others; the group call owns the session now. */ }
  }
}
