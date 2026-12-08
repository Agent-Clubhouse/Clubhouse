/**
 * Voice approvals on a live call: the arbiter (experimental, behind voiceDispatcher).
 *
 * When a voice-approvable request is current (voice-approval-gate lists them,
 * oldest first), the arbiter gives the bridge ONE explicit question, built by
 * the app, to speak. It then listens to the person's microphone transcript
 * only (VoiceEvent transcript with speaker 'person': GPT-Live's
 * session.input_transcript.delta) and allows that one request, once, when the
 * person says a clear yes. Nothing else is ever read for the decision: not the
 * voice model's words, agent or tool text, delegations, or transcript context.
 * The voice's own words are read only for their timing (when the question
 * finished being spoken, and the echo guard).
 *
 * - Only an utterance that starts after the question finished being spoken
 *   (the voice quiet for OUTPUT_QUIET_MS after its last word since asking),
 *   and starts and ends within LISTEN_WINDOW_MS of that, counts.
 * - A fragment that arrives while the voice is speaking (within
 *   OUTPUT_QUIET_MS of its last word) is echo or overlap: it voids the
 *   utterance it begins, so dropping it can never turn "no, do it" into "do it".
 * - The classifier (classifyConsent) is local and deterministic: every word
 *   must be part of a listed affirmative or filler, with no negation,
 *   hesitation or question. Anything else leaves the request pending.
 * - A no or a hedge says LEAVE_LINE and the request stays waiting for a tap.
 *   Voice never denies.
 * - The decision is bound to the request id and its fingerprint; the gate
 *   checks both again, and that it is still the current one, as it answers.
 */
import { appLog } from '../log-service';
import type { VoiceBackendSession, VoiceEvent } from './backend';
import {
  approveByVoice, listVoiceApprovals, onVoiceApprovalsChanged, openVoiceApprovalCall,
  type VoiceApprovalCall, type VoiceApprovalItem,
} from '../voice-approval-gate';

const NS = 'voice:approve';

export const LEAVE_LINE = "Okay, I'll leave it waiting.";
export const ALLOWED_LINE = 'Okay, I allowed it.';
export const TAP_LINE = 'This one needs a tap on screen.';
export const REMIND_LINE = 'Say yes to allow it, or tap it on screen.';
/** The voice counts as finished speaking once its words have been quiet this long. */
export const OUTPUT_QUIET_MS = 1_000;
/** An answer must start and end this soon after the question finished. */
export const LISTEN_WINDOW_MS = 20_000;
/** The person's utterance ends after this long with no new words (or when the voice speaks or delegates). */
export const INPUT_SETTLE_MS = 1_200;
/** A request is asked at most this many times per call (again only when nothing was decided). */
const MAX_ASKS = 2;
const UTTERANCE_MAX_CHARS = 300;
const UTTERANCE_MAX_WORDS = 12;

export type ConsentVerdict = 'yes' | 'no' | 'other';

/** Clear affirmatives, as word sequences. */
export const AFFIRMATIVE_PHRASES: readonly string[] = [
  'yes', 'yeah', 'yep', 'yup', 'yea', 'ya', 'sure', 'ok', 'okay', 'alright', 'all right', 'go ahead', 'do it',
  'approve', 'approve it', 'approved', 'allow', 'allow it', 'sounds good', 'that sounds good', "that's fine", 'thats fine',
  'that is fine', "that's good", 'please do', 'go for it', 'absolutely', 'definitely', 'of course', 'sure thing',
  'yes please', "let's do it", 'lets do it', 'run it', 'fine', 'correct', 'affirmative', 'proceed',
];
/** Words that may come with an affirmative and change nothing. */
export const FILLER_WORDS: readonly string[] = ['please', 'thanks', 'thank', 'you', 'just', 'then', 'so', 'oh', 'great', 'perfect', 'cool', 'good', 'totally', 'that', 'it', 'is'];
/** Any of these, anywhere, means no approval: negation, hesitation, a question word. */
export const NEGATION_OR_HEDGE: readonly string[] = [
  'no', 'nope', 'nah', 'not', "don't", 'dont', 'do not', 'never', 'wait', 'hold on', 'hang on', 'stop', 'cancel', 'never mind',
  'nevermind', 'hmm', 'hm', 'hmmm', 'um', 'uh', 'er', 'maybe', 'perhaps', 'what', 'why', 'how', 'which', 'who', 'but',
  'later', 'deny', 'reject', 'unsure', 'actually', 'if', 'unless', 'instead', 'except', 'without', 'only', 'first',
];

function words(text: string): string[] {
  return text.normalize('NFKC').toLowerCase().replace(/[‘’ʼ]/g, "'")
    .replace(/[^a-z0-9'?\s]/g, ' ').replace(/\?/g, ' ? ').split(/\s+/).filter(Boolean);
}

const phrases = (list: readonly string[]) => list.map((p) => p.split(' ')).sort((a, b) => b.length - a.length);
const AFFIRM = phrases(AFFIRMATIVE_PHRASES);
const HEDGE = phrases(NEGATION_OR_HEDGE);
const FILLER = new Set(FILLER_WORDS);

/** The word at i, without a computed member read (the voice lint rule). */
function wordAt(ws: string[], i: number): string | undefined {
  return ws.slice(i, i + 1)[0];
}

function matchAt(ws: string[], i: number, phrase: string[]): boolean {
  return phrase.every((w, k) => wordAt(ws, i + k) === w);
}

/** Local and deterministic: 'yes' only for a clear affirmative and nothing else. */
export function classifyConsent(text: string): ConsentVerdict {
  if (text.length > UTTERANCE_MAX_CHARS) return 'other';
  const ws = words(text);
  if (ws.length === 0) return 'other';
  for (let i = 0; i < ws.length; i++) {
    if ((wordAt(ws, i) ?? '').endsWith("n't") || HEDGE.some((p) => matchAt(ws, i, p))) return 'no';
  }
  if (ws.includes('?')) return 'other';
  if (ws.length > UTTERANCE_MAX_WORDS) return 'other';
  let affirmed = false;
  for (let i = 0; i < ws.length;) {
    const phrase = AFFIRM.find((p) => matchAt(ws, i, p));
    if (phrase) { affirmed = true; i += phrase.length; continue; }
    if (FILLER.has(wordAt(ws, i) ?? '')) { i++; continue; }
    return 'other';
  }
  return affirmed ? 'yes' : 'other';
}

/** The gate, as the arbiter uses it. Tests may stand in; production uses the real one. */
export interface ConsentGate {
  list(): VoiceApprovalItem[];
  onChanged(listener: () => void): () => void;
  open(sessionId: string): VoiceApprovalCall;
  approve: typeof approveByVoice;
}

const realGate: ConsentGate = {
  list: listVoiceApprovals,
  onChanged: onVoiceApprovalsChanged,
  open: openVoiceApprovalCall,
  approve: approveByVoice,
};

export interface ConsentArbiterOptions {
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
  log?: typeof appLog;
  gate?: ConsentGate;
}

interface Asking {
  item: VoiceApprovalItem;
  asks: number;
  askedAt: number;
  /** Listening for the person's answer to the last ask. */
  listening: boolean;
  /** When the voice last spoke since the ask: the question finished then, once quiet. Null until it speaks. */
  questionEndAt: number | null;
  /** The person said no or hedged: not asked again on this call. */
  declined: boolean;
}

interface Utterance {
  startAt: number;
  text: string;
  /** Began before the question finished, over the voice, or outside the window: never approves. */
  void: boolean;
  timer: unknown;
}

export class ConsentArbiter {
  private readonly now: () => number;
  private readonly setTimer: (fn: () => void, ms: number) => unknown;
  private readonly clearTimer: (handle: unknown) => void;
  private readonly log: typeof appLog;
  private readonly gate: ConsentGate;
  private readonly call: VoiceApprovalCall;
  private readonly offs: Array<() => void> = [];
  private readonly lineListeners = new Set<() => void>();
  private asking: Asking | null = null;
  /** Requests asked on this call, by request id, with what came of it. */
  private readonly seen = new Map<string, { asks: number; declined: boolean; fingerprint: string }>();
  private utterance: Utterance | null = null;
  private lastOutputAt = Number.NEGATIVE_INFINITY;
  private pendingLine: string | null = null;
  private stopped = false;

  constructor(session: Pick<VoiceBackendSession, 'id' | 'onEvent' | 'onClosed'>, options: ConsentArbiterOptions = {}) {
    this.now = options.now ?? (() => performance.now());
    this.setTimer = options.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
    this.clearTimer = options.clearTimer ?? ((h) => clearTimeout(h as ReturnType<typeof setTimeout>));
    this.log = options.log ?? appLog;
    this.gate = options.gate ?? realGate;
    this.call = this.gate.open(session.id);
    this.offs.push(session.onEvent((event) => this.onVoiceEvent(event)));
    this.offs.push(session.onClosed(() => this.stop()));
    this.offs.push(this.gate.onChanged(() => this.onApprovalsChanged()));
  }

  /** Told when the arbiter has something to say now (a new question, or a reply to an answer). */
  onLine(listener: () => void): () => void {
    this.lineListeners.add(listener);
    return () => { this.lineListeners.delete(listener); };
  }

  /** The question for the current request, or a reply, once. Null when there is nothing to say. */
  takeLine(): string | null {
    if (this.stopped) return null;
    if (this.pendingLine) {
      const line = this.pendingLine;
      this.pendingLine = null;
      return line;
    }
    this.refresh();
    const a = this.asking;
    // An ask the voice never spoke, or nobody answered in time, can be asked again.
    if (a?.listening && this.now() - (a.questionEndAt ?? a.askedAt) > LISTEN_WINDOW_MS) a.listening = false;
    if (!a || a.listening || a.declined || a.asks >= MAX_ASKS) return null;
    a.asks++;
    a.askedAt = this.now();
    a.listening = true;
    a.questionEndAt = null;
    this.remember(a);
    return a.item.question;
  }

  /** What to say where the bridge would say "This needs you in Clubhouse". */
  needsYouLine(fallback: string): string {
    if (this.stopped) return fallback;
    const ask = this.takeLine();
    if (ask) return ask;
    if (this.asking?.listening) return REMIND_LINE;
    return TAP_LINE;
  }

  stop(): void {
    if (this.stopped) return;
    this.stopped = true;
    for (const off of this.offs.splice(0)) off();
    this.lineListeners.clear();
    if (this.utterance) this.clearTimer(this.utterance.timer);
    this.utterance = null;
    this.asking = null;
    this.pendingLine = null;
    this.call.close();
  }

  private onApprovalsChanged(): void {
    if (this.stopped) return;
    this.refresh();
    // After the event's other listeners (the bridge's own), so a line it is about to speak can carry the question.
    queueMicrotask(() => this.announceLine());
  }

  private announceLine(): void {
    if (this.stopped) return;
    const a = this.asking;
    if (!this.pendingLine && !(a && !a.listening && !a.declined && a.asks < MAX_ASKS)) return;
    for (const listener of [...this.lineListeners]) {
      try { listener(); } catch (err) {
        // telemetry-exempt: logged by kind; the line is said at the next answer instead.
        this.log(NS, 'warn', 'Voice approval line listener failed', { meta: { kind: err instanceof Error ? err.name : typeof err } });
      }
    }
  }

  /** The current request is the oldest the gate lists. Anything else drops what was being listened for. */
  private refresh(): void {
    let first: VoiceApprovalItem | undefined;
    try {
      first = this.gate.list()[0];
    } catch (err) {
      // telemetry-exempt: logged by kind; nothing is voice-approvable until the list reads again (fails closed).
      this.log(NS, 'warn', 'Voice approvals could not be listed', { meta: { kind: err instanceof Error ? err.name : typeof err } });
      first = undefined;
    }
    const a = this.asking;
    if (a && first && first.requestId === a.item.requestId && first.agentId === a.item.agentId && first.fingerprint === a.item.fingerprint) return;
    if (this.utterance) { this.clearTimer(this.utterance.timer); this.utterance = null; }
    if (!first) { this.asking = null; return; }
    const before = this.seen.get(first.requestId);
    const same = before && before.fingerprint === first.fingerprint;
    this.asking = {
      item: first, asks: same ? before.asks : 0, askedAt: 0, listening: false, questionEndAt: null, declined: same ? before.declined : false,
    };
  }

  private remember(a: Asking): void {
    this.seen.set(a.item.requestId, { asks: a.asks, declined: a.declined, fingerprint: a.item.fingerprint });
    if (this.seen.size > 64) this.seen.delete(this.seen.keys().next().value as string);
  }

  private onVoiceEvent(event: VoiceEvent): void {
    if (this.stopped) return;
    if (event.type === 'transcript') {
      if (event.speaker === 'person') this.heard(event.delta);
      else this.voiceSpoke();
    } else if (event.type === 'delegation') {
      this.endUtterance();
    }
  }

  /** The voice's own words: timing only. Never read for the decision. */
  private voiceSpoke(): void {
    const at = this.now();
    this.lastOutputAt = at;
    this.endUtterance();
    const a = this.asking;
    if (a?.listening) a.questionEndAt = at;
  }

  /** The person's microphone transcript. */
  private heard(delta: string): void {
    const at = this.now();
    let u = this.utterance;
    if (!u) {
      const a = this.asking;
      const end = a?.questionEndAt ?? null;
      const valid = !!a && a.listening && end !== null && at - this.lastOutputAt >= OUTPUT_QUIET_MS && at - end <= LISTEN_WINDOW_MS;
      u = { startAt: at, text: '', void: !valid, timer: null };
      this.utterance = u;
    }
    u.text += delta;
    if (u.text.length > UTTERANCE_MAX_CHARS) u.void = true;
    this.clearTimer(u.timer);
    u.timer = this.setTimer(() => this.endUtterance(), INPUT_SETTLE_MS);
  }

  private endUtterance(): void {
    const u = this.utterance;
    if (!u) return;
    this.utterance = null;
    this.clearTimer(u.timer);
    const a = this.asking;
    if (!a || !a.listening || u.void || a.questionEndAt === null) return;
    if (this.now() - a.questionEndAt > LISTEN_WINDOW_MS) { a.listening = false; return; }
    const verdict = classifyConsent(u.text);
    a.listening = false;
    if (verdict === 'no') {
      a.declined = true;
      this.remember(a);
      this.say(LEAVE_LINE);
      return;
    }
    if (verdict !== 'yes') return;
    a.declined = true; // asked and answered: never asked again, whatever the gate says
    this.remember(a);
    const binding = { agentId: a.item.agentId, requestId: a.item.requestId, fingerprint: a.item.fingerprint };
    void this.gate.approve(this.call, binding, { utterance: u.text, askedAt: a.askedAt, questionSpokenEndAt: a.questionEndAt })
      .then((outcome) => { if (outcome === 'approved' && !this.stopped) this.say(ALLOWED_LINE); })
      .catch((err: unknown) => {
        // telemetry-exempt: logged by kind; nothing was allowed and the tap still works.
        this.log(NS, 'warn', 'Voice approval failed', { meta: { kind: err instanceof Error ? err.name : typeof err } });
      });
  }

  private say(line: string): void {
    this.pendingLine = line;
    queueMicrotask(() => this.announceLine());
  }
}
