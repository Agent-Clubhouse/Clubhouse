/**
 * #5640 D2 hand-off (voice-group-v1 §21): a Dispatcher on a group call offers
 * the other participant the floor. The pieces both computers share:
 *
 * - GroupOfferWatch: the leg's own computer counts every voice transcript
 *   character it has sent on a session, and after the offered delegation's
 *   final answer has been handed to the provider session, watches for the
 *   first voice delta and pins the offer to where that delta began.
 * - The tool binding: voice_offer_floor reaches the one live group leg on
 *   this computer with the offer turned on, through the bridge that runs it.
 *   It takes no call, agent, host, target or text.
 *
 * Nothing here logs, and nothing here carries words: positions, ids and kinds.
 */
import { VOICE_BROKER_DELTA_MAX_CHARS } from '../../../../shared/voice-broker';
import { REMOTE_VOICE_TRANSCRIPT_MAX_CHARS } from '../../../../shared/voice-remote';

/** After the offered answer is handed over, the first voice delta must come within this, or the offer lapses. */
export const GROUP_OFFER_WATCH_MS = 10_000;
/** An approval (ruling 6) can carry an offer for this long, whatever else happens. */
export const GROUP_OFFER_ISSUANCE_MS = 5 * 60_000;
/** The pinned reply must open within this of the offer arriving. */
export const GROUP_OFFER_OPEN_WAIT_MS = 30_000;
/**
 * Not set by the contract: how recently a voice delta must have been sent for
 * the leg to count as speaking, when a cue arrives (§21 "refuses a cue while
 * its leg is speaking"). No provider event says a reply has ended.
 */
export const GROUP_LEG_SPEAKING_MS = 1_500;

/**
 * The two 4,000-character cuts a delta passes (the leg's computer's, then the
 * primary's) must be equal, or the two counts can't agree: every offer lapses.
 */
export function groupOfferCutsEqual(sent = VOICE_BROKER_DELTA_MAX_CHARS, read = REMOTE_VOICE_TRANSCRIPT_MAX_CHARS): boolean {
  return sent === read;
}

/** What a leg's computer sends once the offered answer has started speaking. */
export interface GroupOfferPin {
  delegationId: string;
  voiceAt: number;
}

/**
 * One leg session's voice-character count and offer watch. A new session
 * makes a new one (it starts at 0). Callers report, in the order they happen:
 * every voice delta actually sent (after their own cut), every hand-over to
 * the provider session, and the person speaking on that leg.
 */
export class GroupOfferWatch {
  private chars = 0;
  /** A spoken hand-over (an answer or an announcement) has had no voice delta since. */
  private unspoken = false;
  private watching: { delegationId: string; until: number } | null = null;
  private lastVoiceAt: number | null = null;

  constructor(private readonly now: () => number = Date.now) {}

  /** Voice characters sent on this session so far. */
  get sent(): number { return this.chars; }

  /**
   * A `speaker: 'voice'` delta of `length` UTF-16 units was sent. Returns the
   * offer to send right after it, at most once; null otherwise.
   */
  voiceSent(length: number): GroupOfferPin | null {
    if (!(length > 0)) return null;
    const start = this.chars;
    this.chars += length;
    this.unspoken = false;
    this.lastVoiceAt = this.now();
    const watch = this.watching;
    this.watching = null;
    if (!watch || this.now() > watch.until) return null;
    return { delegationId: watch.delegationId, voiceAt: start };
  }

  /**
   * Something was given to the provider session itself. `spoken`: an answer
   * or an announcement (meant to be spoken); `silent`: a relay, a cue, or a
   * declined delegation's closing line. `offerFor` names the delegation whose
   * final answer this is, when its Dispatcher offered the floor.
   */
  handedOver(kind: 'spoken' | 'silent', offerFor?: string): void {
    // Anything else handed to the session stops the watch: the offer lapses.
    this.watching = null;
    if (offerFor !== undefined && kind === 'spoken') {
      // Something handed over earlier hasn't started speaking yet: the next voice may be it, so the offer lapses.
      const earlier = this.unspoken;
      this.unspoken = true;
      if (!earlier) this.watching = { delegationId: offerFor, until: this.now() + GROUP_OFFER_WATCH_MS };
      return;
    }
    if (kind === 'spoken') this.unspoken = true;
  }

  /** The person spoke on this leg: the watch stops and the offer lapses. */
  personSpoke(): void {
    this.watching = null;
    this.lastVoiceAt = null;
  }

  /** The leg counts as speaking: a voice delta was sent within GROUP_LEG_SPEAKING_MS and the person hasn't spoken since. */
  get speaking(): boolean {
    return this.lastVoiceAt !== null && this.now() - this.lastVoiceAt < GROUP_LEG_SPEAKING_MS;
  }
}

/** A live group leg on this computer with the offer turned on, as the tool reaches it. */
export interface GroupOfferLeg {
  /** This computer's Dispatcher chat agent id, which alone may offer on this leg. */
  dispatcherId(): string | null;
  /**
   * Bind the offer to the Dispatcher's one open chat turn, which the voice
   * bridge has mapped to a live delegation of this leg. False when it can't.
   */
  offerFloor(): boolean;
}

type GroupOfferSource = () => readonly GroupOfferLeg[];

const sources = new Map<'group' | 'broker', GroupOfferSource>();

/** The group call coordinator ('group', this computer's own leg) and the broker ('broker', a paired computer's leg) list their legs. */
export function setGroupOfferSource(name: 'group' | 'broker', source: GroupOfferSource | null): void {
  if (source) sources.set(name, source);
  else sources.delete(name);
}

/**
 * voice_offer_floor: exactly one live group leg on this computer with the
 * offer turned on, whose Dispatcher is the caller, and its bridge binds the
 * offer to that Dispatcher's one open turn. Anything else is false, alike.
 */
export function offerFloorByTool(agentId: string): boolean {
  const legs: GroupOfferLeg[] = [];
  for (const source of sources.values()) {
    try {
      legs.push(...source());
    } catch {
      // telemetry-exempt: a source that can't list its legs offers none; the tool answers with the one refusal.
    }
  }
  if (legs.length !== 1) return false;
  const [leg] = legs;
  try {
    const dispatcher = leg.dispatcherId();
    return !!dispatcher && dispatcher === agentId && leg.offerFloor();
  } catch {
    // telemetry-exempt: the leg ended while it was asked; the tool answers with the one refusal.
    return false;
  }
}

/** Tests only. */
export function _resetGroupOfferSourcesForTesting(): void {
  sources.clear();
}
