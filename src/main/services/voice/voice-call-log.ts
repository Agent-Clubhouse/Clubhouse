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
 *
 * While the call is live, its latest turns can be watched, redacted, for the
 * call screen (watchLiveTranscript). The words never reach the Dispatcher
 * chat as messages, so this is the screen's only source for them.
 */
import { appLog } from '../log-service';
import { isVoiceEnabled, resolveVoiceKey, type VoiceApiKey } from './voice-credentials';
import { redactLiveText } from './live-redaction';
import type { VoiceEvent } from './backend';
import { VOICE_TRANSCRIPT_MAX_TURNS, VOICE_TRANSCRIPT_MAX_TURN_CHARS, type VoiceTranscriptTurn } from '../../../shared/voice';

const NS = 'voice:bridge';

/** Speech starts kept while their words are awaited, and how long one waits before it is taken for sound with no words. */
const SPEECH_STARTS_MAX = 16;
const SPEECH_START_FRESH_MS = 10_000;

/** The most transcript text one call keeps; beyond it the rest is noted as cut. */
export const MAX_CALL_TRANSCRIPT_CHARS = 2_000_000;

export interface VoiceCallTurn {
  speaker: 'person' | 'voice';
  /** ISO 8601, when the turn began. */
  at: string;
  text: string;
}

/**
 * A finished call: text only, NOT redacted. onVoiceCallLog sinks (and the
 * journal) get it as recorded; any sink must run redactCallLog itself before
 * storing it or showing it to anyone.
 */
export interface VoiceCallLog {
  callId: string;
  startedAt: string;
  endedAt: string;
  endReason: string;
  turns: VoiceCallTurn[];
  /** Delivery metadata, never attributed to either speaker. Items remain in chat/Needs you. */
  unspokenUpdates?: number;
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
    ...(log.unspokenUpdates && Number.isSafeInteger(log.unspokenUpdates) && log.unspokenUpdates > 0 ? { unspokenUpdates: log.unspokenUpdates } : {}),
  };
}

const sinks = new Set<(log: VoiceCallLog) => void>();

/**
 * Where a live call's transcript so far is kept, so a crash or a quit that
 * skips the end can still be cleaned up at the next start. The Dispatcher
 * side redacts and bounds it before writing.
 */
export interface VoiceCallJournal {
  save(log: VoiceCallLog): void;
  /** The call ended and was handed on (or had nothing said): its journal can go. */
  done(callId: string): void;
}

/** How often, at most, a live call's transcript is journaled. */
export const JOURNAL_EVERY_MS = 3_000;

let journal: VoiceCallJournal | null = null;

/** Set the journal (one at a time). Returns a function that removes it. */
export function setVoiceCallJournal(next: VoiceCallJournal): () => void {
  journal = next;
  return () => { if (journal === next) journal = null; };
}

function journalSafely(run: (j: VoiceCallJournal) => void): void {
  if (!journal) return;
  try { run(journal); } catch (err) {
    // telemetry-exempt: the journal only helps after a crash; the call goes on without it.
    appLog(NS, 'warn', 'Voice call journal failed', { meta: { kind: err instanceof Error ? err.name : typeof err } });
  }
}

/**
 * Told once per call that ended with something said, while voice is on. The
 * log is unredacted: the sink must call redactCallLog before keeping or showing it.
 */
export function onVoiceCallLog(sink: (log: VoiceCallLog) => void): () => void {
  sinks.add(sink);
  return () => { sinks.delete(sink); };
}

/** How soon, at most this often, words heard on a live call reach whoever is showing them. */
export const LIVE_TRANSCRIPT_EVERY_MS = 250;
/** Turns redacted beyond the ones sent, so a secret split across the first of them is still caught. */
const LIVE_REDACTION_MARGIN = 4;

export type LiveTranscriptWatcher = (turns: VoiceTranscriptTurn[]) => void;

/** Recorders of calls that are live now, by call id. */
const live = new Map<string, CallTranscriptRecorder>();

/**
 * Watch a live call's latest turns, redacted: soon after each change, and once
 * more as it ends. Does nothing for a call that isn't live. Returns a function
 * that stops watching.
 */
export function watchLiveTranscript(callId: string, watcher: LiveTranscriptWatcher): () => void {
  return live.get(callId)?.watch(watcher) ?? (() => undefined);
}

/**
 * Follows one call's transcript. Feed it the session's events; end() returns
 * the call as text, or null when it was already ended.
 */
export class CallTranscriptRecorder {
  private readonly turns: VoiceCallTurn[] = [];
  /** The latest turn each speaker's words went into, and the order turns were opened in. */
  private lastPerson: VoiceCallTurn | null = null;
  private lastVoice: VoiceCallTurn | null = null;
  private readonly opened = new WeakMap<VoiceCallTurn, number>();
  private openedCount = 0;
  /** When the person started speaking, per utterance, until its words arrive (they come after the sound, and may follow the voice's reply). */
  private speechStarts: number[] = [];
  private readonly startedAt: string;
  private chars = 0;
  private cut = false;
  private done = false;
  /** A new utterance began: the person's next words open a new turn. */
  private breakNext = false;

  /** When the journal last got the transcript, in ms. */
  private journaledAt = 0;
  private readonly watchers = new Set<LiveTranscriptWatcher>();
  private watchTimer: ReturnType<typeof setTimeout> | null = null;
  private unspokenUpdates = 0;

  setUnspokenUpdates(count: number): void {
    if (this.done) return;
    this.unspokenUpdates = Number.isSafeInteger(count) && count > 0 ? count : 0;
    this.journalIfDue();
  }

  constructor(private readonly callId: string, now: Date = deps.now()) {
    this.startedAt = now.toISOString();
  }

  onEvent(event: VoiceEvent): void {
    if (this.done) return;
    if (event.type === 'speech_started') {
      this.breakNext = true;
      this.speechStarts.push(deps.now().getTime());
      if (this.speechStarts.length > SPEECH_STARTS_MAX) this.speechStarts.shift();
      return;
    }
    if (event.type !== 'transcript' || typeof event.delta !== 'string' || !event.delta) return;
    this.add(event.speaker === 'voice' ? 'voice' : 'person', event.delta);
    this.journalIfDue();
    this.tellSoon();
  }

  watch(watcher: LiveTranscriptWatcher): () => void {
    if (this.done) return () => undefined;
    this.watchers.add(watcher);
    // Words heard before the watch began reach it too.
    if (this.turns.length) this.tellSoon();
    return () => { this.watchers.delete(watcher); };
  }

  private tellSoon(): void {
    if (this.watchTimer || !this.watchers.size) return;
    this.watchTimer = setTimeout(() => {
      this.watchTimer = null;
      this.tell();
    }, LIVE_TRANSCRIPT_EVERY_MS);
  }

  private tell(): void {
    if (!this.watchers.size || !this.turns.length) return;
    try {
      const turns = this.latestTurns();
      for (const watcher of this.watchers) watcher(turns);
    } catch (err) {
      // telemetry-exempt: display only; the call and its log go on. Only the error's kind is logged.
      appLog(NS, 'warn', 'Voice live transcript failed', { meta: { kind: err instanceof Error ? err.name : typeof err } });
    }
  }

  private latestTurns(): VoiceTranscriptTurn[] {
    const from = Math.max(0, this.turns.length - VOICE_TRANSCRIPT_MAX_TURNS - LIVE_REDACTION_MARGIN);
    const heard = this.turns.slice(from);
    const redacted = redactCallLog(this.snapshot('in_progress', deps.now(), heard)).turns;
    // Redaction can fold turns a secret spans into the first: each keeps the number of the turn it starts at.
    let next = 0;
    return redacted.map((turn) => {
      const found = heard.findIndex((h, i) => i >= next && h.at === turn.at && h.speaker === turn.speaker);
      const index = found < 0 ? next : found;
      next = index + 1;
      return { seq: from + index, speaker: turn.speaker, at: Date.parse(turn.at), text: turn.text.slice(-VOICE_TRANSCRIPT_MAX_TURN_CHARS) };
    }).slice(-VOICE_TRANSCRIPT_MAX_TURNS);
  }

  /** The call so far, for the journal, at most every JOURNAL_EVERY_MS. */
  private journalIfDue(): void {
    const now = deps.now();
    if (now.getTime() - this.journaledAt < JOURNAL_EVERY_MS) return;
    this.journaledAt = now.getTime();
    const snapshot = this.snapshot('in_progress', now);
    journalSafely((j) => j.save(snapshot));
  }

  private snapshot(reason: string, now: Date, turns: VoiceCallTurn[] = this.turns): VoiceCallLog {
    return { callId: this.callId, startedAt: this.startedAt, endedAt: now.toISOString(), endReason: reason, turns: turns.map((t) => ({ ...t })),
      ...(this.unspokenUpdates ? { unspokenUpdates: this.unspokenUpdates } : {}) };
  }

  private add(speaker: VoiceCallTurn['speaker'], delta: string): void {
    if (this.cut) return;
    if (this.chars + delta.length > MAX_CALL_TRANSCRIPT_CHARS) {
      this.cut = true;
      this.turns.push({ speaker, at: deps.now().toISOString(), text: '[the rest of the call was too long to keep]' });
      return;
    }
    this.chars += delta.length;
    const own = speaker === 'person' ? this.lastPerson : this.lastVoice;
    const other = speaker === 'person' ? this.lastVoice : this.lastPerson;
    const breakHere = this.breakNext && speaker === 'person';
    // The words go on in the same turn unless the other side has spoken since it began.
    const interrupted = own !== null && other !== null && (other.at > own.at || (other.at === own.at && this.order(other) > this.order(own)));
    if (own && !interrupted && !breakHere) own.text += delta;
    else this.open(speaker, delta);
    if (speaker === 'person') this.breakNext = false;
  }

  private order(turn: VoiceCallTurn): number { return this.opened.get(turn) ?? 0; }

  /**
   * A new turn, placed by when the utterance began, not when its words
   * arrived: a person's words come from transcription after the sound, so
   * they can land after the reply they prompted.
   */
  private open(speaker: VoiceCallTurn['speaker'], delta: string): void {
    const now = deps.now().getTime();
    let began = now;
    if (speaker === 'person') {
      // The oldest start still fresh; one older than that had no words.
      while (this.speechStarts.length && now - this.speechStarts[0] > SPEECH_START_FRESH_MS) this.speechStarts.shift();
      began = this.speechStarts.shift() ?? now;
    }
    const turn: VoiceCallTurn = { speaker, at: new Date(began).toISOString(), text: delta };
    this.opened.set(turn, ++this.openedCount);
    let index = this.turns.length;
    while (index > 0 && (this.turns.slice(index - 1, index)[0]?.at ?? '') > turn.at) index--;
    this.turns.splice(index, 0, turn);
    if (speaker === 'person') this.lastPerson = turn; else this.lastVoice = turn;
  }

  end(reason: string): VoiceCallLog | null {
    if (this.done) return null;
    this.done = true;
    // The last words, before whoever watches hears that the call ended.
    if (this.watchTimer) clearTimeout(this.watchTimer);
    this.watchTimer = null;
    this.tell();
    this.watchers.clear();
    return this.snapshot(reason, deps.now());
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
export function followCall(callId: string): { startedAt: string; onEvent: (event: VoiceEvent) => void; onEnded: (reason: string) => void; setUnspokenUpdates: (count: number) => void } {
  const now = deps.now();
  const recorder = deps.enabled() ? new CallTranscriptRecorder(callId, now) : null;
  if (recorder) live.set(callId, recorder);
  return {
    startedAt: now.toISOString(),
    onEvent: (event) => { recorder?.onEvent(event); },
    setUnspokenUpdates: (count) => { recorder?.setUnspokenUpdates(count); },
    onEnded: (reason) => {
      const log = recorder?.end(reason);
      if (!log) return;
      live.delete(callId);
      // Checked again at the end: the flag may have gone off during the call. Nothing to keep: its journal goes.
      if (!deps.enabled() || (!log.turns.some((t) => t.text.trim()) && !log.unspokenUpdates)) {
        journalSafely((j) => j.done(callId));
        return;
      }
      // Every end (hang-up, the other end, an error, the window leaving, a quit) comes through here.
      // The sink stores it and then drops the journal; a crash before then leaves the journal for the next start.
      journalSafely((j) => j.save(log));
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
