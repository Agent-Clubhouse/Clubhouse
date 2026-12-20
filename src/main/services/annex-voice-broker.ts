/**
 * Voice calls to this computer's Dispatcher from a paired device, brokered
 * here (the TARGET host). One broker for both kinds of caller: a Clubhouse Go
 * phone, or another computer calling this one's Dispatcher. Experimental,
 * behind the voice flag and the host's "Allow calls from paired devices"
 * setting (VOICE_REMOTE_CALLS_FLAG, off by default). Contract:
 * src/shared/voice-broker.ts.
 *
 * The caller sends only its WebRTC offer SDP. This host makes the backend
 * session with its own key, exactly as desktop voice does (the same
 * VoiceBackend, instructions, Dispatcher bridge and usage meter), in its own
 * Dispatcher's name, and gives back the answer SDP. The key and any provider
 * credential never leave main; audio goes between the caller and the
 * backend, never through this host. The host holds the control connection,
 * so delegation reaches this host's Dispatcher (its personality, memory and
 * tools) through the same VoiceDispatcherBridge. Authority is exactly the
 * caller's existing grants (authorize). Voice never answers an approval:
 * when anything waits on the person, the caller is told (voice.attention,
 * one per request, with which card to open), the voice says what it is
 * (voice/tap-notices.ts), and a person taps the normal card, through the
 * existing remote-approval path, under this host's rules.
 *
 * Transport-agnostic: the Annex server authenticates the device, maps it to
 * a VoiceBrokerCaller, calls start / renegotiate / hangUp, and delivers what
 * this module hands to `emit`. Nothing here reads the request, the socket or
 * a header, and nothing the caller sends can pick an endpoint, a key or a
 * backend.
 *
 * Hanging up by voice works as on desktop (voice/voice-end-call.ts): the
 * caller is told the goodbye has begun (voice.ending), and the call ends
 * when its heartbeat reports the goodbye played (playbackDrained), no
 * sooner than the grace floor and no later than the cap. Once the goodbye
 * has begun the hang-up stands: the call can't be resumed, and a backend
 * drop ends it as hangup.
 *
 * Controls, each tested in annex-voice-broker.test.ts:
 *
 * - every call authorizes the caller (pairing and voice grant) first;
 * - the host setting off refuses as voice_off and ends a call in progress;
 * - a session is bound to the device and its pairing incarnation: a hang-up,
 *   renegotiation or resume from another device or pairing reads as
 *   session_gone, and events go only to that device and pairing;
 * - one call on this Mac at a time (desktop or phone), so one per device;
 * - starts and resumes are rate-limited per device, separately;
 * - no limit on a call's length: a 1:1 call with no real activity (or in
 *   provider standby) for 5 minutes ends, and so does a caller gone silent;
 * - a clientSessionId never starts a second session;
 * - unpairing, revoking or re-pairing, the voice flag off, the key gone, the
 *   Dispatcher off, the Mac sleeping or quitting, and dispose end the call
 *   (voice.ended {reason: 'revoked'}) and close the control connection;
 * - the current disclosure version is required;
 * - no key, SDP or provider text is logged, returned or emitted: refusals
 *   are fixed codes with fixed text, and logs carry codes only.
 *
 * "Incarnation" is the PAIRING incarnation, which changes when the device is
 * re-paired or revoked. It is not the TCP/TLS connection: a phone that
 * switches networks reconnects with the same pairing and keeps its session.
 */
import { createHmac, randomBytes, timingSafeEqual } from 'crypto';
import { appLog } from './log-service';
import { VOICE_DISCLOSURE_VERSION, VOICE_STANDBY_END_MINUTES } from '../../shared/voice';
import {
  VOICE_BROKER_CLIENT_SESSION_ID, VOICE_BROKER_DELTA_MAX_CHARS, VOICE_BROKER_OFFER_MAX_CHARS, VOICE_BROKER_SESSION_ID,
  isVoiceBrokerHeartbeat, voiceBrokerRefusal,
  type VoiceBrokerAuth, type VoiceBrokerAvailability, type VoiceBrokerCapability, type VoiceBrokerCaller, type VoiceBrokerUnavailableReason, type VoiceBrokerEndReason, type VoiceBrokerEvent, type VoiceBrokerHangUpAnswer,
  type VoiceBrokerRefusalCode, type VoiceBrokerRenegotiateAnswer, type VoiceBrokerResult, type VoiceBrokerResumeReason,
  type VoiceBrokerStartAnswer, type VoiceBrokerSummaryAnswer, type VoiceBrokerTranscriptPage, type VoiceBrokerTranscriptTurn,
  VOICE_BROKER_CURSOR_MAX_CHARS, VOICE_BROKER_CURSOR_TTL_MS, VOICE_BROKER_END_REASONS, VOICE_BROKER_PAGE_MAX_BYTES, VOICE_BROKER_PAGE_MAX_TURNS,
  VOICE_BROKER_UNCONFIRMED_REPLACE_MS, VOICE_BROKER_UNCONFIRMED_SILENCE_MS,
  VOICE_BROKER_NO_LIFETIME_S, VOICE_BROKER_SILENCE_MS, VOICE_BROKER_SUMMARY_MAX_CHARS, VOICE_BROKER_TURN_MAX_CHARS,
  VOICE_BROKER_GROUP_CALL_ID, VOICE_BROKER_GROUP_CATCH_UP_MAX_CHARS,
  type VoiceBrokerGroupAvailability, type VoiceBrokerGroupReason,
  VOICE_BROKER_DELEGATION_ID, VOICE_BROKER_GROUP_DELEGATION_WAIT_MS, VOICE_BROKER_GROUP_DELEGATIONS_PENDING_MAX,
  parseVoiceBrokerGroupDelegationVerdict, type VoiceBrokerGroupDelegationAnswer,
  parseVoiceBrokerGroupRelay, type VoiceBrokerGroupRelayAnswer,
  parseVoiceBrokerGroupCue, type VoiceBrokerGroupCueAnswer,
  parseVoiceBrokerGroupAdd, parseVoiceBrokerGroupControl, parseVoiceBrokerGroupPrepareAdd, voiceBrokerGroupRefusalStatus,
  type VoiceBrokerGroupControlAnswer, type VoiceBrokerGroupRefusal, type VoiceBrokerGroupResult,
} from '../../shared/voice-broker';
import {
  GROUP_CALL_CONTRACT_VERSION, GROUP_CALL_ERROR_CODES, GROUP_CALL_RELAY_FROM_MAX_CHARS, GROUP_CALL_RELAY_MAX_CHARS, GROUP_CALL_TRANSCRIPT_MAX,
  type GroupCallConsentRequest, type GroupCallErrorCode, type GroupCallHosts, type GroupCallSnapshot, type GroupCallStartedView,
} from '../../shared/voice-group';
import type { VoiceTranscriptTurn } from '../../shared/voice';
import { registerVoiceHandover, type VoiceHandoverSource, type VoiceSessionHandover } from './voice/voice-handover';
import type { GroupPhonePort } from './voice/group/group-phone';
import { isVoiceGroupCallsEnabled } from './voice/group/group-call-flag';
import { GROUP_DELEGATION_DECLINED, groupCueInstruction, groupLegInstructions, groupRelayInstruction } from './voice/group/group-instructions';
import { GroupOfferWatch, setGroupOfferSource, type GroupOfferLeg } from './voice/group/group-offer';
import type { VoiceCallLog, VoiceCallRecord } from '../../shared/voice-call-log';
import { redactSecretValues } from '../telemetry/diag-redaction';
import type { VoiceAnswerKind, VoiceAnswerOptions, VoiceBackend, VoiceBackendSession } from './voice/backend';
import { selectedVoice, selectedVoiceBackend } from './voice/voice-backends';
import { isRemoteVoiceCallsAllowed, isVoiceEnabled, resolveVoiceKey } from './voice/voice-credentials';
import { createDispatcherPort, type PersonAsk, type VoiceDispatcherPort } from './voice/dispatcher-port';
import { VoiceDispatcherBridge } from './voice/dispatcher-bridge';
import { VoiceQuietActivity } from './voice/quiet-activity';
import { TapNotices } from './voice/tap-notices';
import { VoiceEndCall } from './voice/voice-end-call';
import { VoiceUsageMeter, type VoiceUsageDeps } from './voice/usage';
import { isVoiceSessionBusy, notifyVoiceBusyChanged, setOtherVoiceBusy } from './voice/voice-busy';
import { voiceInstructions } from './voice/voice-instructions';
import { triggerCallGreeting } from './voice/voice-greeting';
import { isVoiceCallReserved, isVoiceSampleReserved, reserveVoiceCall } from './voice/voice-reservation';

const NS = 'voice:broker';

/**
 * D1(a): decline paired-device (phone) calls cleanly while a desktop-only
 * data-channel backend (e.g. Azure Voice Live) is selected — availability
 * reports enabled: false using an existing wire reason, and start() fails
 * closed before any credential or backend call. Flip this constant (+ tests)
 * if paired-device policy changes later.
 */
const ALLOW_PAIRED_DATA_CHANNEL_BACKENDS = false;

/** Limits. Every one is a constant here and can be set for tests. */
export interface VoiceBrokerLimits {
  startsPerMinute: number;
  startsPerHour: number;
  resumesPerMinute: number;
  resumesPerHour: number;
  /** A session that ended (not hung up) may be resumed this long after. */
  resumeWindowMs: number;
  /** Resumes in one chain, after the first start. */
  resumesPerChain: number;
  /** How often live calls are checked against the flag, key, Dispatcher and pairing. */
  recheckMs: number;
  /** clientSessionIds remembered per device; the oldest go first past this. */
  replayMemory: number;
  /** No ping from the caller and no media activity this long ends the call (hangup). */
  silenceMs: number;
  /** Minimum age for a fresh start to replace an own call with no heartbeat. */
  unconfirmedReplaceMs: number;
  /** Maximum time live without a first heartbeat, regardless of backend events. */
  unconfirmedSilenceMs: number;
  /**
   * A 1:1 call with no real activity this long ends (lifetime_cap): the
   * person's words, a delegation, or the Dispatcher's reply to them. Provider
   * standby ends a quiet call too, on its own clock.
   */
  quietEndMs: number;
  /**
   * The longest one cleanup step waits (the bridge's last notes, the
   * backend's close, dispose waiting on a start in flight). Past it the
   * step is logged as timed out and the ending goes on regardless.
   */
  cleanupMs: number;
}

export const VOICE_BROKER_LIMITS: Readonly<VoiceBrokerLimits> = Object.freeze({
  startsPerMinute: 3,
  startsPerHour: 20,
  resumesPerMinute: 6,
  resumesPerHour: 30,
  resumeWindowMs: 60_000,
  resumesPerChain: 5,
  recheckMs: 15_000,
  replayMemory: 10_000,
  silenceMs: VOICE_BROKER_SILENCE_MS,
  unconfirmedReplaceMs: VOICE_BROKER_UNCONFIRMED_REPLACE_MS,
  unconfirmedSilenceMs: VOICE_BROKER_UNCONFIRMED_SILENCE_MS,
  quietEndMs: VOICE_STANDBY_END_MINUTES * 60_000,
  cleanupMs: 5_000,
});

/** The part of the Dispatcher bridge the broker uses. */
interface BrokerBridge {
  stop(): Promise<void>;
  /** Requests still waiting on their answer: a hang-up asks first while there are any. */
  readonly pending?: readonly string[];
  /** #5640 D2 hand-off: voice_offer_floor binds to the Dispatcher's one open turn (VoiceDispatcherBridge offerFloor). */
  offerFloor?(): boolean;
}

export interface AnnexVoiceBrokerDeps {
  /**
   * Is this caller paired now, with this pairing incarnation, and allowed to
   * use voice? Asked on every call and on every recheck of a live session.
   */
  authorize(caller: VoiceBrokerCaller): VoiceBrokerAuth;
  /**
   * Deliver an event to that device's paired event stream, only while its
   * pairing incarnation is the one given. Drop it otherwise.
   */
  emit(caller: VoiceBrokerCaller, event: VoiceBrokerEvent): void;
  /** The host's call log: the one writer of transcripts, memory pages and summaries. */
  callLog: VoiceCallLog;
  /**
   * The host's voice redaction, applied to every turn before it is stored and
   * again to whatever is read back. Production: redactLiveText from
   * voice/live-redaction (secrets, keys, SDP). Default: secret values only.
   */
  redact?: (text: string) => string;
  /** The rest are fixed in production; tests stand in. */
  /**
   * This host's Dispatcher's display name, which the voice uses for itself.
   * Production: dispatcherDisplayName() from dispatcher-service.
   */
  dispatcherName?: () => string | null;
  backend?: VoiceBackend;
  /** The voice flag and the host's "Allow calls from paired devices" are both on. */
  callsAllowed?: () => boolean;
  /** The voice flag alone, for the catalog's reasons. */
  voiceEnabled?: () => boolean;
  /**
   * This host's group calls switch (with voice): a start with `group` is
   * refused as group_calls_off without it, and a group leg ends when it goes off.
   */
  groupCallsAllowed?: () => boolean;
  /** This host's Dispatcher's id, for the catalog. Production: getDispatcherAgentId(). */
  dispatcherId?: () => string | null;
  /** This host's Dispatcher chat agent id, sent in `availability.group.agentId` for its picture (#5639). */
  dispatcherChatId?: () => string | null;
  /** Whether a key is set. Only presence: the broker never reads the key. */
  hasKey?: () => boolean;
  dispatcherPort?: typeof createDispatcherPort;
  /** A desktop call is on or starting. */
  desktopVoiceBusy?: () => boolean;
  /** Told whether the broker has a call, so a desktop start waits. Null on dispose. */
  registerBusy?: (check: (() => boolean) | null) => void;
  /**
   * Main's shared voice reservation (voice/voice-reservation), the one desktop
   * calls and voice samples use: a broker call holds the call side from
   * admission until its cleanup drains, and is refused while a sample holds
   * its side. So a broker call and a billed sample never run at once.
   */
  reservation?: { reserveCall(): (() => void) | null; callReserved(): boolean; sampleReserved(): boolean };
  createBridge?: (
    session: VoiceBackendSession, port: VoiceDispatcherPort, backend: VoiceBackend,
    /**
     * The bridge offers every delegation here first; true means it was a hang-up and goes no further,
     * and a string is the request to send on instead (voice-end-call.ts).
     */
    endCall: (delegationId: string, request: string) => boolean | string,
    /** A group leg only: asks the hosting computer before a delegation goes to the Dispatcher (VoiceBridgeOptions.screen). */
    screen?: (delegationId: string, words: string) => boolean | Promise<boolean>,
  ) => BrokerBridge;
  usage?: VoiceUsageDeps;
  /** Wall-clock milliseconds. */
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
  newSessionId?: () => string;
  limits?: Partial<VoiceBrokerLimits>;
  log?: typeof appLog;
  /**
   * This computer's group call, for a phone that adds a Dispatcher to its call
   * (voice-group-v1 §6). Production: voice/group/group-phone.ts over the one
   * coordinator. Without it the group routes answer `off`.
   */
  group?: () => GroupPhonePort | null;
  /**
   * Where the broker offers its live 1:1 call for a group call to adopt
   * (voice-handover.ts, as 'phone'); null on dispose. Tests stand in.
   */
  registerHandover?: (source: VoiceHandoverSource | null) => void;
  /**
   * Where the broker lists its live group leg with the offer turned on, for
   * voice_offer_floor (voice/group/group-offer.ts, as 'broker'); null on
   * dispose. Tests stand in.
   */
  registerOfferFloor?: (source: (() => readonly GroupOfferLeg[]) | null) => void;
}

export interface AnnexVoiceBroker {
  /** POST /api/v1/mobile/voice/session */
  start(caller: VoiceBrokerCaller, body: unknown, options?: { signal?: AbortSignal; assertCurrent?: () => void }): Promise<VoiceBrokerResult<VoiceBrokerStartAnswer>>;
  /** PUT /api/v1/mobile/voice/session/{id}/offer, with the path's id as body.sessionId. */
  renegotiate(caller: VoiceBrokerCaller, body: unknown): Promise<VoiceBrokerResult<VoiceBrokerRenegotiateAnswer>>;
  /** DELETE /api/v1/mobile/voice/session/{id}, with the path's id as body.sessionId. */
  hangUp(caller: VoiceBrokerCaller, body: unknown): Promise<VoiceBrokerResult<VoiceBrokerHangUpAnswer>>;
  /** GET /api/v1/mobile/voice/session/{id}/summary, with the path's id as body.sessionId. */
  summary(caller: VoiceBrokerCaller, body: unknown): Promise<VoiceBrokerResult<VoiceBrokerSummaryAnswer>>;
  /** GET /api/v1/mobile/voice/session/{id}/transcript?cursor=, as body {sessionId, cursor?}. */
  transcript(caller: VoiceBrokerCaller, body: unknown): Promise<VoiceBrokerResult<VoiceBrokerTranscriptPage>>;
  /** The per-Dispatcher block of GET /api/v1/mobile/voice/catalog. Advisory; computed fresh. */
  availability(caller: VoiceBrokerCaller, options?: { capabilities?: readonly string[] }): VoiceBrokerResult<VoiceBrokerAvailability>;
  /**
   * A `voice.heartbeat` frame (VoiceBrokerHeartbeat) arrived from this caller
   * on its paired event connection. Not a route of its own, and never
   * answered: a malformed frame, an unknown or ended session, another
   * device's or pairing's session, or a seq not above the last one is
   * silently ignored. With playbackDrained, it also ends a call that is
   * saying goodbye.
   */
  heartbeat(caller: VoiceBrokerCaller, frame: unknown): void;
  /** The device was unpaired, revoked or re-paired: its calls end and can't be resumed. */
  onDeviceRevoked(deviceId: string): Promise<void>;
  /** This host is going to sleep: every call ends. */
  onSuspend(): Promise<void>;
  /** Check live calls now (after settings are saved or the key was checked again). Also runs on a timer. */
  recheck(): Promise<void>;
  /** App quit: every call ends, and nothing starts again. */
  dispose(): Promise<void>;
  /**
   * POST /api/v1/mobile/voice/session/{id}/group/delegation, as body
   * { sessionId, verdict }: the hosting computer's answer on one of this group
   * leg's delegations (ruling 6). Only the caller that started the leg.
   */
  groupDelegation(caller: VoiceBrokerCaller, body: unknown): Promise<VoiceBrokerResult<VoiceBrokerGroupDelegationAnswer>>;
  /**
   * POST /api/v1/mobile/voice/session/{id}/group/relay, as body
   * { sessionId, relay }: the other Dispatcher's finished words for this group
   * leg's Dispatcher, as background (#5640 phase 3). Only the caller that
   * started the leg, for the group call it started it for.
   */
  groupRelay(caller: VoiceBrokerCaller, body: unknown): Promise<VoiceBrokerResult<VoiceBrokerGroupRelayAnswer>>;
  /**
   * POST /api/v1/mobile/voice/session/{id}/group/cue, as body { sessionId, cue }:
   * the other Dispatcher offered this group leg the floor (#5640 D2 hand-off).
   * The leg gets one fixed cue as session instructions. Only the caller that
   * started the leg, for its group call, and only when the offer was turned
   * on at the leg's start. It answers nothing and can't approve anything.
   */
  groupCue(caller: VoiceBrokerCaller, body: unknown): Promise<VoiceBrokerResult<VoiceBrokerGroupCueAnswer>>;
  /** GET /api/v1/mobile/voice/group/hosts?sessionId=, as body { sessionId }: who the phone can add to its call. */
  groupHosts(caller: VoiceBrokerCaller, body: unknown): Promise<VoiceBrokerGroupResult<GroupCallHosts>>;
  /** POST /api/v1/mobile/voice/group/prepare-add { sessionId, hostId }: the confirmation to show. */
  groupPrepareAdd(caller: VoiceBrokerCaller, body: unknown): Promise<VoiceBrokerGroupResult<GroupCallConsentRequest>>;
  /** POST /api/v1/mobile/voice/group/add { consentId, offerSdp }: the person confirmed; the new leg's answer. */
  groupAdd(caller: VoiceBrokerCaller, body: unknown): Promise<VoiceBrokerGroupResult<GroupCallStartedView>>;
  /** GET /api/v1/mobile/voice/group/{callId}/snapshot, as body { callId }: the whole call (resync pull). */
  groupSnapshot(caller: VoiceBrokerCaller, body: unknown): Promise<VoiceBrokerGroupResult<GroupCallSnapshot>>;
  /** POST /api/v1/mobile/voice/group/{callId}/control, as body { callId, control }. */
  groupControl(caller: VoiceBrokerCaller, body: unknown): Promise<VoiceBrokerGroupResult<VoiceBrokerGroupControlAnswer>>;
  /** For status and tests: live session ids. */
  liveSessionIds(): string[];
}

/**
 * Who hung up, for the local log only (#5479): every one of these ends with the
 * wire reason 'hangup', so the log is the only place they are told apart. The
 * caller's own end request, a spoken hang-up (or a drop during its goodbye), a
 * caller gone quiet, or the group call it was handed over to.
 */
type HangUpBy = 'caller' | 'voice' | 'quiet' | 'group';

/** One session, from its start until it is forgotten. */
interface Call {
  id: string;
  caller: VoiceBrokerCaller;
  state: 'starting' | 'live' | 'ended';
  /** Creation time while starting; reset to the time it became live. */
  startedAt: number;
  liveAt: number;
  /** When a start was cancelled before it went live: what it answers. */
  cancelled: VoiceBrokerRefusalCode | null;
  /** Resumes before this one in its chain. */
  chainDepth: number;
  /** A resume of this session went live, or is starting. */
  resumedBy: string | null;
  endedAt: number;
  endReason: VoiceBrokerEndReason | null;
  session: VoiceBackendSession | null;
  /** While starting: the backend session made so far, so dispose can close it if the start never finishes. */
  pendingSession: VoiceBackendSession | null;
  bridge: BrokerBridge | null;
  /** This call's hang-up by voice, once live. */
  endCall: VoiceEndCall | null;
  meter: VoiceUsageMeter | null;
  offs: Array<() => void>;
  /** The first session of its resume chain. */
  chainId: string;
  /** Last ping from the caller, and last sign of media from the backend (wall ms). */
  lastPing: number;
  lastMedia: number;
  /** Bring the caller's attention notices up to date, once live. */
  attend: (() => void) | null;
  /** What counts as real activity for the quiet end (the same rule as a desktop call). */
  quiet: VoiceQuietActivity;
  /** The highest heartbeat seq counted for this session (0 before the first). */
  lastSeq: number;
  /** The turn being said, not yet handed to the call log. */
  turn: { at: string; speaker: 'person' | 'voice'; text: string } | null;
  /** Call-log writes for this call, in order. */
  logged: Promise<void>;
  /**
   * A leg of a group call another computer hosts. It keeps no call log,
   * transcript or summary (the hosting computer's is the only one), has no
   * spoken hang-up and no opening greeting.
   */
  group: boolean;
  /** The group call a group leg was started for (its start's `group.callId`); null for a 1:1 call. */
  groupCallId: string | null;
  /** A group leg's delegations waiting for the hosting computer's verdict (ruling 6), by id. */
  verdicts: Map<string, (proceed: boolean) => void>;
  /** Its backend's provider id, once live. */
  providerId: string;
  /**
   * #5640 D2 hand-off: a group leg whose start body said `offerFloor: true`.
   * Only then are voice_offer_floor and …/group/cue turned on for it.
   */
  offerFloor: boolean;
  /** Its voice characters sent and its offer watch (voice-group-v1 §21); null unless offerFloor. */
  offerWatch: GroupOfferWatch | null;
  /** The last cueSeq this session took (0 before the first). */
  cueSeq: number;
  /**
   * This phone's 1:1 call was handed over to this computer's group call
   * (voice-group-v1 §6): the group call holds its session now. The call stays
   * live here for the phone's binding and heartbeat, says nothing of its own
   * (no voice.transcript: the group snapshot is the only transcript, §9i), and
   * ends with the group call. It can't be resumed.
   */
  handedOver: boolean;
  /** Its turns so far, redacted and bounded, for a group call's catch-up and transcript. */
  said: VoiceTranscriptTurn[];
  saidSeq: number;
  /** After the handover: the group transcript entries last pushed to the phone (id → content), for its deltas (§9a). */
  groupSent: Map<string, string>;
  /** Subscriptions that stay through a handover (the attention notices: §9i stops only the transcript). */
  keepAtHandover: Array<() => void>;
  /** The phone follows its group call's snapshots (followGroup ran). */
  followingGroup: boolean;
  /** Its ending is ending its group call first (end()): nothing else ends it meanwhile. */
  groupEnding: boolean;
}

class Refused extends Error {
  constructor(readonly code: VoiceBrokerRefusalCode, readonly reason?: VoiceBrokerResumeReason) {
    super(code);
    this.name = 'VoiceBrokerRefused';
  }
}

const DEVICE_ID = /^[A-Za-z0-9._:-]{1,128}$/;
const INCARNATION = /^[A-Za-z0-9._:+/=-]{1,256}$/;
const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;

function isCaller(value: unknown): value is VoiceBrokerCaller {
  if (!value || typeof value !== 'object') return false;
  const v = value as Record<string, unknown>;
  return typeof v.deviceId === 'string' && DEVICE_ID.test(v.deviceId)
    && typeof v.pairingIncarnation === 'string' && INCARNATION.test(v.pairingIncarnation);
}

function sameBinding(a: VoiceBrokerCaller, b: VoiceBrokerCaller): boolean {
  return a.deviceId === b.deviceId && a.pairingIncarnation === b.pairingIncarnation;
}

function plainObject(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

/** Exactly these keys, with the optional ones allowed. */
function hasKeys(v: Record<string, unknown>, required: string[], optional: string[] = []): boolean {
  const keys = Object.keys(v);
  return required.every((k) => keys.includes(k)) && keys.every((k) => required.includes(k) || optional.includes(k));
}

/** An offer: `v=0` first, bounded, and no control characters but tab, CR and LF. */
export function isBrokerOfferSdp(value: unknown): value is string {
  if (typeof value !== 'string' || !value.startsWith('v=0') || value.length > VOICE_BROKER_OFFER_MAX_CHARS) return false;
  for (let i = 0; i < value.length; i++) {
    const c = value.charCodeAt(i);
    if ((c < 0x20 && c !== 0x09 && c !== 0x0a && c !== 0x0d) || c === 0x7f) return false;
  }
  return true;
}

const isSessionId = (v: unknown): v is string => typeof v === 'string' && VOICE_BROKER_SESSION_ID.test(v);

interface StartBody {
  offerSdp: string;
  clientSessionId: string;
  disclosureVersion: number;
  resumeOf: string | null;
  /** The caller said it can show the provider reason (the `provider_reason` capability). */
  providerReason: boolean;
  replaceOwn: boolean;
  /** A group leg, with its catch-up, and whether the offer of the floor is on for it (§21). */
  group: { callId: string; catchUp: string; offerFloor: boolean } | null;
}

/** The start's `group` field, or a refusal. */
function parseGroup(value: unknown): { callId: string; catchUp: string; offerFloor: boolean } | 'bad_request' {
  const g = plainObject(value);
  if (!g || !hasKeys(g, ['version', 'callId'], ['catchUp', 'offerFloor'])) return 'bad_request';
  // §21: exactly `true` when present.
  if (g.offerFloor !== undefined && g.offerFloor !== true) return 'bad_request';
  if (typeof g.version !== 'number' || !Number.isInteger(g.version) || g.version < 1 || g.version > GROUP_CALL_CONTRACT_VERSION) return 'bad_request';
  if (typeof g.callId !== 'string' || !VOICE_BROKER_GROUP_CALL_ID.test(g.callId)) return 'bad_request';
  if (g.catchUp !== undefined && (typeof g.catchUp !== 'string' || g.catchUp.length > VOICE_BROKER_GROUP_CATCH_UP_MAX_CHARS)) return 'bad_request';
  return { callId: g.callId, catchUp: typeof g.catchUp === 'string' ? g.catchUp : '', offerFloor: g.offerFloor === true };
}

/** Whether a capability list names `provider_reason`. Unknown tokens are ignored. */
function namesProviderReason(list: readonly unknown[]): boolean {
  return list.includes('provider_reason' satisfies VoiceBrokerCapability);
}

/** The start body, or the refusal for it. */
function parseStart(body: unknown): StartBody | VoiceBrokerRefusalCode {
  const v = plainObject(body);
  if (!v || !hasKeys(v, ['offerSdp', 'clientSessionId', 'disclosureVersion'], ['resumeOf', 'capabilities', 'group'])) return 'bad_request';
  if (!isBrokerOfferSdp(v.offerSdp)) return 'bad_request';
  if (typeof v.clientSessionId !== 'string' || !VOICE_BROKER_CLIENT_SESSION_ID.test(v.clientSessionId)) return 'bad_request';
  const version = v.disclosureVersion;
  if (typeof version !== 'number' || !Number.isInteger(version) || version < 0 || version > 1_000_000) return 'bad_request';
  let resumeOf: string | null = null;
  if (v.resumeOf !== undefined) {
    if (!isSessionId(v.resumeOf)) return 'bad_request';
    resumeOf = v.resumeOf;
  }
  let providerReason = false;
  let replaceOwn = false;
  if (v.capabilities !== undefined) {
    const list = v.capabilities;
    if (!Array.isArray(list) || list.length > 16 || !list.every((c) => typeof c === 'string' && c.length <= 64)) return 'bad_request';
    providerReason = namesProviderReason(list);
    replaceOwn = list.includes('replace_own' satisfies VoiceBrokerCapability);
  }
  let group: StartBody['group'] = null;
  if (v.group !== undefined) {
    const parsed = parseGroup(v.group);
    if (parsed === 'bad_request') return 'bad_request';
    group = parsed;
  }
  return { offerSdp: v.offerSdp, clientSessionId: v.clientSessionId, disclosureVersion: version, resumeOf, providerReason, replaceOwn, group };
}

/** Start attempts per device, in a sliding hour. */
class RateLimit {
  private readonly times = new Map<string, number[]>();
  constructor(private readonly perMinute: number, private readonly perHour: number) {}

  /** Counts the attempt when it is allowed (0). Otherwise whole seconds until one would be, at least 1. */
  take(deviceId: string, now: number): number {
    const kept = (this.times.get(deviceId) ?? []).filter((t) => now - t < HOUR_MS);
    this.times.set(deviceId, kept);
    const lastMinute = kept.filter((t) => now - t < MINUTE_MS);
    let freeAt = now;
    // Oldest first: the attempt that must age out for there to be room.
    if (lastMinute.length >= this.perMinute) freeAt = Math.max(freeAt, (lastMinute.slice(-this.perMinute)[0] ?? now) + MINUTE_MS);
    if (kept.length >= this.perHour) freeAt = Math.max(freeAt, (kept.slice(-this.perHour)[0] ?? now) + HOUR_MS);
    if (freeAt > now) return Math.max(1, Math.ceil((freeAt - now) / 1000));
    kept.push(now);
    return 0;
  }

}

/** What the backend's error code means for the phone. Its message is never read. */
function refusalForBackendError(err: unknown): VoiceBrokerRefusalCode {
  if (err instanceof Refused) return err.code;
  const code = err && typeof err === 'object' ? (err as { code?: unknown }).code : undefined;
  switch (code) {
    case 'off': return 'voice_off';
    case 'no_key': return 'key_missing';
    case 'bad_offer': return 'bad_request';
    default: return 'failed';
  }
}

/** A backend's end, in the agreed set. */
function endReasonOfBackend(reason: string): VoiceBrokerEndReason {
  return reason === 'expired' ? 'lifetime_cap' : 'provider_error';
}

/** Letters, digits, spaces and a little punctuation, at most 40: a name, never an instruction. */
const SPOKEN_NAME = /^[\p{L}\p{N}][\p{L}\p{N} '._-]{0,39}$/u;

/**
 * The voice's instructions on this host: desktop voice's, in this host's
 * Dispatcher's own name when it has a plain one. A name that isn't plain is
 * left out rather than passed to the voice model.
 */
export function brokerInstructions(base: string, name: string | null): string {
  const plain = typeof name === 'string' ? name.trim() : '';
  return SPOKEN_NAME.test(plain) ? `${base} Your name is ${plain}; the person may call you that.` : base;
}

/** An ISO 8601 UTC time as the call log writes it. */
function isIsoTime(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 40 && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/.test(value);
}

/**
 * Cut to `max` UTF-16 code units, never splitting a surrogate pair; a cut
 * text ends with "…", which counts toward `max`.
 */
function cutMarked(text: string, max: number): string {
  return text.length <= max ? text : `${cut(text, max - 1)}…`;
}

/** A stored turn as it may be sent: checked, redacted again and bounded; null if malformed. */
function cleanTurn(turn: unknown, redact: (text: string) => string): VoiceBrokerTranscriptTurn | null {
  const t = plainObject(turn);
  if (!t || !isIsoTime(t.at) || (t.speaker !== 'person' && t.speaker !== 'voice') || typeof t.text !== 'string') return null;
  const text = cutMarked(redact(t.text), VOICE_BROKER_TURN_MAX_CHARS);
  return text ? { at: t.at, speaker: t.speaker, text } : null;
}

function cut(text: string, max: number): string {
  if (text.length <= max) return text;
  const high = text.charCodeAt(max - 1);
  return text.slice(0, high >= 0xd800 && high <= 0xdbff ? max - 1 : max);
}

/**
 * A paired device's call bridge options: what the backend can do, and nothing else. There is no
 * consent arbiter, so a call from a paired device never takes voice approvals or answers a
 * Needs-you item; what is waiting is only described (TapNotices).
 */
export function brokerBridgeOptions(backend: Pick<VoiceBackend, 'info'>): {
  supportsAnnounce: boolean;
  supportsCancelSpeech: boolean;
  neutralHostLabel: string;
} {
  return {
    supportsAnnounce: backend.info.supportsAnnounce,
    supportsCancelSpeech: backend.info.supportsCancelSpeech,
    neutralHostLabel: 'your other computer',
  };
}

export function createAnnexVoiceBroker(deps: AnnexVoiceBrokerDeps): AnnexVoiceBroker {
  const limits: VoiceBrokerLimits = { ...VOICE_BROKER_LIMITS, ...deps.limits };
  const logTo = deps.log ?? appLog;
  /** Diagnostics never throw into the broker: a failing logger can't stop an ending or leave a call tracked. */
  const log: typeof appLog = (...args) => {
    try {
      logTo(...args);
    } catch {
      // telemetry-exempt: the logger itself failed; there is nowhere left to report it.
    }
  };
  const now = deps.now ?? (() => Date.now());
  const setTimer = deps.setTimer ?? ((fn: () => void, ms: number) => setTimeout(fn, ms));
  const clearTimer = deps.clearTimer ?? ((h: unknown) => clearTimeout(h as ReturnType<typeof setTimeout>));
  const callsAllowed = deps.callsAllowed ?? isRemoteVoiceCallsAllowed;
  const dispatcherName = deps.dispatcherName ?? (() => null);
  const voiceEnabled = deps.voiceEnabled ?? isVoiceEnabled;
  const groupCallsAllowed = deps.groupCallsAllowed ?? isVoiceGroupCallsEnabled;
  const dispatcherId = deps.dispatcherId ?? (() => null);
  const dispatcherChatId = deps.dispatcherChatId ?? (() => null);
  const hasKey = deps.hasKey ?? (() => resolveVoiceKey() !== null);
  const portFor = deps.dispatcherPort ?? createDispatcherPort;
  const desktopBusy = deps.desktopVoiceBusy ?? isVoiceSessionBusy;
  const registerBusy = deps.registerBusy ?? setOtherVoiceBusy;
  const reservation = deps.reservation ?? { reserveCall: reserveVoiceCall, callReserved: isVoiceCallReserved, sampleReserved: isVoiceSampleReserved };
  /** The shared call reservation, held while any call in `holding` is starting, live or still cleaning up. */
  let held: (() => void) | null = null;
  const holding = new Set<Call>();
  /** This call's cleanup has drained: the reservation goes once no other call holds it (a resume overlaps the call it replaces). */
  function letGo(call: Call): void {
    if (!holding.delete(call) || holding.size > 0) return;
    const release = held;
    held = null;
    release?.();
  }
  const newId = deps.newSessionId ?? (() => `vb_${randomBytes(16).toString('hex')}`);
  const redact = deps.redact ?? redactSecretValues;
  /** Signs transcript cursors. New each launch, so a cursor never outlives the process. */
  const cursorKey = randomBytes(32);
  const createBridge = deps.createBridge ?? ((session, port, backend, endCall, screen): BrokerBridge => {
    const notices = new TapNotices(port);
    const bridge = new VoiceDispatcherBridge(session, port, {
      ...brokerBridgeOptions(backend), consent: notices, consentDelivery: notices, endCall, ...(screen ? { screen } : {}),
    });
    return {
      get pending() { return bridge.pending; },
      offerFloor: () => bridge.offerFloor(),
      stop: () => {
        // The bridge counts what was left unsaid before the notices stop listening.
        const stopped = bridge.stop();
        notices.stop();
        return stopped;
      },
    };
  });

  /** Every call not yet forgotten: starting, live, or ended within the resume window. */
  const calls = new Map<string, Call>();
  /** clientSessionIds that started (or tried to start) a session, per device, oldest first. */
  const usedClientIds = new Map<string, Set<string>>();
  const starts = new RateLimit(limits.startsPerMinute, limits.startsPerHour);
  const resumes = new RateLimit(limits.resumesPerMinute, limits.resumesPerHour);
  let recheckTimer: unknown = null;
  let disposed = false;
  /** Starts still running: dispose waits for each to close what it made before it lets go of anything. */
  const startsInFlight = new Set<Promise<unknown>>();

  const active = (): Call[] => [...calls.values()].filter((c) => c.state !== 'ended');
  registerBusy(() => active().length > 0);

  function forgetOld(): void {
    const at = now();
    for (const [id, call] of calls) {
      if (call.state === 'ended' && at - call.endedAt > limits.resumeWindowMs) calls.delete(id);
    }
  }

  function send(call: Call, event: VoiceBrokerEvent): void {
    try {
      deps.emit(call.caller, event);
    } catch (err) {
      // telemetry-exempt: the event is dropped; only the error's kind is logged, never its text.
      log(NS, 'warn', 'Voice broker event could not be delivered', { meta: { type: event.type, kind: err instanceof Error ? err.name : typeof err } });
    }
  }

  function armRecheck(): void {
    if (recheckTimer !== null || disposed || active().length === 0) return;
    recheckTimer = setTimer(() => {
      recheckTimer = null;
      void recheck().finally(armRecheck);
    }, limits.recheckMs);
  }

  /**
   * End a call. A starting call is marked cancelled (its start answers with
   * `cancelCode`); a live one tells the phone voice.ended and closes the
   * bridge, the meter and the backend's control connection.
   */
  async function end(call: Call, reason: VoiceBrokerEndReason, cancelCode: VoiceBrokerRefusalCode = 'failed', by?: HangUpBy): Promise<void> {
    if (call.state === 'ended') return;
    if (call.state === 'starting') {
      call.cancelled ??= cancelCode;
      return;
    }
    if (call.handedOver) {
      if (call.groupEnding) return;
      // A handed-over call's group call ends with it (the phone hung up, went quiet, ran out of time, or was
      // revoked), first: the phone still follows it, so it gets the final 'ended' snapshot, and the voice slot
      // isn't let go while the group call's legs are still closing.
      call.groupEnding = true;
      await endGroupOf(call);
      // Something else may have ended it meanwhile (state is read again after the await).
      if ((call.state as Call['state']) === 'ended') return;
    }
    call.state = 'ended';
    call.endedAt = now();
    call.endReason = reason;
    notifyVoiceBusyChanged();
    for (const off of call.offs.splice(0)) off();
    call.meter?.stop();
    flushTurn(call);
    log(NS, 'info', 'Phone voice session ended', { meta: { reason, ...(by && { by }) } });
    send(call, { type: 'voice.ended', sessionId: call.id, reason });
    // The one cleanup for every ending: the call log writes the memory page and the summary, then the caller is told.
    // A group leg has no call log of its own: the hosting computer keeps the call's one record.
    const ending = { endedAt: new Date(call.endedAt).toISOString(), endReason: reason };
    if (!call.group) call.logged = call.logged
      .then(() => deps.callLog.finish(call.id, ending))
      .then(
        (finished) => {
          const messageId = finished && typeof finished.cardMessageId === 'string' && finished.cardMessageId.length <= 256 ? finished.cardMessageId : null;
          send(call, { type: 'voice.summary_ready', sessionId: call.id, ...(messageId && { messageId }) });
        },
        (err) => {
          // telemetry-exempt: the call log retries and recovers on its own; kind only, and the caller's GET reads pending.
          log(NS, 'warn', 'Voice call cleanup failed', { meta: { kind: err instanceof Error ? err.name : typeof err } });
        },
      );
    // The bridge stops first (it unsubscribes at once; only its last chat notes are awaited) and the
    // backend closes at the same time, each bounded on its own: stalled notes never keep the backend
    // open, and neither can hold up a resume waiting on this ending, nor dispose.
    const bridge = call.bridge;
    const session = call.session;
    call.session = null;
    call.bridge = null;
    try {
      await Promise.all([
        bridge ? bounded(() => bridge.stop(), 'Voice broker bridge stop') : null,
        session ? bounded(() => session.close(), 'Voice broker backend close') : null,
      ]);
    } finally {
      letGo(call);
    }
  }

  /**
   * Wait for one cleanup step, at most limits.cleanupMs. A failure or a
   * timeout is logged (by kind, never text) and the cleanup goes on.
   */
  async function bounded(step: () => Promise<unknown> | unknown, what: string): Promise<void> {
    let timer: unknown = null;
    const deadline = new Promise<'timeout'>((resolve) => { timer = setTimer(() => resolve('timeout'), limits.cleanupMs); });
    const work = Promise.resolve()
      .then(step)
      .then(
        () => 'done' as const,
        (err: unknown) => {
          // telemetry-exempt: best effort; the call still ends. Kind only.
          log(NS, 'warn', 'Voice broker cleanup step failed', { meta: { step: what, kind: err instanceof Error ? err.name : typeof err } });
          return 'failed' as const;
        },
      );
    try {
      if ((await Promise.race([work, deadline])) === 'timeout') {
        log(NS, 'warn', 'Voice broker cleanup step timed out', { meta: { step: what, afterMs: limits.cleanupMs } });
      }
    } finally {
      clearTimer(timer);
    }
  }

  async function endAll(which: (call: Call) => boolean, reason: VoiceBrokerEndReason, cancelCode: VoiceBrokerRefusalCode): Promise<void> {
    await Promise.all(active().filter(which).map((call) => end(call, reason, cancelCode)));
  }

  /**
   * Why calls can't go on, or null.
   * `checkProvider` is enabled only for new/in-flight starts (start() and stillWanted()),
   * NOT in recheck(), so switching the host's settings to Azure mid-call never revokes an
   * already-live paired GPT-Live call (#5273).
   */
  function hostRefusal({ checkProvider = false, explainProvider = false }: { checkProvider?: boolean; explainProvider?: boolean } = {}): VoiceBrokerRefusalCode | null {
    if (!callsAllowed()) return 'voice_off';
    if (checkProvider) {
      // D1(a): desktop-only data-channel backends (Azure Voice Live) fail closed before key or credential checks.
      // If selecting the backend throws, let start()'s failStart path handle and log it cleanly.
      let backend: VoiceBackend | null = null;
      try { backend = deps.backend ?? selectedVoiceBackend(); } catch { /* telemetry-exempt: handled in start() failStart. */ }
      if (backend && !ALLOW_PAIRED_DATA_CHANNEL_BACKENDS && backend.info.requiresDataChannel) return explainProvider ? 'provider_unsupported_for_paired_calls' : 'failed';
    }
    if (!hasKey()) return 'key_missing';
    if (!portFor().available()) return 'dispatcher_off';
    return null;
  }

  async function recheck(): Promise<void> {
    const host = hostRefusal();
    const at = now();
    for (const call of active()) {
      const auth = deps.authorize(call.caller);
      if (host) await end(call, 'revoked', host);
      // Group calls turned off here: this computer's group legs end; its own 1:1 calls go on.
      else if (call.group && !groupCallsAllowed()) await end(call, 'revoked', 'group_calls_off');
      else if (auth !== 'ok') await end(call, 'revoked', auth);
      else if (call.state === 'live' && !call.group && !call.handedOver && call.lastSeq === 0 && at - call.liveAt > limits.unconfirmedSilenceMs) await end(call, 'hangup', 'failed', 'quiet');
      // The caller went quiet (no ping) and so did the media: it was terminated. A suspended caller with a live call keeps it.
      else if (call.state === 'live' && at - call.lastPing > limits.silenceMs && at - call.lastMedia > limits.silenceMs) await end(call, 'hangup', 'failed', 'quiet');
    }
  }

  /**
   * Keep the caller's attention notice true to what waits on the person, from
   * any agent (#5206): one voice.attention per request, naming its card and
   * nothing it says, and 'cleared' once nothing waits.
   */
  function attention(call: Call, port: VoiceDispatcherPort): () => void {
    /** Requests the caller was told of and that still wait, oldest first. */
    const told = new Map<string, PersonAsk>();
    /** The one the caller was told of last: the card its banner opens. */
    let shown = '';
    const tell = (ask: PersonAsk): void => {
      shown = ask.key;
      send(call, {
        type: 'voice.attention', sessionId: call.id, kind: 'approval', agentId: ask.agentId,
        ...(ask.requestId.length > 0 && ask.requestId.length <= 256 && { requestId: ask.requestId, cardKind: ask.cardKind }),
      });
    };
    return () => {
      if (call.state !== 'live') return;
      const asks = port.listAsks()?.filter((ask) => ask.agentId.length > 0 && ask.agentId.length <= 256);
      if (!asks) return;
      const waiting = new Set(asks.map((ask) => ask.key));
      let resolved: PersonAsk | null = null;
      for (const [key, ask] of told) {
        if (waiting.has(key)) continue;
        told.delete(key);
        resolved = ask;
      }
      for (const ask of asks) {
        if (told.has(ask.key)) continue;
        told.set(ask.key, ask);
        tell(ask);
      }
      if (!resolved) return;
      if (told.size === 0) send(call, { type: 'voice.attention', sessionId: call.id, kind: 'cleared', agentId: resolved.agentId });
      // The card the banner points at is gone but others wait: point it at one of those.
      else if (!told.has(shown)) tell([...told.values()].slice(-1)[0] as PersonAsk);
    };
  }

  function logFailure(what: string): (err: unknown) => void {
    return (err) => {
      // telemetry-exempt: a call-log write failed; kind only, never the text. The call goes on.
      log(NS, 'warn', what, { meta: { kind: err instanceof Error ? err.name : typeof err } });
    };
  }

  /** Hand the turn being said to the call log, redacted and bounded. */
  function flushTurn(call: Call): void {
    const said = call.turn;
    call.turn = null;
    if (!said) return;
    const text = cutMarked(redact(said.text).trim(), VOICE_BROKER_TURN_MAX_CHARS);
    if (!text) return;
    const turn: VoiceBrokerTranscriptTurn = { at: said.at, speaker: said.speaker, text };
    call.said.push({ seq: call.saidSeq++, speaker: said.speaker, at: Date.parse(said.at), text });
    if (call.said.length > GROUP_CALL_TRANSCRIPT_MAX) call.said.splice(0, call.said.length - GROUP_CALL_TRANSCRIPT_MAX);
    call.logged = call.logged.then(() => deps.callLog.append(call.id, turn)).catch(logFailure('Voice call turn not saved'));
  }

  /** Words as they come: a change of speaker starts a new turn, and so does a full one. */
  function hear(call: Call, speaker: 'person' | 'voice', delta: string): void {
    if (call.group) return;
    if (call.turn && call.turn.speaker !== speaker) flushTurn(call);
    call.turn ??= { at: new Date(now()).toISOString(), speaker, text: '' };
    call.turn.text += delta;
    if (call.turn.text.length >= VOICE_BROKER_TURN_MAX_CHARS) flushTurn(call);
  }

  function authorize(caller: unknown): VoiceBrokerRefusalCode | null {
    if (disposed) return 'voice_off';
    if (!isCaller(caller)) return 'not_paired';
    const auth = deps.authorize(caller);
    return auth === 'ok' ? null : auth;
  }

  /** The live call with this id for this device and pairing, or null. */
  function liveCallFor(caller: VoiceBrokerCaller, sessionId: string): Call | null {
    const call = calls.get(sessionId);
    return call && call.state === 'live' && sameBinding(call.caller, caller) ? call : null;
  }

  function rememberClientId(deviceId: string, clientSessionId: string): void {
    const ids = usedClientIds.get(deviceId) ?? new Set<string>();
    ids.add(clientSessionId);
    for (const old of ids) {
      if (ids.size <= limits.replayMemory) break;
      ids.delete(old);
    }
    usedClientIds.set(deviceId, ids);
  }

  /** Follow only this binding's replaced chain, bounded even if bookkeeping ever contains a cycle. */
  function unconfirmedDescendant(caller: VoiceBrokerCaller, call: Call): Call | null {
    const visited = new Set<string>();
    let current: Call | undefined = call;
    while (current && !visited.has(current.id) && visited.size <= limits.resumesPerChain + 1) {
      visited.add(current.id);
      if (!sameBinding(current.caller, caller) || current.group || current.handedOver) return null;
      if (current.state !== 'ended' || current.endReason !== 'replaced' || !current.resumedBy) return null;
      current = calls.get(current.resumedBy);
      if (!current || !sameBinding(current.caller, caller) || current.group || current.handedOver) return null;
      if (current.state === 'live' || current.state === 'starting') return current.lastSeq === 0 ? current : null;
    }
    return null;
  }

  /**
   * The old call a resume replaces, checked against every resume guard; or
   * the refusal. Unknown, another device's and another pairing's sessions
   * share one branch and one answer (session_gone, no reason), so neither
   * the response nor the work done shows that a session exists. Only the
   * owner learns more.
   */
  function resumable(caller: VoiceBrokerCaller, oldId: string): Call | { code: VoiceBrokerRefusalCode; reason?: VoiceBrokerResumeReason } {
    const old = calls.get(oldId);
    if (!old || old.state === 'starting' || !sameBinding(old.caller, caller)) return { code: 'session_gone' };
    // Handed over to a group call: the group call has its session; it is never picked up again as a 1:1 call.
    if (old.handedOver) return { code: 'session_gone' };
    if (old.resumedBy !== null) {
      const descendant = unconfirmedDescendant(caller, old);
      if (descendant) {
        if (descendant.chainDepth >= limits.resumesPerChain) return { code: 'resume_refused', reason: 'chain_cap' };
        return descendant;
      }
      return { code: 'resume_refused', reason: 'already_resumed' };
    }
    if (old.chainDepth >= limits.resumesPerChain) return { code: 'resume_refused', reason: 'chain_cap' };
    // Past the window, it has expired: an ended call is forgotten after it.
    if (old.state === 'ended' && now() - old.endedAt > limits.resumeWindowMs) return { code: 'session_gone', reason: 'expired' };
    // Only a call that dropped can be picked up again: not one hung up (or saying goodbye), capped or revoked.
    if (old.endCall?.isEnding || (old.state === 'ended' && old.endReason !== 'provider_error')) return { code: 'session_gone' };
    return old;
  }

  async function start(caller: VoiceBrokerCaller, body: unknown, options?: { signal?: AbortSignal; assertCurrent?: () => void }): Promise<VoiceBrokerResult<VoiceBrokerStartAnswer>> {
    forgetOld();
    const denied = authorize(caller);
    if (denied) return voiceBrokerRefusal(denied);
    if (options?.signal?.aborted) return voiceBrokerRefusal('failed');
    const parsed = parseStart(body);
    if (typeof parsed === 'string') return voiceBrokerRefusal(parsed);
    if (parsed.disclosureVersion !== VOICE_DISCLOSURE_VERSION) return voiceBrokerRefusal('disclosure_required');
    const host = hostRefusal({ checkProvider: true, explainProvider: parsed.providerReason });
    if (host) return voiceBrokerRefusal(host);
    // This computer's own switch is the consent to a group leg: off, and nothing is made.
    if (parsed.group && !groupCallsAllowed()) return voiceBrokerRefusal('group_calls_off');
    if (usedClientIds.get(caller.deviceId)?.has(parsed.clientSessionId)) return voiceBrokerRefusal('replayed');

    let old: Call | null = null;
    let recoveringDescendant = false;
    if (parsed.resumeOf !== null) {
      const found = resumable(caller, parsed.resumeOf);
      if ('code' in found) {
        log(NS, 'info', 'Phone voice resume refused', { meta: { code: found.code, reason: found.reason } });
        return voiceBrokerRefusal(found.code, { reason: found.reason });
      }
      // A resume keeps what the call was: a group leg resumes only as a group leg, and a 1:1 call only as one.
      if (found.group !== (parsed.group !== null)) return voiceBrokerRefusal('session_gone');
      old = found;
      recoveringDescendant = old.id !== parsed.resumeOf;
      const retryAfter = resumes.take(caller.deviceId, now());
      if (retryAfter > 0) return voiceBrokerRefusal('rate_limited', { retryAfter });
    } else {
      const retryAfter = starts.take(caller.deviceId, now());
      if (retryAfter > 0) return voiceBrokerRefusal('rate_limited', { retryAfter });
    }
    // A resume doesn't wait on the call it replaces; anything else on this Mac is busy: a desktop call, a
    // voice sample playing or draining, or a call reservation that isn't the broker's.
    const candidates = active();
    const replaceTargets = parsed.resumeOf === null && parsed.group === null && candidates.every((c) =>
      sameBinding(c.caller, caller) && !c.group && !c.handedOver &&
      (parsed.replaceOwn || (c.state === 'live' && c.lastSeq === 0 && now() - c.liveAt >= limits.unconfirmedReplaceMs)))
      ? candidates : [];
    const others = candidates.filter((c) => c !== old && !replaceTargets.includes(c));
    if (others.length > 0 || desktopBusy() || reservation.sampleReserved() || (!held && reservation.callReserved())) return voiceBrokerRefusal('busy');
    rememberClientId(caller.deviceId, parsed.clientSessionId);

    const id = newId();
    const call: Call = {
      id,
      caller: { deviceId: caller.deviceId, pairingIncarnation: caller.pairingIncarnation },
      state: 'starting',
      startedAt: now(),
      liveAt: 0,
      cancelled: null,
      chainDepth: old ? old.chainDepth + 1 : 0,
      resumedBy: null,
      endedAt: 0,
      endReason: null,
      session: null,
      pendingSession: null,
      bridge: null,
      endCall: null,
      meter: null,
      offs: [],
      chainId: old ? old.chainId : id,
      lastPing: now(),
      lastMedia: now(),
      // Real activity puts off a 1:1 call's quiet end (quiet-activity.ts): the person's words, a delegation,
      // and the Dispatcher's words answering them; a speech start alone closes the answer unless a request is out.
      quiet: new VoiceQuietActivity(() => { call.meter?.noteActivity(); }, () => (call.bridge?.pending?.length ?? 0) > 0),
      lastSeq: 0,
      attend: null,
      turn: null,
      logged: Promise.resolve(),
      group: parsed.group !== null,
      groupCallId: parsed.group?.callId ?? null,
      verdicts: new Map(),
      providerId: '',
      offerFloor: parsed.group?.offerFloor === true,
      offerWatch: parsed.group?.offerFloor === true ? new GroupOfferWatch(now) : null,
      cueSeq: 0,
      handedOver: false,
      said: [],
      saidSeq: 0,
      groupSent: new Map(),
      keepAtHandover: [],
      followingGroup: false,
      groupEnding: false,
    };
    if (!isSessionId(call.id) || calls.has(call.id)) return voiceBrokerRefusal('failed');
    // Nothing was awaited since the busy check, so the reservation is free or already the broker's.
    held ??= reservation.reserveCall();
    if (!held) return voiceBrokerRefusal('busy');
    holding.add(call);
    calls.set(call.id, call);
    notifyVoiceBusyChanged();
    if (old) old.resumedBy = call.id;
    const signal = options?.signal;
    const onAbort = (): void => { if (call.state === 'starting') call.cancelled ??= 'failed'; };
    signal?.addEventListener('abort', onAbort, { once: true });

    let backend: VoiceBackend | null = null;
    let session: VoiceBackendSession | null = null;
    /**
     * The one failed-start path, for a throw at any step from choosing the
     * backend until the call is live: the call is no longer tracked or busy,
     * whatever it had made is stopped and closed (bounded), and only then does
     * it let go of the shared voice reservation.
     */
    const failStart = async (err: unknown): Promise<ReturnType<typeof voiceBrokerRefusal>> => {
      // The bookkeeping first, before any diagnostics: the call is no longer tracked or busy, whatever happens next.
      signal?.removeEventListener('abort', onAbort);
      call.state = 'ended';
      call.endedAt = now();
      call.endReason = 'provider_error';
      calls.delete(call.id);
      notifyVoiceBusyChanged();
      call.pendingSession = null;
      if (old && old.resumedBy === call.id) old.resumedBy = null;
      const code = refusalForBackendError(err);
      const made = session;
      const bridge = call.bridge;
      const meter = call.meter;
      call.session = null;
      call.bridge = null;
      call.meter = null;
      try {
        for (const off of call.offs.splice(0)) await bounded(off, 'Voice broker unsubscribe');
        if (meter) await bounded(() => meter.stop(), 'Voice broker meter stop');
        // telemetry-exempt: logged by code only (the backend logged its own scrubbed detail); the phone gets the fixed refusal.
        log(NS, 'warn', 'Phone voice start failed', { meta: { code } });
        // Closing what never went live (bounded); the start is already refused.
        await Promise.all([
          bridge ? bounded(() => bridge.stop(), 'Voice broker bridge stop') : null,
          made ? bounded(() => made.close(), 'Voice broker backend close') : null,
        ]);
      } finally {
        letGo(call);
      }
      return voiceBrokerRefusal(code, err instanceof Refused ? { reason: err.reason } : {});
    };
    /**
     * After EVERY await, before anything more is made: an unpair, revoke,
     * suspend, settings change or dispose that came while it waited either
     * marked this call cancelled or shows here as the caller's auth or the
     * host's checks failing now. Then nothing more is made, and the catch
     * below (the one failed-start path) closes what was.
     */
    const stillWanted = (): void => {
      try { options?.assertCurrent?.(); } catch {
        // telemetry-exempt: a retired admission or publication witness becomes a fixed failed refusal.
        throw new Refused('failed');
      }
      if (signal?.aborted) throw new Refused('failed');
      if (disposed) throw new Refused(call.cancelled ?? 'failed');
      if (call.cancelled) throw new Refused(call.cancelled);
      const denied = authorize(call.caller);
      if (denied) throw new Refused(denied);
      const host = hostRefusal({ checkProvider: true, explainProvider: parsed.providerReason });
      if (host) throw new Refused(host);
      if (parsed.group && !groupCallsAllowed()) throw new Refused('group_calls_off');
      // A group may adopt the target while setup awaits. Never tear down that adopted call.
      // A group leg may still resume as a group leg, as required by the existing contract.
      if (old && (old.handedOver || old.group !== (parsed.group !== null))) throw new Refused('session_gone');
      if (recoveringDescendant && old && old.lastSeq > 0) throw new Refused('resume_refused', 'already_resumed');
      for (const target of replaceTargets) {
        if (target.handedOver || target.group) throw new Refused('busy');
        if (!parsed.replaceOwn && target.lastSeq > 0) throw new Refused('busy');
      }
      // The person hung up by voice while this resume was starting: it doesn't bring the call back.
      if (old?.endCall?.isEnding) throw new Refused('session_gone');
    };
    try {
      stillWanted();
      backend = deps.backend ?? selectedVoiceBackend();
      // D1(a): fail closed before create() so no Azure credential or network call is ever attempted.
      if (!ALLOW_PAIRED_DATA_CHANNEL_BACKENDS && backend.info.requiresDataChannel) throw new Refused(parsed.providerReason ? 'provider_unsupported_for_paired_calls' : 'failed');
      // Prevent an in-flight own start from ever racing live after this replacement.
      for (const target of replaceTargets) if (target.state === 'starting') target.cancelled ??= 'failed';
      // Only the offer comes from the phone. The endpoint, transport and key are main's own.
      session = await backend.create({ transport: 'webrtc', offerSdp: parsed.offerSdp }, {
        instructions: parsed.group
          // A group leg: no greeting and no spoken hang-up; the group rules say it names itself once.
          ? `${brokerInstructions(voiceInstructions(backend.info, '', { greeting: false, hangUp: false }), dispatcherName())}\n${groupLegInstructions(redact(parsed.group.catchUp))}`
          : brokerInstructions(voiceInstructions(backend.info, '', { greeting: old === null }), dispatcherName()),
        idleTimeoutS: backend.info.standbyAfterS,
        // The voice chosen in this host's settings, as desktop calls use (voice-session-service.ts).
        voice: selectedVoice(backend.info),
      });
      call.pendingSession = session;
      stillWanted();
      await session.attach();
      stillWanted();
      if (session.isClosed) throw new Refused('failed');
      // The replaced call ends first, so the Dispatcher chat has one voice at a time.
      if (old) {
        stillWanted();
        await end(old, 'replaced');
      }
      for (const target of replaceTargets) {
        stillWanted();
        if (target.endCall?.isEnding) await end(target, 'hangup', 'failed', 'voice');
        else await end(target, 'replaced');
      }
      // The last await before this call goes live: from here to `live` nothing waits.
      stillWanted();
      if (session.isClosed) throw new Refused('failed');
    } catch (err) {
      return failStart(err);
    }

    // Synchronous from here until the call is live and tracked: no unpair, revoke, suspend or dispose can come in between.
    // A throw here (the port, the meter, the bridge, the call log, a subscription) takes the same failed-start path.
    const live = session;
    const liveBackend = backend;
    try {
      const originalCaller = { ...call.caller };
      const port = portFor({ stillAllowed: () => {
        if (!callsAllowed() || deps.authorize(originalCaller) !== 'ok') throw new Error('The original voice device is no longer allowed to send.');
      } });
      call.pendingSession = null;
      call.session = live;
      call.providerId = liveBackend.info.id;
      // A 1:1 call with no real activity ends, on every backend; provider standby can end it sooner. A group leg's
      // quiet end is the group call's (voice-group-v1 Delta 3): the person may be talking to the other Dispatcher.
      const quietEnd = call.group ? {} : { inactivityEndMinutes: limits.quietEndMs / 60_000 };
      call.meter = new VoiceUsageMeter(() => { void end(call, 'lifetime_cap'); }, { ...deps.usage, ...quietEnd });
      call.meter.start();
      // As on desktop: it can only end this call and speak on the delegation, never send or answer anything.
      const endCall = new VoiceEndCall(live, {
        pendingRequests: () => call.bridge?.pending?.length ?? 0,
        waitingOnPerson: () => port.waitingOnPerson() !== null,
        end: () => { void end(call, 'hangup', 'failed', 'voice'); },
        onGoodbyeStarted: () => { if (call.state === 'live') send(call, { type: 'voice.ending', sessionId: call.id }); },
        setTimer,
        clearTimer,
      });
      call.endCall = endCall;
      // Every ending stops it, so a late or stray playbackDrained does nothing.
      call.offs.push(() => endCall.stop());
      // A group leg can't hang the call up by voice: the person ends it on the hosting computer.
      // §21: with the offer on, the bridge's answers and announcements reach the session through the offer watch.
      call.bridge = createBridge(
        call.offerWatch ? watchedSession(live, call.offerWatch) : live, port, liveBackend, call.group ? () => false : (id, request) => endCall.delegated(id, request),
        call.group ? (id, words) => askHost(call, live, id, words.length) : undefined,
      );
      // An ended leg's waiting delegations are declined (nothing is said: the session is gone).
      call.offs.push(() => { for (const decide of [...call.verdicts.values()]) decide(false); });
      if (!call.group) call.logged = deps.callLog.begin(call.id, { owner: call.caller, chainId: call.chainId, startedAt: new Date(now()).toISOString() })
        .catch(logFailure('Voice call log not started'));
      call.offs.push(live.onEvent((event) => {
        if (call.state !== 'live') return;
        // Any word, voice start, mode change, usage report or delegation from the backend is media activity.
        call.lastMedia = now();
        call.quiet.heard(event);
        if (event.type === 'transcript') {
          const delta = cut(event.delta, VOICE_BROKER_DELTA_MAX_CHARS);
          const speaker = event.speaker === 'voice' ? 'voice' : 'person';
          if (delta) {
            hear(call, speaker, delta);
            send(call, { type: 'voice.transcript', sessionId: call.id, speaker, delta });
            // §21: counted only as sent, after the cut; the offer goes right after the delta it follows, on the same stream.
            const watch = call.offerWatch;
            if (watch && speaker === 'voice') {
              const pin = watch.voiceSent(delta.length);
              if (pin) {
                log(NS, 'info', 'Group leg offered the floor');
                send(call, { type: 'voice.group.offer', sessionId: call.id, delegationId: pin.delegationId, voiceAt: pin.voiceAt });
              }
            } else if (watch && delta.trim()) watch.personSpoke();
          }
        } else if (event.type === 'speech_started' || event.type === 'delegation') {
          if (event.type === 'speech_started') call.offerWatch?.personSpoke();
          flushTurn(call);
        } else if (event.type === 'mode') {
          call.meter?.setMode(event.mode);
          send(call, { type: 'voice.mode', sessionId: call.id, mode: event.mode === 'standby' ? 'standby' : 'active' });
        }
      }));
      // A drop during the goodbye is still the person's hang-up, so it isn't resumable.
      call.offs.push(live.onClosed((closed) => {
        void (endCall.isEnding ? end(call, 'hangup', 'failed', 'voice') : end(call, endReasonOfBackend(closed.reason)));
      }));
      const attend = attention(call, port);
      call.attend = attend;
      // After the change's other listeners, so what it changed is there to read.
      const offAsks = port.onAsksChanged(() => queueMicrotask(attend));
      call.offs.push(offAsks);
      // A group call is still the phone's call: what waits on the person keeps being told (§9i stops only the transcript).
      call.keepAtHandover = [offAsks];
      stillWanted();
    } catch (err) {
      return failStart(err);
    }
    signal?.removeEventListener('abort', onAbort);
    call.liveAt = now();
    call.startedAt = call.liveAt;
    call.state = 'live';
    notifyVoiceBusyChanged();
    // Fire the one-shot opening greeting on a fresh phone call only (never on resume or standby).
    if (!call.group) triggerCallGreeting(live, liveBackend.info, { resumed: old !== null });
    armRecheck();
    log(NS, 'info', 'Phone voice session started', { meta: { resumed: old !== null } });
    return { status: 200, body: { sessionId: call.id, answerSdp: live.answerSdp, expiresAt: new Date(now() + VOICE_BROKER_NO_LIFETIME_S * 1000).toISOString() } };
  }

  async function renegotiate(caller: VoiceBrokerCaller, body: unknown): Promise<VoiceBrokerResult<VoiceBrokerRenegotiateAnswer>> {
    forgetOld();
    const denied = authorize(caller);
    if (denied) return voiceBrokerRefusal(denied);
    const v = plainObject(body);
    if (!v || !hasKeys(v, ['sessionId', 'offerSdp']) || !isSessionId(v.sessionId) || !isBrokerOfferSdp(v.offerSdp)) return voiceBrokerRefusal('bad_request');
    if (!liveCallFor(caller, v.sessionId)) return voiceBrokerRefusal('session_gone');
    // GPT-Live documents no way to renegotiate media on an existing session
    // (read 2026-12-07). The SDP exchange is only at create (POST
    // /v1/live/sessions, guides/voice-webrtc?api=live); the attach socket
    // "does not create a session" and its session.update leaves "audio …
    // immutable" (reference/resources/live/sideband-websocket);
    // live-conversations says to start a new session to change model or
    // voice, and its fork (a new SDP offer to …/{id}/fork) makes a new
    // session from a stored one, which voice never stores (store: false).
    // So a network switch starts again with resumeOf.
    return voiceBrokerRefusal('renegotiate_unsupported');
  }

  /**
   * Ruling 6 on a group leg: the hosting computer says whether this
   * participant is the one the person asked. It is told the delegation's id
   * (never its words: it heard them itself) and has
   * VOICE_BROKER_GROUP_DELEGATION_WAIT_MS to answer; no answer, too many
   * waiting, or the call ending is a no. A no closes the delegation at once.
   */
  function askHost(call: Call, session: VoiceBackendSession, delegationId: string, heardChars: number): Promise<boolean> {
    const decline = (): false => {
      // An ended call says nothing: its session is closing.
      if (call.state === 'live' && !session.isClosed) {
        try {
          session.answer(delegationId, GROUP_DELEGATION_DECLINED, 'final');
          // §21: meant to be silent; it stops an offer's watch, but no offer waits behind it.
          call.offerWatch?.handedOver('silent');
        } catch {
          // telemetry-exempt: the session ended meanwhile; nothing waits on a closed session.
        }
      }
      return false;
    };
    if (call.state !== 'live' || !VOICE_BROKER_DELEGATION_ID.test(delegationId) || call.verdicts.has(delegationId)
      || call.verdicts.size >= VOICE_BROKER_GROUP_DELEGATIONS_PENDING_MAX) {
      log(NS, 'info', 'Group leg delegation declined without asking', { meta: { waiting: call.verdicts.size } });
      return Promise.resolve(decline());
    }
    return new Promise<boolean>((resolve) => {
      const timer = setTimer(() => {
        if (!call.verdicts.has(delegationId)) return;
        log(NS, 'info', 'Group leg delegation declined: no answer from the hosting computer');
        decide(false);
      }, VOICE_BROKER_GROUP_DELEGATION_WAIT_MS);
      function decide(proceed: boolean): void {
        if (!call.verdicts.delete(delegationId)) return;
        clearTimer(timer);
        resolve(proceed && call.state === 'live' ? true : decline());
      }
      call.verdicts.set(delegationId, decide);
      send(call, { type: 'voice.group.delegation', sessionId: call.id, delegationId, heardChars });
    });
  }

  async function groupDelegation(caller: VoiceBrokerCaller, body: unknown): Promise<VoiceBrokerResult<VoiceBrokerGroupDelegationAnswer>> {
    forgetOld();
    const denied = authorize(caller);
    if (denied) return voiceBrokerRefusal(denied);
    const v = plainObject(body);
    const verdict = v && hasKeys(v, ['sessionId', 'verdict']) && isSessionId(v.sessionId) ? parseVoiceBrokerGroupDelegationVerdict(v.verdict) : null;
    if (!v || !verdict) return voiceBrokerRefusal('bad_request');
    const call = liveCallFor(caller, v.sessionId as string);
    if (!call) return voiceBrokerRefusal('session_gone');
    if (!call.group) return voiceBrokerRefusal('bad_request');
    const decide = call.verdicts.get(verdict.delegationId);
    decide?.(verdict.proceed);
    return { status: 200, body: { applied: decide !== undefined } };
  }

  /**
   * Phase 3 (#5640): the other Dispatcher's finished words reach this group
   * leg's Dispatcher as fenced background. Only the paired caller that started
   * this leg (device and pairing, as every owner route), only for the group
   * call it started it for, and only while live. The text is data: it is
   * redacted and fenced here again, whatever the sender did, and it can't
   * approve or ask for anything (ruling 6 screens this leg's delegations at the
   * hosting computer). Nothing of it is logged.
   */
  async function groupRelay(caller: VoiceBrokerCaller, body: unknown): Promise<VoiceBrokerResult<VoiceBrokerGroupRelayAnswer>> {
    forgetOld();
    const denied = authorize(caller);
    if (denied) return voiceBrokerRefusal(denied);
    const v = plainObject(body);
    const relay = v && hasKeys(v, ['sessionId', 'relay']) && isSessionId(v.sessionId) ? parseVoiceBrokerGroupRelay(v.relay) : null;
    if (!v || !relay) return voiceBrokerRefusal('bad_request');
    const call = liveCallFor(caller, v.sessionId as string);
    // Another device's or pairing's session, a 1:1 call, or a leg of another group call read alike.
    if (!call || !call.group || call.groupCallId !== relay.callId) return voiceBrokerRefusal('session_gone');
    const session = call.session;
    if (call.state !== 'live' || !session || session.isClosed || typeof session.relayContext !== 'function') return { status: 200, body: { applied: false } };
    const text = cut(redact(relay.text).trim(), GROUP_CALL_RELAY_MAX_CHARS);
    const from = cut(redact(relay.from).trim(), GROUP_CALL_RELAY_FROM_MAX_CHARS);
    if (!text || !from) return { status: 200, body: { applied: false } };
    let applied = false;
    try {
      applied = session.relayContext(groupRelayInstruction(from, text));
    } catch (err) {
      // telemetry-exempt: kind only, never the words; the leg goes on.
      log(NS, 'warn', 'Voice group relay not delivered', { meta: { kind: err instanceof Error ? err.name : typeof err } });
    }
    // §21: a relay handed to the session stops an offer's watch.
    call.offerWatch?.handedOver('silent');
    return { status: 200, body: { applied } };
  }

  /**
   * #5640 D2 hand-off (voice-group-v1 §21): the other Dispatcher offered this
   * group leg the floor. The same checks as …/group/relay (the paired caller
   * that owns the live session, a group leg of this callId), and for this
   * route only, the offer turned on at the leg's start; anything else is
   * session_gone, or bad_request for a malformed body. A cueSeq not above the
   * last one this session took, or a leg speaking now, is applied: false. The
   * label is redacted, cut and fenced here again; nothing else carries text,
   * and nothing of it is logged.
   */
  async function groupCue(caller: VoiceBrokerCaller, body: unknown): Promise<VoiceBrokerResult<VoiceBrokerGroupCueAnswer>> {
    forgetOld();
    const denied = authorize(caller);
    if (denied) return voiceBrokerRefusal(denied);
    const v = plainObject(body);
    const cue = v && hasKeys(v, ['sessionId', 'cue']) && isSessionId(v.sessionId) ? parseVoiceBrokerGroupCue(v.cue) : null;
    if (!v || !cue) return voiceBrokerRefusal('bad_request');
    const call = liveCallFor(caller, v.sessionId as string);
    // Another device's or pairing's session, a 1:1 call, a leg of another group call, or one started without the offer read alike.
    if (!call || !call.group || call.groupCallId !== cue.callId || !call.offerFloor || !call.offerWatch) return voiceBrokerRefusal('session_gone');
    const refuse = (kind: string): { status: 200; body: VoiceBrokerGroupCueAnswer } => {
      log(NS, 'info', 'Voice group cue not applied', { meta: { kind } });
      return { status: 200, body: { applied: false } };
    };
    // Repeated, older or out of order: the session keeps only the last one it took.
    if (cue.cueSeq <= call.cueSeq) return refuse('stale_seq');
    call.cueSeq = cue.cueSeq;
    const session = call.session;
    if (call.state !== 'live' || !session || session.isClosed || typeof session.cueContext !== 'function') return refuse('no_session');
    if (call.offerWatch.speaking) return refuse('speaking');
    const from = cut(redact(cue.from).trim(), GROUP_CALL_RELAY_FROM_MAX_CHARS);
    if (!from) return refuse('no_label');
    let applied = false;
    try {
      applied = session.cueContext(groupCueInstruction(from));
    } catch (err) {
      // telemetry-exempt: kind only, never the label; the leg goes on.
      log(NS, 'warn', 'Voice group cue not delivered', { meta: { kind: err instanceof Error ? err.name : typeof err } });
    }
    call.offerWatch.handedOver('silent');
    log(NS, 'info', 'Voice group cue handled', { meta: { applied } });
    return { status: 200, body: { applied } };
  }

  /**
   * §21: the session as a group leg's bridge sees it when the offer is on:
   * the same session, but each answer or announcement it takes is told to
   * the offer watch as it is handed over, with the offered delegation's
   * final answer named.
   */
  function watchedSession(session: VoiceBackendSession, watch: GroupOfferWatch): VoiceBackendSession {
    const announce = session.announce;
    return {
      get id() { return session.id; },
      get answerSdp() { return session.answerSdp; },
      get isClosed() { return session.isClosed; },
      attach: () => session.attach(),
      onEvent: (listener) => session.onEvent(listener),
      onClosed: (listener) => session.onClosed(listener),
      answer: (delegationId: string, text: string, kind: VoiceAnswerKind, options?: VoiceAnswerOptions) => {
        session.answer(delegationId, text, kind);
        watch.handedOver('spoken', options?.offer && kind === 'final' ? delegationId : undefined);
      },
      ...(announce && {
        announce: (text: string) => {
          announce.call(session, text);
          watch.handedOver('spoken');
        },
      }),
      ...(session.promptStart && { promptStart: (instruction: string, spoken?: string) => session.promptStart?.(instruction, spoken) }),
      ...(session.cancelSpeech && { cancelSpeech: () => session.cancelSpeech?.() }),
      ...(session.updateInstructions && { updateInstructions: (text: string) => session.updateInstructions?.(text) === true }),
      ...(session.relayContext && { relayContext: (text: string) => session.relayContext?.(text) === true }),
      ...(session.cueContext && { cueContext: (text: string) => session.cueContext?.(text) === true }),
      close: () => session.close(),
    };
  }

  /** §21: the one live group leg here with the offer on, for voice_offer_floor; none otherwise. */
  function offerLegs(): GroupOfferLeg[] {
    const legs: GroupOfferLeg[] = [];
    for (const call of calls.values()) {
      const bridge = call.bridge;
      if (call.state !== 'live' || !call.group || !call.offerFloor || !bridge || typeof bridge.offerFloor !== 'function') continue;
      legs.push({ dispatcherId: () => dispatcherChatId(), offerFloor: () => call.state === 'live' && call.bridge === bridge && bridge.offerFloor!() });
    }
    return legs;
  }
  const registerOfferFloor = deps.registerOfferFloor ?? ((source: (() => readonly GroupOfferLeg[]) | null) => setGroupOfferSource('broker', source));
  registerOfferFloor(offerLegs);

  // ---- The phone's group call (voice-group-v1 §6) --------------------------------------------

  /** The phone's live 1:1 call a group call could adopt now: live, not a leg, not saying goodbye, not handed over. */
  function handoverable(): Call | null {
    for (const call of calls.values()) {
      if (call.state === 'live' && !call.group && !call.handedOver && call.session && !call.session.isClosed && !call.endCall?.isEnding) return call;
    }
    return null;
  }

  /** Its words so far, redacted: what was handed to the call log, then the turn still being said. */
  function turnsOf(call: Call): VoiceTranscriptTurn[] {
    const turns = [...call.said];
    const open = call.turn ? cutMarked(redact(call.turn.text).trim(), VOICE_BROKER_TURN_MAX_CHARS) : '';
    if (call.turn && open) turns.push({ seq: call.saidSeq, speaker: call.turn.speaker, at: Date.parse(call.turn.at), text: open });
    return turns;
  }

  /**
   * The group call adopts this phone call's session (voice-handover.ts). The
   * broker lets go of the session's events, its bridge and its meter (the
   * group call meters and bridges this computer's leg itself) and keeps the
   * call live for the phone's binding, heartbeat and the shared voice slot,
   * which goes when the group call ends.
   */
  async function handOver(sessionId: string): Promise<VoiceSessionHandover | null> {
    const call = handoverable();
    if (!call || call.id !== sessionId || !call.session) return null;
    call.handedOver = true;
    flushTurn(call);
    const turns = turnsOf(call);
    const session = call.session;
    const bridge = call.bridge;
    const meter = call.meter;
    call.bridge = null;
    call.meter = null;
    call.endCall = null;
    // From here no voice.transcript or voice.mode goes to the phone for this session (§9i), and the session
    // closing is the group call's to handle. Its attention notices go on (call.attend stays: heartbeat calls it).
    const keep = new Set(call.keepAtHandover);
    for (const off of call.offs.splice(0)) if (!keep.has(off)) off();
    call.offs.push(...keep);
    // The silence check still needs to see media: a backgrounded phone keeps its call while media flows (voice-broker-v1).
    call.offs.push(session.onEvent(() => { if (call.state === 'live') call.lastMedia = now(); }));
    meter?.stop();
    if (bridge) await bounded(() => bridge.stop(), 'Voice broker bridge stop');
    if (call.state !== 'live' || session.isClosed) {
      // It ended while its bridge stopped: nothing is handed over, and it ends as a drop (resumable).
      call.handedOver = false;
      await end(call, 'provider_error');
      return null;
    }
    // The group call has the session now: this call's ending never closes it.
    call.session = null;
    log(NS, 'info', 'Phone voice session handed over to a group call');
    return {
      session,
      providerId: call.providerId,
      turns,
      // A phone call starts with no Dispatcher call background.
      background: '',
      // The group call ended: so does the phone's call, after the group's last snapshot has gone out. The group
      // call's own cap still reads as lifetime_cap.
      release: (reason) => { queueMicrotask(() => { void (reason === 'cap' ? end(call, 'lifetime_cap') : end(call, 'hangup', 'failed', 'group')); }); },
    };
  }

  const registerHandover = deps.registerHandover ?? ((source: VoiceHandoverSource | null) => registerVoiceHandover(source, 'phone'));
  registerHandover({
    handoverableId: () => handoverable()?.id ?? null,
    turns: (id) => { const call = handoverable(); return call && call.id === id ? turnsOf(call) : []; },
    providerId: (id) => { const call = handoverable(); return call && call.id === id ? call.providerId : null; },
    handOver,
  });

  /** The group call this handed-over call is in, ended: one already ending is waited for, never skipped. */
  async function endGroupOf(call: Call): Promise<void> {
    const group = deps.group?.() ?? null;
    if (!group || !call.handedOver || group.snapshot()?.callId !== call.id) return;
    await group.endAll().catch((err: unknown) => {
      // telemetry-exempt: logged by kind; the coordinator's own teardown bound still frees voice.
      log(NS, 'warn', 'Group call did not end with the phone call', { meta: { kind: err instanceof Error ? err.name : typeof err } });
    });
  }

  function groupRefusal(code: GroupCallErrorCode, message: string): { status: number; body: VoiceBrokerGroupRefusal } {
    return { status: voiceBrokerGroupRefusalStatus(code), body: { code, message } };
  }

  /** A coordinator refusal as its fixed code and text; anything else as `failed`. */
  function groupRefusalOf(err: unknown): { status: number; body: VoiceBrokerGroupRefusal } {
    const e = err as { name?: unknown; code?: unknown; message?: unknown } | null;
    if (e && e.name === 'GroupCallError' && (GROUP_CALL_ERROR_CODES as readonly unknown[]).includes(e.code) && typeof e.message === 'string') {
      return groupRefusal(e.code as GroupCallErrorCode, e.message.slice(0, 200));
    }
    log(NS, 'warn', 'Phone group call request failed', { meta: { kind: err instanceof Error ? err.name : typeof err } });
    return groupRefusal('failed', 'The group call could not do that.');
  }

  const GROUP_OFF = (): { status: number; body: VoiceBrokerGroupRefusal } => groupRefusal('off', 'Group calls are off on this computer.');

  /** The group call the phone may use now, or why not. */
  function groupFor(): GroupPhonePort | { status: number; body: VoiceBrokerGroupRefusal } {
    const group = deps.group?.() ?? null;
    return group && groupCallsAllowed() ? group : GROUP_OFF();
  }

  /** The group call this handed-over call is, while it is on. */
  function activeGroupOf(call: Call, group: GroupPhonePort): GroupCallSnapshot | null {
    const snapshot = group.snapshot();
    return call.handedOver && snapshot && snapshot.callId === call.id && snapshot.state === 'active' ? snapshot : null;
  }

  /** The pending phone Add confirmation: whose it is, and for which call. One at a time, like the coordinator's. */
  let phoneConsent: { id: string; caller: VoiceBrokerCaller; callId: string } | null = null;

  /**
   * Push the group call to the phone (§6, §9a): only the transcript entries
   * that changed since the last push (none on a keepalive); everything else whole.
   */
  function pushGroup(call: Call, snapshot: GroupCallSnapshot): void {
    if (call.state !== 'live' || snapshot.callId !== call.id) return;
    const seen = new Set<string>();
    const changed = snapshot.transcript.filter((entry) => {
      seen.add(entry.id);
      const content = JSON.stringify([entry.participantId, entry.speaker, entry.text, entry.final]);
      if (call.groupSent.get(entry.id) === content) return false;
      call.groupSent.set(entry.id, content);
      return true;
    });
    // Entries the group call evicted are forgotten here too (§9f), so this stays bounded.
    for (const id of [...call.groupSent.keys()]) if (!seen.has(id)) call.groupSent.delete(id);
    send(call, { type: 'voice.group.snapshot', sessionId: call.id, snapshot: { ...snapshot, transcript: changed, transcriptDelta: true } });
  }

  /** After an Add answered ok: the phone hears of every change from here (§9e). Once per call. */
  function followGroup(call: Call, group: GroupPhonePort): void {
    if (!call.handedOver || call.state !== 'live' || call.followingGroup) return;
    call.followingGroup = true;
    call.offs.push(group.onSnapshot((snapshot) => pushGroup(call, snapshot)));
    const now = group.snapshot();
    if (now) pushGroup(call, now);
  }

  async function groupHosts(caller: VoiceBrokerCaller, body: unknown): Promise<VoiceBrokerGroupResult<GroupCallHosts>> {
    forgetOld();
    const denied = authorize(caller);
    if (denied) return voiceBrokerRefusal(denied);
    const v = plainObject(body);
    if (!v || !hasKeys(v, ['sessionId']) || !isSessionId(v.sessionId)) return voiceBrokerRefusal('bad_request');
    const call = liveCallFor(caller, v.sessionId);
    if (!call) return voiceBrokerRefusal('session_gone');
    if (call.group) return groupRefusal('not_upgradable', 'Add works during a call with this computer\'s Dispatcher.');
    const group = groupFor();
    if ('status' in group) return group;
    try {
      return { status: 200, body: await group.hosts() };
    } catch (err) {
      // telemetry-exempt: logged by kind in groupRefusalOf; the phone gets the fixed refusal.
      return groupRefusalOf(err);
    }
  }

  async function groupPrepareAdd(caller: VoiceBrokerCaller, body: unknown): Promise<VoiceBrokerGroupResult<GroupCallConsentRequest>> {
    forgetOld();
    const denied = authorize(caller);
    if (denied) return voiceBrokerRefusal(denied);
    const parsed = parseVoiceBrokerGroupPrepareAdd(body);
    if (!parsed) return voiceBrokerRefusal('bad_request');
    const call = liveCallFor(caller, parsed.sessionId);
    if (!call) return voiceBrokerRefusal('session_gone');
    if (call.group) return groupRefusal('not_upgradable', 'Add works during a call with this computer\'s Dispatcher.');
    const group = groupFor();
    if ('status' in group) return group;
    // Its own group call (a one-leg group may Add again, §9h), or its 1:1 call that the Add would upgrade.
    if (call.handedOver && !activeGroupOf(call, group)) return groupRefusal('not_active', 'That call has ended.');
    if (!call.handedOver && handoverable() !== call) return groupRefusal('not_upgradable', 'Add works during a call with this computer\'s Dispatcher.');
    try {
      const consent = group.prepareAdd(parsed.hostId);
      if (!call.handedOver && consent.upgradeOf !== call.id) throw new Error('upgrade of another call');
      phoneConsent = { id: consent.id, caller: { ...call.caller }, callId: call.id };
      return { status: 200, body: consent };
    } catch (err) {
      // telemetry-exempt: logged by kind in groupRefusalOf; the phone gets the fixed refusal.
      return groupRefusalOf(err);
    }
  }

  async function groupAdd(caller: VoiceBrokerCaller, body: unknown): Promise<VoiceBrokerGroupResult<GroupCallStartedView>> {
    forgetOld();
    const denied = authorize(caller);
    if (denied) return voiceBrokerRefusal(denied);
    const parsed = parseVoiceBrokerGroupAdd(body);
    if (!parsed) return voiceBrokerRefusal('bad_request');
    const consent = phoneConsent;
    // Another device's, another pairing's, a used or an unknown confirmation read alike.
    if (!consent || consent.id !== parsed.consentId || !sameBinding(consent.caller, caller)) {
      return groupRefusal('no_consent', 'Confirm where your audio goes before adding a Dispatcher.');
    }
    phoneConsent = null;
    const call = liveCallFor(caller, consent.callId);
    if (!call) return voiceBrokerRefusal('session_gone');
    const group = groupFor();
    if ('status' in group) return group;
    let started: GroupCallStartedView;
    try {
      // The relay echo is checked against this confirmation alone (bound above to this caller and call).
      started = await group.add(parsed.consentId, parsed.offerSdp, parsed.relayToken);
    } catch (err) {
      // telemetry-exempt: logged by kind in groupRefusalOf. A refused Add leaves the 1:1 call as it was (§9d).
      return groupRefusalOf(err);
    }
    // The phone's call ended while the leg was added: the group call ended with it.
    if (call.state !== 'live' || !call.handedOver || started.callId !== call.id) return voiceBrokerRefusal('session_gone');
    followGroup(call, group);
    return { status: 200, body: started };
  }

  async function groupSnapshot(caller: VoiceBrokerCaller, body: unknown): Promise<VoiceBrokerGroupResult<GroupCallSnapshot>> {
    forgetOld();
    const denied = authorize(caller);
    if (denied) return voiceBrokerRefusal(denied);
    const v = plainObject(body);
    if (!v || !hasKeys(v, ['callId']) || !isSessionId(v.callId)) return voiceBrokerRefusal('bad_request');
    const call = liveCallFor(caller, v.callId);
    if (!call || !call.handedOver) return voiceBrokerRefusal('session_gone');
    const group = groupFor();
    if ('status' in group) return group;
    const snapshot = group.snapshot();
    if (!snapshot || snapshot.callId !== call.id) return groupRefusal('not_active', 'That call has ended.');
    // A pull is the whole call, transcript and all (§9a).
    return { status: 200, body: snapshot };
  }

  async function groupControl(caller: VoiceBrokerCaller, body: unknown): Promise<VoiceBrokerGroupResult<VoiceBrokerGroupControlAnswer>> {
    forgetOld();
    const denied = authorize(caller);
    if (denied) return voiceBrokerRefusal(denied);
    const v = plainObject(body);
    const control = v && hasKeys(v, ['callId', 'control']) && isSessionId(v.callId) ? parseVoiceBrokerGroupControl(v.control) : null;
    if (!v || !control) return voiceBrokerRefusal('bad_request');
    const call = liveCallFor(caller, v.callId as string);
    if (!call || !call.handedOver) return voiceBrokerRefusal('session_gone');
    const group = groupFor();
    if ('status' in group) return group;
    if (!activeGroupOf(call, group)) return groupRefusal('not_active', 'That call has ended.');
    try {
      await group.control(control);
    } catch (err) {
      // telemetry-exempt: logged by kind in groupRefusalOf; the phone gets the fixed refusal.
      return groupRefusalOf(err);
    }
    return { status: 200, body: { ok: true } };
  }

  async function hangUp(caller: VoiceBrokerCaller, body: unknown): Promise<VoiceBrokerResult<VoiceBrokerHangUpAnswer>> {
    forgetOld();
    const denied = authorize(caller);
    if (denied) return voiceBrokerRefusal(denied);
    const v = plainObject(body);
    if (!v || !hasKeys(v, ['sessionId']) || !isSessionId(v.sessionId)) return voiceBrokerRefusal('bad_request');
    const owned = calls.get(v.sessionId);
    const call = liveCallFor(caller, v.sessionId) ?? (owned && sameBinding(owned.caller, caller)
      ? (owned.state === 'starting' && !owned.group && !owned.handedOver ? owned : unconfirmedDescendant(caller, owned)) : null);
    if (!call) return voiceBrokerRefusal('session_gone');
    await end(call, 'hangup', 'failed', 'caller');
    return { status: 200, body: { ended: true } };
  }

  /**
   * The call's record, revalidated: this caller must be the device AND the
   * pairing incarnation that made it, on every read. Unknown, archived and
   * another caller's ids take the same branch, so they read alike.
   */
  async function ownedRecord(caller: VoiceBrokerCaller, sessionId: string): Promise<VoiceCallRecord | null> {
    let record: VoiceCallRecord | null = null;
    try {
      record = await deps.callLog.record(sessionId);
    } catch (err) {
      // telemetry-exempt: logged by kind; an unreadable record reads as session_gone, like an unknown one.
      logFailure('Voice call record not read')(err);
    }
    return record && isCaller(record.owner) && sameBinding(record.owner, caller) ? record : null;
  }

  async function summary(caller: VoiceBrokerCaller, body: unknown): Promise<VoiceBrokerResult<VoiceBrokerSummaryAnswer>> {
    const denied = authorize(caller);
    if (denied) return voiceBrokerRefusal(denied);
    const v = plainObject(body);
    if (!v || !hasKeys(v, ['sessionId']) || !isSessionId(v.sessionId)) return voiceBrokerRefusal('bad_request');
    const record = await ownedRecord(caller, v.sessionId);
    if (!record) return voiceBrokerRefusal('session_gone');
    const status = record.status === 'written' || record.status === 'unavailable' ? record.status : 'pending';
    const text = status === 'written' && typeof record.summary === 'string' ? cutMarked(redact(record.summary), VOICE_BROKER_SUMMARY_MAX_CHARS) : '';
    const endReason = (VOICE_BROKER_END_REASONS as readonly unknown[]).includes(record.endReason) ? record.endReason : undefined;
    return {
      status: 200,
      body: {
        sessionId: v.sessionId,
        status: status === 'written' && !text ? 'unavailable' : status,
        ...(text && { summary: text }),
        ...(isIsoTime(record.endedAt) && { endedAt: record.endedAt }),
        ...(endReason && { endReason }),
      },
    };
  }

  /** `offset.expiresAt.mac`: the mac binds it to the session, device and pairing incarnation. */
  function cursorMac(caller: VoiceBrokerCaller, sessionId: string, offset: number, expires: number): string {
    return createHmac('sha256', cursorKey)
      .update(`${sessionId}\n${caller.deviceId}\n${caller.pairingIncarnation}\n${offset}\n${expires}`)
      .digest('base64url');
  }

  function makeCursor(caller: VoiceBrokerCaller, sessionId: string, offset: number): string {
    const expires = now() + VOICE_BROKER_CURSOR_TTL_MS;
    return `${offset}.${expires}.${cursorMac(caller, sessionId, offset, expires)}`;
  }

  /** The offset a cursor stands for, or why not. */
  function readCursor(caller: VoiceBrokerCaller, sessionId: string, cursor: string): number | 'bad_request' | 'cursor_expired' {
    const match = /^(\d{1,7})\.(\d{1,15})\.([A-Za-z0-9_-]{43})$/.exec(cursor);
    if (!match) return 'bad_request';
    const [, offsetText, expiresText, macText] = match;
    const offset = Number(offsetText);
    const expires = Number(expiresText);
    const given = Buffer.from(macText ?? '');
    const expected = Buffer.from(cursorMac(caller, sessionId, offset, expires));
    // Another caller's, another session's, a forged or an expired cursor all read as expired.
    if (given.length !== expected.length || !timingSafeEqual(given, expected) || now() > expires) return 'cursor_expired';
    return offset;
  }

  async function transcript(caller: VoiceBrokerCaller, body: unknown): Promise<VoiceBrokerResult<VoiceBrokerTranscriptPage>> {
    const denied = authorize(caller);
    if (denied) return voiceBrokerRefusal(denied);
    const v = plainObject(body);
    if (!v || !hasKeys(v, ['sessionId'], ['cursor']) || !isSessionId(v.sessionId)) return voiceBrokerRefusal('bad_request');
    if (v.cursor !== undefined && (typeof v.cursor !== 'string' || v.cursor.length > VOICE_BROKER_CURSOR_MAX_CHARS)) return voiceBrokerRefusal('bad_request');
    const sessionId = v.sessionId;
    if (!(await ownedRecord(caller, sessionId))) return voiceBrokerRefusal('session_gone');
    const offset = typeof v.cursor === 'string' ? readCursor(caller, sessionId, v.cursor) : 0;
    if (typeof offset === 'string') return voiceBrokerRefusal(offset);
    let stored: { turns: VoiceBrokerTranscriptTurn[]; total: number } | null = null;
    try {
      stored = await deps.callLog.turns(sessionId, offset, VOICE_BROKER_PAGE_MAX_TURNS);
    } catch (err) {
      // telemetry-exempt: logged by kind; an unreadable transcript reads as session_gone.
      logFailure('Voice call transcript not read')(err);
    }
    if (!stored) return voiceBrokerRefusal('session_gone');
    // Whole turns only, while the page's JSON stays within its UTF-8 byte cap (room kept for the envelope and a cursor).
    let bytes = Buffer.byteLength(JSON.stringify({ sessionId, turns: [], nextCursor: 'x'.repeat(VOICE_BROKER_CURSOR_MAX_CHARS) }));
    const turns: VoiceBrokerTranscriptTurn[] = [];
    // Stored turns read for this page, kept or skipped: a malformed one still advances the offset, so a page never repeats.
    let consumed = 0;
    for (const t of stored.turns.slice(0, VOICE_BROKER_PAGE_MAX_TURNS)) {
      const turn = cleanTurn(t, redact);
      if (turn) {
        const size = Buffer.byteLength(JSON.stringify(turn)) + 1;
        if (turns.length > 0 && bytes + size > VOICE_BROKER_PAGE_MAX_BYTES) break;
        bytes += size;
        turns.push(turn);
      }
      consumed++;
    }
    const next = offset + consumed;
    return { status: 200, body: { sessionId, turns, ...(consumed > 0 && next < stored.total && { nextCursor: makeCursor(caller, sessionId, next) }) } };
  }

  function availability(caller: VoiceBrokerCaller, options: { capabilities?: readonly string[] } = {}): VoiceBrokerResult<VoiceBrokerAvailability> {
    // An unpaired caller learns nothing about this host.
    if (disposed || !isCaller(caller) || deps.authorize(caller) === 'not_paired') return voiceBrokerRefusal('not_paired');
    const allowed = deps.authorize(caller) === 'ok';
    const voiceOn = voiceEnabled();
    const pairedCalls = callsAllowed();
    const keyFound = hasKey();
    const backend = deps.backend ?? selectedVoiceBackend();
    // D1(a): desktop-only data-channel backends are declined with no new wire reason enum value.
    const pairedSupported = ALLOW_PAIRED_DATA_CHANNEL_BACKENDS || !backend.info.requiresDataChannel;
    // Only a caller that opted in sees the provider reason; any other gets the encoding it always has.
    const explainProvider = namesProviderReason(options.capabilities ?? []);
    const reasons: VoiceBrokerUnavailableReason[] = [];
    if (!voiceOn) reasons.push('voice_off');
    else {
      if (!pairedCalls || (!pairedSupported && !explainProvider)) reasons.push('calls_from_devices_off');
      if (!pairedSupported && explainProvider) reasons.push('provider_unsupported_for_paired_calls');
    }
    // Only report key_missing when the selected provider supports paired calls (an Azure host without OPENAI_API_KEY
    // is unavailable because of its provider, not a missing OpenAI key).
    if (pairedSupported && !keyFound) reasons.push('key_missing');
    if (!portFor().available()) reasons.push('dispatcher_off');
    if (!allowed) reasons.push('not_allowed');
    const group = (options.capabilities ?? []).includes('group_call' satisfies VoiceBrokerCapability)
      ? groupAvailability(backend, { voiceOn, pairedCalls, pairedSupported, keyFound, allowed })
      : undefined;
    return {
      status: 200,
      body: {
        ...(group && { group }),
        dispatcherId: dispatcherId(),
        voice: {
          enabled: reasons.length === 0,
          provider: backend.info.label,
          providerAvailable: keyFound && pairedSupported,
          allowPairedCalls: pairedCalls,
          disclosureVersion: VOICE_DISCLOSURE_VERSION,
          reasons,
        },
      },
    };
  }

  /** The catalog's `group` block: whether a group leg would get past this host now, and what it would be. */
  function groupAvailability(
    backend: VoiceBackend,
    state: { voiceOn: boolean; pairedCalls: boolean; pairedSupported: boolean; keyFound: boolean; allowed: boolean },
  ): VoiceBrokerGroupAvailability {
    const reasons: VoiceBrokerGroupReason[] = [];
    if (!state.voiceOn || !state.pairedCalls) reasons.push('voice_calls_off');
    else if (!groupCallsAllowed()) reasons.push('group_calls_off');
    if (!state.pairedSupported) reasons.push('provider_needs_data_channel');
    else if (!state.keyFound || !portFor().available()) reasons.push('voice_not_configured');
    if (!state.allowed) reasons.push('not_allowed');
    // This computer's own group call (or a sample) holds the shared voice slot: a leg here would be refused as busy.
    if (active().length > 0 || desktopBusy() || reservation.callReserved() || reservation.sampleReserved()) reasons.push('busy');
    const info = backend.info;
    const voice = selectedVoice(info);
    const name = (dispatcherName() ?? '').replace(/\s+/g, ' ').trim().slice(0, 64);
    const agentId = dispatcherChatId();
    return {
      version: GROUP_CALL_CONTRACT_VERSION,
      enabled: reasons.length === 0,
      reasons,
      label: name || 'Dispatcher',
      providerId: info.id,
      providerLabel: info.label,
      audioRecipient: info.audioRecipient,
      voice,
      voiceLabel: info.voices.find((v) => v.id === voice)?.label ?? voice,
      activePerMin: info.activePerMin,
      requiresDataChannel: info.requiresDataChannel === true,
      ...(info.supportsRelay === true && { relay: true }),
      // §21: this computer's provider takes the offer-the-floor cue as session instructions.
      ...(info.supportsCue === true && { offerFloor: true as const }),
      ...(agentId && { agentId }),
    };
  }

  function heartbeat(caller: VoiceBrokerCaller, frame: unknown): void {
    if (disposed || !isCaller(caller) || !isVoiceBrokerHeartbeat(frame)) return;
    const call = calls.get(frame.sessionId);
    // Unknown, ended, or another device's or pairing's session: ignored alike, never answered.
    if (!call || call.state === 'ended' || !sameBinding(call.caller, caller)) return;
    if (authorize(caller)) return;
    if (frame.seq <= call.lastSeq) return;
    call.lastSeq = frame.seq;
    call.lastPing = now();
    // What already waited when the call started is told here, once the caller has its sessionId.
    call.attend?.();
    // VoiceEndCall takes it only while saying goodbye, once. A starting call has none yet.
    if (frame.playbackDrained) call.endCall?.playbackDrained();
  }

  async function onDeviceRevoked(deviceId: string): Promise<void> {
    await endAll((c) => c.caller.deviceId === deviceId, 'revoked', 'not_paired');
    // Nothing of the device's can be resumed. Its rate counts and used clientSessionIds stay.
    for (const [id, call] of calls) if (call.caller.deviceId === deviceId && call.state === 'ended') calls.delete(id);
  }

  async function onSuspend(): Promise<void> {
    await endAll(() => true, 'revoked', 'failed');
  }

  async function dispose(): Promise<void> {
    disposed = true;
    if (recheckTimer !== null) clearTimer(recheckTimer);
    recheckTimer = null;
    try {
      await endAll(() => true, 'revoked', 'failed');
      // A start in flight is now cancelled; it stays tracked (and busy) while it closes what it made, for at most cleanupMs.
      if (startsInFlight.size > 0) await bounded(() => Promise.allSettled([...startsInFlight]), 'Voice broker dispose wait');
      // A start still stuck past that (its backend never answered, or never attached) is taken over here: it is
      // ended and its backend session closed. If its backend answers later, the start sees the broker disposed
      // and closes that session too.
      const stuck: VoiceBackendSession[] = [];
      let taken = 0;
      for (const call of calls.values()) {
        if (call.state !== 'starting') continue;
        taken++;
        call.state = 'ended';
        call.endedAt = now();
        call.endReason = 'revoked';
        if (call.pendingSession) stuck.push(call.pendingSession);
        call.pendingSession = null;
      }
      if (taken > 0) {
        notifyVoiceBusyChanged();
        log(NS, 'warn', 'Voice broker dispose took over starts that never finished', { meta: { count: taken } });
      }
      await Promise.all(stuck.map((s) => bounded(() => s.close(), 'Voice broker backend close')));
      // Anything that went live regardless is ended too, before the broker forgets it.
      await endAll(() => true, 'revoked', 'failed');
    } finally {
      registerBusy(null);
      registerHandover(null);
      registerOfferFloor(null);
      phoneConsent = null;
      calls.clear();
      notifyVoiceBusyChanged();
      // Whatever a start stuck past dispose still holds: the broker is gone, so the shared reservation is too.
      // Such a start closes its session as soon as its backend answers, and never meters it.
      holding.clear();
      const release = held;
      held = null;
      release?.();
    }
  }

  /** Every start is tracked until it settles. */
  function trackedStart(caller: VoiceBrokerCaller, body: unknown, options?: { signal?: AbortSignal; assertCurrent?: () => void }): Promise<VoiceBrokerResult<VoiceBrokerStartAnswer>> {
    const running = start(caller, body, options);
    startsInFlight.add(running);
    // telemetry-exempt: only the bookkeeping is chained here; the caller gets the start's own outcome.
    void running.finally(() => { startsInFlight.delete(running); }).catch((): void => undefined);
    return running;
  }

  return {
    start: trackedStart, renegotiate, hangUp, groupDelegation, groupRelay, groupCue, groupHosts, groupPrepareAdd, groupAdd, groupSnapshot, groupControl, summary, transcript, availability, heartbeat, onDeviceRevoked, onSuspend, recheck, dispose,
    liveSessionIds: () => [...calls.values()].filter((c) => c.state === 'live').map((c) => c.id),
  };
}
