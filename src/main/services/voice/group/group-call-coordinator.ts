/**
 * A group voice call (#5189): one person, at most two Dispatchers, one call.
 *
 * - Consent first: prepare() lists every destination (host, provider, who
 *   hears the audio, voice, price) and the cap. start() takes only that exact,
 *   one-time confirmation, and is refused if any destination changed since.
 *   No session is made, so no audio leaves the device, before that.
 * - Each participant is a leg made by its host's own backend, credentials and
 *   configured voice (GroupLegSource), wrapped in a FloorGatedSession that
 *   the host's existing Dispatcher bridge runs on.
 * - Every live participant hears the person (the snapshot's `hearsMic`), a
 *   muted one too. One Dispatcher is heard at a time (GroupFloor): the one
 *   the person names, else the one whose topic it is, else the last speaker,
 *   else call order (`addressedId`, an indicator), or the one the person
 *   picks. The person speaking takes the floor and stops whoever is heard.
 *   Within one exchange the floor passes at most twice, within about 20 s;
 *   more needs the person to speak again. Replies wait in line; the person
 *   can interrupt, pick who goes next, or mute a participant. The person's
 *   words are kept from one leg only, so they appear once.
 * - One transient transcript, attributed per participant (GroupTranscript).
 * - A dropped connection pauses that leg only: its held replies are dropped
 *   and its session is gone (no audio, no billing). Rejoining makes a fresh
 *   session, only if the host's destination still matches what was confirmed.
 *   Ending one leg leaves the other; ending all ends every session.
 * - Add (#5189 v1's entry): during a live 1:1 call with this computer's
 *   Dispatcher, or a group call with room, the person confirms one more
 *   destination. The new leg is opened FIRST; only once it has answered is the
 *   1:1 session adopted in place as the primary leg (same session, same call
 *   id, its words seeding the transcript). If the new leg is refused or fails,
 *   nothing else changes: the 1:1 call goes on as it was.
 * - A leg whose connection drops pauses for GROUP_CALL_LEAVE_GRACE_MS, then
 *   leaves with a "left" notice; the call goes on. The primary's own leg
 *   leaving, or being ended, ends the call.
 * - Every snapshot change bumps `seq`; while active the snapshot is resent
 *   every GROUP_CALL_SNAPSHOT_KEEPALIVE_MS with the same seq.
 * - A cap ends the whole call.
 * - Nothing here approves anything. A group leg is never given a consent
 *   arbiter: approvals stay taps on the host-backed card, and neither speech,
 *   transcript text nor another participant's reply can answer one.
 */
import { VOICE_STANDBY_END_MINUTES, isVoiceMediaOffer, type VoiceMediaOffer, type VoiceTranscriptTurn } from '../../../../shared/voice';
import {
  GROUP_CALL_CATCH_UP_MAX_CHARS, GROUP_CALL_NO_CAP_S, GROUP_CALL_LEAVE_GRACE_MS, GROUP_CALL_MAX_PARTICIPANTS, GROUP_CALL_NOTICES_MAX,
  GROUP_CALL_SNAPSHOT_KEEPALIVE_MS, GROUP_LOCAL_HOST_ID, type GroupCallNotice,
  type GroupCallCandidate, type GroupCallErrorCode, type GroupCallStartedView, type GroupCallConsentRequest, type GroupCallEndReason, type GroupCallSnapshot, type GroupPickScope, type GroupCallRelayOffer,
  GROUP_CALL_RELAY_BUDGET, GROUP_CALL_RELAY_CONSENT_MAX_AGE_MS, GROUP_CALL_RELAY_FROM_MAX_CHARS, GROUP_CALL_RELAY_MAX_CHARS, groupRelayLine,
  type GroupParticipantStatus, type GroupParticipantView,
} from '../../../../shared/voice-group';
import { randomBytes, timingSafeEqual } from 'crypto';
import { appLog } from '../../log-service';
import type { VoiceBackendClosed, VoiceBackendSession } from '../backend';
import { GroupFloor, type FloorEffects } from './group-floor';
import { FloorGatedSession, type GroupLegEvent, type GroupLegSource } from './group-leg';
import { GroupLegRefused, offersRemotely, screensRemotely } from './group-remote-leg';
import { GROUP_OFFER_ISSUANCE_MS, GROUP_OFFER_OPEN_WAIT_MS, groupOfferCutsEqual, type GroupOfferLeg, type GroupOfferPin } from './group-offer';
import { VOICE_BROKER_GROUP_DELEGATION_WAIT_MS } from '../../../../shared/voice-broker';
import { GroupTranscript } from './group-transcript';
import { groupEchoVerdict } from './group-echo';
import { isHangUp } from '../voice-end-call';

const NS = 'voice:group';

/**
 * #5654: after the person's own goodbye, the longest the call waits for the
 * closing reply to play before every leg ends. Counted from their last words,
 * so a reply that starts late still gets heard.
 */
export const GROUP_GOODBYE_CAP_MS = 6_000;

/** What a refused or failed Add says; the code says why. */
const ADD_REFUSED_TEXT = 'That Dispatcher could not join the call.';
/** The live 1:1 call runs on another provider than this computer's leg would (the setting changed during the call). */
/** An Add to a 1:1 call this close to its own time limit is refused: the new leg would be billed for seconds. */
const UPGRADE_MIN_LEFT_S = 30;
const TOO_LITTLE_LEFT_TEXT = 'This call is about to reach its time limit, so a Dispatcher can\'t be added. Call again to add one.';
const PROVIDER_CHANGED_TEXT = 'This call uses a different voice provider than this computer is set to now. End it and call again to add a Dispatcher.';

export class GroupCallError extends Error {
  constructor(readonly code: GroupCallErrorCode, message: string) {
    super(message);
    this.name = 'GroupCallError';
  }
}

/** What runs a host's Dispatcher on a leg. It must not give the leg spoken approvals. */
export interface GroupLegBridge {
  stop(): Promise<void>;
  /**
   * #5640 D2 hand-off: voice_offer_floor binds to the Dispatcher's one open
   * chat turn, mapped to a live delegation of this leg (VoiceDispatcherBridge
   * offerFloor). Absent: this leg never offers the floor.
   */
  offerFloor?(): boolean;
}

/**
 * Ruling 6, for a leg bridged on this computer: may this delegation, with the
 * person's words it carries, go to the leg's Dispatcher? The bridge passes it
 * as VoiceBridgeOptions.screen; a refused delegation is already closed.
 */
export type GroupDelegationScreen = (delegationId: string, words: string) => boolean | Promise<boolean>;

/** Which leg, and which (re)join of it, a bridge serves. */
export interface GroupLegKey {
  legId: string;
  hostId: string;
  epoch: number;
  /** `legId#epoch`: unique for the call's life. */
  key: string;
}

/** Default drain watchdog: the floor is freed after this long with no words from its holder. */
export const GROUP_DRAIN_WATCHDOG_MS = 15_000;

/**
 * The longest an ended call holds the voice slot for its teardown (bridges
 * stopping, opens and drains still in flight). Past it the slot is released
 * anyway; a session that arrives later is still closed, never attached or heard.
 */
export const GROUP_TEARDOWN_BOUND_MS = 15_000;

/** A live 1:1 call an Add can upgrade in place. */
export interface GroupUpgradable {
  sessionId: string;
  /** The voice provider it runs on, when known (null or absent: not known). An Add is refused unless it is this computer's leg's provider. */
  providerId?: string | null;
  /** Its words so far, redacted, for the catch-up. */
  turns: () => VoiceTranscriptTurn[];
  /**
   * Seconds left before the 1:1 call's own time limit ends it, or null/absent
   * for none. No source sets one today (a phone call has no time limit,
   * voice-broker-v1 Delta 1).
   * The group call it becomes ends then too, and its confirmation says so.
   */
  remainingS?: () => number | null;
}

/** A group call's limit: what is left of the call it upgrades, if that has one. Refused with too little left. Null: none. */
function capWithin(capS: number | null, upgradable: GroupUpgradable): number | null {
  const left = upgradable.remainingS?.() ?? null;
  if (left === null) return capS;
  if (left < UPGRADE_MIN_LEFT_S) throw new GroupCallError('not_upgradable', TOO_LITTLE_LEFT_TEXT);
  return Math.min(capS ?? Infinity, Math.floor(left));
}

/** A limit as the wire carries it: the placeholder when there is none (contract §14). */
const wireCap = (capS: number | null): number => capS ?? GROUP_CALL_NO_CAP_S;

/** The 1:1 call's session, taken over by the group call. */
export interface GroupAdopted {
  session: VoiceBackendSession;
  turns: VoiceTranscriptTurn[];
  /** The Dispatcher's call background the 1:1 call was started with: its group instructions keep it. */
  background?: string;
  /** The voice slot the 1:1 call held; the group call lets it go when it ends, saying why. */
  release: (reason?: GroupCallEndReason) => void;
}

/** This computer's billing meter for its own leg (the VoiceUsageMeter the 1:1 call uses). */
export interface GroupLegMeter {
  setMode(mode: 'active' | 'standby'): void;
  stop(): void;
}

export interface GroupCallDeps {
  isEnabled: () => boolean;
  /**
   * Meter a leg billed on this computer, started now; null for a leg billed
   * elsewhere (a paired computer meters its own). `onStandbyEnd` ends the call
   * when the meter's standby limit passes.
   */
  meter?: (leg: { legId: string; hostId: string; providerId: string }, onStandbyEnd: () => void) => GroupLegMeter | null;
  /**
   * Read a host's destination afresh (a paired computer's catalog) just
   * before an Add, so the confirmation is checked against what that host
   * says now, not what was listed earlier.
   */
  refresh?: (hostId: string) => Promise<void>;
  /** Override the quiet end (VOICE_STANDBY_END_MINUTES) (tests). */
  quietEndMs?: number;
  /** #5654: how long after the person's goodbye the call waits for a closing reply. Tests only; GROUP_GOODBYE_CAP_MS otherwise. */
  goodbyeCapMs?: number;
  /**
   * This computer's Dispatcher is on and running. When it is not, a call
   * with this computer's leg in it ends (the leg has no Dispatcher behind it,
   * and its microphone must not stay live). Defaults to true.
   */
  localDispatcherAvailable?: () => boolean;
  /**
   * This computer's switch for a provider is on (Azure Voice Live has its
   * own). When it is off, a call with this computer's leg on that provider
   * ends. Defaults to true.
   */
  localProviderEnabled?: (providerId: string) => boolean;
  /** The live 1:1 call with this computer's Dispatcher, if there is one now. */
  upgradable?: () => GroupUpgradable | null;
  /** Take that call's session over, without hanging up. Null when it ended or is ending. */
  adopt?: (sessionId: string) => Promise<GroupAdopted | null>;
  /** Redact text before it leaves this computer (the catch-up, and a reply relayed to the other participant). */
  redact?: (text: string) => string;
  /** Override GROUP_CALL_LEAVE_GRACE_MS (tests). */
  leaveGraceMs?: number;
  /** Override GROUP_CALL_SNAPSHOT_KEEPALIVE_MS (tests). */
  keepaliveMs?: number;
  /** The Dispatchers that can join now, one source per host. */
  sources: () => readonly GroupLegSource[];
  /**
   * Run the host's Dispatcher bridge on a leg's gated session. `key` is unique
   * per (re)join, so a bridge keyed by it never collides with the one a fast
   * rejoin replaces; the replaced one has finished stopping before this runs.
   */
  bridge: (leg: GroupLegKey, session: VoiceBackendSession, screen?: GroupDelegationScreen) => GroupLegBridge;
  /**
   * How long the floor may stay with a participant with no words heard from it
   * before it counts as drained. Covers a drain report the renderer never sent.
   */
  drainWatchdogMs?: number;
  /** Override GROUP_TEARDOWN_BOUND_MS (tests). */
  teardownBoundMs?: number;
  /** Hold the one voice slot for the call (no other voice session meanwhile). Null when voice is busy. */
  reserve?: () => (() => void) | null;
  /**
   * After the slot is held and before any leg's backend is opened: wait for
   * whatever else still holds audio or billing to drain (a voice sample).
   */
  drainBeforeOpen?: () => Promise<void>;
  /** A length limit for every call, in seconds. Tests only: a group call has none of its own (#5649). */
  capS?: number;
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
  newId?: () => string;
  /** Phase 3: a fresh, unguessable relay token for each confirmation. Tests only. */
  newRelayToken?: () => string;
  log?: typeof appLog;
}

type Phase = 'connecting' | 'live' | 'paused' | 'left' | 'ended';

const gone = (phase: Phase): boolean => phase === 'ended' || phase === 'left';

interface Leg {
  id: string;
  order: number;
  /** The primary host's own leg: ending it, or it leaving, ends the call. */
  primary: boolean;
  /** It has been live at least once (so its end is a "left" notice). */
  wasLive: boolean;
  /** The paused leg's grace timer. */
  grace?: unknown;
  /** Why it last failed to connect, when its host said. */
  failCode?: GroupCallErrorCode;
  candidate: GroupCallCandidate;
  source: GroupLegSource;
  phase: Phase;
  gated?: FloorGatedSession;
  bridge?: GroupLegBridge;
  unsubscribe: Array<() => void>;
  /** Bumped on every (re)join, so a late event from an old session is ignored. */
  epoch: number;
  /** The last stop of this leg's session and bridge; a rejoin waits for it. */
  stopping?: Promise<void>;
  /** This computer's meter for it, while live. */
  meter?: GroupLegMeter;
  /** Its latest reply's words (for choosing by topic), and whether that reply is still going. */
  reply: string;
  replyOpen: boolean;
  /** Phase 3: that reply was relayed already, or will not be (the person spoke over it). */
  replyRelayed?: boolean;
  /** Phase 3: that reply's words as heard, unredacted, while a relay is on: at most RELAY_RAW_MAX, emptied once used. */
  relayRaw?: string;
  /** Phase 3: relayRaw lost its start (the reply ran past RELAY_RAW_MAX). */
  relayRawCut?: boolean;
  /**
   * #5640 D2 hand-off (§21): a paired computer's leg session was started with
   * `offerFloor: true`. This computer's own leg needs no start body: its
   * source says whether its provider takes the cue.
   */
  offerOn?: boolean;
  /** §21: voice characters received from this session so far, before any floor gating. */
  voiceChars?: number;
  /** §21: what became of this session's recent voice deltas, by start position: the reply it opened, or that it continued one or wasn't heard. */
  deltaFates?: Map<number, number | 'continued' | 'unheard'>;
  /** §21: replies opened so far; the open reply's number. */
  replyNo?: number;
  /** §21: this session's latest ruling-6 approval: the only thing an offer can use. */
  issuance?: { delegationId: string; epoch: number; personSeq: number; at: number; used: boolean };
}

/** §21: an offer of the floor recorded at the primary, not yet applied. */
interface LegOffer {
  legId: string;
  epoch: number;
  delegationId: string;
  voiceAt: number;
  /** The approval's personSeq. */
  personSeq: number;
  /** The reply it is pinned to (its number), or null until that reply opens. */
  replyNo: number | null;
  timer?: unknown;
}

/** §21: an applied offer's exchange, which an Interrupt or a failed cue may withdraw. */
interface AppliedOffer {
  target: string;
  epoch: number;
  token: string;
}

/** Per leg: its id and media answer, or failed when that leg could not connect. */
export type GroupCallStarted = GroupCallStartedView;

let idCounter = 0;
const defaultRelayToken = (): string => `r${randomBytes(18).toString('base64url')}`;
const RELAY_TOKEN = /^[A-Za-z0-9._:-]{1,128}$/;
const defaultId = (): string => `g${Date.now().toString(36)}${(++idCounter).toString(36)}`;

/** §21: how many recent voice deltas' fates a leg keeps, to pin an offer that names one of them. */
const DELTA_FATES_KEPT = 64;

/** Most of the person's current words, and of a reply, kept for choosing who answers. */
const PERSON_TEXT_MAX = 2_000;
/**
 * Phase 3: most of a reply kept for its relay. The whole of it is redacted
 * before the last GROUP_CALL_RELAY_MAX_CHARS are taken, so the relay's cut
 * can't split a secret its redaction knows by a prefix ("Bearer …",
 * "password: …", a PEM header).
 */
const RELAY_RAW_MAX = 16_000;
/**
 * Phase 3: a reply longer than RELAY_RAW_MAX lost its start, perhaps inside
 * a secret whose prefix is gone. Nothing within this many characters of that
 * cut is relayed (more than a PEM-encoded 8192-bit private key's body).
 */
const RELAY_CUT_GUARD = 8_000;
/** Shorter words don't count toward a topic. */
const TOPIC_WORD_MIN = 4;

/** A word of a longer Dispatcher name only counts as a name with this many letters or more. */
const NAME_WORD_MIN = 3;
/** Words that name a kind of computer or role, never one participant (unless it is the whole name). */
const GENERIC_NAME_WORDS: ReadonlySet<string> = new Set([
  'macbook', 'pro', 'mac', 'imac', 'pc', 'computer', 'laptop', 'desktop', 'dispatcher', 'the', 'and', 'for',
]);
function nameWord(w: string): boolean {
  return w.length >= NAME_WORD_MIN && !GENERIC_NAME_WORDS.has(w);
}
/** After the person's last words, how long a delegation naming no one waits for who is chosen. */
const DELEGATION_SETTLE_MS = 1_200;
/** The longest a delegation waits for the person to finish: then it is decided on what is known. */
const DELEGATION_HOLD_MAX_MS = 10_000;
/** A paired computer's leg waits VOICE_BROKER_GROUP_DELEGATION_WAIT_MS for the verdict: it is decided in time to arrive. */
const REMOTE_DELEGATION_HOLD_MAX_MS = VOICE_BROKER_GROUP_DELEGATION_WAIT_MS - 700;
/** After the person's last words, how long who is next has to start answering before others' replies may go. */
const GROUP_ANSWER_WAIT_MS = 6_000;

/** A delegation waiting on the person (ruling 6). */
interface DelegationHold {
  /** A name the person said while it waited: it stands for this delegation. */
  standing: string | null;
  /** The longest it waits from its arrival (DELEGATION_HOLD_MAX_MS by default). */
  maxMs?: number;
  /**
   * A paired computer's leg (1d): its yes is final once sent, so it is never
   * given before the person's words have settled (the same
   * DELEGATION_SETTLE_MS), named or not; unsettled at maxMs is a no.
   */
  remote?: boolean;
  /** How many yeses had been given when it arrived (`yeses`): it came after the current one when this is at least its `n`. */
  yesesAtArrival?: number;
  /** The delegation being judged: its yes is the approval an offer of the floor may use (§21). */
  delegationId?: string;
}

/** Lower-case words, letters and digits only. */
function words(text: string): string[] {
  return text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
}

/** Where `part` first appears in `said` as whole consecutive words, or -1. */
function indexOfWords(said: readonly string[], part: readonly string[]): number {
  if (part.length === 0) return -1;
  const wanted = part.join(' ');
  for (let i = 0; i + part.length <= said.length; i++) {
    if (said.slice(i, i + part.length).join(' ') === wanted) return i;
  }
  return -1;
}

/** Lower-case words with a possessive dropped ("Nova's", "Nova’s" are "nova"): spoken words and names alike. */
function nameWords(text: string): string[] {
  return words(text.replace(/['\u2019]s\b/giu, ''));
}

/**
 * Which participants `text` names, each with where its name first appears and
 * how many words matched. A name is a participant's whole Dispatcher name
 * (case aside, a possessive dropped: "Jo", "Mac", "Jo's Mac"), or one word of
 * a longer one of 3+ letters, not generic, that no other participant's name
 * shares. Never a computer's name. Whole words only.
 */
export function namedIn(text: string, labels: ReadonlyArray<{ id: string; label: string }>): Map<string, { at: number; length: number }> {
  const said = nameWords(text);
  const named = new Map<string, { at: number; length: number }>();
  if (said.length === 0) return named;
  const full = labels.map((l) => ({ id: l.id, words: nameWords(l.label) }));
  const key = (ws: readonly string[]): string => ws.join(' ');
  for (const l of full) {
    // Two participants with the same name: neither is named by it.
    const unique = full.every((o) => o === l || key(o.words) !== key(l.words));
    const at = unique ? indexOfWords(said, l.words) : -1;
    let best = at >= 0 ? { at, length: l.words.length } : null;
    if (l.words.length > 1) {
      for (const part of l.words) {
        if (!nameWord(part) || full.some((o) => o !== l && o.words.includes(part))) continue;
        const i = said.indexOf(part);
        if (i >= 0 && (best === null || i < best.at)) best = { at: i, length: 1 };
      }
    }
    if (best) named.set(l.id, best);
  }
  return named;
}

/**
 * Who `text` is addressed to, by name. In order: a name that STARTS it
 * ("Atlas, tell Nova …"); else a name at the very END set off by a comma
 * ("… the branch Atlas made, Nova"); else the earliest name. At the same
 * place the longest name wins ("Atlas Mini" over "Atlas"). Null when it names
 * no one. Without the comma a trailing name is just a later name.
 */
export function firstNamed(text: string, labels: ReadonlyArray<{ id: string; label: string }>): string | null {
  const best = (found: Map<string, { at: number; length: number }>, fits: (m: { at: number; length: number }) => boolean): string | null => {
    let first: { id: string; at: number; length: number } | null = null;
    for (const [id, m] of found) {
      if (!fits(m)) continue;
      if (first === null || m.at < first.at || (m.at === first.at && m.length > first.length)) first = { id, ...m };
    }
    return first?.id ?? null;
  };
  const found = namedIn(text, labels);
  if (found.size === 0) return null;
  const opening = best(found, (m) => m.at === 0);
  if (opening !== null) return opening;
  // The words after the last comma, end punctuation aside, are exactly one participant's name.
  const tail = /,([^,]*)$/u.exec(text.replace(/[\s.!?]+$/u, ''))?.[1] ?? '';
  const tailWords = nameWords(tail).length;
  if (tailWords > 0) {
    const trailing = best(namedIn(tail, labels), (m) => m.at === 0 && m.length === tailWords);
    if (trailing !== null) return trailing;
  }
  return best(found, () => true);
}

/** Destinations are the same when everything the person confirmed is unchanged. */
export function sameCandidate(a: GroupCallCandidate, b: GroupCallCandidate): boolean {
  return a.hostId === b.hostId && a.providerId === b.providerId && a.audioRecipient === b.audioRecipient
    && a.voice === b.voice && a.activePerMin === b.activePerMin && a.label === b.label;
}

export class GroupCallCoordinator {
  private pending: GroupCallConsentRequest | null = null;
  /** Phase 3: the pending confirmation's relay, bound to it: its token, when it was made and the two hosts it names. */
  private pendingRelay: { token: string; at: number; hosts: readonly string[] } | null = null;
  /** Phase 3: the two hosts the person confirmed would hear each other on this call, or null for no relay. */
  private relayHosts: ReadonlySet<string> | null = null;
  /** Phase 3: replies relayed since the person last spoke, both directions together (GROUP_CALL_RELAY_BUDGET). */
  private relayed = 0;
  /** Phase 3: bumped on each of the person's non-blank words; a leg relayed to since then may not act (ruling 6). */
  private personSeq = 0;
  /** Phase 3: per leg, the personSeq when another participant's reply was last relayed to it. */
  private readonly relayedAt = new Map<string, number>();
  /**
   * #5640 D2 hand-off (§21): the person confirmed a call on which a
   * Dispatcher may offer the floor: relay on, two participants, both able to
   * take the cue. Offers apply only while offersOn() holds too.
   */
  private offerCall = false;
  /** §21: offers recorded and not yet applied, one per offering leg. */
  private readonly offers = new Map<string, LegOffer>();
  /** §21: the last applied offer's exchange, while it may be withdrawn. */
  private appliedOffer: AppliedOffer | null = null;
  /**
   * §21: goes up whenever an exchange opens (the person starting to speak, a
   * pick, Keep asking, back to auto, a relay or an offer handing the floor
   * over). With personSeq, the exchange's token.
   */
  private exchangeSeq = 0;
  private callId: string | null = null;
  private state: 'idle' | 'active' | 'ended' = 'idle';
  private endReason: GroupCallEndReason | undefined;
  private legs: Leg[] = [];
  private floor = new GroupFloor(() => this.now());
  /** What the person has said in their current utterance, from the scribe leg. */
  private personText = '';
  /**
   * D3 (#5640): the scribe's speech start while a Dispatcher was heard, held
   * until the person's words confirm it. A speech start alone (echo that got
   * past echo cancellation, or noise) never cuts the voice that is speaking.
   */
  private pendingSpeech: { leg: Leg; utterance?: string; against: string; text: string; wordsLeg?: Leg } | null = null;
  /** D3: an utterance whose words were the heard Dispatcher's own reply: its later words are dropped too. */
  private echoUtterance: { utterance?: string } | null = null;
  private settlingSpeech = false;
  private quietTimer: unknown;
  /**
   * #5654: the person's current words are a clear goodbye (isHangUp, the 1:1
   * rule): the call ends once a reply has played, or at GROUP_GOODBYE_CAP_MS.
   * Only the person's own words (the scribe's, past the echo check) arm it;
   * a Dispatcher's words or a relayed reply never do. Their next words that
   * aren't a goodbye, or Interrupt, clear it; a speech start with no words
   * keeps it.
   */
  private goodbyeTimer: unknown;
  /** When the person was last heard (scribe), for settling who may delegate. */
  private personAt = 0;
  private answerWaitTimer: unknown;
  /** The pending hand-off's grace (#5647): when it runs out, a speaker still holding the floor is cut. */
  private handOffTimer: unknown;
  /** The kept participant ("Keep asking", Q7) while its leg is paused: kept again when it rejoins. */
  private keptPaused: string | null = null;
  /** Delegations waiting for the person's words to settle (ruling 6): the name the person said meanwhile, if any. */
  private readonly holds = new Set<DelegationHold>();
  /**
   * Ruling 6, one decision per request: the leg last told yes (the `n`th yes),
   * what the person has said since (`since`, the scribe's words, at most
   * PERSON_TEXT_MAX), and the other legs whose first delegation since then
   * has been screened (`screened`). A leg's delegation carries every word its
   * bridge heard since its previous one, so until a leg has delegated once
   * after the yes, its words may still hold the request told yes, however
   * late they come: its delegation is screened only when all of its words
   * were said after the yes (a new request); any other is a no (the person
   * asks again). Once screened, that bridge's words start after the yes, and
   * the leg is screened as before. Neither time nor a reply ends this; the
   * next yes, the call ending, or a new call does.
   */
  private toldYes: { legId: string; n: number; since: string; screened: Set<string> } | null = null;
  private yeses = 0;
  private transcript: GroupTranscript;
  private startedAt = 0;
  /** This call's time limit in seconds, or null for none (#5649). */
  private capS: number | null;
  private capTimer: unknown;
  private watchdog: { legId: string; handle: unknown } | null = null;
  /** Drains and opens still in flight; endAll keeps the voice slot until they settle. */
  /** This call's opens and drains still in flight. A new set per call: one left past the bound never delays the next. */
  private inflight = new Set<Promise<unknown>>();
  private release: ((reason?: GroupCallEndReason) => void) | null = null;
  /** The teardown under way (endAll): a later endAll waits for it rather than returning at once. */
  private ending: Promise<void> | null = null;
  /** The pending confirmation is for an Add: the host it adds, and the 1:1 call it upgrades. */
  private pendingAdd: { hostId: string; upgradeOf?: string } | null = null;
  private seq = 0;
  private notices: GroupCallNotice[] = [];
  private noticeCount = 0;
  private keepaliveTimer: unknown;
  /** An Add is opening its new leg. */
  private adding = false;
  private readonly listeners = new Set<(snapshot: GroupCallSnapshot) => void>();
  private readonly now: () => number;
  private readonly newId: () => string;
  private readonly log: typeof appLog;

  constructor(private readonly deps: GroupCallDeps) {
    this.now = deps.now ?? Date.now;
    this.newId = deps.newId ?? defaultId;
    this.log = deps.log ?? appLog;
    this.capS = deps.capS ?? null;
    this.transcript = this.newTranscript();
  }

  get active(): boolean { return this.state === 'active'; }

  /** The Dispatchers the person may pick from. Empty while group calls are off. */
  candidates(): GroupCallCandidate[] {
    if (!this.deps.isEnabled()) return [];
    return this.deps.sources().map((s) => ({ ...s.candidate }));
  }

  /** Step 1: list where audio would go. Nothing is connected. */
  prepare(hostIds: readonly string[]): GroupCallConsentRequest {
    this.assertEnabled();
    if (this.state === 'active') throw new GroupCallError('busy', 'A group call is already on.');
    const unique = [...new Set(hostIds)];
    if (unique.length === 0 || unique.length !== hostIds.length) throw new GroupCallError('unknown_host', 'Pick each Dispatcher once.');
    if (unique.length > GROUP_CALL_MAX_PARTICIPANTS) {
      throw new GroupCallError('too_many', `A group call has at most ${GROUP_CALL_MAX_PARTICIPANTS} Dispatchers.`);
    }
    const sources = this.deps.sources();
    const participants = unique.map((hostId) => {
      const source = sources.find((s) => s.candidate.hostId === hostId);
      if (!source) throw new GroupCallError('unknown_host', 'That Dispatcher is not available for a group call.');
      return { ...source.candidate };
    });
    this.pending = { id: this.newId(), participants, capS: wireCap(this.deps.capS ?? null) };
    this.pendingAdd = null;
    this.offerRelay(unique.map((hostId) => sources.find((s) => s.candidate.hostId === hostId)));
    return this.confirmationView();
  }

  /**
   * Add, step 1: list where audio would go with one more Dispatcher, during a
   * live 1:1 call with this computer's Dispatcher (upgradeOf names it) or a
   * group call with room. Nothing is connected.
   */
  prepareAdd(hostId: string): GroupCallConsentRequest {
    this.assertEnabled();
    if (this.adding) throw new GroupCallError('busy', 'A Dispatcher is already being added.');
    const sources = this.deps.sources();
    const source = sources.find((s) => s.candidate.hostId === hostId);
    if (this.state === 'active') {
      const staying = this.legs.filter((l) => !gone(l.phase));
      if (staying.some((l) => l.candidate.hostId === hostId)) throw new GroupCallError('unknown_host', 'That Dispatcher is already on the call.');
      if (staying.length + 1 > GROUP_CALL_MAX_PARTICIPANTS) {
        throw new GroupCallError('too_many', `A group call has at most ${GROUP_CALL_MAX_PARTICIPANTS} Dispatchers.`);
      }
      if (!source) throw new GroupCallError('unknown_host', 'That Dispatcher is not available for a group call.');
      const remainingS = this.capS === null ? GROUP_CALL_NO_CAP_S : Math.max(1, Math.ceil(this.capS - (this.now() - this.startedAt) / 1000));
      this.pending = { id: this.newId(), participants: [...staying.map((l) => ({ ...l.candidate })), { ...source.candidate }], capS: remainingS };
      this.pendingAdd = { hostId };
      this.offerRelay([...staying.map((l) => l.source), source]);
      return this.confirmationView();
    }
    const upgradable = this.deps.upgradable?.() ?? null;
    if (!upgradable) throw new GroupCallError('not_upgradable', 'Add works during a call with this computer\'s Dispatcher.');
    if (hostId === GROUP_LOCAL_HOST_ID) throw new GroupCallError('unknown_host', 'That Dispatcher is already on the call.');
    const local = sources.find((s) => s.candidate.hostId === GROUP_LOCAL_HOST_ID);
    if (!local) throw new GroupCallError('voice_not_configured', 'This computer\'s Dispatcher can\'t join a group call now.');
    if (!source) throw new GroupCallError('unknown_host', 'That Dispatcher is not available for a group call.');
    this.assertSameProvider(upgradable, local);
    this.pending = {
      id: this.newId(), participants: [{ ...local.candidate }, { ...source.candidate }], capS: wireCap(capWithin(this.deps.capS ?? null, upgradable)), upgradeOf: upgradable.sessionId,
    };
    this.pendingAdd = { hostId, upgradeOf: upgradable.sessionId };
    this.offerRelay([local, source]);
    return this.confirmationView();
  }

  /**
   * Add, step 2: the person confirmed. The new leg is opened first. Only once
   * it answered is a 1:1 call adopted in place. A refusal or failure changes
   * nothing else, and the confirmation is used up either way.
   */
  async add(consentId: string, media: unknown, relayToken?: unknown): Promise<GroupCallStarted> {
    this.assertEnabled();
    const consent = this.pending;
    const meta = this.pendingAdd;
    const relay = this.pendingRelay;
    this.pending = null;
    this.pendingAdd = null;
    this.pendingRelay = null;
    if (!consent || !meta || consent.id !== consentId) throw new GroupCallError('no_consent', 'Confirm where your audio goes before adding a Dispatcher.');
    if (this.adding) throw new GroupCallError('busy', 'A Dispatcher is already being added.');
    if (!isVoiceMediaOffer(media)) throw new GroupCallError('bad_media', 'The voice connection offer was not valid.');
    this.adding = true;
    try {
      // What the host says now, not what it said when listed: a changed or refusing host is a changed consent.
      if (this.deps.refresh) {
        await this.deps.refresh(meta.hostId).catch((err: unknown) => {
          this.log(NS, 'warn', 'group call add: the host could not be read again', { meta: { kind: err instanceof Error ? err.name : typeof err } });
        });
        // Group calls may have been turned off while the host was read: nothing is opened then.
        this.assertEnabled();
      }
      const sources = this.deps.sources();
      const confirmed = consent.participants.find((p) => p.hostId === meta.hostId);
      const source = sources.find((s) => s.candidate.hostId === meta.hostId);
      if (!confirmed || !source || !sameCandidate(source.candidate, confirmed)) {
        throw new GroupCallError('consent_changed', 'A Dispatcher\'s voice settings changed. Confirm again.');
      }
      const allowed = this.relayAllowed(relay, relayToken);
      // §21: offers only on a call the person confirmed with the relay, of two Dispatchers that can both take the cue.
      const offerFloor = allowed !== null && consent.participants.length === 2
        && consent.participants.every((p) => sources.find((s) => s.candidate.hostId === p.hostId)?.supportsOfferFloor === true);
      const started = meta.upgradeOf !== undefined
        ? await this.upgrade(meta.upgradeOf, consent, source, media, offerFloor)
        : await this.addToGroup(consent, source, media, offerFloor);
      // The new confirmation decides for the call from here: a relay only with the exact echo of its token.
      if (this.state === 'active') { this.relayHosts = allowed; this.offerCall = offerFloor; this.emit(); }
      return started;
    } finally {
      this.adding = false;
    }
  }

  /** A live 1:1 call becomes a group call: the new leg first, then the 1:1 session, adopted. */
  private async upgrade(sessionId: string, consent: GroupCallConsentRequest, source: GroupLegSource, offer: VoiceMediaOffer, offerFloor = false): Promise<GroupCallStarted> {
    if (this.state === 'active') throw new GroupCallError('busy', 'A group call is already on.');
    const upgradable = this.deps.upgradable?.() ?? null;
    const local = this.deps.sources().find((s) => s.candidate.hostId === GROUP_LOCAL_HOST_ID);
    const localConfirmed = consent.participants.find((p) => p.hostId === GROUP_LOCAL_HOST_ID);
    if (!upgradable || upgradable.sessionId !== sessionId || !this.deps.adopt) throw new GroupCallError('not_active', 'That call has ended.');
    if (!local || !localConfirmed || !sameCandidate(local.candidate, localConfirmed)) {
      throw new GroupCallError('consent_changed', 'A Dispatcher\'s voice settings changed. Confirm again.');
    }
    // Before anything is opened: the adopted session is this computer's leg, metered and instructed as its provider.
    this.assertSameProvider(upgradable, local);
    // The 1:1 call's own time limit, read while it is still the 1:1 call's: the group call ends by then too.
    const left = upgradable.remainingS?.() ?? null;
    if (left !== null && left < UPGRADE_MIN_LEFT_S) throw new GroupCallError('not_upgradable', TOO_LITTLE_LEFT_TEXT);
    const limitAt = left === null ? null : this.now() + left * 1000;
    const catchUp = this.catchUpOf(upgradable.turns().map((t) => ({ speaker: t.speaker === 'voice' ? local.candidate.label : 'Person', text: t.text })));
    // The new leg, before anything of the 1:1 call is touched.
    let fresh: VoiceBackendSession;
    try {
      fresh = await source.open(offer, { callId: sessionId, ...(catchUp ? { catchUp } : {}), ...(offerFloor && { offerFloor: true }) });
      await fresh.attach();
      if (fresh.isClosed) throw new GroupCallError('failed', 'That Dispatcher could not join.');
    } catch (err) {
      // telemetry-exempt: logged by code only; the 1:1 call goes on untouched and the person is told why.
      const code = err instanceof GroupLegRefused || err instanceof GroupCallError ? err.code : 'failed';
      this.log(NS, 'info', 'group call add refused', { meta: { code } });
      throw new GroupCallError(code, ADD_REFUSED_TEXT);
    }
    const closeFresh = async (): Promise<void> => { await fresh.close().catch((): undefined => undefined); };
    // Read again after the await: another call may have started meanwhile.
    const busy = this.active;
    if (!this.deps.isEnabled() || busy) {
      await closeFresh();
      throw new GroupCallError(busy ? 'busy' : 'off', ADD_REFUSED_TEXT);
    }
    let adopted: GroupAdopted | null;
    try {
      adopted = await this.deps.adopt(sessionId);
    } catch (err) {
      // The new leg is never left billing on its own computer when the handover fails.
      await closeFresh();
      this.log(NS, 'warn', 'group call add: the 1:1 handover failed', { meta: { kind: err instanceof Error ? err.name : typeof err } });
      throw new GroupCallError('not_active', 'That call has ended.');
    }
    if (!adopted) {
      await closeFresh();
      throw new GroupCallError('not_active', 'That call has ended.');
    }
    // The adopted session was told the 1:1 rules (greeting, spoken hang-up): it gets the group rules where its provider allows.
    this.reinstruct(adopted.session, local, adopted.background ?? '');

    this.release = adopted.release;
    this.callId = sessionId;
    this.inflight = new Set();
    this.state = 'active';
    this.endReason = undefined;
    this.floor = new GroupFloor(() => this.now());
    this.personText = '';
    this.pendingSpeech = null;
    this.echoUtterance = null;
    this.keptPaused = null;
    this.relayHosts = null;
    this.offerCall = false;
    this.endYes();
    this.transcript = this.newTranscript();
    this.notices = [];
    this.startedAt = this.now();
    // The call's own limit (none, #5649), within the 1:1 call's; never the wire's placeholder.
    const own = this.deps.capS ?? null;
    this.capS = limitAt === null ? own : Math.max(1, Math.min(own ?? Infinity, Math.floor((limitAt - this.now()) / 1000)));
    const primary: Leg = {
      id: `${sessionId}-1`, order: 0, primary: true, wasLive: false, candidate: { ...local.candidate }, source: local, phase: 'connecting', unsubscribe: [], epoch: 1, reply: '', replyOpen: false,
    };
    const added: Leg = {
      id: `${sessionId}-2`, order: 1, primary: false, wasLive: false, candidate: { ...source.candidate }, source, phase: 'connecting', unsubscribe: [], epoch: 1, reply: '', replyOpen: false,
      offerOn: offerFloor && source.remote === true && source.supportsOfferFloor === true,
    };
    this.legs = [primary, added];
    this.transcript.seed(adopted.turns, primary.id, local.candidate.label);
    this.armCap();
    this.armKeepalive();
    this.armQuiet();
    const callId = sessionId;
    const wired = await Promise.all([
      this.wire(primary, adopted.session, 1, callId, false).catch(async (): Promise<false> => { await this.finishLeg(primary, 'ended'); return false; }),
      this.wire(added, fresh, 1, callId, true).catch(async (): Promise<false> => { await this.finishLeg(added, 'ended'); return false; }),
    ]);
    if (!wired[0]) {
      // The 1:1 session ended as it was handed over: there is no primary, so the call ends.
      await this.endAll('failed');
      throw new GroupCallError('not_active', 'That call has ended.');
    }
    if (!wired[1] && this.state === 'active') await this.finishLeg(added, 'ended');
    this.log(NS, 'info', 'group call upgraded from a 1:1 call', { meta: { added: wired[1] } });
    this.emit();
    return {
      callId,
      legs: [
        { id: primary.id, hostId: primary.candidate.hostId, adopted: true },
        wired[1] ? { id: added.id, hostId: added.candidate.hostId, answerSdp: fresh.answerSdp } : { id: added.id, hostId: added.candidate.hostId, failed: true },
      ],
    };
  }

  /** One more leg on a group call with room. A leg that fails leaves no trace in the call. */
  private async addToGroup(consent: GroupCallConsentRequest, source: GroupLegSource, offer: VoiceMediaOffer, offerFloor = false): Promise<GroupCallStarted> {
    if (this.state !== 'active' || this.callId === null) throw new GroupCallError('not_active', 'That call has ended.');
    const staying = this.legs.filter((l) => !gone(l.phase));
    const confirmedStaying = consent.participants.filter((p) => p.hostId !== source.candidate.hostId);
    if (staying.length + 1 > GROUP_CALL_MAX_PARTICIPANTS || staying.length !== confirmedStaying.length
      || staying.some((l) => !confirmedStaying.some((p) => sameCandidate(p, l.candidate)))) {
      throw new GroupCallError('consent_changed', 'Who is on the call changed. Confirm again.');
    }
    const callId = this.callId;
    const leg: Leg = {
      id: `${callId}-${this.legs.length + 1}`, order: this.legs.length, primary: false, wasLive: false,
      candidate: { ...source.candidate }, source, phase: 'connecting', unsubscribe: [], epoch: 0, reply: '', replyOpen: false,
    };
    this.legs.push(leg);
    const catchUp = this.catchUpOf(this.transcript.view().map((e) => ({ speaker: e.speaker, text: e.text })));
    const answer = await this.track(this.openLeg(leg, offer, catchUp, offerFloor));
    if (answer === null) {
      // Never live: it goes from the call without a notice, and the person is told why.
      if (!leg.wasLive) this.legs = this.legs.filter((l) => l !== leg);
      this.emit();
      throw new GroupCallError(leg.failCode ?? 'failed', ADD_REFUSED_TEXT);
    }
    return { callId, legs: [{ id: leg.id, hostId: leg.candidate.hostId, answerSdp: answer }] };
  }

  /** What was said so far, newest kept, redacted: background for a joining leg. */
  private catchUpOf(lines: Array<{ speaker: string; text: string }>): string {
    const redact = this.deps.redact ?? ((text: string): string => text);
    let out = '';
    for (const entry of [...lines].reverse()) {
      const text = entry.text.replace(/\s+/g, ' ').trim();
      if (!text) continue;
      const line = `${entry.speaker}: ${text}`;
      if (out.length + line.length + 1 > GROUP_CALL_CATCH_UP_MAX_CHARS) break;
      out = out ? `${line}\n${out}` : line;
    }
    return redact(out).slice(-GROUP_CALL_CATCH_UP_MAX_CHARS);
  }

  /** The pending confirmation as the client gets it: a copy. */
  private confirmationView(): GroupCallConsentRequest {
    const pending = this.pending!;
    return { ...pending, participants: pending.participants.map((p) => ({ ...p })), ...(pending.relay && { relay: { ...pending.relay } }) };
  }

  /**
   * Phase 3: a relay is offered only when the call after this confirmation
   * has exactly two Dispatchers and both can take one. The token is new and
   * bound to this confirmation alone; anything else gets no relay field.
   */
  private offerRelay(sources: ReadonlyArray<GroupLegSource | undefined>): void {
    this.pendingRelay = null;
    const pending = this.pending;
    if (!pending) return;
    delete pending.relay;
    const ok = sources.length === 2 && sources.every((s) => s?.supportsRelay === true);
    if (!ok || pending.participants.length !== 2) return;
    const [first, second] = pending.participants;
    const token = (this.deps.newRelayToken ?? defaultRelayToken)();
    if (!RELAY_TOKEN.test(token)) return;
    const offer: GroupCallRelayOffer = { token, line: groupRelayLine(first.label, second.label) };
    pending.relay = offer;
    this.pendingRelay = { token, at: this.now(), hosts: [first.hostId, second.hostId] };
  }

  /**
   * Phase 3: the hosts that hear each other, when the echo is exactly this
   * confirmation's token and not stale. Anything else (no relay offered, no
   * echo, a wrong or reused one, one past its age): null, and the call goes
   * on without a relay. Never a refusal.
   */
  private relayAllowed(relay: { token: string; at: number; hosts: readonly string[] } | null, echo: unknown): ReadonlySet<string> | null {
    if (!relay || typeof echo !== 'string') return null;
    if (this.now() - relay.at > GROUP_CALL_RELAY_CONSENT_MAX_AGE_MS) return null;
    const a = Buffer.from(echo, 'utf8');
    const b = Buffer.from(relay.token, 'utf8');
    if (a.length !== b.length || !timingSafeEqual(a, b)) return null;
    return new Set(relay.hosts);
  }

  /** Phase 3: the relay is on while exactly the two confirmed hosts are on the call. */
  private relayOn(): boolean {
    const hosts = this.relayHosts;
    if (!hosts) return false;
    const staying = this.legs.filter((l) => !gone(l.phase)).map((l) => l.candidate.hostId);
    return staying.length === hosts.size && staying.every((h) => hosts.has(h));
  }

  /**
   * #5640 D2 hand-off (§21): offers can apply now. The person confirmed them
   * with the relay, the relay is on with the same hosts, and the call has
   * exactly two participants whose sessions both have the offer on.
   */
  private offersOn(): boolean {
    if (!this.offerCall || !this.relayOn()) return false;
    const staying = this.legs.filter((l) => !gone(l.phase));
    return staying.length === 2 && staying.every((l) => this.legOfferOn(l));
  }

  /** A paired computer's leg: its session's start body said so. This computer's own: its provider takes the cue. */
  private legOfferOn(leg: Leg): boolean {
    return leg.source.remote === true ? leg.offerOn === true : leg.source.supportsOfferFloor === true;
  }

  /**
   * §21, for voice_offer_floor on this computer: this computer's own live leg
   * with the offer on, through the bridge that runs it. Empty otherwise.
   */
  offerLegs(dispatcherId: () => string | null): GroupOfferLeg[] {
    if (this.state !== 'active' || !this.offersOn()) return [];
    return this.legs
      .filter((l) => l.phase === 'live' && l.source.remote !== true && this.legOfferOn(l) && typeof l.bridge?.offerFloor === 'function')
      .map((l) => {
        const bridge = l.bridge as GroupLegBridge & { offerFloor(): boolean };
        return { dispatcherId, offerFloor: () => bridge.offerFloor() };
      });
  }

  /** The person backed out of the confirmation. */
  cancelPrepared(): void { this.pending = null; this.pendingAdd = null; this.pendingRelay = null; }

  /**
   * Whether the media for this host's leg needs a data channel (and so a data
   * port), for a host in the confirmation waiting to start or a paused leg
   * about to rejoin. Null for any other host: no port is made for it.
   */
  dataChannelNeeded(hostId: string): boolean | null {
    if (!this.deps.isEnabled()) return null;
    const adding = this.pendingAdd?.hostId === hostId;
    const known = adding || (this.state === 'active'
      ? this.legs.some((l) => l.phase === 'paused' && l.candidate.hostId === hostId)
      : this.pending?.participants.some((p) => p.hostId === hostId) === true);
    if (!known) return null;
    const source = this.deps.sources().find((s) => s.candidate.hostId === hostId);
    return source ? source.requiresDataChannel : null;
  }

  /** Hosts on the active call now (connecting, live or paused). */
  hostsInCall(): Set<string> {
    if (this.state !== 'active') return new Set();
    return new Set(this.legs.filter((l) => !gone(l.phase)).map((l) => l.candidate.hostId));
  }

  /** The host the pending Add confirmation adds, if there is one. */
  pendingAddHost(): string | null {
    return this.pendingAdd?.hostId ?? null;
  }

  /** The host a leg of the active call belongs to. */
  hostOf(legId: string): string | null {
    if (this.state !== 'active') return null;
    return this.legs.find((l) => l.id === legId)?.candidate.hostId ?? null;
  }

  /**
   * Step 2: the person confirmed. Makes each leg's session from its media
   * offer, in parallel. One leg failing leaves the other.
   */
  async start(
    consentId: string,
    media: Readonly<Record<string, unknown>>,
    options: { onAdmitted?: () => void; relayToken?: unknown } = {},
  ): Promise<GroupCallStarted> {
    this.assertEnabled();
    if (this.state === 'active') throw new GroupCallError('busy', 'A group call is already on.');
    const consent = this.pending;
    const forAdd = this.pendingAdd !== null;
    const relay = this.pendingRelay;
    // One confirmation, used once.
    this.pending = null;
    this.pendingAdd = null;
    this.pendingRelay = null;
    if (!consent || forAdd || consent.id !== consentId) throw new GroupCallError('no_consent', 'Confirm where your audio goes before the call starts.');
    const sources = this.deps.sources();
    const picked = consent.participants.map((c) => {
      const source = sources.find((s) => s.candidate.hostId === c.hostId);
      if (!source || !sameCandidate(source.candidate, c)) {
        throw new GroupCallError('consent_changed', 'A Dispatcher\'s voice settings changed. Confirm again.');
      }
      const offer = new Map(Object.entries(media)).get(c.hostId);
      if (!isVoiceMediaOffer(offer)) throw new GroupCallError('bad_media', 'The voice connection offer was not valid.');
      return { source, offer };
    });
    const allowed = this.relayAllowed(relay, options.relayToken);
    // §21: offers only with the relay the person confirmed, between two Dispatchers that can both take the cue.
    const offerFloor = allowed !== null && picked.length === 2 && picked.every(({ source }) => source.supportsOfferFloor === true);
    const release = this.deps.reserve ? this.deps.reserve() : (): void => undefined;
    if (!release) throw new GroupCallError('busy', 'Voice is already on.');

    this.release = release;
    this.callId = this.newId();
    this.inflight = new Set();
    this.state = 'active';
    this.endReason = undefined;
    this.floor = new GroupFloor(() => this.now());
    this.personText = '';
    this.pendingSpeech = null;
    this.echoUtterance = null;
    this.keptPaused = null;
    this.relayHosts = allowed;
    this.offerCall = offerFloor;
    this.endYes();
    this.transcript = this.newTranscript();
    this.notices = [];
    this.startedAt = this.now();
    this.capS = this.deps.capS ?? null;
    const joining = picked.map(({ source, offer }, order) => {
      const leg: Leg = {
        id: `${this.callId}-${order + 1}`, order, primary: source.candidate.hostId === GROUP_LOCAL_HOST_ID, wasLive: false,
        candidate: { ...source.candidate }, source, phase: 'connecting', unsubscribe: [], epoch: 0, reply: '', replyOpen: false,
      };
      return { leg, offer };
    });
    this.legs = joining.map(({ leg }) => leg);
    this.armCap();
    this.armKeepalive();
    this.armQuiet();
    // Admitted: only now may a caller take ownership of this call (and its snapshots).
    // If taking it fails, the just-admitted call ends and frees the slot before the error goes up.
    try {
      options.onAdmitted?.();
    } catch (err) {
      await this.endAll('failed');
      throw err;
    }
    this.emit();

    const callId = this.callId;
    // Nothing is opened until what else held audio has drained.
    if (this.deps.drainBeforeOpen) {
      await this.track(this.deps.drainBeforeOpen()).catch((): undefined => undefined);
    }
    if (this.callId !== callId || this.state !== 'active') {
      return { callId, legs: joining.map(({ leg }) => ({ id: leg.id, hostId: leg.candidate.hostId, failed: true as const })) };
    }
    const opened = await Promise.all(joining.map(async ({ leg, offer }) => {
      const answerSdp = await this.track(this.openLeg(leg, offer));
      return answerSdp !== null
        ? { id: leg.id, hostId: leg.candidate.hostId, answerSdp }
        : { id: leg.id, hostId: leg.candidate.hostId, failed: true as const };
    }));
    if (this.callId === callId && this.state === 'active' && this.legs.every((l) => gone(l.phase))) await this.endAll('failed');
    return { callId, legs: opened };
  }

  /** The person rejoins a paused leg: a fresh session, under the destination they confirmed. */
  async rejoin(legId: string, media: unknown): Promise<string> {
    this.assertEnabled();
    const leg = this.requireLeg(legId);
    if (leg.phase !== 'paused') throw new GroupCallError('not_paused', 'That Dispatcher is not paused.');
    const source = this.deps.sources().find((s) => s.candidate.hostId === leg.candidate.hostId);
    if (!source || !sameCandidate(source.candidate, leg.candidate)) {
      throw new GroupCallError('consent_changed', 'That Dispatcher\'s voice settings changed. Start a new call to confirm them.');
    }
    if (!isVoiceMediaOffer(media)) throw new GroupCallError('bad_media', 'The voice connection offer was not valid.');
    leg.source = source;
    const answer = await this.track(this.openLeg(leg, media));
    if (answer === null) {
      if (this.state === 'active' && this.legs.every((l) => gone(l.phase))) await this.endAll('failed');
      throw new GroupCallError(leg.failCode ?? 'not_active', 'That Dispatcher could not reconnect.');
    }
    return answer;
  }

  /** The person's playback of a participant's voice finished. */
  playbackDrained(legId: string): void {
    if (this.state !== 'active') return;
    this.transcript.closeVoice(legId);
    const drainedLeg = this.legs.find((l) => l.id === legId);
    // #5654: a reply heard since the person's goodbye has played: that was the closing reply, so the call ends.
    // First, before any relay: nothing is relayed after a goodbye.
    if (drainedLeg?.replyOpen && this.goodbyeTimer !== undefined) {
      this.log(NS, 'info', 'group call: ended by the person\'s goodbye', { meta: { after: 'reply' } });
      void this.endAll('stopped');
      return;
    }
    // §21: the offer pinned to the reply that drained, taken before anything else changes. Everything below is one step.
    const offer = drainedLeg ? this.takePinnedOffer(drainedLeg) : null;
    // §21: whom the person picked or named, read before the drain and the relay move the floor (relayTo clears a pick).
    const personChoice = offer && (this.floor.isPicked || this.floor.isNamed) ? this.floor.addressed : null;
    // An applied offer's target has had its turn: its exchange is no longer the offer's to withdraw.
    if (this.appliedOffer?.target === legId) this.appliedOffer = null;
    let relayedTo: string | null = null;
    if (drainedLeg) {
      drainedLeg.replyOpen = false;
      relayedTo = this.relayTurn(drainedLeg);
    }
    this.apply(this.floor.drained(legId));
    // Phase 3: the one told that reply may answer it, as a floor turn of its own (the budget bounds these).
    if (relayedTo !== null) {
      this.exchangeSeq += 1;
      this.apply(this.floor.relayTo(relayedTo));
      // If it says nothing, replies waiting in line go after the usual wait.
      this.armAnswerWait();
    }
    // §21: then the offer, sharing the relay's budget unit and exchange when the relay went to its target.
    if (offer && drainedLeg) this.applyOffer(drainedLeg, offer, relayedTo, personChoice);
    this.emit();
  }

  /** The person interrupts whoever is speaking. Replies in line stay there. A goodbye waiting to end the call no longer does (#5654). */
  interrupt(): void {
    if (this.state !== 'active') return;
    // The person took the floor back: the call goes on.
    this.clearGoodbye();
    // §21: an offer not applied yet is dropped.
    this.dropOffers('interrupt');
    this.apply(this.floor.interrupt());
    // §21: an applied one's exchange is withdrawn, only while it is still current and its target still next because of it.
    const applied = this.appliedOffer;
    if (applied) this.withdrawApplied(applied);
    this.emit();
  }

  /**
   * The person picks who they talk to and who speaks next. `'turn'` (a click
   * on Answer next) is for one turn; `'sticky'` ("Keep asking", #5640 Q7)
   * keeps that participant as who answers until the person picks again or
   * returns to auto.
   */
  pickNext(legId: string, scope: GroupPickScope = 'turn'): void {
    if (this.state !== 'active') return;
    const leg = this.requireLeg(legId);
    if (leg.phase !== 'live') return;
    this.keptPaused = null;
    // A pick and Keep asking open an exchange (§21's token).
    this.exchangeSeq += 1;
    this.apply(this.floor.pick(legId, scope === 'sticky'));
    this.emit();
  }

  /** Back to auto (Q7): who answers follows names and topics again. */
  autoNext(): void {
    if (this.state !== 'active') return;
    this.keptPaused = null;
    this.exchangeSeq += 1;
    this.apply(this.floor.auto());
    this.emit();
  }

  setMuted(legId: string, muted: boolean): void {
    if (this.state !== 'active') return;
    const leg = this.requireLeg(legId);
    if (leg.phase !== 'live') return;
    this.apply(this.floor.setMuted(legId, muted));
    // Unmuted with replies held: they get in line (and go now if the floor is free).
    if (!muted && (leg.gated?.heldCount ?? 0) > 0 && this.floor.request(legId) === 'go') leg.gated?.release();
    this.emit();
  }

  /** End one participant. The other stays connected; with none left, the call ends. */
  async endLeg(legId: string): Promise<void> {
    if (this.state !== 'active') return;
    const leg = this.requireLeg(legId);
    // The primary is the call's control: ending its leg ends the call.
    if (leg.primary) { await this.endAll('stopped'); return; }
    await this.finishLeg(leg, 'ended');
    if (this.legs.every((l) => gone(l.phase))) await this.endAll('stopped');
    else this.emit();
  }

  /** End every leg: capture, playback and every billed session stop. */
  endAll(reason: GroupCallEndReason = 'stopped'): Promise<void> {
    // Already ending: wait for that teardown (its legs closing, its last snapshot), never skip it.
    if (this.state !== 'active') return this.ending ?? Promise.resolve();
    this.ending = this.endNow(reason);
    return this.ending;
  }

  /** Only a call with a limit (a source reporting `remainingS`; none does today) gets a timer; otherwise none (#5649). */
  private armCap(): void {
    this.capTimer = this.capS === null ? undefined : (this.deps.setTimer ?? setTimeout)(() => { void this.endAll('cap'); }, this.capS * 1000);
  }

  private async endNow(reason: GroupCallEndReason): Promise<void> {
    this.state = 'ended';
    this.endReason = reason;
    if (this.capTimer !== undefined) (this.deps.clearTimer ?? clearTimeout)(this.capTimer as ReturnType<typeof setTimeout>);
    this.clearKeepalive();
    this.clearQuiet();
    this.clearGoodbye();
    this.clearAnswerWait();
    this.clearHandOff();
    this.pendingSpeech = null;
    this.echoUtterance = null;
    this.keptPaused = null;
    this.relayHosts = null;
    this.offerCall = false;
    // N3: nothing of this call's decisions outlives it.
    this.dropOffers('ended');
    this.appliedOffer = null;
    this.endYes();
    for (const leg of this.legs) { this.clearGrace(leg); this.stopMeter(leg); leg.relayRaw = ''; }
    // Transient by default: the call's words go with the call, at once, not after teardown.
    this.transcript.clear();
    // The slot is held until the legs have stopped and every open still in flight has settled
    // (openLeg closes any session that arrives after the end) - but only up to the bound, so one
    // dependency that never settles can't hold voice for good. Past it, a late session is still
    // closed when it arrives: it is never attached, bridged or heard.
    const inflight = this.inflight;
    const teardown = (async (): Promise<void> => {
      await Promise.all(this.legs.map((leg) => this.finishLeg(leg, 'ended')));
      // A leg already ended (endLeg) or paused may still be stopping: its session's close is
      // awaited here too, so the slot never frees while an old billed session is open.
      await Promise.all(this.legs.map((leg) => leg.stopping));
      while (inflight.size > 0) await Promise.allSettled([...inflight]);
    })();
    if (!(await this.within(teardown, this.deps.teardownBoundMs ?? GROUP_TEARDOWN_BOUND_MS))) {
      this.log(NS, 'warn', 'group call teardown passed its bound; releasing voice', { meta: { reason, pending: inflight.size } });
    }
    this.transcript.clear();
    this.release?.(reason);
    this.release = null;
    this.log(NS, 'info', 'group call ended', { meta: { reason, legs: this.legs.length } });
    this.emit();
  }

  /** Experimental settings changed: turning group calls (or voice) off ends the call. */
  async settingsChanged(): Promise<void> {
    if (!this.deps.isEnabled()) {
      this.pending = null;
      await this.endAll('turned_off');
      return;
    }
    await this.dispatcherChanged();
  }

  /**
   * This computer's Dispatcher changed (turned off, or its chat stopped). A
   * call with this computer's leg in it ends: nothing would answer that leg,
   * and the person's microphone must not stay live to it. A call made only of
   * other computers' legs goes on.
   */
  async dispatcherChanged(): Promise<void> {
    if (this.state !== 'active') return;
    const local = this.legs.filter((l) => l.candidate.hostId === GROUP_LOCAL_HOST_ID && !gone(l.phase));
    if (local.length === 0) return;
    const dispatcherOn = this.deps.localDispatcherAvailable?.() ?? true;
    const providerOn = local.every((l) => this.deps.localProviderEnabled?.(l.candidate.providerId) ?? true);
    if (dispatcherOn && providerOn) return;
    this.log(NS, 'info', dispatcherOn ? 'group call ended: this computer\'s voice provider was turned off' : 'group call ended: this computer\'s Dispatcher is off or stopped');
    this.pending = null;
    await this.endAll('turned_off');
  }

  onSnapshot(listener: (snapshot: GroupCallSnapshot) => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  snapshot(): GroupCallSnapshot | null {
    if (this.callId === null || this.state === 'idle') return null;
    const elapsed = Math.max(0, (this.now() - this.startedAt) / 1000);
    return {
      callId: this.callId,
      seq: this.seq,
      state: this.state === 'active' ? 'active' : 'ended',
      ...(this.endReason && { endReason: this.endReason }),
      participants: this.legs.map((leg): GroupParticipantView => ({
        id: leg.id,
        hostId: leg.candidate.hostId,
        label: leg.candidate.label,
        providerLabel: leg.candidate.providerLabel,
        voiceLabel: leg.candidate.voiceLabel,
        status: this.statusOf(leg),
        queued: leg.gated?.heldCount ?? 0,
        primary: leg.primary,
        // Every live leg hears the person, a muted one too; only the floor holder is heard.
        hearsMic: this.state === 'active' && leg.phase === 'live',
        ...(leg.candidate.agentId && { agentId: leg.candidate.agentId }),
      })),
      addressedId: this.state === 'active' ? this.floor.addressed : null,
      ...(this.state === 'active' && this.relayOn() && { relay: true as const }),
      ...(this.state === 'active' && (this.floor.pinned ?? this.keptPaused) !== null && { pinnedId: (this.floor.pinned ?? this.keptPaused) as string }),
      audibleId: this.state === 'active' ? this.floor.audible : null,
      ...(this.state === 'active' && this.floor.plannedNext !== null && { nextId: this.floor.plannedNext as string }),
      transcript: this.transcript.view(),
      notices: this.notices.map((n) => ({ ...n })),
      remainingS: this.state !== 'active' ? 0 : this.capS === null ? GROUP_CALL_NO_CAP_S : Math.max(0, Math.ceil(this.capS - elapsed)),
    };
  }

  /** True when work settled within ms; false when the bound passed first. */
  private async within(work: Promise<void>, ms: number): Promise<boolean> {
    let handle: unknown;
    const bound = new Promise<false>((resolve) => { handle = (this.deps.setTimer ?? setTimeout)(() => resolve(false), ms); });
    try {
      return await Promise.race([work.then((): true => true, (): true => true), bound]);
    } finally {
      (this.deps.clearTimer ?? ((h: unknown) => clearTimeout(h as ReturnType<typeof setTimeout>)))(handle);
    }
  }

  private track<T>(work: Promise<T>): Promise<T> {
    const inflight = this.inflight;
    inflight.add(work);
    const done = (): void => { inflight.delete(work); };
    work.then(done, done);
    return work;
  }

  /** Give an adopted 1:1 session the group-leg instructions, where its provider can change them mid-call. */
  private reinstruct(session: VoiceBackendSession, source: GroupLegSource, background: string): void {
    const group = source.groupInstructions?.();
    // The Dispatcher's call background the 1:1 call was told goes on after the group rules, as at its start.
    const instructions = group ? group + background : group;
    if (!instructions || !session.updateInstructions) {
      this.log(NS, 'info', 'group call: the adopted session keeps its 1:1 instructions (its provider fixes them at start)');
      return;
    }
    try {
      if (!session.updateInstructions(instructions)) this.log(NS, 'warn', 'group call: the adopted session\'s instructions were not updated');
    } catch (err) {
      // telemetry-exempt: voice may not import telemetry (voice-approval-boundary); logged by kind, the call goes on.
      this.log(NS, 'warn', 'group call: updating the adopted session\'s instructions failed', { meta: { kind: err instanceof Error ? err.name : typeof err } });
    }
  }

  /**
   * Ruling 6: may this leg hand the person's request to its Dispatcher? Only
   * one Dispatcher ever acts on what the person said. Judged on the words its
   * delegation carries:
   * - they name someone: only the one named first (firstNamed) may act. If
   *   that is a participant now muted or gone, nobody does;
   * - they name no one: a name standing when it arrived (or while it waits)
   *   decides the same way; else the one chosen to answer (the topic, the last
   *   speaker, then call order), once the person's words have settled.
   * A muted or gone leg never sends. One decision binds every leg: once one
   * leg was told yes, another leg's first delegation since is a no unless its
   * words were all said after that yes (`toldYes`). A
   * paired computer's leg is never told yes before the person's words have
   * settled; if they haven't by its deadline, it is a no (the person asks
   * again).
   */
  private screenDelegation(
    legId: string, epoch: number, said: string, decide: (proceed: boolean) => void,
    since = this.now(), hold: DelegationHold = { standing: null },
  ): void {
    const leg = this.legs.find((l) => l.id === legId);
    const usable = this.state === 'active' && !!leg && leg.epoch === epoch && leg.phase === 'live' && !this.floor.isMuted(legId);
    this.holds.delete(hold);
    const arrived = (hold.yesesAtArrival ??= this.yeses);
    const decline = (why: string): void => {
      this.log(NS, 'info', 'group call: a delegation was declined (ruling 6)', { meta: { why } });
      // Its first delegation since the yes is screened: what its bridge hears next was all said after that yes.
      const yes = this.toldYes;
      if (yes !== null && yes.legId !== legId && arrived >= yes.n) yes.screened.add(legId);
      decide(false);
    };
    const sayYes = (): void => {
      if (this.sameRequestAsOther(legId, said)) { decline('decided_for_other'); return; }
      this.toldYes = { legId, n: ++this.yeses, since: '', screened: new Set() };
      // §21: this approval is the one thing an offer of the floor from this leg may use.
      this.issue(legId, epoch, hold.delegationId);
      decide(true);
    };
    if (!usable) { decline('not_live'); return; }
    // Phase 3: relayed words are data, never the person's say: a leg told another participant's reply since the person last spoke may not act.
    if (this.relayedAt.get(legId) === this.personSeq) { decline('relayed'); return; }
    // Another leg was told yes for these words (or can't be told apart from them): a no, at once (fail safe: the person asks again).
    if (this.sameRequestAsOther(legId, said)) { decline('decided_for_other'); return; }
    const named = firstNamed(said, this.nameLabels());
    if (named !== null && named !== legId) { decline('named_other'); return; }
    // Named here, on this computer's own leg: decided at once (its bridge holds the request until then).
    if (named !== null && !hold.remote) { sayYes(); return; }
    if (this.floor.isNamed) hold.standing = this.floor.addressed;
    const stands = hold.standing;
    const settledAt = this.personAt + DELEGATION_SETTLE_MS;
    const deadline = since + (hold.maxMs ?? DELEGATION_HOLD_MAX_MS);
    // Bounded: a person who never stops talking doesn't hold it for ever.
    const wait = Math.min(settledAt, deadline) - this.now();
    if (wait > 0) {
      // A name the person says while it waits (noteNamed) stands for it, even if that one is muted or gone before the decision.
      this.holds.add(hold);
      (this.deps.setTimer ?? setTimeout)(() => this.screenDelegation(legId, epoch, said, decide, since, hold), wait);
      return;
    }
    // A paired computer's yes can't be taken back: words still coming at its deadline are a no.
    if (hold.remote && settledAt > this.now()) { decline('not_settled'); return; }
    // Its own words named it; a name said since only counts against it (named words stand first).
    if (named === legId) { sayYes(); return; }
    if ((stands ?? this.floor.addressed) === legId) sayYes();
    else decline(stands !== null ? 'named_other' : 'not_chosen');
  }

  /**
   * Another leg was told yes, this leg hasn't delegated since (its words may
   * still hold that request), and these words aren't all words the person
   * said after that yes (as whole consecutive words, on the scribe). When in
   * doubt, true.
   */
  private sameRequestAsOther(legId: string, said: string): boolean {
    const yes = this.toldYes;
    if (yes === null || yes.legId === legId || yes.screened.has(legId)) return false;
    return indexOfWords(words(yes.since), words(said)) < 0;
  }

  /**
   * Phase 3: a reply the person heard to its end goes, as text, to the other
   * participant, when the person confirmed they hear each other and only
   * those two are on the call. The whole reply kept (RELAY_RAW_MAX) is
   * redacted here, then its last GROUP_CALL_RELAY_MAX_CHARS go; the
   * receiving host redacts and fences it again. At most GROUP_CALL_RELAY_BUDGET replies,
   * both directions together, between the person's words: the count is taken
   * before the send, so concurrent replies can't both get the last one.
   * Never logged with its words. Returns the leg it was sent to, or null.
   */
  private relayTurn(leg: Leg): string | null {
    const raw = leg.relayRaw ?? '';
    const rawCut = leg.relayRawCut === true;
    // Its unredacted words are not held past this point, relayed or not.
    leg.relayRaw = '';
    leg.relayRawCut = false;
    if (leg.replyRelayed !== false) return null;
    leg.replyRelayed = true;
    if (!this.relayOn() || this.relayed >= GROUP_CALL_RELAY_BUDGET) return null;
    const callId = this.callId;
    const target = this.legs.find((l) => l !== leg && l.phase === 'live' && !this.floor.isMuted(l.id));
    const gated = target?.gated;
    const redact = this.deps.redact ?? ((text: string): string => text);
    // Redact first, then cut: a cut can no longer part a secret from the prefix its redaction knows it by.
    const redacted = redact(raw);
    const start = Math.max(rawCut ? RELAY_CUT_GUARD : 0, redacted.length - GROUP_CALL_RELAY_MAX_CHARS);
    // Starting mid-text, the first (partial) word goes: it reads as noise. Already redacted, so this is for sense, not safety.
    const tail = redacted.slice(start);
    const text = (start > 0 ? tail.replace(/^\S*\s*/, '') : tail).trim();
    if (!target || !gated || callId === null || text === '') return null;
    this.relayed += 1;
    this.relayedAt.set(target.id, this.personSeq);
    const from = leg.candidate.label.slice(0, GROUP_CALL_RELAY_FROM_MAX_CHARS);
    void gated.relayWords({ callId, from, text }).then(
      (applied) => { if (!applied) this.log(NS, 'info', 'group call: a reply was not relayed', { meta: { kind: 'not_applied' } }); },
      (err: unknown) => {
        // telemetry-exempt: voice may not import telemetry (voice-approval-boundary); logged by kind only, never the words.
        this.log(NS, 'warn', 'group call: relaying a reply failed', { meta: { kind: err instanceof Error ? err.name : typeof err } });
      },
    );
    return target.id;
  }

  /** Phase 3: a heard reply's words, kept for its relay, bounded to the last RELAY_RAW_MAX. */
  private keepForRelay(leg: Leg, delta: string): void {
    const raw = (leg.relayRaw ?? '') + delta;
    if (raw.length <= RELAY_RAW_MAX) { leg.relayRaw = raw; return; }
    leg.relayRaw = raw.slice(-RELAY_RAW_MAX);
    leg.relayRawCut = true;
  }

  /** Nothing of the last yes binds any more: the call ended or a new one began. */
  private endYes(): void {
    this.toldYes = null;
    this.relayed = 0;
    this.personSeq = 0;
    this.exchangeSeq = 0;
    this.relayedAt.clear();
  }

  /**
   * Every participant's name, muted and gone ones too (words naming one of
   * them were not meant for anyone else). A leg that left gives way to a
   * later one with the same name.
   */
  private nameLabels(): Array<{ id: string; label: string }> {
    const present = this.legs.filter((l) => !gone(l.phase));
    const left = this.legs.filter((l) => gone(l.phase) && !present.some((p) => p.candidate.label === l.candidate.label));
    const unique = left.filter((l, i) => !left.slice(i + 1).some((o) => o.candidate.label === l.candidate.label));
    return [...present, ...unique].map((l) => ({ id: l.id, label: l.candidate.label }));
  }

  /** Who is next has this long after the person's last words to start answering; then the others' replies may go. */
  private armAnswerWait(): void {
    this.clearAnswerWait();
    this.answerWaitTimer = (this.deps.setTimer ?? setTimeout)(() => {
      this.answerWaitTimer = undefined;
      if (this.state !== 'active') return;
      this.apply(this.floor.answerWaitOver());
      this.emit();
    }, GROUP_ANSWER_WAIT_MS);
  }

  private clearAnswerWait(): void {
    if (this.answerWaitTimer === undefined) return;
    (this.deps.clearTimer ?? ((h: unknown) => clearTimeout(h as ReturnType<typeof setTimeout>)))(this.answerWaitTimer);
    this.answerWaitTimer = undefined;
  }

  /** The live leg whose transcription of the person is kept: the first in call order (the primary while it is live). */
  private scribe(): Leg | undefined {
    return this.legs.find((l) => l.phase === 'live');
  }

  /**
   * Who should answer what the person is saying: a participant named in it,
   * then the one whose latest reply it follows up on (shared words), else
   * none (the floor falls back to the last speaker, then call order).
   */
  private chooseFor(text: string): { id: string; named: boolean } | null {
    const live = this.legs.filter((l) => l.phase === 'live' && !this.floor.isMuted(l.id));
    if (live.length < 2) return live[0] ? { id: live[0].id, named: false } : null;
    const said = words(text);
    if (said.length === 0) return null;
    // A name first: the one named earliest (firstNamed).
    const named = firstNamed(text, live.map((l) => ({ id: l.id, label: l.candidate.label })));
    if (named) return { id: named, named: true };
    // Topic: the most words shared with a participant's latest reply; a tie names no one.
    const asked = new Set(said.filter((w) => w.length >= TOPIC_WORD_MIN));
    let best: { id: string; score: number } | null = null;
    let tie = false;
    for (const l of live) {
      const score = new Set(words(l.reply).filter((w) => asked.has(w))).size;
      if (score === 0) continue;
      if (best === null || score > best.score) { best = { id: l.id, score }; tie = false; } else if (score === best.score) tie = true;
    }
    return best && !tie ? { id: best.id, named: false } : null;
  }

  private statusOf(leg: Leg): GroupParticipantStatus {
    if (leg.phase !== 'live') return leg.phase;
    if (this.floor.isMuted(leg.id)) return 'muted';
    if (this.floor.audible === leg.id) return 'speaking';
    return this.floor.addressed === leg.id ? 'listening' : 'waiting';
  }

  /** Make, attach and bridge a leg's session. The media answer, or null when it failed. */
  private async openLeg(leg: Leg, offer: VoiceMediaOffer, catchUp?: string, offerFloor = this.offerCall): Promise<string | null> {
    const callId = this.callId;
    const epoch = ++leg.epoch;
    // §21: a paired computer's leg has the offer on only when its start body says so; this session's, from now.
    leg.offerOn = offerFloor && leg.source.remote === true && leg.source.supportsOfferFloor === true;
    this.clearGrace(leg);
    leg.phase = 'connecting';
    leg.failCode = undefined;
    this.emit();
    let inner: VoiceBackendSession | undefined;
    // Read through a function: the phase changes across the awaits below (a lost connection pauses it).
    const paused = (): boolean => leg.phase === 'paused';
    const stale = (): boolean => this.callId !== callId || this.state !== 'active' || leg.epoch !== epoch || leg.phase !== 'connecting';
    try {
      // A fast rejoin: the replaced session's bridge finishes stopping first.
      if (leg.stopping) await leg.stopping;
      if (stale() || callId === null) return null;
      inner = await leg.source.open(offer, { callId, ...(catchUp ? { catchUp } : {}), ...(leg.offerOn && { offerFloor: true }) });
      if (stale()) {
        await inner.close();
        return null;
      }
      return await this.wire(leg, inner, epoch, callId, true) ? inner.answerSdp : null;
    } catch (err) {
      // telemetry-exempt: logged by code only below; the leg shows as ended and the other leg is unaffected.
      if (err instanceof GroupLegRefused) leg.failCode = err.code;
      this.log(NS, 'warn', 'group call leg failed to connect', { meta: { code: err instanceof GroupLegRefused ? err.code : err instanceof Error ? err.name : 'unknown' } });
      // A connection lost during attach already paused the leg: it stays paused, per the pause rule.
      if (leg.epoch === epoch && !paused()) await this.finishLeg(leg, 'ended');
      else if (leg.epoch !== epoch && inner && !inner.isClosed) await inner.close().catch((): undefined => undefined);
      return null;
    }
  }

  /**
   * Gate, subscribe, attach (unless the session is already attached: the
   * adopted 1:1 one) and bridge a leg's session, and put it live. False when
   * it went stale meanwhile; throws when attaching or bridging fails.
   */
  private async wire(leg: Leg, inner: VoiceBackendSession, epoch: number, callId: string, attach: boolean): Promise<boolean> {
    const paused = (): boolean => leg.phase === 'paused';
    const stale = (): boolean => this.callId !== callId || this.state !== 'active' || leg.epoch !== epoch || leg.phase !== 'connecting';
    // §21: a new session counts its voice characters from 0, and no earlier approval carries over to it.
    leg.voiceChars = 0;
    leg.deltaFates = new Map();
    leg.issuance = undefined;
    const gated = new FloorGatedSession(leg.id, inner, {
      request: (id, wait) => {
        const answer = this.floor.request(id, wait);
        // Taking a free floor changes who is heard: the renderer and the watchdog follow.
        if (answer === 'go') this.emit();
        return answer;
      },
      changed: () => this.emit(),
      // Only the leg chosen to answer hands the person's request to its Dispatcher. Enforced for this
      // computer's own leg; a paired computer's leg is bridged there and asks for this computer's verdict (screenWith below).
      ...(leg.source.remote ? {} : {
        screen: (id: string, said: string, decide: (proceed: boolean) => void, delegationId: string) => this.screenDelegation(id, epoch, said, decide, this.now(), { standing: null, delegationId }),
      }),
      // §21: this computer's own leg's offers of the floor, from its gated session.
      offer: (_id: string, pin: GroupOfferPin) => { if (leg.epoch === epoch) this.offerArrived(leg, epoch, pin); },
    }, leg.source.supportsAnnounce, () => this.now());
    leg.gated = gated;
    // A paired computer's leg: its delegations wait there for this verdict (1d), within that computer's own wait.
    if (screensRemotely(inner)) {
      inner.screenWith((id, said) => new Promise<boolean>((resolve) => {
        this.screenDelegation(leg.id, epoch, said, resolve, this.now(), { standing: null, maxMs: REMOTE_DELEGATION_HOLD_MAX_MS, remote: true, delegationId: id });
      }));
    }
    // §21: a paired computer's leg's offers come from its host, each right after the voice delta it names.
    if (offersRemotely(inner)) leg.unsubscribe.push(inner.onOffer((pin) => { if (leg.epoch === epoch) this.offerArrived(leg, epoch, pin); }));
    leg.unsubscribe.push(
      gated.onEvent((event) => { if (leg.epoch === epoch) this.onLegEvent(leg, event as GroupLegEvent); }),
      gated.onClosed((closed) => { if (leg.epoch === epoch) void this.onLegClosed(leg, closed); }),
    );
    if (attach) await gated.attach();
    if (stale() || inner.isClosed) {
      // Lost during attach: it stays paused (rejoinable); anything else ends it.
      if (leg.epoch === epoch && !paused()) await this.finishLeg(leg, 'ended');
      else if (!inner.isClosed) await inner.close().catch((): undefined => undefined);
      return false;
    }
    const screen: GroupDelegationScreen | undefined = leg.source.remote ? undefined : (id, said) => gated.screenDelegation(id, said);
    leg.bridge = this.deps.bridge({ legId: leg.id, hostId: leg.candidate.hostId, epoch, key: `${leg.id}#${epoch}` }, gated, screen);
    leg.phase = 'live';
    leg.wasLive = true;
    leg.meter = this.deps.meter?.({ legId: leg.id, hostId: leg.candidate.hostId, providerId: leg.candidate.providerId }, () => { void this.endAll('idle'); }) ?? undefined;
    this.floor.join(leg.id);
    if (this.keptPaused === leg.id) { this.keptPaused = null; this.apply(this.floor.restorePin(leg.id)); }
    this.notice('joined', leg);
    this.emit();
    return true;
  }

  /**
   * The renderer's media for a leg failed (its peer connection dropped). The
   * leg pauses, as for a lost backend connection, and leaves after the grace.
   */
  async legMediaLost(legId: string): Promise<void> {
    if (this.state !== 'active') return;
    const leg = this.requireLeg(legId);
    if (leg.phase !== 'live' && leg.phase !== 'connecting') return;
    await this.finishLeg(leg, 'paused');
    this.emit();
  }

  private onLegEvent(leg: Leg, event: GroupLegEvent): void {
    // §21: every voice character of this session counts as it comes, before any floor gating.
    const voiceAt = event.type === 'transcript' && event.speaker === 'voice' && event.delta.length > 0 ? this.countVoice(leg, event.delta.length) : null;
    if (this.state !== 'active' || leg.phase !== 'live') { this.deltaFate(leg, voiceAt, 'unheard'); return; }
    if (event.type === 'mode') leg.meter?.setMode(event.mode);
    // Every live leg hears the person; their words are kept from one of them only (the scribe).
    const scribe = this.scribe() === leg;
    // The call stays up while the person says words or a request goes to a Dispatcher. A speech start alone, blank
    // words, words dropped as echo (D3) and agents talking among themselves don't keep it up. The scribe's words
    // count once they are kept (personWords); another leg's count as they come.
    if (event.type === 'delegation' || (event.type === 'transcript' && event.speaker === 'person' && !scribe && event.delta.trim() !== '')) this.armQuiet();
    switch (event.type) {
      case 'speech_started':
        // Only the scribe's speech start is the person taking the floor: another leg's (a paired
        // computer's late transcript makes one up) must not cut an answer or open a new exchange.
        if (!scribe) return;
        this.echoUtterance = null;
        // An earlier start that words never confirmed is dropped: this one takes its place.
        this.pendingSpeech = null;
        // D3: while a Dispatcher is heard, a speech start waits for the person's words.
        if (this.floor.audible !== null) {
          this.pendingSpeech = { leg, utterance: event.utterance, against: this.floor.audible, text: '' };
          return;
        }
        this.personStarted(leg, event.utterance);
        break;
      case 'transcript':
        if (event.speaker === 'person') {
          if (!scribe) return;
          const echo = this.echoUtterance;
          if (echo && (echo.utterance === undefined || event.utterance === undefined || echo.utterance === event.utterance)) return;
          if (this.pendingSpeech) {
            if (!this.confirmSpeech(leg, event.delta, event.utterance)) return;
            break;
          }
          this.personWords(leg, event.delta, event.utterance);
        } else {
          const holder = this.floor.audible === leg.id;
          if (!this.floor.heard(leg.id)) {
            // §21: that character was not heard: no offer can be pinned to it.
            this.deltaFate(leg, voiceAt, 'unheard');
            // A turn that ran past the exchange's time is cut: the floor frees and the next in line goes.
            if (holder) { this.cut(leg); return; }
            // Talking without the floor: it is not played, not kept, and stopped where the backend can.
            leg.gated?.cancelSpeech?.();
            return;
          }
          // A reply that opens with no relay on is kept, if the relay turns on mid-way, only from then: a cut start.
          const opened = !leg.replyOpen;
          if (!leg.replyOpen) { leg.reply = ''; leg.replyOpen = true; leg.replyRelayed = false; leg.relayRaw = ''; leg.relayRawCut = this.relayHosts === null; }
          if (opened) leg.replyNo = (leg.replyNo ?? 0) + 1;
          this.deltaFate(leg, voiceAt, opened ? leg.replyNo as number : 'continued');
          leg.reply = (leg.reply + event.delta).slice(-PERSON_TEXT_MAX);
          if (this.relayHosts !== null) this.keepForRelay(leg, event.delta);
          else { leg.relayRaw = ''; leg.relayRawCut = true; }
          this.transcript.voiceWords(leg.id, leg.candidate.label, event.delta);
          this.armWatchdog(leg.id);
        }
        break;
      case 'voice_started':
        // #5720: the voice's audio started, ahead of its first words. The floor is taken now, by heard()'s own
        // rules (who is next, the floor free, room in the exchange), so the snapshot names who is heard before
        // the audio plays. Anything else waits for the words: the transcript path then cuts or stops it, and
        // its heard() is a no-op for a holder whose floor was taken here.
        if (this.floor.audible !== null || !this.floor.heard(leg.id)) return;
        break;
      default:
        // Delegations, usage, mode and errors are the leg's own bridge's business.
        return;
    }
    this.emit();
  }

  /** The person took the floor (the scribe's speech start): whoever is heard stops, and a new exchange opens. */
  private personStarted(leg: Leg, utterance: string | undefined): void {
    // §21: a new exchange opens; a reply the person spoke over drops the offer pinned to it.
    this.exchangeSeq += 1;
    for (const l of this.legs) if (l.replyOpen) this.dropPinnedOffer(l, 'spoken_over');
    this.apply(this.floor.personSpoke());
    for (const l of this.legs) {
      // Phase 3: a reply the person spoke over is not relayed (they took the floor; the other hears them instead).
      if (l.replyOpen) { l.replyRelayed = true; l.relayRaw = ''; l.relayRawCut = false; }
      l.replyOpen = false;
    }
    this.transcript.personStarted(leg.id, utterance);
    this.personText = '';
    this.personAt = this.now();
    this.armAnswerWait();
  }

  /** The person's words (scribe): kept, and they decide who answers. */
  private personWords(leg: Leg, delta: string, utterance: string | undefined): void {
    this.transcript.personWords(leg.id, delta, utterance);
    if (delta.trim() !== '') {
      this.armQuiet();
      // Phase 3: the person spoke: the relay budget starts again, and what they say now outranks anything relayed before it.
      this.relayed = 0;
      this.personSeq += 1;
      // §21: the person's words since an approval drop every offer that rests on it.
      this.dropOffers('person_spoke');
    }
    this.personText = (this.personText + delta).slice(-PERSON_TEXT_MAX);
    this.personAt = this.now();
    if (isHangUp(this.personText)) this.armGoodbye();
    else if (this.personText.trim() !== '') this.clearGoodbye();
    // What the person says after a yes: words wholly within it can be a new request.
    if (this.toldYes) this.toldYes.since = (this.toldYes.since + delta).slice(-PERSON_TEXT_MAX);
    this.armAnswerWait();
    const choice = this.chooseFor(this.personText);
    if (this.holds.size > 0) {
      // Muted and gone participants count here too: a request to one of them is acted on by nobody.
      const named = firstNamed(this.personText, this.nameLabels());
      if (named !== null) for (const hold of this.holds) hold.standing = named;
    }
    this.apply(this.floor.address(choice?.id ?? null, choice?.named ?? false));
  }

  /**
   * D3: words for a held speech start. Words that aren't the heard Dispatcher's
   * own reply confirm it: the person barges in, and their words count. Words
   * that are that reply read back are echo, dropped with the rest of the
   * utterance and logged by kind only. Too few to tell wait for more. True
   * when the barge-in went ahead.
   */
  private confirmSpeech(leg: Leg, delta: string, utterance: string | undefined): boolean {
    const held = this.pendingSpeech!;
    held.text = (held.text + delta).slice(-PERSON_TEXT_MAX);
    // The words are kept from the leg they came on (the scribe now), even if the scribe changed since the start.
    held.wordsLeg = leg;
    held.utterance ??= utterance;
    // Against whoever is heard now (after a hand-off, the new speaker's own echo) AND the one heard at the start:
    // a late tail of the first reply is echo too, so it can't cut the next speaker.
    const ids = new Set([this.floor.audible ?? held.against, held.against]);
    const verdicts = this.legs.filter((l) => ids.has(l.id)).map((l) => groupEchoVerdict(held.text, l.reply));
    const verdict = verdicts.includes('echo') ? 'echo' : verdicts.includes('wait') ? 'wait' : verdicts.length ? 'real' : groupEchoVerdict(held.text, '');
    // Too few to tell, but no one is heard any more (playback drained before the words came): nothing is left to echo.
    if (verdict === 'wait' && this.floor.audible !== null) return false;
    this.pendingSpeech = null;
    if (verdict === 'echo') {
      this.echoUtterance = { utterance: held.utterance };
      this.log(NS, 'info', 'group call: person words dropped as echo', { meta: { kind: 'echo' } });
      return false;
    }
    this.personStarted(leg, held.utterance);
    this.personWords(leg, held.text, held.utterance);
    return true;
  }

  /**
   * D3: a held speech start whose few words couldn't be told from echo, once
   * no Dispatcher is heard: nothing is left to echo, so the person spoke.
   */
  private settleSpeech(): void {
    const held = this.pendingSpeech;
    if (!held || this.settlingSpeech || this.state !== 'active' || this.floor.audible !== null || held.text.trim() === '') return;
    this.settlingSpeech = true;
    try {
      this.pendingSpeech = null;
      const leg = held.wordsLeg ?? held.leg;
      this.personStarted(leg, held.utterance);
      this.personWords(leg, held.text, held.utterance);
    } finally {
      this.settlingSpeech = false;
    }
  }

  /** The floor holder's turn ran past the exchange's time and was cut: stop it, and the next in line goes now. */
  private cut(leg: Leg): void {
    this.dropPinnedOffer(leg, 'cut');
    leg.gated?.cancelSpeech?.();
    this.transcript.closeVoice(leg.id);
    this.apply(this.floor.passOn());
    this.emit();
  }

  private async onLegClosed(leg: Leg, closed: VoiceBackendClosed): Promise<void> {
    if (this.state !== 'active' || gone(leg.phase) || leg.phase === 'paused') return;
    // A dropped connection pauses this leg only (it leaves after the grace); any other end ends it.
    const phase = closed.reason === 'connection_lost' ? 'paused' : 'ended';
    await this.finishLeg(leg, phase);
    // A pause never ends the call by itself. An ended primary, or an ended last leg, does.
    if (phase === 'ended' && (leg.primary || this.legs.every((l) => gone(l.phase)))) await this.endAll('backend');
    else this.emit();
  }

  /** The grace after a pause passed: the leg leaves. The call goes on, unless it was the primary or the last. */
  private async leaveAfterGrace(leg: Leg): Promise<void> {
    leg.grace = undefined;
    if (this.state !== 'active' || leg.phase !== 'paused') return;
    leg.phase = 'left';
    if (this.keptPaused === leg.id) this.keptPaused = null;
    this.notice('left', leg);
    if (leg.primary || this.legs.every((l) => gone(l.phase))) await this.endAll('backend');
    else this.emit();
  }

  private clearGrace(leg: Leg): void {
    if (leg.grace === undefined) return;
    (this.deps.clearTimer ?? ((h: unknown) => clearTimeout(h as ReturnType<typeof setTimeout>)))(leg.grace);
    leg.grace = undefined;
  }

  private notice(kind: 'joined' | 'left', leg: Leg): void {
    if (this.state !== 'active') return;
    this.notices.push({ id: `n${++this.noticeCount}`, kind, participantId: leg.id, label: leg.candidate.label, at: this.now() });
    if (this.notices.length > GROUP_CALL_NOTICES_MAX) this.notices.splice(0, this.notices.length - GROUP_CALL_NOTICES_MAX);
  }

  /** #5640: the floor passed from one participant to another through a planned hand-off. */
  private handOffNotice(from: string, to: string): void {
    const leg = this.legs.find((l) => l.id === to);
    if (this.state !== 'active' || !leg) return;
    this.notices.push({ id: `n${++this.noticeCount}`, kind: 'handoff', participantId: to, label: leg.candidate.label, at: this.now(), from, to });
    if (this.notices.length > GROUP_CALL_NOTICES_MAX) this.notices.splice(0, this.notices.length - GROUP_CALL_NOTICES_MAX);
  }

  /** While the call is active, the snapshot goes out again every keepalive period, with the same seq. */
  private armKeepalive(): void {
    this.clearKeepalive();
    const ms = this.deps.keepaliveMs ?? GROUP_CALL_SNAPSHOT_KEEPALIVE_MS;
    const tick = (): void => {
      this.keepaliveTimer = undefined;
      if (this.state !== 'active') return;
      this.send();
      this.keepaliveTimer = (this.deps.setTimer ?? setTimeout)(tick, ms);
    };
    this.keepaliveTimer = (this.deps.setTimer ?? setTimeout)(tick, ms);
  }

  /** With nothing from the person (and no request) for VOICE_STANDBY_END_MINUTES, the call ends as 'idle'. */
  private armQuiet(): void {
    if (this.state !== 'active') return;
    this.clearQuiet();
    this.quietTimer = (this.deps.setTimer ?? setTimeout)(() => {
      this.quietTimer = undefined;
      if (this.state !== 'active') return;
      this.log(NS, 'info', 'group call ended after a quiet period');
      void this.endAll('idle');
    }, this.deps.quietEndMs ?? VOICE_STANDBY_END_MINUTES * 60_000);
  }

  /** #5654: (re)start the wait for the closing reply, from the person's latest words. */
  private armGoodbye(): void {
    if (this.state !== 'active') return;
    this.clearGoodbye();
    this.goodbyeTimer = (this.deps.setTimer ?? setTimeout)(() => {
      this.goodbyeTimer = undefined;
      if (this.state !== 'active') return;
      this.log(NS, 'info', 'group call: ended by the person\'s goodbye', { meta: { after: 'cap' } });
      void this.endAll('stopped');
    }, this.deps.goodbyeCapMs ?? GROUP_GOODBYE_CAP_MS);
  }

  private clearGoodbye(): void {
    if (this.goodbyeTimer === undefined) return;
    (this.deps.clearTimer ?? ((h: unknown) => clearTimeout(h as ReturnType<typeof setTimeout>)))(this.goodbyeTimer);
    this.goodbyeTimer = undefined;
  }

  private clearQuiet(): void {
    if (this.quietTimer === undefined) return;
    (this.deps.clearTimer ?? ((h: unknown) => clearTimeout(h as ReturnType<typeof setTimeout>)))(this.quietTimer);
    this.quietTimer = undefined;
  }

  private stopMeter(leg: Leg): void {
    const meter = leg.meter;
    leg.meter = undefined;
    if (!meter) return;
    try {
      meter.stop();
    } catch (err) {
      // telemetry-exempt: voice may not import telemetry (voice-approval-boundary); logged by kind, usage already recorded.
      this.log(NS, 'warn', 'group call leg meter failed to stop', { meta: { kind: err instanceof Error ? err.name : typeof err } });
    }
  }

  private clearKeepalive(): void {
    if (this.keepaliveTimer === undefined) return;
    (this.deps.clearTimer ?? ((h: unknown) => clearTimeout(h as ReturnType<typeof setTimeout>)))(this.keepaliveTimer);
    this.keepaliveTimer = undefined;
  }

  /** Stop a leg's session and bridge, drop what it held, and give up the floor. */
  private async finishLeg(leg: Leg, phase: 'paused' | 'ended'): Promise<void> {
    if (gone(leg.phase) || (leg.phase === 'paused' && phase === 'paused')) return;
    const before = leg.phase;
    this.clearGrace(leg);
    // §21: a leg leaving, pausing or ending drops every offer, and its session's approval with it.
    this.dropOffers('left');
    leg.issuance = undefined;
    if (this.appliedOffer?.target === leg.id) this.appliedOffer = null;
    // A leg that was live (or paused) and is ended now has left the call. One that left already isn't told again.
    if (phase === 'ended' && leg.wasLive && (before === 'live' || before === 'paused' || before === 'connecting')) this.notice('left', leg);
    leg.phase = phase;
    // Its reply's unredacted words are not held past its session.
    leg.relayRaw = '';
    leg.relayRawCut = false;
    if (phase === 'paused' && this.state === 'active') {
      leg.grace = (this.deps.setTimer ?? setTimeout)(() => { void this.leaveAfterGrace(leg); }, this.deps.leaveGraceMs ?? GROUP_CALL_LEAVE_GRACE_MS);
    }
    this.stopMeter(leg);
    const gated = leg.gated;
    const bridge = leg.bridge;
    leg.gated = undefined;
    leg.bridge = undefined;
    for (const off of leg.unsubscribe.splice(0)) off();
    gated?.dropHeld();
    this.transcript.closeLeg(leg.id);
    // Kept through a pause (Q7); leaving for good, or ending, drops it.
    if (phase === 'paused' && this.state === 'active' && this.floor.pinned === leg.id) this.keptPaused = leg.id;
    else if (this.keptPaused === leg.id) this.keptPaused = null;
    this.apply(this.floor.leave(leg.id));
    // Chained: ending a paused leg keeps waiting for the stop its pause started.
    const earlier = leg.stopping;
    const stopping = Promise.all([
      earlier,
      bridge?.stop().catch((): undefined => undefined),
      gated && !gated.isClosed ? gated.close().then((): undefined => undefined, (): undefined => undefined) : undefined,
    ]).then((): void => undefined);
    leg.stopping = stopping;
    await stopping;
  }

  /**
   * The floor's holder has a watchdog: with no words from it for a while, its
   * turn counts as drained, so a drain the renderer never reported (or a reply
   * that never played) can't hold the floor. Re-armed by every word it says.
   */
  private armWatchdog(legId: string | null): void {
    const clear = this.deps.clearTimer ?? ((h: unknown) => clearTimeout(h as ReturnType<typeof setTimeout>));
    if (this.watchdog) clear(this.watchdog.handle);
    this.watchdog = null;
    if (legId === null || this.state !== 'active') return;
    const ms = this.deps.drainWatchdogMs ?? GROUP_DRAIN_WATCHDOG_MS;
    const handle = (this.deps.setTimer ?? setTimeout)(() => {
      if (this.watchdog?.handle !== handle) return;
      this.watchdog = null;
      if (this.state !== 'active' || this.floor.audible !== legId) return;
      this.log(NS, 'info', 'group call floor freed by the drain watchdog', { meta: { ms } });
      this.playbackDrained(legId);
    }, ms);
    this.watchdog = { legId, handle };
  }

  /** Keep the watchdog on whoever holds the floor now. */
  private syncWatchdog(): void {
    const audible = this.state === 'active' ? this.floor.audible : null;
    if ((this.watchdog?.legId ?? null) !== audible) this.armWatchdog(audible);
  }

  /**
   * Keeps the hand-off timer in step with the floor (#5647): armed once for a
   * pending hand-off (repeated picks don't re-arm it), cleared as soon as the
   * floor has none (the turn drained, the person spoke, Interrupt, mute,
   * leave, the speaker picked back) and when the call ends.
   */
  private syncHandOff(): void {
    // A hand-off that just completed is said once (#5640).
    const done = this.floor.takeHandOff();
    if (done) this.handOffNotice(done.from, done.to);
    const deadline = this.state === 'active' ? this.floor.handOffDeadline : null;
    if (deadline === null) { this.clearHandOff(); return; }
    if (this.handOffTimer !== undefined) return;
    this.handOffTimer = (this.deps.setTimer ?? setTimeout)(() => {
      this.handOffTimer = undefined;
      if (this.state !== 'active') return;
      const cut = this.floor.handOffExpired();
      const leg = cut === null ? undefined : this.legs.find((l) => l.id === cut);
      if (cut !== null && !leg) {
        // The floor was freed for a speaker no leg holds any more: still pass it on, so the picked one goes.
        this.apply(this.floor.passOn());
        this.emit();
        return;
      }
      if (!leg) {
        // Fired early for a newer hand-off: wait out its own grace. Never re-armed at or past a deadline.
        if ((this.floor.handOffDeadline ?? 0) > this.now()) this.syncHandOff();
        return;
      }
      this.cut(leg);
    }, Math.max(0, deadline - this.now()));
  }

  private clearHandOff(): void {
    if (this.handOffTimer === undefined) return;
    (this.deps.clearTimer ?? ((h: unknown) => clearTimeout(h as ReturnType<typeof setTimeout>)))(this.handOffTimer);
    this.handOffTimer = undefined;
  }

  private apply(effects: FloorEffects): void {
    if (effects.cancel !== undefined) {
      const leg = this.legs.find((l) => l.id === effects.cancel);
      // §21: a reply stopped (muted, cut, interrupted) didn't drain: its offer is dropped.
      if (leg) this.dropPinnedOffer(leg, 'cut');
      leg?.gated?.cancelSpeech?.();
      this.transcript.closeVoice(effects.cancel);
    }
    if (effects.grant !== undefined && this.state === 'active') {
      const leg = this.legs.find((l) => l.id === effects.grant);
      const held = leg?.gated?.heldCount ?? 0;
      leg?.gated?.release();
      // Granted with nothing to say (what it held was dropped): pass the floor on.
      if (held === 0) this.apply(this.floor.drained(effects.grant));
    }
    this.syncHandOff();
  }

  /** §21: the exchange's token: personSeq, and the counter of exchanges opened. */
  private exchangeToken(): string {
    return `${this.personSeq}:${this.exchangeSeq}`;
  }

  /** §21: a ruling-6 yes on a leg with the offer on is stored, once, as the approval an offer may use. A newer one drops the leg's offer. */
  private issue(legId: string, epoch: number, delegationId: string | undefined): void {
    const leg = this.legs.find((l) => l.id === legId);
    if (!leg || leg.epoch !== epoch) return;
    this.dropOffer(legId, 'newer');
    leg.issuance = delegationId !== undefined && this.legOfferOn(leg)
      ? { delegationId, epoch, personSeq: this.personSeq, at: this.now(), used: false }
      : undefined;
  }

  /** §21: a voice delta of `length` came on this leg's session: where it began. */
  private countVoice(leg: Leg, length: number): number {
    const at = leg.voiceChars ?? 0;
    leg.voiceChars = at + length;
    return at;
  }

  /**
   * §21: what became of the voice delta that began at `at`: it opened reply
   * `n`, continued an open reply, or wasn't heard. An offer waiting for its
   * reply is pinned (or dropped) when the delta it names comes.
   */
  private deltaFate(leg: Leg, at: number | null, fate: number | 'continued' | 'unheard'): void {
    if (at === null) return;
    const fates = leg.deltaFates ??= new Map();
    fates.set(at, fate);
    if (fates.size > DELTA_FATES_KEPT) fates.delete(fates.keys().next().value as number);
    const offer = this.offers.get(leg.id);
    if (!offer || offer.replyNo !== null || offer.epoch !== leg.epoch || at < offer.voiceAt) return;
    // A delta that began past the offer's position: the counts disagree (a frame lost or out of order).
    if (at > offer.voiceAt) { this.dropOffer(leg.id, 'counts'); return; }
    const why = this.pinFails(leg, fate);
    if (why) { this.dropOffer(leg.id, why); return; }
    this.pin(offer, fate as number);
  }

  /** Why an offer can't be pinned to the delta with this fate, or null when it can (the reply it opened is still open). */
  private pinFails(leg: Leg, fate: number | 'continued' | 'unheard' | undefined): string | null {
    if (fate === undefined) return 'counts';
    if (fate === 'unheard') return 'unheard';
    if (fate === 'continued') return 'continued';
    return fate === leg.replyNo && leg.replyOpen ? null : 'reply_ended';
  }

  private pin(offer: LegOffer, replyNo: number): void {
    offer.replyNo = replyNo;
    if (offer.timer !== undefined) (this.deps.clearTimer ?? ((h: unknown) => clearTimeout(h as ReturnType<typeof setTimeout>)))(offer.timer);
    offer.timer = undefined;
    this.log(NS, 'info', 'group call: an offer of the floor was pinned to its reply');
  }

  /**
   * §21: a leg's Dispatcher offered the floor (voice.group.offer from a paired
   * computer, or this computer's own gated session). In one synchronous step:
   * the offer is recorded, the approval it rests on is used, and the reply
   * that opened at exactly `voiceAt` is pinned (now, or when it opens).
   */
  private offerArrived(leg: Leg, epoch: number, pin: GroupOfferPin): void {
    const drop = (why: string): void => { this.log(NS, 'info', 'group call: an offer of the floor was dropped', { meta: { why } }); };
    this.log(NS, 'info', 'group call: a Dispatcher offered the floor');
    if (this.state !== 'active' || leg.epoch !== epoch || leg.phase !== 'live' || !this.legOfferOn(leg)) { drop('session'); return; }
    if (!groupOfferCutsEqual()) { drop('cuts'); return; }
    const issued = leg.issuance;
    if (!issued || issued.epoch !== epoch || issued.delegationId !== pin.delegationId) { drop('not_approved'); return; }
    if (issued.used) { drop('duplicate'); return; }
    // Used from here, whatever follows: one offer per approval.
    issued.used = true;
    if (this.now() - issued.at > GROUP_OFFER_ISSUANCE_MS) { drop('expired'); return; }
    if (issued.personSeq !== this.personSeq) { drop('person_spoke'); return; }
    if (!this.offersOn()) { drop('not_on'); return; }
    this.dropOffer(leg.id, 'replaced');
    const offer: LegOffer = { legId: leg.id, epoch, delegationId: pin.delegationId, voiceAt: pin.voiceAt, personSeq: issued.personSeq, replyNo: null };
    if (pin.voiceAt < (leg.voiceChars ?? 0)) {
      const fate = leg.deltaFates?.get(pin.voiceAt);
      const why = this.pinFails(leg, fate);
      if (why) { drop(why); return; }
      this.offers.set(leg.id, offer);
      this.pin(offer, fate as number);
      return;
    }
    // Its delta hasn't come yet: the reply must open at exactly voiceAt, within GROUP_OFFER_OPEN_WAIT_MS.
    this.offers.set(leg.id, offer);
    offer.timer = (this.deps.setTimer ?? setTimeout)(() => {
      if (this.offers.get(leg.id) === offer && offer.replyNo === null) this.dropOffer(leg.id, 'not_opened');
    }, GROUP_OFFER_OPEN_WAIT_MS);
  }

  private dropOffer(legId: string, why: string): void {
    const offer = this.offers.get(legId);
    if (!offer) return;
    this.offers.delete(legId);
    if (offer.timer !== undefined) (this.deps.clearTimer ?? ((h: unknown) => clearTimeout(h as ReturnType<typeof setTimeout>)))(offer.timer);
    this.log(NS, 'info', 'group call: an offer of the floor was dropped', { meta: { why } });
  }

  private dropOffers(why: string): void {
    for (const legId of [...this.offers.keys()]) this.dropOffer(legId, why);
  }

  /** §21: the offer pinned to this leg's open reply is dropped: that reply ended without draining. */
  private dropPinnedOffer(leg: Leg, why: string): void {
    const offer = this.offers.get(leg.id);
    if (offer && offer.replyNo !== null) this.dropOffer(leg.id, why);
  }

  /** §21: the offer pinned to the reply of this leg that is draining now, taken off the list; null with none. */
  private takePinnedOffer(leg: Leg): LegOffer | null {
    const offer = this.offers.get(leg.id);
    if (!offer || offer.replyNo === null || offer.epoch !== leg.epoch || !leg.replyOpen || offer.replyNo !== leg.replyNo) return null;
    this.offers.delete(leg.id);
    if (offer.timer !== undefined) (this.deps.clearTimer ?? ((h: unknown) => clearTimeout(h as ReturnType<typeof setTimeout>)))(offer.timer);
    return offer;
  }

  /**
   * §21, at the pinned reply's drain, after the relay (same step): the checks,
   * the budget, the target marked relayed-to, then the floor and the cue.
   */
  private applyOffer(leg: Leg, offer: LegOffer, relayedTo: string | null, personChoice: string | null = null): void {
    const drop = (why: string): void => { this.log(NS, 'info', 'group call: an offer of the floor was dropped', { meta: { why } }); };
    if (this.state !== 'active' || this.callId === null) return;
    if (offer.personSeq !== this.personSeq) { drop('person_spoke'); return; }
    const target = this.legs.find((l) => l !== leg && !gone(l.phase));
    if (!target || !this.offersOn() || leg.phase !== 'live' || target.phase !== 'live' || this.floor.isMuted(target.id)) { drop('not_on'); return; }
    // The person comes first: a pick, a name not yet answered or Keep asking for someone else stands.
    const pinned = this.floor.pinned;
    if ((pinned !== null && pinned !== target.id) || ((this.floor.isPicked || this.floor.isNamed) && this.floor.addressed !== target.id)
      || (personChoice !== null && personChoice !== target.id)) { drop('person_choice'); return; }
    // The person already chose the target (a pick or a name): the cue still goes, but the exchange is the person's,
    // so the floor isn't touched and nothing is recorded that an Interrupt or a failed cue could withdraw.
    const personsExchange = personChoice === target.id;
    // Busy only when someone other than the target holds the floor: a target already heard takes the offer with no cue, below.
    if (this.floor.addressed !== target.id && this.floor.audible !== null && this.floor.audible !== target.id) { drop('floor_busy'); return; }
    // The budget: the relay's unit for this reply, or one of its own.
    const shared = relayedTo === target.id;
    if (!shared) {
      if (this.relayed >= GROUP_CALL_RELAY_BUDGET) { drop('budget'); return; }
      this.relayed += 1;
    }
    // Before any speech: the target may not act until the person speaks again.
    this.relayedAt.set(target.id, this.personSeq);
    if (this.floor.audible === target.id) {
      this.log(NS, 'info', 'group call: an offer of the floor applied', { meta: { cue: false } });
      return;
    }
    if (!personsExchange) {
      if (!shared) this.exchangeSeq += 1;
      this.apply(this.floor.offerTo(target.id));
    }
    // Its own reply in line went now: that turn is the target's, and no cue is needed.
    if (this.floor.audible === target.id) {
      this.log(NS, 'info', 'group call: an offer of the floor applied', { meta: { cue: false } });
      return;
    }
    // If it stays silent, replies waiting in line go after the usual wait.
    this.armAnswerWait();
    const applied: AppliedOffer | null = personsExchange ? null : { target: target.id, epoch: target.epoch, token: this.exchangeToken() };
    this.appliedOffer = applied;
    const gated = target.gated;
    const redact = this.deps.redact ?? ((text: string): string => text);
    const from = redact(leg.candidate.label).replace(/\s+/g, ' ').trim().slice(0, GROUP_CALL_RELAY_FROM_MAX_CHARS) || 'Dispatcher';
    this.log(NS, 'info', 'group call: an offer of the floor applied', { meta: { cue: true } });
    const failed = (kind: string): void => {
      this.log(NS, 'info', 'group call: the offer\'s cue was not applied', { meta: { kind } });
      // The budget unit and the approval stay spent; nothing is retried. Only this exchange, if still current, is withdrawn.
      if (applied && this.state === 'active' && this.withdrawApplied(applied)) this.emit();
    };
    if (!gated) { failed('no_session'); return; }
    void gated.cueWords({ callId: this.callId, from }).then(
      (ok) => { if (!ok) failed('not_applied'); },
      // telemetry-exempt: voice may not import telemetry (voice-approval-boundary); logged by kind only, never the label.
      (err: unknown) => { failed(err instanceof Error ? err.name : typeof err); },
    );
  }

  /**
   * §21: withdraw an applied offer's exchange, only while that same exchange
   * (its token) is current and its target is still next because of it: who is
   * next goes back to the fallback, and the wait clears. True when it did.
   */
  private withdrawApplied(applied: AppliedOffer): boolean {
    if (this.appliedOffer !== applied) return false;
    this.appliedOffer = null;
    if (applied.token !== this.exchangeToken()) return false;
    const target = this.legs.find((l) => l.id === applied.target && l.epoch === applied.epoch && l.phase === 'live');
    if (!target || this.floor.audible === target.id || this.floor.addressed !== target.id) return false;
    this.apply(this.floor.withdraw(target.id));
    return true;
  }

  private requireLeg(legId: string): Leg {
    const leg = this.state === 'active' ? this.legs.find((l) => l.id === legId) : undefined;
    if (!leg) throw new GroupCallError('not_active', 'That Dispatcher is not in this call.');
    return leg;
  }

  /** The 1:1 call to be adopted runs on this computer's leg's provider (fixed text otherwise). */
  private assertSameProvider(upgradable: GroupUpgradable, local: GroupLegSource): void {
    const providerId = upgradable.providerId;
    if (typeof providerId === 'string' && providerId !== local.candidate.providerId) {
      throw new GroupCallError('not_upgradable', PROVIDER_CHANGED_TEXT);
    }
  }

  private assertEnabled(): void {
    if (!this.deps.isEnabled()) throw new GroupCallError('off', 'Group voice calls are turned off in Experimental settings.');
  }

  private newTranscript(): GroupTranscript {
    return new GroupTranscript({ now: this.now, order: (id) => this.legs.find((l) => l.id === id)?.order ?? 0 });
  }

  /** Something changed: a new seq, then the snapshot goes out. */
  private emit(): void {
    // D3: held words go ahead once no Dispatcher is heard.
    this.settleSpeech();
    // Every change goes out through here: the hand-off timer follows the floor (#5647).
    this.syncHandOff();
    if (this.state !== 'idle' && this.callId !== null) this.seq++;
    this.send();
  }

  private send(): void {
    this.syncWatchdog();
    const snapshot = this.snapshot();
    if (!snapshot) return;
    for (const listener of this.listeners) {
      try { listener(snapshot); } catch { /* telemetry-exempt: a listener's failure must not stop the call or other listeners. */ }
    }
  }
}
