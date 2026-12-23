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
import { LIVE_REDACTED, redactLiveText } from './live-redaction';
import type { VoiceEvent } from './backend';
import { VOICE_TRANSCRIPT_MAX_TURNS, VOICE_TRANSCRIPT_MAX_TURN_CHARS, type VoiceTranscriptTurn } from '../../../shared/voice';

const NS = 'voice:bridge';

/** Speech starts kept while their words are awaited, and how long one waits before it is taken for sound with no words. */
const UTTERANCES_MAX = 64;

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
  /** Open Controller request IDs started during this call that were still open at hang-up. */
  openRequestIds?: string[];
  /** Plain text of Controller tell_user / request updates left unspoken at hang-up. */
  unspokenTellUserUpdates?: string[];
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

const SAFE_REQUEST_ID = /^req_[A-Za-z0-9_-]{1,64}$/;
const MAX_HANDOFF_OPEN_REQUESTS = 20;
const MAX_HANDOFF_UNSPOKEN_ITEMS = 10;
const MAX_HANDOFF_UNSPOKEN_ITEM_CHARS = 400;

/** The request ids that are safe to show an agent, each once and bounded. */
export function sanitizeRequestIds(ids: readonly string[] | undefined): string[] {
  if (!Array.isArray(ids) || !ids.length) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of ids) {
    const id = typeof raw === 'string' ? raw.trim() : '';
    if (!id || !SAFE_REQUEST_ID.test(id) || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
    if (out.length >= MAX_HANDOFF_OPEN_REQUESTS) break;
  }
  return out;
}

/** Unspoken updates redacted, each on one line, and bounded. */
export function redactUnspokenItems(items: readonly string[] | undefined, red: (text: string) => string = redactTranscriptText): string[] {
  if (!Array.isArray(items) || !items.length) return [];
  const out: string[] = [];
  for (const raw of items) {
    const cleaned = red(String(raw)).replace(/\s+/g, ' ').trim();
    if (!cleaned) continue;
    out.push(cleaned.length > MAX_HANDOFF_UNSPOKEN_ITEM_CHARS ? `${cleaned.slice(0, MAX_HANDOFF_UNSPOKEN_ITEM_CHARS - 1).trimEnd()}…` : cleaned);
    if (out.length >= MAX_HANDOFF_UNSPOKEN_ITEMS) break;
  }
  return out;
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
  const rawTurns: VoiceCallTurn[] = log.turns.map((t) => ({
    speaker: t.speaker === 'voice' ? 'voice' : 'person',
    at: String(t.at),
    text: String(t.text),
  }));
  const merged: VoiceCallTurn[] = [];
  let prev: VoiceCallTurn | null = null;
  for (const turn of rawTurns) {
    if (prev) {
      const prevRed = red(prev.text);
      const currRed = red(turn.text);
      const bothRed = red(prev.text + turn.text);
      // Merge when joining raw turns reveals a secret reaching back into the
      // first turn, OR when the first turn ended with a redacted secret token
      // and the same speaker's next turn starts with non-whitespace continuation
      // characters that belong to that same secret.
      const spansBeforeRedaction = bothRed !== prevRed + currRed && !bothRed.startsWith(prevRed);
      const continuesRedactedToken = prev.speaker === turn.speaker
        && bothRed !== prevRed + currRed
        && prevRed.endsWith(LIVE_REDACTED)
        && /^\S/.test(turn.text);
      if (spansBeforeRedaction || continuesRedactedToken) {
        prev.text += turn.text;
        continue;
      }
    }
    prev = { ...turn };
    merged.push(prev);
  }
  const turns: VoiceCallTurn[] = merged.map((t) => ({ ...t, text: red(t.text) }));
  const openRequestIds = sanitizeRequestIds(log.openRequestIds);
  const unspokenTellUserUpdates = redactUnspokenItems(log.unspokenTellUserUpdates, red);
  return {
    callId: String(log.callId),
    startedAt: String(log.startedAt),
    endedAt: String(log.endedAt),
    endReason: String(log.endReason),
    turns,
    ...(log.unspokenUpdates && Number.isSafeInteger(log.unspokenUpdates) && log.unspokenUpdates > 0 ? { unspokenUpdates: log.unspokenUpdates } : {}),
    ...(openRequestIds.length > 0 ? { openRequestIds } : {}),
    ...(unspokenTellUserUpdates.length > 0 ? { unspokenTellUserUpdates } : {}),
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

/** A live call's latest turns now, redacted. Empty for a call that isn't live (or a log that is off). */
export function liveTranscriptTurns(callId: string): VoiceTranscriptTurn[] {
  return live.get(callId)?.currentTurns() ?? [];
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
  /**
   * Utterances the backend names: when each began, and the turn its words went
   * into. The person's words come from transcription after the sound, so they
   * can land after the reply they prompted; the id places them by when the
   * person started, and keeps one utterance's deltas in one turn.
   */
  private readonly utterances = new Map<string, { began: number; turn: VoiceCallTurn | null }>();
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
  private openRequestIds: string[] = [];
  private unspokenTellUserUpdates: string[] = [];

  setUnspokenUpdates(count: number): void {
    if (this.done) return;
    this.unspokenUpdates = Number.isSafeInteger(count) && count > 0 ? count : 0;
    this.journalIfDue();
  }

  setHandoffContext(context: { openRequestIds?: readonly string[]; unspokenTellUserUpdates?: readonly string[] } | undefined): void {
    if (this.done || !context) return;
    if (Array.isArray(context.openRequestIds)) this.openRequestIds = [...context.openRequestIds];
    if (Array.isArray(context.unspokenTellUserUpdates)) this.unspokenTellUserUpdates = [...context.unspokenTellUserUpdates];
  }

  constructor(private readonly callId: string, now: Date = deps.now()) {
    this.startedAt = now.toISOString();
  }

  onEvent(event: VoiceEvent): void {
    if (this.done) return;
    if (event.type === 'speech_started') {
      this.breakNext = true;
      if (event.utterance !== undefined && !this.utterances.has(event.utterance)) {
        if (this.utterances.size >= UTTERANCES_MAX) this.utterances.delete(this.utterances.keys().next().value as string);
        this.utterances.set(event.utterance, { began: deps.now().getTime(), turn: null });
      }
      return;
    }
    if (event.type !== 'transcript' || typeof event.delta !== 'string' || !event.delta) return;
    this.add(event.speaker === 'voice' ? 'voice' : 'person', event.delta, event.utterance);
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

  /** The latest turns, redacted, as a watcher would get them. */
  currentTurns(): VoiceTranscriptTurn[] {
    return this.done ? [] : this.latestTurns();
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
    return {
      callId: this.callId,
      startedAt: this.startedAt,
      endedAt: now.toISOString(),
      endReason: reason,
      turns: turns.map((t) => ({ ...t })),
      ...(this.unspokenUpdates ? { unspokenUpdates: this.unspokenUpdates } : {}),
      ...(this.openRequestIds.length > 0 ? { openRequestIds: [...this.openRequestIds] } : {}),
      ...(this.unspokenTellUserUpdates.length > 0 ? { unspokenTellUserUpdates: [...this.unspokenTellUserUpdates] } : {}),
    };
  }

  private add(speaker: VoiceCallTurn['speaker'], delta: string, utterance?: string): void {
    if (this.cut) return;
    if (this.chars + delta.length > MAX_CALL_TRANSCRIPT_CHARS) {
      this.cut = true;
      this.turns.push({ speaker, at: deps.now().toISOString(), text: '[the rest of the call was too long to keep]' });
      return;
    }
    this.chars += delta.length;
    if (speaker === 'voice') {
      // The voice's words go on in its turn unless the person began speaking after it did.
      const last = this.lastVoice;
      if (last && !(this.lastPerson && this.after(this.lastPerson, last))) last.text += delta;
      else this.open('voice', delta, deps.now().getTime());
      return;
    }
    if (utterance !== undefined) {
      let known = this.utterances.get(utterance);
      if (!known) {
        // No start was seen: it began when its words came.
        if (this.utterances.size >= UTTERANCES_MAX) this.utterances.delete(this.utterances.keys().next().value as string);
        known = { began: deps.now().getTime(), turn: null };
        this.utterances.set(utterance, known);
      }
      if (known.turn) known.turn.text += delta;
      else known.turn = this.open('person', delta, known.began);
      this.breakNext = false;
      return;
    }
    // A backend that doesn't name utterances: by arrival, a new turn at each start of speech or after a reply.
    const last = this.lastPerson;
    if (last && !this.breakNext && !(this.lastVoice && this.after(this.lastVoice, last))) last.text += delta;
    else this.open('person', delta, deps.now().getTime());
    this.breakNext = false;
  }

  /** Whether a began after b: later, or at the same time and opened later. */
  private after(a: VoiceCallTurn, b: VoiceCallTurn): boolean {
    return a.at > b.at || (a.at === b.at && (this.opened.get(a) ?? 0) > (this.opened.get(b) ?? 0));
  }

  /** A new turn, placed by when the utterance began. */
  private open(speaker: VoiceCallTurn['speaker'], delta: string, began: number): VoiceCallTurn {
    const turn: VoiceCallTurn = { speaker, at: new Date(began).toISOString(), text: delta };
    this.opened.set(turn, ++this.openedCount);
    let index = this.turns.length;
    while (index > 0 && (this.turns.slice(index - 1, index)[0]?.at ?? '') > turn.at) index--;
    this.turns.splice(index, 0, turn);
    if (speaker === 'person') {
      if (!this.lastPerson || this.after(turn, this.lastPerson)) this.lastPerson = turn;
    } else this.lastVoice = turn;
    return turn;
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
export function followCall(callId: string): {
  startedAt: string;
  onEvent: (event: VoiceEvent) => void;
  onEnded: (reason: string) => void;
  setUnspokenUpdates: (count: number) => void;
  setHandoffContext: (context: { openRequestIds?: readonly string[]; unspokenTellUserUpdates?: readonly string[] } | undefined) => void;
} {
  const now = deps.now();
  const recorder = deps.enabled() ? new CallTranscriptRecorder(callId, now) : null;
  if (recorder) live.set(callId, recorder);
  return {
    startedAt: now.toISOString(),
    onEvent: (event) => { recorder?.onEvent(event); },
    setUnspokenUpdates: (count) => { recorder?.setUnspokenUpdates(count); },
    setHandoffContext: (context) => { recorder?.setHandoffContext(context); },
    onEnded: (reason) => {
      const log = recorder?.end(reason);
      if (!log) return;
      live.delete(callId);
      // Checked again at the end: the flag may have gone off during the call. Nothing to keep: its journal goes.
      if (!deps.enabled() || (!log.turns.some((t) => t.text.trim()) && !log.unspokenUpdates && !log.openRequestIds?.length && !log.unspokenTellUserUpdates?.length)) {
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
