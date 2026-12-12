/**
 * Hanging up by voice: the person says they want to end the call, and the
 * call ends the same way the red button ends it (stopVoiceSession), so the
 * transcript, its summary and the call card always follow.
 *
 * GPT-Live gives a client no tools, only delegations, so the request comes
 * as a delegation: the bridge offers each one here first (its endCall
 * option), and a hang-up is consumed instead of going on. This can only
 * drop a delegation and speak on it. It has no port: it can't send anything
 * to an agent, and it can't approve, allow or answer anything Clubhouse asks.
 *
 * - Nothing waiting: a short goodbye, then the end, once. Closing
 *   pleasantries before it ("Awesome, thanks. Hang up.") don't change that.
 * - A hang-up as the last sentence after other words: it asks whether to
 *   hang up, naming those words (unclearHangUpLine), answered the same way
 *   as below. A negation, condition or question is never a hang-up.
 * - A request still waiting on its answer, or something waiting on the
 *   person: it says so and asks whether to hang up anyway. Only the
 *   person's own next words, read from the microphone transcript (never
 *   the delegation), can confirm. A plain yes ends the call; anything else,
 *   or END_CALL_CONFIRM_MS of nothing, lets the question lapse.
 */
import type { VoiceBackendSession, VoiceEvent } from './backend';
import { appLog } from '../log-service';

/** What the voice model is told; appended to the voice instructions. Kept with the shared delegation rules. */
export { END_CALL_INSTRUCTION } from './voice-delegation';

/** Kept to one word (#5479): the call ends once it has played, so a longer line only holds the call open. */
export const GOODBYE_LINE = 'Bye!';
export const WAITING_REQUEST_LINE = "I'm still waiting on the answer to your last request. Should I hang up anyway?";
export const WAITING_PERSON_LINE = 'Something in Clubhouse is still waiting on you. Should I hang up anyway?';
export const STAYING_LINE = "Okay, I'm still here.";
/** The longest part of their earlier words a question about hanging up repeats. */
export const UNCLEAR_REST_MAX_CHARS = 120;
/**
 * Asked when a hang-up came after other words: it names those words, so they
 * are never dropped silently. A yes hangs up without them; a no sends them on
 * as the request; anything else keeps the call and goes on as usual.
 */
export function unclearHangUpLine(rest: string): string {
  const clipped = rest.length <= UNCLEAR_REST_MAX_CHARS ? rest : `${rest.slice(0, UNCLEAR_REST_MAX_CHARS).replace(/\s+\S*$/, '')}…`;
  return `You also said "${clipped}". Do you want me to hang up now, without doing that?`;
}
/** How long "hang up anyway?" stays open. */
export const END_CALL_CONFIRM_MS = 10_000;
/**
 * Time for the goodbye to be heard before the call ends when no playback-drain
 * signal is wired, and the floor before a drain can end it. GOODBYE_LINE is one
 * word, so this and the cap stay short (#5479): the call ends about as soon as
 * the goodbye has played, even when the caller never reports the drain.
 */
export const GOODBYE_GRACE_MS = 1_500;
/** Safety cap while waiting for the goodbye audio to finish playing before ending the call. */
export const GOODBYE_CAP_MS = 4_000;
/** How long the person's words to "hang up anyway?" are collected after they go quiet. */
export const CONFIRM_INPUT_QUIET_MS = 2_500;

/** Lower case words, without punctuation. */
function words(text: string): string {
  return text.toLowerCase().replace(/[’`]/g, "'").replace(/[^a-z' ]+/g, ' ').replace(/\s+/g, ' ').trim();
}

/** Longest first, so "for now" goes before "now" could leave "for". */
const POLITE = [
  'ok', 'okay', 'alright', 'all right', 'right', 'great', 'cool', 'thanks', 'thank you', 'please', 'so', 'well', 'now', 'then', 'for now',
  // Closing pleasantries before a goodbye (#5375): "Awesome. Thank you. Hang up" is a plain hang-up.
  'awesome', 'perfect', 'excellent', 'wonderful', 'nice', 'good', 'sounds good', 'got it', 'all good', 'cheers',
  'thanks so much', 'thank you so much', 'appreciate it', 'much appreciated',
]
  .sort((a, b) => b.length - a.length);
const HANG_UP = new Set([
  'bye', 'bye bye', 'goodbye', 'good bye', 'bye now',
  'hang up', 'you can hang up', 'end the call', 'end this call', 'end call', 'stop the call',
  "that's all", 'that is all', "that's it", 'that is it', 'talk to you later', 'talk later',
]);
/** A sentence that is only an acknowledgement, said before a goodbye: "Yeah. Bye." */
const ACK = new Set(['yes', 'yeah', 'yep', 'yup', 'sure']);
/** Closings that end a call only as one sentence among others before a goodbye. */
const CLOSING = new Set(["i think that's it", 'i think that is it', "i think that's all", 'i think that is all']);
const YES = new Set(['yes', 'yeah', 'yep', 'yup', 'sure', 'do it', 'hang up', 'hang up anyway', 'yes hang up', 'yes hang up anyway', 'end it', 'yes end it', 'yes end the call', 'go ahead']);

/** The utterance without polite words at either end. */
function core(text: string): string {
  let w = words(text);
  for (let changed = true; changed && w;) {
    changed = false;
    for (const p of POLITE) {
      if (w === p) return '';
      // After each strip, start again from the longest: "thanks so much" before "thanks".
      if (w.startsWith(`${p} `)) { w = w.slice(p.length + 1); changed = true; break; }
      if (w.endsWith(` ${p}`)) { w = w.slice(0, -p.length - 1); changed = true; break; }
    }
  }
  return w;
}

/** One phrase that is a hang-up: "okay, bye", "hang up please", "that's all, thanks". */
function isHangUpPhrase(text: string): boolean {
  const c = core(text);
  return !!c && (HANG_UP.has(c) || /^(?:that's all|that is all|that's it|that is it) (?:thanks |thank you )?(?:bye|goodbye|good bye)$/.test(c));
}

/** Words that make a hang-up phrase a negation, a condition or a question: never a hang-up. */
const NOT_A_HANG_UP = new RegExp([
  "\\b(?:don't|dont|do not|not|never|no|wait|if|unless|until|before|after|when|once|should|shall|could|would|did|why|how|cannot)\\b",
  // Every n't contraction, with or without the apostrophe.
  "\\b(?:can|won|isn|aren|wasn|weren|didn|doesn|don|shouldn|couldn|wouldn|haven|hasn|hadn|mustn|needn|ain)'?t\\b",
].join('|'));

function sentencesOf(text: string): string[] {
  return text.split(/[.!;]+/).map((s) => s.trim()).filter(Boolean);
}

/**
 * Sentences, split at commas too: how a transcription punctuates the same
 * words ("Okay, that's it for now, bye" or "Okay. That's it for now. Bye.")
 * must not decide whether they are a hang-up (#5479).
 */
function partsOf(text: string): string[] {
  return text.split(/[.!;,]+/).map((s) => s.trim()).filter(Boolean);
}

/** A sentence that adds nothing to a goodbye: polite words, a plain acknowledgement, a closing or a goodbye itself. */
function isClosing(sentence: string): boolean {
  const c = core(sentence);
  return c === '' || ACK.has(c) || CLOSING.has(c) || isHangUpPhrase(sentence);
}

/**
 * The whole utterance is a hang-up: one hang-up phrase, or sentences that
 * are each only a closing, ending with a hang-up ("Yeah. Bye.", "Thanks,
 * that is all. Hang up."). A negation, condition or question in a longer
 * one makes it none.
 */
export function isHangUp(text: string): boolean {
  if (isHangUpPhrase(text)) return true;
  if (text.includes('?') || NOT_A_HANG_UP.test(words(text))) return false;
  const parts = partsOf(text);
  const last = parts.pop() ?? '';
  // "Yes, that's it" answers a question: it confirms, it doesn't say goodbye (#5480 review).
  if (/^(?:that's|that is) (?:it|all)$/.test(core(last)) && parts.some((p) => ACK.has(core(p)))) return false;
  return parts.length > 0 && isHangUpPhrase(last) && parts.every(isClosing);
}

/**
 * A hang-up said as its own last sentence after other words ("Check the
 * build. Hang up."): maybe the whole of what they meant, maybe not, so it is
 * asked about rather than guessed. Returns the earlier words, or null when it
 * isn't one. A negation, condition or question anywhere ("Not yet. Hang up?",
 * "If it passes. Then hang up.") is never one: it goes on as a request.
 */
export function unclearHangUp(text: string): string | null {
  if (isHangUp(text) || text.includes('?') || NOT_A_HANG_UP.test(words(text))) return null;
  const sentences = sentencesOf(text);
  const last = sentences.pop() ?? '';
  if (sentences.length === 0 || !isHangUpPhrase(last)) return null;
  const rest = sentences.filter((s) => !isClosing(s)).join('. ');
  return rest || null;
}

/** The whole utterance is a plain yes to "hang up anyway?". */
export function isConfirmYes(text: string): boolean {
  const c = core(text);
  return !!c && YES.has(c);
}

export interface VoiceEndCallDeps {
  /** Requests still waiting on their answer. */
  pendingRequests(): number;
  /** Whether anything waits on the person in Clubhouse. */
  waitingOnPerson(): boolean;
  /** The red button's own end: stopVoiceSession('stopped', this session's id). */
  end(): void;
  /**
   * When provided, called once when the goodbye begins: the call waits for
   * playbackDrained() instead of GOODBYE_GRACE_MS, capped at GOODBYE_CAP_MS.
   * Omitted for callers without a playback-drain signal (keeps GOODBYE_GRACE_MS).
   */
  onGoodbyeStarted?: () => void;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
}

export class VoiceEndCall {
  private ending = false;
  private ended = false;
  private floorElapsed = false;
  private drainPending = false;
  /** An open "hang up?" question; `rest` is the earlier words an unclear hang-up named. */
  private confirm: { timer: unknown; rest: string | null } | null = null;
  /** The person's words since they last started speaking, from the microphone transcript. */
  private heard = '';
  private confirmInputTimer: unknown = null;
  private floorTimer: unknown = null;
  private endTimer: unknown = null;
  private readonly offs: Array<() => void> = [];
  private readonly setTimer: (fn: () => void, ms: number) => unknown;
  private readonly clearTimer: (handle: unknown) => void;

  constructor(private readonly session: Pick<VoiceBackendSession, 'answer' | 'onEvent' | 'onClosed'>, private readonly deps: VoiceEndCallDeps) {
    this.setTimer = deps.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
    this.clearTimer = deps.clearTimer ?? ((h) => clearTimeout(h as ReturnType<typeof setTimeout>));
    this.offs.push(session.onEvent((event) => this.onEvent(event)));
    this.offs.push(session.onClosed(() => this.stop()));
  }

  /** True once the call is ending by voice. */
  get isEnding(): boolean { return this.ending; }

  /**
   * The goodbye audio finished playing: end the call now once the GOODBYE_GRACE_MS
   * floor has elapsed (or as soon as it elapses if drain arrived earlier).
   * Stray, premature or duplicate calls are ignored.
   */
  playbackDrained(): void {
    if (!this.ending || this.ended) return;
    if (!this.floorElapsed) {
      this.drainPending = true;
      return;
    }
    this.finishEnd('drain');
  }

  /**
   * The bridge's endCall option: offered every delegation first. True means
   * it is consumed here (never sent on); false leaves it to the bridge. A
   * string leaves it to the bridge with those words as the request instead:
   * the earlier words of an unclear hang-up, after the person said no to it.
   */
  delegated(delegationId: string, request: string): boolean | string {
    if (this.ending) { this.decision('consumed', 'already_ending'); return true; }
    if (this.confirm) {
      // The answer to "hang up anyway?" is read from the microphone, not from the request.
      const yes = isConfirmYes(this.heard);
      const rest = this.confirm.rest;
      this.lapse();
      if (yes) { this.decision('consumed', 'person_confirmed'); this.goodbye(delegationId); return true; }
      // Any other request: the question lapses. A "no" to an unclear hang-up sends its earlier words on as
      // the request; any other "no" is only acknowledged; anything else goes on as usual.
      if (isNo(this.heard)) {
        if (rest !== null) { this.decision('refused', 'person_declined_forward'); return rest; }
        this.decision('consumed', 'person_declined');
        this.say(delegationId, STAYING_LINE);
        return true;
      }
      this.decision('refused', 'confirmation_not_yes');
      return false;
    }
    if (!isHangUp(request)) {
      const rest = unclearHangUp(request);
      if (rest !== null) { this.ask(delegationId, 'unclear_hang_up', unclearHangUpLine(rest), rest); return true; }
      this.decision('refused', 'not_hang_up');
      return false;
    }
    const waitingRequest = this.deps.pendingRequests() > 0;
    if (waitingRequest || this.deps.waitingOnPerson()) {
      this.ask(delegationId, waitingRequest ? 'pending_request' : 'waiting_on_person', waitingRequest ? WAITING_REQUEST_LINE : WAITING_PERSON_LINE);
      return true;
    }
    this.decision('consumed', 'hang_up');
    this.goodbye(delegationId);
    return true;
  }

  /** Ask whether to hang up; only the person's own next words, from the microphone, answer it. */
  private ask(delegationId: string, reason: string, question: string, rest: string | null = null): void {
    this.decision('deferred', reason);
    this.heard = '';
    this.confirm = { rest, timer: this.setTimer(() => {
      this.decision('refused', 'confirmation_expired');
      this.lapse();
    }, END_CALL_CONFIRM_MS) };
    this.say(delegationId, question);
  }

  private decision(outcome: 'consumed' | 'refused' | 'deferred', reason: string): void {
    appLog('voice:end-call', 'info', 'Voice end-call decision', { meta: { outcome, reason } });
  }

  stop(): void {
    this.ended = true;
    for (const off of this.offs.splice(0)) off();
    this.lapse();
    if (this.floorTimer !== null) { this.clearTimer(this.floorTimer); this.floorTimer = null; }
    if (this.endTimer !== null) { this.clearTimer(this.endTimer); this.endTimer = null; }
  }

  private onEvent(event: VoiceEvent): void {
    if (event.type === 'speech_started') { this.clearConfirmInput(); this.heard = ''; return; }
    if (event.type !== 'transcript' || event.speaker !== 'person') return;
    this.heard += event.delta;
    if (!this.confirm || !this.heard.trim()) return;
    // There is no utterance-finished event. A delegation resolves it immediately;
    // otherwise collect input fragments for a quiet grace interval. Voice output
    // (including our own confirmation question) never confirms or lapses anything.
    this.clearConfirmInput();
    this.confirmInputTimer = this.setTimer(() => {
      this.confirmInputTimer = null;
      if (!this.confirm) return;
      const yes = isConfirmYes(this.heard);
      this.decision(yes ? 'consumed' : 'refused', yes ? 'person_confirmed' : 'confirmation_not_yes');
      this.lapse();
      if (yes && !this.ending) { this.ending = true; this.finishEnd('confirmed'); }
    }, CONFIRM_INPUT_QUIET_MS);
  }

  private clearConfirmInput(): void {
    if (this.confirmInputTimer === null) return;
    this.clearTimer(this.confirmInputTimer);
    this.confirmInputTimer = null;
  }

  private lapse(): void {
    this.clearConfirmInput();
    if (!this.confirm) return;
    this.clearTimer(this.confirm.timer);
    this.confirm = null;
  }

  private goodbye(delegationId: string): void {
    if (this.ending || this.ended) return;
    this.say(delegationId, GOODBYE_LINE);
    this.endAfterGoodbye();
  }

  /**
   * The one end: once, after playback drains (floored at GOODBYE_GRACE_MS and
   * capped at GOODBYE_CAP_MS), or after GOODBYE_GRACE_MS without a drain hook.
   */
  private endAfterGoodbye(): void {
    if (this.ending || this.ended) return;
    this.ending = true;
    if (this.deps.onGoodbyeStarted) {
      this.floorElapsed = false;
      this.drainPending = false;
      try {
        this.deps.onGoodbyeStarted();
      } catch {
        // telemetry-exempt: the safety cap still ends the call.
      }
      this.floorTimer = this.setTimer(() => {
        this.floorTimer = null;
        this.floorElapsed = true;
        if (this.drainPending) this.finishEnd('drain');
      }, GOODBYE_GRACE_MS);
      this.endTimer = this.setTimer(() => {
        this.endTimer = null;
        this.finishEnd('cap');
      }, GOODBYE_CAP_MS);
      return;
    }
    this.endTimer = this.setTimer(() => {
      this.endTimer = null;
      this.finishEnd('grace');
    }, GOODBYE_GRACE_MS);
  }

  /**
   * `after` says what let the call end: the goodbye played ('drain'), the cap
   * ran out ('cap'), the fixed grace without a drain hook ('grace'), or the
   * person's spoken yes ('confirmed'). Logged so a spoken hang-up is told apart
   * from the end button, which ends with the same reason (#5479).
   */
  private finishEnd(after: 'drain' | 'cap' | 'grace' | 'confirmed'): void {
    if (this.ended) return;
    this.ended = true;
    appLog('voice:end-call', 'info', 'Voice hang-up ending the call', { meta: { after } });
    if (this.floorTimer !== null) { this.clearTimer(this.floorTimer); this.floorTimer = null; }
    if (this.endTimer !== null) { this.clearTimer(this.endTimer); this.endTimer = null; }
    this.deps.end();
  }

  private say(delegationId: string, line: string): void {
    try {
      this.session.answer(delegationId, line, 'final');
    } catch {
      // telemetry-exempt: the session ended or isn't attached; the end (if any) still runs.
    }
  }
}

const NO = new Set(['no', 'nope', 'no thanks', 'wait', 'not yet', "don't", 'dont', 'no wait', 'never mind', 'keep going', 'stay']);
function isNo(text: string): boolean {
  const c = core(text);
  return !!c && NO.has(c);
}
