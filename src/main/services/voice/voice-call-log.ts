/**
 * What was said on a voice call, as text, for the Dispatcher's memory.
 *
 * A recorder follows one session's transcript events: the person's words and
 * the voice's, grouped into turns with the time each began. Only text is
 * kept; the events carry no audio and nothing here asks for any. When the
 * call ends, the finished call is handed, on a later tick, to whoever
 * registered with onVoiceCallLog; redactCallLog (the voice redaction, with
 * the voice key) is what storage runs before anything is kept. Storing it and
 * asking for its summary are the Dispatcher's side
 * (dispatcher/dispatcher-voice-call-log.ts), so voice itself imports nothing
 * beyond its reviewed boundary. Nothing is handed on while the voice flag is
 * off, and the call's end never waits for a listener.
 */
import { appLog } from '../log-service';
import { isVoiceEnabled, resolveVoiceKey, type VoiceApiKey } from './voice-credentials';
import { redactLiveText } from './live-redaction';
import type { VoiceEvent } from './backend';

const NS = 'voice:bridge';

/** The most transcript text one call keeps; beyond it the rest is noted as cut. */
export const MAX_CALL_TRANSCRIPT_CHARS = 2_000_000;

export interface VoiceCallTurn {
  speaker: 'person' | 'voice';
  /** ISO 8601, when the turn began. */
  at: string;
  text: string;
}

/** A finished call: text only, redacted. */
export interface VoiceCallLog {
  callId: string;
  startedAt: string;
  endedAt: string;
  endReason: string;
  turns: VoiceCallTurn[];
}

export interface VoiceCallLogDeps {
  enabled(): boolean;
  now(): Date;
}

const defaultDeps: VoiceCallLogDeps = { enabled: isVoiceEnabled, now: () => new Date() };
let deps: VoiceCallLogDeps = defaultDeps;

/** For tests: replace the flag or the clock; null restores them. */
export function _setVoiceCallLogDepsForTesting(next: Partial<VoiceCallLogDeps> | null): void {
  deps = next ? { ...defaultDeps, ...next } : defaultDeps;
}

/** The voice key, so its exact value is redacted as well as its shapes. Null when there is none. */
function currentVoiceKey(): VoiceApiKey | null {
  try {
    return resolveVoiceKey();
  } catch {
    // telemetry-exempt: without the key, the shapes are still redacted
    return null;
  }
}

/** Redact one piece of transcript text with the voice's own scrubber and the voice key. */
export function redactTranscriptText(text: string, key: VoiceApiKey | null = currentVoiceKey()): string {
  return redactLiveText(text, key);
}

/**
 * The call with every turn redacted and nothing but text fields. A secret
 * split across turns keeps its shape only when the turns are read together,
 * so the joined text is checked too, and turns a secret spans are merged
 * into the first of them, redacted as one.
 */
export function redactCallLog(log: VoiceCallLog): VoiceCallLog {
  const key = currentVoiceKey();
  const red = (text: string) => redactTranscriptText(text, key);
  let turns: VoiceCallTurn[] = log.turns.map((t) => ({ speaker: t.speaker === 'voice' ? 'voice' : 'person', at: String(t.at), text: red(String(t.text)) }));
  const joined = turns.map((t) => t.text).join('');
  if (red(joined) !== joined) {
    const merged: VoiceCallTurn[] = [];
    let prev: VoiceCallTurn | null = null;
    for (const turn of turns) {
      if (prev) {
        const both = prev.text + turn.text;
        const redacted = red(both);
        // Only a secret that reaches back into the first turn spans the boundary. A pattern that
        // merely runs on from the first turn's end (a header value, already redacted there) leaves
        // the first turn as it was and is not a split secret.
        if (!redacted.startsWith(prev.text)) {
          prev.text = redacted;
          continue;
        }
      }
      prev = { ...turn };
      merged.push(prev);
    }
    turns = merged;
  }
  return {
    callId: String(log.callId),
    startedAt: String(log.startedAt),
    endedAt: String(log.endedAt),
    endReason: String(log.endReason),
    turns,
  };
}

const sinks = new Set<(log: VoiceCallLog) => void>();

/** Told once per call that ended with something said, while voice is on. */
export function onVoiceCallLog(sink: (log: VoiceCallLog) => void): () => void {
  sinks.add(sink);
  return () => { sinks.delete(sink); };
}

/**
 * Follows one call's transcript. Feed it the session's events; end() returns
 * the call as text, or null when it was already ended.
 */
export class CallTranscriptRecorder {
  private readonly turns: VoiceCallTurn[] = [];
  /** The turn words are being added to. */
  private last: VoiceCallTurn | null = null;
  private readonly startedAt: string;
  private chars = 0;
  private cut = false;
  private done = false;
  /** A new utterance began: the person's next words open a new turn. */
  private breakNext = false;

  constructor(private readonly callId: string, now: Date = deps.now()) {
    this.startedAt = now.toISOString();
  }

  onEvent(event: VoiceEvent): void {
    if (this.done) return;
    if (event.type === 'speech_started') {
      this.breakNext = true;
      return;
    }
    if (event.type !== 'transcript' || typeof event.delta !== 'string' || !event.delta) return;
    this.add(event.speaker === 'voice' ? 'voice' : 'person', event.delta);
  }

  private add(speaker: VoiceCallTurn['speaker'], delta: string): void {
    if (this.cut) return;
    if (this.chars + delta.length > MAX_CALL_TRANSCRIPT_CHARS) {
      this.cut = true;
      this.turns.push({ speaker, at: deps.now().toISOString(), text: '[the rest of the call was too long to keep]' });
      return;
    }
    this.chars += delta.length;
    const last = this.last;
    const breakHere = this.breakNext && speaker === 'person';
    if (last && last.speaker === speaker && !breakHere) last.text += delta;
    else {
      this.last = { speaker, at: deps.now().toISOString(), text: delta };
      this.turns.push(this.last);
    }
    if (speaker === 'person') this.breakNext = false;
  }

  end(reason: string): VoiceCallLog | null {
    if (this.done) return null;
    this.done = true;
    return {
      callId: this.callId,
      startedAt: this.startedAt,
      endedAt: deps.now().toISOString(),
      endReason: reason,
      turns: this.turns.map((t) => ({ ...t })),
    };
  }
}

/**
 * The voice service's whole hook: follow a session, and at its end hand the
 * call to the listeners on a later tick, so the end path does no work for
 * it. Storage redacts the call once (redactCallLog) before it is written or
 * shown to the summary helper. Neither callback throws. `startedAt` is the
 * start the log will carry, so the call's memory page can be named before it
 * ends.
 */
export function followCall(callId: string): { startedAt: string; onEvent: (event: VoiceEvent) => void; onEnded: (reason: string) => void } {
  const now = deps.now();
  const recorder = deps.enabled() ? new CallTranscriptRecorder(callId, now) : null;
  return {
    startedAt: now.toISOString(),
    onEvent: (event) => { recorder?.onEvent(event); },
    onEnded: (reason) => {
      const log = recorder?.end(reason);
      // Checked again at the end: the flag may have gone off during the call.
      if (!log || !deps.enabled() || !log.turns.some((t) => t.text.trim())) return;
      setImmediate(() => {
        for (const sink of sinks) {
          try { sink(log); } catch (err) {
            // telemetry-exempt: a listener's failure is logged by kind; the others still get the call.
            appLog(NS, 'warn', 'Voice call log listener failed', { meta: { kind: err instanceof Error ? err.name : typeof err } });
          }
        }
      });
    },
  };
}
