/**
 * Voice as a front end for the Dispatcher (delegation).
 *
 * A voice backend talks; the existing Dispatcher thinks and starts the work.
 * The bridge knows the backend only as a VoiceBackendSession (backend.ts), so
 * any backend and any Dispatcher CLI pair up. When the voice model delegates
 * (a `delegation` event), the bridge:
 *
 * 1. says "Checking." at once (an interim answer);
 * 2. sends what the person said since the last delegation, from the input
 *    transcript, to the Dispatcher's chat agent as an ordinary chat message
 *    with source 'voice' (dispatcher-port). Sends go one at a time, in the
 *    order the delegations came;
 * 3. while that turn works, says now and then what kind of work it is doing
 *    (PROGRESS_LINES, interim answers; fixed text, rate-limited);
 * 4. speaks the final answer of the turn that message started (a final
 *    answer), and the delegation ends there.
 *
 * Answers are matched by turn, never by position: the chat's turns may answer
 * someone typing, or an earlier message. The chat runtime records which
 * messages each turn carries (as it starts, whether the message was sent at
 * once or waited in a queue), and a delegation's turn is the one carrying its
 * own message. A delegation that timed out is gone, so its late answer is
 * spoken to nobody.
 *
 * Safety: the bridge never answers an approval or a Needs-you item. It
 * speaks the arbiter's app-written summaries and eligible approval questions;
 * raw tap-only request text, options and button labels stay on screen.
 * When only other agents or app approvals wait on the person, the bridge
 * names only fresh, identifiable (host, id) items once and never repeats a
 * generic fallback line on unchanged turns (#5270).
 * Words spoken while something waits on a person go in as a queued chat
 * message, not as an answer. The bridge holds a VoiceDispatcherPort, which has
 * no call that answers anything.
 *
 * Delegated requests reach chat as voice messages. Other live talk stays
 * with voice. At call end the call log saves the full transcript and queues
 * a bounded summary and saved-page pointer for the next person message.
 */
import type { ChatEvent, ToolKind } from '../../../shared/chat';
import { appLog } from '../log-service';
import { VOICE_ANSWER_MAX_CHARS, type VoiceAnswerKind, type VoiceBackendSession, type VoiceEvent } from './backend';
import type { DispatcherRole, PersonWaitingItem, PersonWaitingSnapshot, VoiceCallRef, VoiceChannelUpdate, VoiceDispatcherPort, VoiceSendOutcome } from './dispatcher-port';
import type { ConsentArbiter } from './consent-arbiter';

const NS = 'voice:bridge';

/*
 * The voice IS the Dispatcher: no spoken line says it is checking with
 * "the Dispatcher" or a "controller" (pinned in dispatcher-bridge.test.ts).
 */
export const CHECKING_LINE = 'Checking.';
export const NEEDS_YOU_LINE = 'This needs you in Clubhouse.';
export const NO_ANSWER_LINE = "I'm still working on it. You'll see the result in Clubhouse.";
export const UNAVAILABLE_LINE = "I can't do that right now. Check Clubhouse.";
export const NOT_HEARD_LINE = "I didn't catch that. Could you say it again?";
export const SLASH_LINE = 'Slash commands need the keyboard.';
/** Said when the voice hands over words that were only the answer to a voice-approval question. */
export const ANSWER_TAKEN_LINE = 'Okay.';
export const REVERTING_LINE = "I'm restoring files right now. Ask again when that is done.";
/** A delegation with no answer by then is ended with NO_ANSWER_LINE. */
export const DELEGATION_TIMEOUT_MS = 120_000;
/** Maximum local receipt age (monotonic ms) for a waiting-items snapshot to be treated as fresh (#5270). */
export const MAX_WAITING_SNAPSHOT_AGE_MS = 60_000;

/** Authoritative identity key for dedupe and clearing: `(host, id)` together. */
export function waitingItemKey(item: Pick<PersonWaitingItem, 'host' | 'id'>): string {
  return `${item.host.trim().toLowerCase()}\0${item.id.trim()}`;
}

/** Neutral host phrase spoken to the voice provider (computer names are never spoken). */
const DEFAULT_NEUTRAL_HOST_LABEL = 'this computer';

/**
 * Format fresh, identifiable waiting items as one concise spoken notice.
 *
 * Always uses `neutralHostLabel` ("this computer" locally, "your other computer"
 * on a paired call). Computer names (hostnames, FQDNs, aliases, deviceNames)
 * and opaque `item.id` values are never spoken to the voice provider; `item.host`
 * is strictly internal `(host, id)` identity.
 */
export function formatWaitingNotice(
  items: readonly PersonWaitingItem[],
  neutralHostLabel: string = DEFAULT_NEUTRAL_HOST_LABEL,
): string | null {
  if (items.length === 0) return null;
  const first = items[0];
  // `scope === 'elsewhere'` items never have `requester: 'Dispatcher'`; guard here so
  // third-person role words can never be spoken even if called directly.
  if (first.requester === 'Dispatcher') return null;
  const requester = speakable(first.requester);
  const host = speakable(neutralHostLabel) || DEFAULT_NEUTRAL_HOST_LABEL;
  const action = speakable(first.action);
  if (!requester || !host || !action) return null;
  if (items.length === 1) {
    return `${requester} on ${host}: ${action} in Clubhouse.`;
  }
  return `${requester} on ${host}: ${action}, plus ${items.length - 1} more in Clubhouse.`;
}

/**
 * Progress lines, spoken as interim answers while the Dispatcher works on a
 * delegation's turn. Each is fixed text chosen by the kind of work alone: a
 * tool's title, input or output, and anything a person is asked, are never
 * read. A question or permission ends the delegation with NEEDS_YOU_LINE
 * instead.
 */
export const PROGRESS_LINES = {
  reading: "Still checking. I'm reading files.",
  searching: "Still checking. I'm searching.",
  changing: "Still working. I'm making changes.",
  running: "Still working. I'm running a command.",
  fetching: "Still checking. I'm looking something up.",
  helper: 'Still working. A helper is on it.',
  working: 'Still working on it.',
} as const;
/** No progress line sooner than this after the checking line. */
export const PROGRESS_FIRST_MS = 8_000;
/** Progress lines for one delegation are at least this far apart. */
export const PROGRESS_GAP_MS = 20_000;
/** At most this many progress lines for one delegation. */
export const PROGRESS_MAX = 3;

/**
 * News: what the Dispatcher said in a turn nobody on the call started (a
 * helper or agent reporting in, an Action, a remote request, its own system
 * turn), and that it is waiting on the person. A backend that can speak with
 * no delegation open (supportsAnnounce) says it at once. Otherwise, as with
 * GPT-Live, news waits and is said before the next checking line or final
 * answer, after NEWS_INTRO. Only the Dispatcher's own reply is
 * read, made speakable and cut short; anything a person is asked is only
 * ever NEEDS_YOU_LINE.
 */
export const NEWS_INTRO = 'Since we last spoke:';
/** At most this many news items are spoken in one turn; the rest keep waiting. */
export const NEWS_MAX_ITEMS = 3;
/** A news item longer than this is cut, and the rest left to Clubhouse. */
export const NEWS_ITEM_MAX_CHARS = 300;
const NEWS_TURNS_KEPT = 8;

/** A news reply, fit to be spoken and short. */
export function newsItem(text: string): string {
  const plain = speakable(text);
  return plain.length > NEWS_ITEM_MAX_CHARS ? `${plain.slice(0, NEWS_ITEM_MAX_CHARS)}… More in Clubhouse.` : plain;
}

/** The progress line for a kind of tool work. */
export function progressLineFor(kind: ToolKind): string {
  switch (kind) {
    case 'read': return PROGRESS_LINES.reading;
    case 'search': return PROGRESS_LINES.searching;
    case 'edit':
    case 'delete':
    case 'move':
      return PROGRESS_LINES.changing;
    case 'execute': return PROGRESS_LINES.running;
    case 'fetch': return PROGRESS_LINES.fetching;
    default: return PROGRESS_LINES.working;
  }
}
const SPOKEN_MAX_CHARS = 1_200;
/** speakable reads no more than this, so no pattern ever runs over a long answer. */
const SPEAKABLE_INPUT_MAX = 8 * 1024;

/** The part of a backend session the bridge uses. */
export type VoiceBridgeSession = Pick<VoiceBackendSession, 'onEvent' | 'onClosed' | 'answer' | 'announce' | 'cancelSpeech'>;

export interface VoiceBridgeOptions {
  timeoutMs?: number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
  /** Monotonic milliseconds, for spacing progress lines. */
  now?: () => number;
  /** The backend's supportsAnnounce: news is spoken at once instead of waiting for the next answer. */
  supportsAnnounce?: boolean;
  /** The backend's supportsCancelSpeech: a line the person talks over is stopped. */
  supportsCancelSpeech?: boolean;
  /** The call, as its log names it: the transcript header points at its memory page. */
  call?: VoiceCallRef;
  /**
   * Voice approvals (consent-arbiter.ts): its question is said at the end of
   * the next line, in place of NEEDS_YOU_LINE, or at once when it can be. The
   * bridge only speaks its lines; it never decides or answers anything.
   */
  consent?: Pick<ConsentArbiter, 'onLine' | 'takeAnsweredDelegation'> & {
    /** `room` and `carried` let a source of many lines hand out a batch that fits (tap-notices.ts). */
    takeLine(room?: number, carried?: string): string | null;
    needsYouLine(fallback: string, room?: number, carried?: string): string;
    /** The backend took this text. */
    sent?(text: string): void;
  };
  /** Optional accounting/retry hooks; neither can answer anything. */
  consentDelivery?: Pick<ConsentArbiter, 'deferLine' | 'pendingCount'>;
  /** Keeps unspoken delivery counts in the call log, including while the call is live. */
  onPendingUpdates?: (count: number) => void;
  log?: typeof appLog;
  /**
   * Offered each delegation first (voice-end-call.ts); true consumes it, and it is never sent on.
   * A string is sent on instead of the request: the earlier words of a declined unclear hang-up.
   */
  endCall?: (delegationId: string, request: string) => boolean | string;
  /**
   * A group call (#5189 ruling 6): may this delegation go to the Dispatcher?
   * Called once, with the person's words the delegation carries, taken when
   * it arrived. False (now or later): nothing is sent, queued or spoken; the
   * caller has closed the delegation.
   */
  screen?: (delegationId: string, words: string) => boolean | Promise<boolean>;
  /** Optional override for port.waitingItems() snapshot reads (#5270). */
  waitingItems?: () => PersonWaitingSnapshot;
  /** UTC epoch milliseconds wall clock for item expiry checks (default Date.now). */
  wallNow?: () => number;
  /** Maximum local receipt age in milliseconds for snapshot freshness (default MAX_WAITING_SNAPSHOT_AGE_MS). */
  maxSnapshotAgeMs?: number;
  /** Neutral spoken host phrase when no person-set alias is available (default "this computer"). */
  neutralHostLabel?: string;
}

interface Delegation {
  id: string;
  request: string;
  /** The controller message carrying the request, once known. */
  messageId: string | null;
  /** The Dispatcher controller request id, once known. */
  requestId: string | null;
  /** The turn carrying its message, once the runtime says so. */
  turnId: string | null;
  answer: string | null;
  timer: unknown;
  /** Progress lines spoken so far, and the earliest the next may be (monotonic ms). */
  progress: number;
  nextProgressAt: number;
  /** The line for work seen while a progress line had to wait, said when the wait is over. */
  work: string | null;
  /** Says a progress line when the wait is over, even if no new work is reported (a single long tool). */
  tick: unknown;
  /**
   * #5640 D2 hand-off: its Dispatcher offered the floor (voice_offer_floor).
   * No more progress lines are said for it, and only its real final answer
   * carries the offer to the session; the app's own lines carry none.
   */
  offered: boolean;
}

interface TurnReplyBuffer {
  order: string[];
  messages: Map<string, string>;
}

interface NewsEntry {
  text: string;
  deliveryId?: string;
}

/** Open Controller work and unspoken tell_user updates preserved for end-of-call handoff. */
export interface VoiceBridgeHandoffContext {
  openRequestIds: string[];
  unspokenTellUserUpdates: string[];
}

/**
 * Text fit to be spoken: markdown and code dropped, whitespace folded, cut.
 * Reads at most SPEAKABLE_INPUT_MAX characters, and every pattern is bounded,
 * so its time is linear in that. Only ever applied to the Dispatcher's own
 * answer, never to a permission or question (those are never spoken).
 */
export function speakable(text: string): string {
  const input = text.length > SPEAKABLE_INPUT_MAX ? text.slice(0, SPEAKABLE_INPUT_MAX) : text;
  const plain = input
    .replace(/```[^`]{0,8192}```|~~~[^~]{0,8192}~~~/g, ' (code in Clubhouse) ')
    .replace(/`([^`\n]{0,500})`/g, '$1')
    .replace(/!\[[^\]\n]{0,200}\]\([^)\s]{0,500}\)/g, '')
    .replace(/\[([^\]\n]{1,200})\]\([^)\s]{0,500}\)/g, '$1')
    .replace(/^[ \t]{0,3}#{1,6}[ \t]+/gm, '')
    .replace(/^[ \t]{0,3}>[ \t]?/gm, '')
    .replace(/^[ \t]{0,3}[-+*][ \t]+/gm, '')
    // Emphasis marks at the edges of words only: snake_case and a > b keep theirs.
    .replace(/(^|[\s([{])[*_~]{1,3}(?=\S)/g, '$1')
    .replace(/(\S)[*_~]{1,3}(?=\s|$|[.,!?;:)])/g, '$1')
    .replace(/\|/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const cut = text.length > SPOKEN_MAX_CHARS || plain.length > SPOKEN_MAX_CHARS;
  return cut ? `${plain.slice(0, SPOKEN_MAX_CHARS)}… The rest is in Clubhouse.` : plain;
}

/** Add to a bounded set of recent turn ids, dropping the oldest. */
function remember(turns: Set<string>, turnId: string, keep?: (turnId: string) => boolean): void {
  turns.add(turnId);
  if (turns.size <= NEWS_TURNS_KEPT) return;
  // The oldest that may go. One that must stay (`keep`) is never dropped, so the set can run over by those.
  for (const old of turns) {
    if (old === turnId || keep?.(old)) continue;
    turns.delete(old);
    return;
  }
}

/** A Dispatcher event that asks a person for something. Its content is never read here. */
function asksPerson(event: ChatEvent): boolean {
  return event.type === 'permission_request' || event.type === 'question';
}

function outcomeLine(kind: Exclude<VoiceSendOutcome['kind'], 'sent'>): string {
  switch (kind) {
    case 'slash': return SLASH_LINE;
    case 'reverting': return REVERTING_LINE;
    default: return UNAVAILABLE_LINE;
  }
}

export class VoiceDispatcherBridge {
  private heard = '';
  private heardComplete = false;
  private said = '';
  private readonly queue: Delegation[] = [];
  private readonly offs: Array<() => void> = [];
  private stopped = false;
  /** The service can observe close after this bridge has already cleared its queues. */
  private stoppedPendingUpdates: number | null = null;
  private stoppedHandoffContext: VoiceBridgeHandoffContext | null = null;
  /** Detach handle for the active voice call sink on dispatcher-channel. */
  private unregisterVoiceSink: ((unspokenDeliveryIds?: readonly string[]) => void) | null = null;
  /** The delegation whose message is being sent right now: its user_message is the next voice one. */
  private sending: Delegation | null = null;
  /** Sends run one after another, in delegation order. */
  private sendChain: Promise<void> = Promise.resolve();
  /** News waiting to be said, oldest first. */
  private news: NewsEntry[] = [];
  /** The Dispatcher asked the person something no delegation has told them about. */
  private newsNeedsYou = false;
  /** Questions go before reports, and remain until a backend accepts them. */
  private questions: string[] = [];
  /** Handed to the backend, but not yet confirmed in its output transcript. */
  private unconfirmed: Array<{ line: string; from: number }> = [];
  private outputForDelivery = '';
  private outputChars = 0;
  /** Full approval-bearing replies stay in chat; a fixed spoken summary says where they wait. */
  private leftInChat = 0;
  /** Per-turn accumulated reply chunks keyed by turnId -> messageId (supports chunk-only ACP drivers). */
  private readonly turnChunks = new Map<string, TurnReplyBuffer>();
  /** Controller turns that already delivered a tell_user update to Voice (avoid speaking raw wrap-up text twice). */
  private readonly tellUserTurns = new Set<string>();
  /** Controller request IDs started during this call, and those already settled during the call. */
  private readonly callRequestIds = new Set<string>();
  private readonly settledRequestIds = new Set<string>();
  /** Triaged Controller updates received on this call that have not yet been spoken to the user. */
  private readonly unspokenDeliveries = new Map<string, VoiceChannelUpdate>();
  /** The latest reply of each recent turn no delegation owns, until it ends. */
  private readonly otherTurnReplies = new Map<string, string>();
  /** Recent turns the Dispatcher started on its own. */
  private readonly systemTurns = new Set<string>();
  /** Recent controller turns that have started and not ended. */
  private readonly openTurns = new Set<string>();
  /** Recent turns in which the person was asked something (a permission or a question). */
  private readonly askedTurns = new Set<string>();
  /** The other Dispatcher agent asked the person something, and it may still wait: checked again on each new reply. */
  private coordinatorAsking = false;
  private readonly timeoutMs: number;
  private readonly setTimer: (fn: () => void, ms: number) => unknown;
  private readonly clearTimer: (handle: unknown) => void;
  private readonly now: () => number;
  private readonly supportsAnnounce: boolean;
  private readonly supportsCancelSpeech: boolean;
  /** The bridge gave the voice something to say since the person last started speaking. */
  private spokeSinceSpeech = false;
  /** The person is speaking: from speech_started until the voice speaks or delegates. */
  private personSpeaking = false;
  private readonly log: typeof appLog;
  private readonly endCall?: (delegationId: string, request: string) => boolean | string;
  private readonly screen?: (delegationId: string, words: string) => boolean | Promise<boolean>;
  private readonly call: VoiceCallRef | undefined;
  private readonly consent: VoiceBridgeOptions['consent'];
  private readonly consentDelivery: VoiceBridgeOptions['consentDelivery'];
  private readonly onPendingUpdates: VoiceBridgeOptions['onPendingUpdates'];
  private readonly waitingItems?: () => PersonWaitingSnapshot;
  private readonly wallNow: () => number;
  private readonly maxSnapshotAgeMs: number;
  private readonly neutralHostLabel: string;
  /** Authoritative `(host, id)` keys already spoken while still pending; pruned whenever an item clears. */
  private readonly announcedWaitingKeys = new Set<string>();

  constructor(private readonly session: VoiceBridgeSession, private readonly port: VoiceDispatcherPort, options: VoiceBridgeOptions = {}) {
    this.timeoutMs = options.timeoutMs ?? DELEGATION_TIMEOUT_MS;
    this.setTimer = options.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
    this.clearTimer = options.clearTimer ?? ((h) => clearTimeout(h as ReturnType<typeof setTimeout>));
    this.now = options.now ?? (() => performance.now());
    this.supportsAnnounce = options.supportsAnnounce === true;
    this.supportsCancelSpeech = options.supportsCancelSpeech === true;
    this.log = options.log ?? appLog;
    this.endCall = options.endCall;
    this.screen = options.screen;
    this.call = options.call;
    this.consent = options.consent;
    this.consentDelivery = options.consentDelivery;
    this.onPendingUpdates = options.onPendingUpdates;
    this.waitingItems = options.waitingItems;
    this.wallNow = options.wallNow ?? (() => Date.now());
    this.maxSnapshotAgeMs = options.maxSnapshotAgeMs ?? MAX_WAITING_SNAPSHOT_AGE_MS;
    this.neutralHostLabel = options.neutralHostLabel ?? DEFAULT_NEUTRAL_HOST_LABEL;
    if (this.consent) this.offs.push(this.consent.onLine(() => { this.sayConsentLine(); this.recordPending(); }));
    this.offs.push(session.onEvent((event) => this.onVoiceEvent(event)));
    this.offs.push(session.onClosed(() => { void this.stop(); }));
    this.offs.push(port.onDispatcherEvent((event, role) => { this.onDispatcherEvent(event, role); this.recordPending(); }));
    if (port.registerVoiceCallSink) {
      this.unregisterVoiceSink = port.registerVoiceCallSink((update) => {
        this.onVoiceDelivery(update);
        this.recordPending();
      });
    }
  }

  /** Delegations still waiting on the Dispatcher, oldest first. For tests and status. */
  get pending(): string[] { return this.queue.map((d) => d.id); }

  /**
   * #5640 D2 hand-off (voice-group-v1 §21), for voice_offer_floor: exactly one
   * of the Dispatcher's chat turns is open, and it is the turn of one of this
   * call's live delegations. That delegation's real final answer then carries
   * the offer, and no more progress lines are said for it. Anything else
   * (no turn or several open, a system or news turn, the person typing, a
   * turn whose delegation already got its final answer) is false, alike.
   */
  offerFloor(): boolean {
    if (this.stopped || this.openTurns.size !== 1) return false;
    const [turnId] = this.openTurns;
    const d = this.forTurn(turnId);
    if (!d) return false;
    d.offered = true;
    d.work = null;
    this.clearTimer(d.tick);
    d.tick = null;
    this.log(NS, 'info', 'Voice floor offer bound to a delegation', { meta: { delegationId: d.id } });
    return true;
  }

  get pendingUpdates(): number {
    if (this.stoppedPendingUpdates !== null) return this.stoppedPendingUpdates;
    return this.news.length + this.questions.length + this.unconfirmed.length + this.leftInChat + (this.newsNeedsYou ? 1 : 0) + (this.consentDelivery?.pendingCount() ?? 0);
  }

  /** Open Controller request IDs and unspoken tell_user updates for the end-of-call handoff. */
  get handoffContext(): VoiceBridgeHandoffContext {
    return this.stoppedHandoffContext ?? this.snapshotHandoffContext();
  }

  private snapshotHandoffContext(): VoiceBridgeHandoffContext {
    const open = new Set<string>();
    for (const id of this.callRequestIds) {
      if (!this.settledRequestIds.has(id)) open.add(id);
    }
    for (const d of this.queue) {
      if (d.requestId) open.add(d.requestId);
    }
    const unspokenTellUserUpdates: string[] = [];
    for (const update of this.unspokenDeliveries.values()) {
      const formatted = update.fromName ? `${update.fromName}: ${update.text}` : update.text;
      if (formatted.trim()) unspokenTellUserUpdates.push(formatted.trim());
    }
    return { openRequestIds: [...open], unspokenTellUserUpdates };
  }

  /** Unregister the active voice call sink and flush any unspoken updates cleanly to Chat. Idempotent. */
  detachVoiceSink(): void {
    if (!this.unregisterVoiceSink) return;
    if (this.stoppedHandoffContext === null) this.stoppedHandoffContext = this.snapshotHandoffContext();
    const unspokenIds = [...this.unspokenDeliveries.keys()];
    const unregister = this.unregisterVoiceSink;
    this.unregisterVoiceSink = null;
    try {
      unregister(unspokenIds);
    } catch (err) {
      // telemetry-exempt: logged by kind; call cleanup continues unconditionally.
      this.log(NS, 'warn', 'Voice sink unregister failed', { meta: { kind: err instanceof Error ? err.name : typeof err } });
    }
  }

  private recordPending(): void { this.onPendingUpdates?.(this.pendingUpdates); }

  private trackDelivery(...lines: string[]): void {
    this.unconfirmed.push(...lines.map((line) => ({ line, from: this.outputChars })));
  }

  /** Detach. Unspoken Controller updates are flushed to Chat and per-turn state is cleared. */
  async stop(): Promise<void> {
    if (this.stopped) return;
    this.stoppedPendingUpdates = this.pendingUpdates;
    if (this.stoppedHandoffContext === null) this.stoppedHandoffContext = this.snapshotHandoffContext();
    this.stopped = true;
    this.detachVoiceSink();
    for (const off of this.offs.splice(0)) off();
    for (const d of this.queue.splice(0)) { this.clearTimer(d.timer); this.clearTimer(d.tick); }
    this.recordPending();
    if (this.pendingUpdates) this.log(NS, 'info', 'Call ended with updates not spoken; they remain in Clubhouse', { meta: { count: this.pendingUpdates } });
    this.news = [];
    this.newsNeedsYou = false;
    this.questions = [];
    this.turnChunks.clear();
    this.tellUserTurns.clear();
    this.callRequestIds.clear();
    this.settledRequestIds.clear();
    this.unspokenDeliveries.clear();
    this.otherTurnReplies.clear();
    this.systemTurns.clear();
    this.openTurns.clear();
    this.askedTurns.clear();
    this.coordinatorAsking = false;
    this.announcedWaitingKeys.clear();
    // In the order spoken: the person's words came before the model's reply when heardComplete.
    if (this.heardComplete) await this.flushHeard();
    await this.flushSaid();
    await this.flushHeard();
  }

  private onVoiceEvent(event: VoiceEvent): void {
    if (this.stopped) return;
    switch (event.type) {
      case 'transcript':
        if (event.speaker === 'person') {
          // The person starts again after the voice model spoke: earlier words
          // that went to nobody are noted, then what the model said, in the
          // order they were spoken (the words came first when heardComplete).
          if (this.heardComplete) void this.flushHeard();
          if (this.said) void this.flushSaid();
          this.heard += event.delta;
        } else {
          if (this.heard) this.heardComplete = true;
          this.said += event.delta;
          this.outputForDelivery = `${this.outputForDelivery}${event.delta}`.slice(-32_000);
          this.outputChars += event.delta.length;
          const plain = (text: string) => text.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
          const bufferStart = this.outputChars - this.outputForDelivery.length;
          this.unconfirmed = this.unconfirmed.filter((item) => {
            const target = plain(item.line);
            return !target || !plain(this.outputForDelivery.slice(Math.max(0, item.from - bufferStart))).includes(target);
          });
          this.recordPending();
          this.personDone();
        }
        break;
      case 'delegation':
        this.personDone();
        this.delegate(event.id);
        break;
      case 'speech_started':
        this.bargeIn();
        break;
      default:
        break;
    }
  }

  private delegate(delegationId: string): void {
    // The words were the person's answer to a voice-approval question: never passed on as a request.
    if (this.consent?.takeAnsweredDelegation()) {
      this.heard = '';
      this.heardComplete = false;
      this.answerTaken(delegationId);
      return;
    }
    const heard = this.heard.trim();
    this.heard = '';
    this.heardComplete = false;
    // Hanging up by voice: a consumed delegation is dropped here; nothing is sent, queued or answered for it.
    const handled = this.endCall?.(delegationId, heard);
    if (handled === true) return;
    // A declined unclear hang-up: its earlier words go on as the request, instead of the "no".
    const request = typeof handled === 'string' ? handled : heard;
    // A group call: only the participant chosen to answer passes the request on, judged on these words
    // (taken now, so what the person says while the choice settles never replaces them).
    if (this.screen) {
      const verdict = this.screen(delegationId, request);
      if (verdict === true) this.start(delegationId, request);
      else if (verdict !== false) void verdict.then((ok) => { if (ok && !this.stopped) this.start(delegationId, request); });
      return;
    }
    this.start(delegationId, request);
  }

  private start(delegationId: string, request: string): void {
    const d: Delegation = {
      id: delegationId, request, messageId: null, requestId: null, turnId: null, answer: null, timer: null,
      progress: 0, nextProgressAt: this.now() + PROGRESS_FIRST_MS, work: null, tick: null, offered: false,
    };
    this.queue.push(d);
    this.log(NS, 'info', 'Voice delegation started', { meta: { delegationId: d.id, requestChars: request.length } });
    const checking = this.withNews(CHECKING_LINE);
    // News makes the checking line long: the first progress line waits a full gap, so it doesn't follow on its heels.
    if (checking.text !== CHECKING_LINE) d.nextProgressAt = this.now() + PROGRESS_GAP_MS;
    if (this.speak(d, checking.text, 'interim')) {
      for (const id of checking.deliveryIds) this.unspokenDeliveries.delete(id);
    }
    d.timer = this.setTimer(() => this.finish(d, NO_ANSWER_LINE), this.timeoutMs);
    // What the voice model said so far is noted before the words go, and each send waits for the one before it.
    const said = this.takeSaid();
    this.sendChain = this.sendChain.then(() => this.send(d, said));
  }

  private async send(d: Delegation, said: string): Promise<void> {
    if (said) await this.note('said', said);
    if (this.stopped || !this.queue.includes(d)) return;
    if (!d.request) { this.finish(d, NOT_HEARD_LINE); return; }
    let outcome: VoiceSendOutcome;
    this.sending = d;
    try {
      outcome = await this.port.sendVoiceMessage(d.request);
    } catch (err) {
      // telemetry-exempt: logged by kind; the person hears UNAVAILABLE_LINE.
      this.log(NS, 'warn', 'Voice message to the Dispatcher failed', { meta: { kind: err instanceof Error ? err.name : typeof err } });
      outcome = { kind: 'unavailable' };
    } finally {
      this.sending = null;
    }
    if (this.stopped || !this.queue.includes(d)) return;
    if (outcome.kind !== 'sent') { this.finish(d, outcomeLine(outcome.kind)); return; }
    if (!d.messageId && outcome.messageId) d.messageId = outcome.messageId;
    if (!d.requestId && outcome.requestId) {
      d.requestId = outcome.requestId;
      this.callRequestIds.add(outcome.requestId);
    }
    if (d.messageId && d.turnId === null) {
      for (const turnId of this.openTurns) this.bind(turnId);
    }
    // The Dispatcher is already asking a person something: say so now. The
    // words wait in the queue as a message; they answer nothing.
    if (this.port.waitingOnPerson() === 'dispatcher') this.finish(d, NEEDS_YOU_LINE);
  }

  /**
   * Direct Controller -> Voice return path (#5929): triaged tell_user and
   * request-outcome updates arrive here while the call is active instead of
   * waking or posting to Dispatcher Chat.
   */
  private onVoiceDelivery(update: VoiceChannelUpdate): void {
    if (this.stopped) return;
    if (update.requestId && (update.kind === 'answer' || update.kind === 'update')) {
      this.settledRequestIds.add(update.requestId);
    }
    if (update.kind !== 'update') {
      for (const turnId of this.openTurns) this.tellUserTurns.add(turnId);
    }
    const matched = this.matchDelegationForUpdate(update);
    const raw = update.fromName ? `${update.fromName}: ${update.text}` : update.text;
    const waiting = this.port.waitingOnPerson() === 'dispatcher';
    if (matched) {
      if (waiting) {
        this.unspokenDeliveries.set(update.deliveryId, update);
        this.finish(matched, NEEDS_YOU_LINE);
        return;
      }
      const spoken = speakable(raw);
      if (!spoken) {
        this.unspokenDeliveries.set(update.deliveryId, update);
        return;
      }
      const notice = this.takeFreshWaitingNotice();
      const delivered = this.finish(matched, notice ? `${spoken} ${notice}` : spoken, true);
      if (!delivered) this.unspokenDeliveries.set(update.deliveryId, update);
      return;
    }
    // Async completion or update after the delegation closed (or unsolicited news).
    this.unspokenDeliveries.set(update.deliveryId, update);
    if (waiting) {
      this.leftInChat++;
      // Omit deliveryId from the placeholder so the real update stays in unspokenDeliveries
      // and flushes cleanly to Dispatcher Chat at hang-up.
      this.news.push({ text: 'A reply about the waiting request is in Clubhouse. Review its full details on screen.' });
      if (!this.announceNeedsYou()) this.newsNeedsYou = true;
      return;
    }
    if (!raw.trim()) {
      this.unspokenDeliveries.delete(update.deliveryId);
      return;
    }
    const item = newsItem(raw);
    if (!item) {
      // Non-empty content with nothing speakable (e.g. markdown/image-only):
      // keep deliveryId in unspokenDeliveries so it flushes to Chat at hang-up.
      this.leftInChat++;
      return;
    }
    // If speakable() replaced code blocks or truncated long content, keep deliveryId
    // in unspokenDeliveries so the full content still flushes to Chat at hang-up.
    const hasUnspokenDetail = item.includes('(code in Clubhouse)')
      || item.endsWith('More in Clubhouse.')
      || item.endsWith('The rest is in Clubhouse.');
    if (hasUnspokenDetail) this.leftInChat++;
    if (this.consentDelivery?.pendingCount()) {
      this.news.push(hasUnspokenDetail ? { text: item } : { text: item, deliveryId: update.deliveryId });
      this.sayConsentLine();
      return;
    }
    if (this.announce(item)) {
      if (!hasUnspokenDetail) this.unspokenDeliveries.delete(update.deliveryId);
      this.trackDelivery(item);
      return;
    }
    this.news.push(hasUnspokenDetail ? { text: item } : { text: item, deliveryId: update.deliveryId });
  }

  private matchDelegationForUpdate(update: VoiceChannelUpdate): Delegation | undefined {
    if (update.requestId) {
      return this.queue.find((d) => d.requestId === update.requestId);
    }
    if (update.kind === 'answer' && !update.fromName) {
      const openBound = this.queue.find((d) => d.turnId !== null && this.openTurns.has(d.turnId));
      if (openBound) return openBound;
      if (this.queue.length === 1) {
        const only = this.queue[0];
        if (only && (only.turnId !== null || only.messageId !== null || only.requestId !== null || this.sending === only)) {
          return only;
        }
      }
    }
    return undefined;
  }

  /**
   * Accumulate streamed `agent_message_chunk` and finalized `agent_message`
   * events per `(turnId, messageId)`. Finalized `agent_message` cleanly
   * overwrites accumulated chunks for the same message so chunk-only drivers
   * (ACP / Antigravity) and finalizing drivers (Claude / Codex / Copilot) both
   * resolve to the exact final reply without duplication.
   */
  private recordTurnReply(
    turnId: string,
    event: Extract<ChatEvent, { type: 'agent_message' | 'agent_message_chunk' }>,
  ): string {
    if (event.data.subagentId) return this.latestTurnReply(turnId);
    if (event.type === 'agent_message') {
      if (!event.data.text.trim()) return this.latestTurnReply(turnId);
    } else if (typeof event.data.text !== 'string' || !event.data.text) {
      return this.latestTurnReply(turnId);
    }
    let buf = this.turnChunks.get(turnId);
    if (!buf) {
      if (this.turnChunks.size >= NEWS_TURNS_KEPT * 2) {
        for (const old of this.turnChunks.keys()) {
          if (old !== turnId && !this.openTurns.has(old) && !this.forTurn(old)) {
            this.turnChunks.delete(old);
            break;
          }
        }
      }
      buf = { order: [], messages: new Map() };
      this.turnChunks.set(turnId, buf);
    }
    const msgId = event.data.messageId || '__default__';
    if (!buf.messages.has(msgId)) {
      buf.order.push(msgId);
      buf.messages.set(msgId, '');
    }
    if (event.type === 'agent_message') {
      buf.messages.set(msgId, event.data.text.slice(0, SPEAKABLE_INPUT_MAX));
    } else {
      const current = buf.messages.get(msgId) ?? '';
      if (current.length < SPEAKABLE_INPUT_MAX) {
        buf.messages.set(msgId, (current + event.data.text).slice(0, SPEAKABLE_INPUT_MAX));
      }
    }
    return this.latestTurnReply(turnId);
  }

  /** Latest non-empty accumulated reply for `turnId` (models may think aloud first, then answer). */
  private latestTurnReply(turnId: string): string {
    const buf = this.turnChunks.get(turnId);
    if (!buf) return '';
    for (const id of [...buf.order].reverse()) {
      const text = buf.messages.get(id)?.trim();
      if (text) return text;
    }
    return '';
  }

  private onDispatcherEvent(event: ChatEvent, role: DispatcherRole): void {
    if (this.stopped) return;
    if (role === 'controller' && event.turnId) this.bind(event.turnId);
    if (asksPerson(event)) {
      if (event.type === 'question' && !this.consent) {
        // Its prompt can contain a command, path or option list too. The full question
        // stays on its card; say what is waiting and where, without reading its input.
        this.questions.push('I have a question waiting for you. Answer it on the call screen or in Needs you.');
        this.leftInChat++;
      }
      // Never the title, the questions or the options: only that it needs them.
      // A controller question belongs to its turn; anything the other agent asks can
      // come of any delegation whose turn is running.
      const turnId = role === 'controller' ? event.turnId : undefined;
      // A turn that asked the person anything is never news: its reply may describe the ask.
      // With no controller turn (the other agent asked), every turn that may have led to it is marked: those
      // seen starting, and any with a reply waiting, which covers one that started before the call.
      // A turn whose first reply comes while that ask may still wait is marked then (agent_message / chunk).
      if (turnId) this.markAsked(turnId);
      else {
        for (const open of new Set([...this.openTurns, ...this.otherTurnReplies.keys()])) this.markAsked(open);
        this.coordinatorAsking = true;
      }
      let told = false;
      for (const d of [...this.queue]) {
        if (d.turnId !== null && (turnId === undefined || d.turnId === turnId)) { this.finish(d, NEEDS_YOU_LINE); told = true; }
      }
      // No delegation was waiting on it: the person hears now, or at the next chance.
      if (!told && !this.announceNeedsYou()) this.newsNeedsYou = true;
      return;
    }
    if (role !== 'controller') return;
    switch (event.type) {
      case 'turn_started':
        if (!event.turnId) return;
        this.turnChunks.delete(event.turnId);
        this.tellUserTurns.delete(event.turnId);
        remember(this.openTurns, event.turnId);
        if (event.data.trigger === 'system') remember(this.systemTurns, event.turnId);
        return;
      case 'tool_call':
        if (event.data.status === 'pending' || event.data.status === 'in_progress') {
          this.progress(event.turnId, event.data.subagentId ? PROGRESS_LINES.helper : progressLineFor(event.data.kind));
        }
        return;
      case 'subagent':
        if (event.data.status === 'running') this.progress(event.turnId, PROGRESS_LINES.helper);
        return;
      case 'user_message': {
        // The voice message being sent, as the runtime took it. Its turn is
        // still looked up from the runtime, never taken from this event.
        const d = this.sending;
        if (!d || d.messageId || event.data.source !== 'voice') return;
        d.messageId = event.data.messageId;
        if (event.turnId) this.bind(event.turnId);
        return;
      }
      case 'queue_state': {
        // A queued voice message that was taken out never gets a turn.
        const { messageIds, status } = event.data.transition;
        if (status !== 'removed' && status !== 'failed') return;
        for (const d of [...this.queue]) {
          if (d.messageId && messageIds.includes(d.messageId)) this.finish(d, NO_ANSWER_LINE);
        }
        return;
      }
      case 'agent_message_chunk':
      case 'agent_message': {
        if (event.data.subagentId || !event.turnId) return;
        const latest = this.recordTurnReply(event.turnId, event);
        if (!latest) return;
        const d = this.forTurn(event.turnId);
        if (d) d.answer = latest;
        else {
          // A turn's first reply while the other agent's ask may still wait: the reply may describe that ask, so
          // the turn is marked, even one not open when the ask came (it began before the call, or after the ask).
          // Once the Dispatcher no longer waits on the person, the ask is over and later replies are not marked.
          if (this.coordinatorAsking && !this.otherTurnReplies.has(event.turnId)) {
            if (this.port.waitingOnPerson() === 'dispatcher') this.markAsked(event.turnId);
            else this.coordinatorAsking = false;
          }
          this.otherTurnReplies.delete(event.turnId);
          this.otherTurnReplies.set(event.turnId, latest);
        }
        return;
      }
      case 'turn_ended': {
        const asked = event.turnId ? this.askedTurns.delete(event.turnId) : false;
        const deliveredViaTellUser = event.turnId ? this.tellUserTurns.delete(event.turnId) : false;
        const chunkAnswer = event.turnId ? this.latestTurnReply(event.turnId) : '';
        if (event.turnId) {
          this.openTurns.delete(event.turnId);
          this.turnChunks.delete(event.turnId);
        }
        const d = this.forTurn(event.turnId);
        if (!d) {
          if (deliveredViaTellUser) {
            if (event.turnId) {
              this.otherTurnReplies.delete(event.turnId);
              this.systemTurns.delete(event.turnId);
            }
            return;
          }
          this.otherTurnEnded(event.turnId, asked);
          return;
        }
        // The final answer of its turn (fallback when Controller did not call tell_user).
        // If the Dispatcher still waits on the person, that comes first; if only others do,
        // the answer and a nudge.
        const waiting = this.port.waitingOnPerson();
        if (waiting === 'dispatcher') { this.finish(d, NEEDS_YOU_LINE); return; }
        const rawAnswer = d.answer || chunkAnswer;
        const answer = (rawAnswer && speakable(rawAnswer)) || NO_ANSWER_LINE;
        const notice = this.takeFreshWaitingNotice();
        // Only the Dispatcher's own answer carries an offer (§21); NO_ANSWER_LINE in its place carries none.
        this.finish(d, notice ? `${answer} ${notice}` : answer, answer !== NO_ANSWER_LINE);
        return;
      }
      case 'session_ended': {
        this.turnChunks.clear();
        this.otherTurnReplies.clear();
        this.tellUserTurns.clear();
        this.openTurns.clear();
        return;
      }
      default:
        return;
    }
  }

  /**
   * The Dispatcher started work in a turn: say so, briefly, for the delegation
   * that turn answers. Rate-limited per delegation (not before
   * PROGRESS_FIRST_MS, PROGRESS_GAP_MS apart, at most PROGRESS_MAX). Work
   * reported while a line must wait is said when the wait is over, by the
   * delegation's tick; a turn that reports nothing new hears
   * PROGRESS_LINES.working then. Nothing is said while the Dispatcher waits on
   * the person, since NEEDS_YOU_LINE is what they hear then. Progress lines
   * never carry news: that waits for the final answer.
   */
  private progress(turnId: string | undefined, line: string): void {
    const d = this.forTurn(turnId);
    if (!d || d.offered || d.progress >= PROGRESS_MAX) return;
    // Too soon, or the person is speaking: held for the tick, which says it once they finish.
    if (this.personSpeaking || this.now() < d.nextProgressAt) { d.work = line; return; }
    this.sayProgress(d, line);
  }

  /**
   * Say a progress line now if the person isn't being waited on, and set the
   * next tick. While the person speaks, the line is held instead (as news is):
   * it stays the delegation's work, nothing is counted, and no tick is set:
   * one looking again while they speak would only hold it again. personDone
   * re-arms the tick the moment they finish, so it is said once. Until the
   * voice speaks or delegates, nothing more is said; the final answer and
   * NEEDS_YOU_LINE are never held.
   */
  private sayProgress(d: Delegation, line: string): void {
    if (d.offered) return;
    const at = this.now();
    if (this.personSpeaking) {
      d.work = line;
      return;
    }
    if (this.port.waitingOnPerson() !== 'dispatcher') {
      d.progress++;
      d.work = null;
      if (this.speak(d, line, 'interim')) {
        this.log(NS, 'info', 'Voice progress line sent', { meta: { delegationId: d.id, chars: line.length } });
      }
    }
    d.nextProgressAt = at + PROGRESS_GAP_MS;
    this.scheduleTick(d);
  }

  /** While a delegation's turn runs, the next progress line comes when its wait is over. */
  private scheduleTick(d: Delegation, delayMs = Math.max(0, d.nextProgressAt - this.now())): void {
    this.clearTimer(d.tick);
    d.tick = null;
    if (this.stopped || d.turnId === null || d.offered || d.progress >= PROGRESS_MAX || !this.queue.includes(d)) return;
    d.tick = this.setTimer(() => this.onTick(d), delayMs);
  }

  private onTick(d: Delegation): void {
    d.tick = null;
    if (this.stopped || !this.queue.includes(d) || d.progress >= PROGRESS_MAX) return;
    // A timer can fire a little early; wait out the rest.
    if (this.now() < d.nextProgressAt) { this.scheduleTick(d); return; }
    this.sayProgress(d, d.work ?? PROGRESS_LINES.working);
  }

  /**
   * The person started speaking: the voice yields. Work waiting for a
   * progress line is forgotten, and the next progress line is a full gap
   * away. News is not announced over them: it waits for the next answer,
   * which comes after they finish (every delegation starts with the person
   * speaking, so news is kept, not dropped). On a backend with
   * supportsCancelSpeech, a line the bridge gave since the person last spoke
   * is stopped. Delegations stay open and the Dispatcher's work goes on:
   * nothing is cancelled or sent.
   */
  private bargeIn(): void {
    this.personSpeaking = true;
    const at = this.now();
    for (const d of this.queue) {
      d.work = null;
      d.nextProgressAt = Math.max(d.nextProgressAt, at + PROGRESS_GAP_MS);
      this.scheduleTick(d);
    }
    const spoke = this.spokeSinceSpeech;
    this.spokeSinceSpeech = false;
    if (!spoke || !this.supportsCancelSpeech || !this.session.cancelSpeech) return;
    try {
      this.session.cancelSpeech();
    } catch (err) {
      // telemetry-exempt: logged by kind; the line plays out.
      this.log(NS, 'warn', 'Voice could not stop speaking', { meta: { kind: err instanceof Error ? err.name : typeof err } });
    }
  }

  /** The person finished speaking (the voice spoke or delegated): held progress lines are re-armed. */
  private personDone(): void {
    if (!this.personSpeaking) return;
    this.personSpeaking = false;
    for (const d of this.queue) this.scheduleTick(d);
    // A notice held while the person spoke gets another chance without needing
    // a second request event or a new delegation. Delegation handling may take it first.
    queueMicrotask(() => { this.sayConsentLine(); this.recordPending(); });
  }

  /** A turn in which the person was asked something. A mark is kept while its turn is still open or has a reply waiting. */
  private markAsked(turnId: string): void {
    remember(this.askedTurns, turnId, (old) => this.openTurns.has(old) || this.otherTurnReplies.has(old));
  }

  /**
   * Read the live waiting-items snapshot and return one concise spoken notice
   * only for fresh, identifiable, unannounced `elsewhere` items (#5270).
   *
   * - Fresh `items: []` clears announced keys and speaks nothing.
   * - `{ status: 'unknown' }` or stale local receipt speaks nothing (no count fallback).
   * - Dedupe and clearing use `(host, id)` together.
   */
  private takeFreshWaitingNotice(): string | null {
    const snapshot = this.waitingItems?.() ?? this.port.waitingItems?.();
    if (!snapshot || snapshot.status !== 'fresh') return null;
    if (!Number.isFinite(snapshot.capturedAt) || this.now() - snapshot.capturedAt > this.maxSnapshotAgeMs) return null;
    if (snapshot.items.length === 0) {
      this.announcedWaitingKeys.clear();
      return null;
    }
    const wallNowMs = this.wallNow();
    const fresh: PersonWaitingItem[] = [];
    const currentKeys = new Set<string>();
    for (const item of snapshot.items) {
      if (item.scope !== 'elsewhere') continue;
      if (!item.id.trim() || !item.host.trim() || !item.requester.trim() || !item.action.trim()) continue;
      if (!Number.isFinite(item.createdAt) || item.createdAt <= 0) continue;
      if (!Number.isFinite(item.snapshotAt) || item.snapshotAt <= 0) continue;
      if (item.expiresAt !== null && (!Number.isFinite(item.expiresAt) || item.expiresAt <= wallNowMs)) continue;
      const key = waitingItemKey(item);
      if (currentKeys.has(key)) continue;
      currentKeys.add(key);
      fresh.push(item);
    }
    // Prune any previously announced `(host, id)` that has since resolved, cancelled, stopped, or expired.
    for (const key of [...this.announcedWaitingKeys]) {
      if (!currentKeys.has(key)) this.announcedWaitingKeys.delete(key);
    }
    const unannounced = fresh.filter((item) => !this.announcedWaitingKeys.has(waitingItemKey(item)));
    if (unannounced.length === 0) return null;
    for (const item of unannounced) this.announcedWaitingKeys.add(waitingItemKey(item));
    return formatWaitingNotice(unannounced, this.neutralHostLabel);
  }

  private otherTurnEnded(turnId: string | undefined, asked: boolean): void {
    if (!turnId) return;
    const reply = this.otherTurnReplies.get(turnId);
    this.otherTurnReplies.delete(turnId);
    const ownTurn = this.systemTurns.delete(turnId);
    if (!reply || !(ownTurn || this.port.turnIsNews(turnId))) return;
    const waiting = this.port.waitingOnPerson() === 'dispatcher';
    // A reply from an asking turn can restate raw commands, paths or option labels.
    // Keep the complete reply in chat, and make that deferral audible and auditable.
    if (asked || waiting) this.leftInChat++;
    const item = asked || waiting ? 'A reply about the waiting request is in Clubhouse. Review its full details on screen.' : newsItem(reply);
    if (!item) return;
    // The Dispatcher waits on the person (a grant or remote approval asks with no event): the reply may describe
    // what it asks, so only NEEDS_YOU_LINE is said, as the delegated turns do.
    if (waiting) {
      this.news.push({ text: item });
      if (!this.announceNeedsYou()) this.newsNeedsYou = true;
      return;
    }
    // Even a turn that asked a question can also contain a report meant for the person.
    // Speaking it never answers the request: only the independent consent gate can do that.
    if (asked && this.questions.length) {
      this.news.push({ text: item });
      this.announceNeedsYou();
      return;
    }
    if (this.consentDelivery?.pendingCount()) {
      this.news.push({ text: item });
      this.sayConsentLine();
      return;
    }
    if (this.announce(item)) { this.trackDelivery(item); return; }
    this.news.push({ text: item });
  }

  /**
   * Speak news now, on a backend that can speak with no delegation open.
   * False when it can't (GPT-Live) or the session refused: the news waits.
   */
  private announce(text: string): boolean {
    if (!this.supportsAnnounce || !this.session.announce || this.personSpeaking) return false;
    try {
      this.session.announce(text);
      this.spokeSinceSpeech = true;
      this.consent?.sent?.(text);
      return true;
    } catch (err) {
      // telemetry-exempt: logged by kind; the news waits for the next answer instead.
      this.log(NS, 'warn', 'Voice could not announce news', { meta: { kind: err instanceof Error ? err.name : typeof err } });
      return false;
    }
  }

  /** NEEDS_YOU_LINE (or the voice-approval question in its place) said now, only on a backend that can: the question isn't used up unsaid. */
  private announceNeedsYou(): boolean {
    if (!this.supportsAnnounce || !this.session.announce || this.personSpeaking) return false;
    const line = this.withNews(NEEDS_YOU_LINE);
    if (this.announce(line.text)) {
      for (const id of line.deliveryIds) this.unspokenDeliveries.delete(id);
      return true;
    }
    this.questions.unshift(line.text);
    return false;
  }

  /** The line with any waiting news said first. The news is then gone. */
  private withNews(line: string): { text: string; deliveryIds: string[] } {
    const items = this.questions.splice(0);
    const deliveryIds: string[] = [];
    // What the consent line shares the answer with, so it is asked for no more than fits.
    const carried = [...items, line].join(' ');
    const waitingUpdates = this.news.length ? `I've got ${this.news.length} updates waiting for the next turn. They are also in Clubhouse.` : '';
    const room = VOICE_ANSWER_MAX_CHARS - [NEWS_INTRO, carried, waitingUpdates, this.newsNeedsYou ? NEEDS_YOU_LINE : ''].join(' ').length - 1;
    const consent = this.consent?.takeLine(room, carried);
    // Questions and approvals take this turn first. Reports wait, with an honest count.
    if (!items.length && !consent) {
      const taken = this.news.splice(0, NEWS_MAX_ITEMS);
      for (const entry of taken) {
        items.push(entry.text);
        if (entry.deliveryId) deliveryIds.push(entry.deliveryId);
      }
    }
    this.trackDelivery(...items);
    if (consent) this.trackDelivery(consent);
    if (this.news.length) items.push(`I've got ${this.news.length} updates waiting for the next turn. They are also in Clubhouse.`);
    const needsYou = this.newsNeedsYou;
    this.newsNeedsYou = false;
    // Said only if it still waits, and not when the line already says it.
    if (needsYou && line !== NEEDS_YOU_LINE && this.port.waitingOnPerson() === 'dispatcher') items.push(NEEDS_YOU_LINE);
    const out = items.length ? `${NEWS_INTRO} ${items.join(' ')} ${line}` : line;
    const result = consent
      ? out.endsWith(NEEDS_YOU_LINE) ? `${out.slice(0, -NEEDS_YOU_LINE.length)}${consent}` : `${out} ${consent}`
      : this.consent ? this.withConsent(out, room) : out;
    this.recordPending();
    return { text: result, deliveryIds };
  }

  /** A voice-approval question (or reply) goes last, so the person answers right after it; it replaces NEEDS_YOU_LINE. */
  private withConsent(out: string, room: number): string {
    if (!this.consent) return out;
    if (out.endsWith(NEEDS_YOU_LINE)) return `${out.slice(0, -NEEDS_YOU_LINE.length)}${this.consent.needsYouLine(NEEDS_YOU_LINE, room, out)}`;
    const line = this.consent.takeLine(room, out);
    return line ? `${out} ${line}` : out;
  }

  /** Close a delegation that carried only the answer to a voice-approval question. */
  private answerTaken(delegationId: string): void {
    const line = this.consent?.takeLine() ?? ANSWER_TAKEN_LINE;
    try {
      const said = this.withNews(line);
      this.session.answer(delegationId, said.text, 'final');
      for (const id of said.deliveryIds) this.unspokenDeliveries.delete(id);
      this.spokeSinceSpeech = true;
      this.consent?.sent?.(said.text);
    } catch (err) {
      // telemetry-exempt: the session ended or isn't attached; nothing was sent anywhere.
      this.log(NS, 'warn', 'Voice could not speak for a delegation', { meta: { kind: err instanceof Error ? err.name : typeof err } });
    }
  }

  /** The arbiter has something to say now: announced, or said on the oldest open delegation, or else at the next line. */
  private sayConsentLine(): void {
    if (this.stopped || !this.consent || this.personSpeaking) return;
    if (this.supportsAnnounce && this.session.announce) {
      const line = this.consent.takeLine();
      if (line) {
        if (this.announce(line)) this.trackDelivery(line);
        else this.consentDelivery?.deferLine(line);
      }
      return;
    }
    const d = this.queue[0];
    if (!d) return;
    const line = this.consent.takeLine();
    if (line) { this.trackDelivery(line); this.speak(d, line, 'interim'); }
  }

  /** Delegations whose message this chat turn carries now belong to it. */
  private bind(turnId: string): void {
    for (const d of this.queue) {
      if (d.turnId === null && d.messageId && this.port.turnCarries(turnId, d.messageId)) {
        d.turnId = turnId;
        this.scheduleTick(d);
      }
    }
  }

  private forTurn(turnId: string | undefined): Delegation | undefined {
    return turnId ? this.queue.find((d) => d.turnId === turnId) : undefined;
  }

  /**
   * Speak the last line for a delegation and end it. Anything for it
   * afterwards goes nowhere. Unlike progress lines and news, this is not held
   * while the person speaks: it is the answer they are waiting for (or
   * NEEDS_YOU_LINE), and GPT-Live times its own speech of what is appended
   * with session.commentary.append, so it isn't spoken over them by us.
   */
  private finish(d: Delegation, line: string, ownAnswer = false): boolean {
    const index = this.queue.indexOf(d);
    if (index < 0) return false;
    this.queue.splice(index, 1);
    this.clearTimer(d.timer);
    this.clearTimer(d.tick);
    const said = this.withNews(line);
    // #5640 D2 hand-off: only the delegation's real final answer carries its offer. Any app line lets it lapse.
    if (this.speak(d, said.text, 'final', d.offered && ownAnswer)) {
      for (const id of said.deliveryIds) this.unspokenDeliveries.delete(id);
      this.log(NS, 'info', 'Voice answer returned', { meta: { delegationId: d.id, chars: said.text.length } });
      return true;
    }
    return false;
  }

  private speak(d: Delegation, line: string, kind: VoiceAnswerKind, offer = false): boolean {
    try {
      if (offer) this.session.answer(d.id, line, kind, { offer: true });
      else this.session.answer(d.id, line, kind);
      this.spokeSinceSpeech = true;
      this.consent?.sent?.(line);
      return true;
    } catch (err) {
      // telemetry-exempt: the session ended or isn't attached; the chat still has the answer.
      this.log(NS, 'warn', 'Voice could not speak for a delegation', { meta: { kind: err instanceof Error ? err.name : typeof err } });
      this.questions.unshift(line);
      this.recordPending();
      return false;
    }
  }

  private takeSaid(): string {
    const text = this.said.trim();
    this.said = '';
    return text;
  }

  private async flushSaid(): Promise<void> {
    const text = this.takeSaid();
    if (text) await this.note('said', text);
  }

  private async flushHeard(): Promise<void> {
    const text = this.heard.trim();
    this.heard = '';
    this.heardComplete = false;
    if (text) await this.note('heard', text);
  }

  private async note(kind: 'said' | 'heard', text: string): Promise<void> {
    try {
      await this.port.addVoiceNote(kind, text, this.call);
    } catch (err) {
      // telemetry-exempt: a lost transcript note is logged by kind; the conversation goes on.
      this.log(NS, 'warn', 'Voice note could not be added to the Dispatcher chat', { meta: { kind: err instanceof Error ? err.name : typeof err } });
    }
  }
}
