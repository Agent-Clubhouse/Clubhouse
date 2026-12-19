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
 * - Listening is bound to the line that carried the question: it starts only
 *   once the voice's own transcript has said the whole question, word for
 *   word (punctuation aside), and anything the voice says after it ends it. A later
 *   "want me to deploy?" from the voice can't have its yes taken for this.
 * - An answer counts only if it starts after the line's estimated playback
 *   end (its length at SPOKEN_CHARS_PER_SECOND from its first word, and at
 *   least OUTPUT_QUIET_MS after its last), and within LISTEN_WINDOW_MS of it.
 * - A fragment that arrives while the voice is speaking is echo or overlap:
 *   it voids the utterance it begins, so dropping it can never turn
 *   "no, do it" into "do it". Speaking over the question ends that ask.
 * - A yes is acted on after CONFIRM_GRACE_MS with no more words from the
 *   person; any words in that time void it. The words taken as the answer
 *   are not passed on to the Dispatcher (takeAnsweredDelegation).
 * - The classifier (classifyConsent) is local and deterministic: the whole
 *   utterance must be made only of "yes", "yeah", "sounds good" and "go
 *   ahead", optionally with "okay" and "please", with at least one of the
 *   four, in at most six words, and no negation, hedge, "next" or
 *   question. Anything else leaves the request pending.
 * - A no or a hedge says LEAVE_LINE and the request stays waiting for a tap.
 *   Voice never denies.
 * - The decision is bound to the request id and its fingerprint; the gate
 *   checks both again, and that it is still the current one, as it answers.
 */
import { appLog } from '../log-service';
import type { VoiceBackendSession, VoiceEvent } from './backend';
import {
  approveByVoice, listVoiceApprovals, listVoiceTapNotices, onVoiceApprovalsChanged, openVoiceApprovalCall,
  type VoiceApprovalBinding, type VoiceApprovalCall, type VoiceApprovalEvidence, type VoiceApprovalItem,
} from '../voice-approval-gate';

const NS = 'voice:approve';

export const LEAVE_LINE = "Okay, I'll leave it waiting.";
export const ALLOWED_LINE = 'Okay, I allowed it.';
export const TAP_LINE = "This one needs a tap on the call screen's approval card, or in Needs you. A spoken yes cannot approve it.";
export const REMIND_LINE = 'Say yes to allow it, or tap it on screen.';
/** The voice counts as finished speaking once its words have been quiet this long. */
export const OUTPUT_QUIET_MS = 1_000;
/** An answer must start and end this soon after the question finished. */
export const LISTEN_WINDOW_MS = 20_000;
/** The person's utterance ends after this long with no new words (or when the voice speaks or delegates). */
export const INPUT_SETTLE_MS = 2_000;
/** A yes is acted on only after this long with no more words from the person ("Yeah… actually wait"). */
export const CONFIRM_GRACE_MS = 1_500;
/** A slow speaking rate, for when the line's audio has finished playing (transcript text can run ahead of it). */
export const SPOKEN_CHARS_PER_SECOND = 12;
const VOICED_MAX_CHARS = 4_000;
/** A request is asked at most this many times per call (again only when nothing was decided). */
const MAX_ASKS = 2;
const UTTERANCE_MAX_CHARS = 300;

export type ConsentVerdict = 'yes' | 'no' | 'other';

/**
 * The whole utterance must be made only of these (punctuation and case
 * aside), at least one of them, optionally with "okay" and "please" in any
 * order, in at most six words, to be a yes: a deliberate, narrow policy.
 * "Yeah, sounds good" and "okay, go ahead please" are a yes; "sure", "yep", "okay" alone and
 * "please" alone are not; nor is anything with another word, a veto below
 * or a question mark.
 */
export const AFFIRMATIVE_PHRASES: readonly string[] = ['yes', 'yeah', 'sounds good', 'go ahead'];
/** Words allowed beside an affirmative phrase, never a yes on their own. */
const AFFIRMATIVE_COMPANIONS: readonly string[] = ['okay', 'ok', 'please'];
/** A yes is short: more words than this, however agreeable, is not one ("yes yes yes ..."). */
const YES_MAX_WORDS = 6;
/** Any of these, anywhere, means no approval: negation, hesitation, a question word. */
export const NEGATION_OR_HEDGE: readonly string[] = [
  'no', 'nope', 'nah', 'not', "don't", 'dont', 'do not', 'never', 'wait', 'hold on', 'hang on', 'stop', 'cancel', 'never mind',
  'nevermind', 'hmm', 'hm', 'hmmm', 'um', 'uh', 'er', 'maybe', 'perhaps', 'what', 'why', 'how', 'which', 'who', 'but',
  'later', 'deny', 'reject', 'unsure', 'actually', 'if', 'unless', 'instead', 'except', 'without', 'only', 'first',
  // Moving on, or not caring which (#5680): "okay, next", "sure, whatever's next" are not a yes to this one.
  'whatever', 'next', 'anyway', 'anyways', 'skip', 'move on',
];
/** A no counts as only an answer (and isn't passed on) when it is this short and made only of negations and fillers. */
export const PURE_NO_MAX_WORDS = 4;
const NO_FILLER = new Set(['please', 'thanks', 'thank', 'you', 'just', 'thats', "that's", 'it', 'yet', 'now', 'for', 'oh', 'okay', 'ok', 'sorry']);

function words(text: string): string[] {
  return text.normalize('NFKC').toLowerCase().replace(/[‘’ʼ]/g, "'")
    .replace(/[^a-z0-9'?\s]/g, ' ').replace(/\?/g, ' ? ').split(/\s+/).filter(Boolean);
}

const phrases = (list: readonly string[]) => list.map((p) => p.split(' ')).sort((a, b) => b.length - a.length);
const AFFIRM = phrases(AFFIRMATIVE_PHRASES);
const HEDGE = phrases(NEGATION_OR_HEDGE);

/** The word at i, without a computed member read (the voice lint rule). */
function wordAt(ws: string[], i: number): string | undefined {
  return ws.slice(i, i + 1)[0];
}

function matchAt(ws: string[], i: number, phrase: string[]): boolean {
  return phrase.every((w, k) => wordAt(ws, i + k) === w);
}

/** At most YES_MAX_WORDS words, every one an affirmative phrase or a companion, and at least one an affirmative phrase. */
function onlyAffirmatives(ws: string[]): boolean {
  if (ws.length > YES_MAX_WORDS) return false;
  let affirmed = false;
  for (let i = 0; i < ws.length;) {
    const phrase = AFFIRM.find((p) => matchAt(ws, i, p));
    if (phrase) { affirmed = true; i += phrase.length; continue; }
    if (AFFIRMATIVE_COMPANIONS.includes(wordAt(ws, i) ?? '')) { i++; continue; }
    return false;
  }
  return affirmed;
}

/** Local and deterministic: 'yes' only when the whole utterance is listed affirmatives (and companions), with no veto and no question. */
export function classifyConsent(text: string): ConsentVerdict {
  if (text.length > UTTERANCE_MAX_CHARS) return 'other';
  const ws = words(text);
  if (ws.length === 0) return 'other';
  for (let i = 0; i < ws.length; i++) {
    const w = wordAt(ws, i) ?? '';
    // "whatever's", "next's": a veto word with 's on it is still that word.
    const base = w.endsWith("'s") ? w.slice(0, -2) : w;
    if (w.endsWith("n't") || HEDGE.some((p) => matchAt(ws, i, p)) || (base !== w && HEDGE.some((p) => p.length === 1 && p[0] === base))) return 'no';
  }
  if (ws.includes('?')) return 'other';
  // Whole-utterance match only: no word outside the phrases and companions.
  return onlyAffirmatives(ws) ? 'yes' : 'other';
}

/** A short no made only of negations and fillers ("no", "not yet", "no thanks"): an answer and nothing else. */
export function isPureNo(text: string): boolean {
  if (classifyConsent(text) !== 'no') return false;
  const ws = words(text).filter((w) => w !== '?');
  if (ws.length === 0 || ws.length > PURE_NO_MAX_WORDS) return false;
  for (let i = 0; i < ws.length;) {
    const hedge = HEDGE.find((p) => matchAt(ws, i, p));
    if (hedge) { i += hedge.length; continue; }
    const w = wordAt(ws, i) ?? '';
    if (NO_FILLER.has(w) || w.endsWith("n't")) { i++; continue; }
    return false;
  }
  return true;
}

/** The gate, as the arbiter uses it. Tests may stand in; production uses the real one. */
export interface ConsentGate {
  list(): VoiceApprovalItem[];
  notices?: typeof listVoiceTapNotices;
  onChanged(listener: () => void): () => void;
  open(sessionId: string): VoiceApprovalCall;
  approve: typeof approveByVoice;
}

const realGate: ConsentGate = {
  list: listVoiceApprovals,
  notices: listVoiceTapNotices,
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

/**
 * Where an ask is. 'asked': handed to the bridge, not yet heard. 'voicing':
 * the voice is saying the line that carries it. 'listening': its closing
 * words were heard and nothing has been said since. 'over': answered, or
 * ended by later voice output, a barge-in, the window or a change.
 */
type AskPhase = 'asked' | 'voicing' | 'listening' | 'over';

interface Asking {
  item: VoiceApprovalItem;
  asks: number;
  askedAt: number;
  phase: AskPhase;
  /** The voice's words since the ask, for timing only (and to find the closing words). Never read for the decision. */
  voiced: string;
  firstVoicedAt: number | null;
  /** When the closing words arrived as transcript. */
  questionEndAt: number | null;
  /** The earliest an answer may start: the line's estimated playback end, and OUTPUT_QUIET_MS after its last word. */
  answerFrom: number;
  /** The person said no or hedged, or a yes was taken: not asked again on this call. */
  declined: boolean;
}

interface Utterance {
  startAt: number;
  text: string;
  /** Began before the question finished, over the voice, or outside the window: never approves. */
  void: boolean;
  timer: unknown;
}

interface PendingYes {
  binding: VoiceApprovalBinding;
  evidence: VoiceApprovalEvidence;
  timer: unknown;
}

/** Lower case, letters and digits only, single spaces. */
function plain(text: string): string {
  return text.normalize('NFKC').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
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
  /** A yes waiting out CONFIRM_GRACE_MS: more words from the person in that time void it. */
  private pendingYes: PendingYes | null = null;
  /** The person's last utterance was taken as the answer to the question: it is not passed on as a request. */
  private answerTaken = false;
  private lastOutputAt = Number.NEGATIVE_INFINITY;
  private pendingLine: string | null = null;
  private readonly toldNotices = new Set<string>();
  private stopped = false;
  /** Delivery accounting must survive the approval gate closing on a backend end. */
  private stoppedPendingCount: number | null = null;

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
    queueMicrotask(() => this.onApprovalsChanged());
  }

  /** Told when the arbiter has something to say now (a new question, or a reply to an answer). */
  onLine(listener: () => void): () => void {
    this.lineListeners.add(listener);
    return () => { this.lineListeners.delete(listener); };
  }

  /**
   * The question for the current request, or a reply, once. Null when there
   * is nothing to say. The bridge must make it the last thing in the line it
   * speaks: anything the voice says after the question ends the listening.
   */
  takeLine(): string | null {
    if (this.stopped) return null;
    if (this.pendingLine) {
      const line = this.pendingLine;
      this.pendingLine = null;
      return line;
    }
    const notices = this.gate.notices?.() ?? [];
    const fresh = notices.filter((notice) => !this.toldNotices.has(notice.key));
    if (fresh.length) {
      // A new tap-only notice is a different subject. A yes to it must not
      // be mistaken for an answer to an earlier, voice-eligible question.
      if (this.asking) this.asking.phase = 'over';
      if (this.utterance) this.utterance.void = true;
      this.dropPendingYes();
      for (const notice of fresh) this.toldNotices.add(notice.key);
      return fresh.map((notice) => notice.line).join(' ');
    }
    this.refresh();
    const a = this.asking;
    if (!a || a.declined || a.asks >= MAX_ASKS) return null;
    // An ask the voice never finished saying in time can be asked again; one still in progress can't.
    if (a.phase === 'asked' || a.phase === 'voicing') {
      if (this.now() - a.askedAt <= LISTEN_WINDOW_MS) return null;
    } else if (a.phase === 'listening') {
      return null;
    }
    a.asks++;
    a.askedAt = this.now();
    a.phase = 'asked';
    a.voiced = '';
    a.firstVoicedAt = null;
    a.questionEndAt = null;
    a.answerFrom = Number.POSITIVE_INFINITY;
    this.remember(a);
    return `You can say yes to allow this once. ${a.item.question}`;
  }

  /** What to say where the bridge would say "This needs you in Clubhouse". */
  needsYouLine(fallback: string): string {
    if (this.stopped) return fallback;
    const waitingTap = this.gate.notices?.()[0];
    if (waitingTap && this.toldNotices.has(waitingTap.key)) return waitingTap.line;
    const ask = this.takeLine();
    if (ask) return ask;
    if (waitingTap) return waitingTap.line;
    const phase = this.asking?.phase;
    if (phase === 'asked' || phase === 'voicing' || phase === 'listening') return REMIND_LINE;
    return TAP_LINE;
  }

  /** A backend refused the line: keep it for the next natural turn. */
  deferLine(line: string): void { this.pendingLine = line; }

  /** Read-only accounting for the call log; nothing is taken or approved. */
  pendingCount(): number {
    if (this.stoppedPendingCount !== null) return this.stoppedPendingCount;
    const unasked = this.gate.list().filter((item) => {
      const seen = this.seen.get(item.requestId);
      return !seen || seen.fingerprint !== item.fingerprint || seen.asks === 0;
    }).length;
    return (this.pendingLine ? 1 : 0) + (this.gate.notices?.().filter((n) => !this.toldNotices.has(n.key)).length ?? 0)
      + unasked;
  }

  /**
   * The voice handed the person's words over (a delegation): true when those
   * words were the answer to the question, so the bridge doesn't pass them on
   * as a request. Ends the person's utterance first.
   */
  takeAnsweredDelegation(): boolean {
    if (this.stopped) return false;
    this.endUtterance();
    const taken = this.answerTaken;
    this.answerTaken = false;
    return taken;
  }

  stop(): void {
    if (this.stopped) return;
    this.stoppedPendingCount = this.pendingCount();
    this.stopped = true;
    for (const off of this.offs.splice(0)) off();
    this.lineListeners.clear();
    if (this.utterance) this.clearTimer(this.utterance.timer);
    this.utterance = null;
    this.dropPendingYes();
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
    if (!this.pendingLine && !(this.gate.notices?.().some((n) => !this.toldNotices.has(n.key)))
      && !(a && a.phase === 'over' && !a.declined && a.asks < MAX_ASKS)) return;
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
    this.dropPendingYes();
    if (!first) { this.asking = null; return; }
    const before = this.seen.get(first.requestId);
    const same = before && before.fingerprint === first.fingerprint;
    this.asking = {
      item: first, asks: same ? before.asks : 0, askedAt: 0, phase: 'over', voiced: '', firstVoicedAt: null,
      questionEndAt: null, answerFrom: Number.POSITIVE_INFINITY, declined: same ? before.declined : false,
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
      else this.voiceSpoke(event.delta);
    } else if (event.type === 'delegation') {
      this.endUtterance();
    }
  }

  /** The voice's own words: timing, and whether the question's closing words were said. Never read for the decision. */
  private voiceSpoke(delta: string): void {
    const at = this.now();
    this.lastOutputAt = at;
    // The person was answering and the voice replied: their utterance is over.
    const answering = this.utterance !== null && !this.utterance.void;
    this.endUtterance();
    const a = this.asking;
    if (!a) return;
    if (a.phase === 'asked' || a.phase === 'voicing') {
      a.phase = 'voicing';
      a.firstVoicedAt ??= at;
      a.voiced = `${a.voiced}${delta}`.slice(-VOICED_MAX_CHARS);
      // The whole question, as Clubhouse wrote it, must have been said: its action and its closing words.
      if (plain(a.voiced).endsWith(plain(a.item.question))) {
        a.phase = 'listening';
        a.questionEndAt = at;
        const playback = a.firstVoicedAt + (a.voiced.length * 1000) / SPOKEN_CHARS_PER_SECOND;
        a.answerFrom = Math.max(at + OUTPUT_QUIET_MS, playback);
      }
      return;
    }
    // Anything the voice says after the question (punctuation aside) means it is no longer the last thing heard.
    if (a.phase === 'listening' && !answering && plain(delta) !== '') a.phase = 'over';
  }

  /** The person's microphone transcript. */
  private heard(delta: string): void {
    const at = this.now();
    // More words while a yes waits out its grace: it was not a clear yes after all.
    if (this.pendingYes) {
      this.dropPendingYes();
      this.answerTaken = false;
    }
    let u = this.utterance;
    if (!u) {
      this.answerTaken = false;
      const a = this.asking;
      const end = a?.questionEndAt ?? null;
      const valid = !!a && a.phase === 'listening' && end !== null && at >= a.answerFrom
        && at - this.lastOutputAt >= OUTPUT_QUIET_MS && at - a.answerFrom <= LISTEN_WINDOW_MS;
      // Speaking over the question ends it, and so does speech that doesn't count while listening (over the
      // line's playback, echo, or late): a later "do it" can never stand for what was said before it.
      if (a && (a.phase === 'asked' || a.phase === 'voicing' || (a.phase === 'listening' && !valid))) a.phase = 'over';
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
    if (!a || a.phase !== 'listening' || u.void || a.questionEndAt === null) return;
    a.phase = 'over';
    if (this.now() - a.answerFrom > LISTEN_WINDOW_MS) return;
    const verdict = classifyConsent(u.text);
    if (verdict === 'other') return;
    // Only a short, pure answer is held back from the Dispatcher; anything more is passed on as the person said it.
    this.answerTaken = verdict === 'yes' || isPureNo(u.text);
    a.declined = true; // answered: never asked again on this call, whatever comes of it
    this.remember(a);
    if (verdict === 'no') {
      this.say(LEAVE_LINE);
      return;
    }
    const binding = { agentId: a.item.agentId, requestId: a.item.requestId, fingerprint: a.item.fingerprint };
    const evidence = { askedAt: a.askedAt, questionSpokenEndAt: a.questionEndAt };
    this.pendingYes = { binding, evidence, timer: this.setTimer(() => this.confirmYes(), CONFIRM_GRACE_MS) };
  }

  private dropPendingYes(): void {
    if (!this.pendingYes) return;
    this.clearTimer(this.pendingYes.timer);
    this.pendingYes = null;
  }

  /** The grace passed with no more words from the person: the gate checks everything again and answers. */
  private confirmYes(): void {
    const pending = this.pendingYes;
    this.pendingYes = null;
    if (!pending || this.stopped) return;
    void this.gate.approve(this.call, pending.binding, pending.evidence)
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
