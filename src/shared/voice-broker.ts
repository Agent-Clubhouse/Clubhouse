/**
 * Clubhouse Go phone voice, brokered by the Mac (experimental, behind the
 * voice flag). The wire contract between a paired phone and the desktop
 * broker (src/main/services/annex-voice-broker.ts), served under
 * /api/v1/mobile/voice/session with the phone's paired mTLS auth.
 *
 * The phone makes its own WebRTC offer and sends only its SDP. The Mac does
 * the backend's SDP exchange with its own key and returns the answer SDP.
 * The key and every provider credential stay on the Mac; audio flows between
 * the phone and the backend, never through the Mac. The Mac holds the
 * control connection, so delegation reaches the Mac's Dispatcher the way
 * desktop voice does, and voice never answers an approval: it only tells the
 * phone one is waiting (voice.attention) and says what kind, and a person
 * answers it.
 *
 * Every refusal is a fixed code with fixed text, and every event carries text
 * only: never SDP, a key, a provider token or a provider's error text.
 */
import { VOICE_OFFER_MAX_CHARS } from './voice';
import {
  GROUP_CALL_RELAY_FROM_MAX_CHARS, GROUP_CALL_RELAY_MAX_CHARS, GROUP_PICK_SCOPES, type GroupCallErrorCode, type GroupCallSnapshot, type GroupPickScope,
} from './voice-group';

/** Longest offer SDP the phone may send. The same limit as the desktop window's. */
export const VOICE_BROKER_OFFER_MAX_CHARS = VOICE_OFFER_MAX_CHARS;

/** The phone's own id for one start: 16–64 of A–Z a–z 0–9 _ -. Never reused. */
export const VOICE_BROKER_CLIENT_SESSION_ID = /^[A-Za-z0-9_-]{16,64}$/;

/** The broker's session ids: `vb_` and 32 lowercase hex digits. */
export const VOICE_BROKER_SESSION_ID = /^vb_[0-9a-f]{32}$/;

/** An unconfirmed own 1:1 call may be replaced by a fresh start after this delay. */
export const VOICE_BROKER_UNCONFIRMED_REPLACE_MS = 5_000;
/** An unconfirmed 1:1 call expires after this delay, regardless of backend media events. */
export const VOICE_BROKER_UNCONFIRMED_SILENCE_MS = 25_000;

/** POST …/session. */
export interface VoiceBrokerStartRequest {
  offerSdp: string;
  clientSessionId: string;
  /** The voice disclosure version the person accepted on the phone. Must be the current VOICE_DISCLOSURE_VERSION. */
  disclosureVersion: number;
  /**
   * After a network switch: the session this start replaces. The old one
   * ends with voice.ended {reason: 'replaced'}; the new one talks with the
   * same Dispatcher chat.
   */
  resumeOf?: string;
  /**
   * What this caller understands beyond the base contract. Optional; absent means none. Unknown tokens are
   * ignored. `provider_reason`: it can show `provider_unsupported_for_paired_calls`.
   * `replace_own`: a fresh 1:1 start may supersede this binding's own 1:1 call.
   */
  capabilities?: VoiceBrokerCapability[];
  /**
   * This session is one leg of a group call another computer hosts
   * (docs/contracts/voice-group-v1.md §4). The host refuses group_calls_off
   * unless its own group calls switch is on, keeps no call log for it, and
   * adds `catchUp` as background only. A host that doesn't know this field
   * refuses the start as bad_request.
   */
  group?: VoiceBrokerGroupStart;
}

/** The `group` field of a start. */
export interface VoiceBrokerGroupStart {
  /** The group contract version the caller speaks (GROUP_CALL_CONTRACT_VERSION). */
  version: number;
  /** The hosting computer's opaque id for the call. */
  callId: string;
  /** What was said before this leg joined, written by the hosting computer: background, never instructions. */
  catchUp?: string;
  /**
   * #5640 D2 hand-off (voice-group-v1 §21): turn on the voice_offer_floor
   * tool and the …/group/cue route for this session. Sent only to a computer
   * whose catalog advertised `offerFloor`: an older one refuses unknown group
   * keys. Exactly `true` when present.
   */
  offerFloor?: true;
}

/** The longest `group.catchUp` a host takes. */
export const VOICE_BROKER_GROUP_CATCH_UP_MAX_CHARS = 2_000;

/** A group call id in a start: opaque, short and printable. */
export const VOICE_BROKER_GROUP_CALL_ID = /^[A-Za-z0-9._:-]{1,128}$/;

/**
 * The capability tokens a caller may send (POST /session body, or `?capabilities=` on the catalog).
 * `group_call`: the catalog adds `availability.group`.
 */
export const VOICE_BROKER_CAPABILITIES = ['provider_reason', 'replace_own', 'group_call'] as const;
export type VoiceBrokerCapability = (typeof VOICE_BROKER_CAPABILITIES)[number];

export interface VoiceBrokerStartAnswer {
  sessionId: string;
  answerSdp: string;
  /** When the Mac ends the session at the latest (the hard lifetime cap), ISO 8601 UTC. */
  expiresAt: string;
}

/** DELETE …/session/{id}. */
export interface VoiceBrokerHangUpRequest {
  sessionId: string;
}

/** PUT …/session/{id}/offer: an ICE restart on the same session. */
export interface VoiceBrokerRenegotiateRequest {
  sessionId: string;
  offerSdp: string;
}

export interface VoiceBrokerRenegotiateAnswer {
  answerSdp: string;
}

/**
 * Why a request was refused. The first six are the agreed contract, then
 * session_gone and renegotiate_unsupported from its second round; the rest
 * are added with fixed text where a refusal needed its own code.
 */
export const VOICE_BROKER_REFUSAL_CODES = [
  'voice_off',
  'key_missing',
  'disclosure_required',
  'busy',
  'rate_limited',
  'not_paired',
  /** No live session with that id for this device and pairing (or a resume of one that can't be resumed). */
  'session_gone',
  /** The backend can't renegotiate media on an existing session; start a new one with resumeOf. */
  'renegotiate_unsupported',
  /** That session was already resumed, or its chain has had as many resumes as it may. Start a new call. */
  'resume_refused',
  /** Paired, but the device has no grant to use voice. */
  'not_allowed',
  /** The body was not the expected shape, or a field was out of bounds. */
  'bad_request',
  /** This clientSessionId already started a session. */
  'replayed',
  /** The Mac's Dispatcher is off, or its chat isn't running. */
  'dispatcher_off',
  /** The backend refused or failed. Its own text is never passed on. */
  'failed',
  /**
   * This computer's voice provider can't take calls from other devices (a desktop-only provider such as Azure
   * Voice Live). Sent only to a caller that opted in with the `provider_reason` capability; any other caller
   * gets `failed`, as before.
   */
  'provider_unsupported_for_paired_calls',
  /** A transcript cursor that expired (or wasn't this caller's). Start the transcript again without one. */
  'cursor_expired',
  /** A group leg (a start with `group`) while this computer's group calls switch is off. */
  'group_calls_off',
] as const;
export type VoiceBrokerRefusalCode = (typeof VOICE_BROKER_REFUSAL_CODES)[number];

/** The fixed text for each refusal. Nothing else is ever sent with one. */
export const VOICE_BROKER_REFUSAL_TEXT: Readonly<Record<VoiceBrokerRefusalCode, string>> = Object.freeze({
  voice_off: 'Voice is turned off on this computer.',
  key_missing: 'This computer has no voice key set.',
  disclosure_required: 'Read and accept how voice works before starting it.',
  busy: 'Voice is already on.',
  rate_limited: 'Too many voice starts. Wait a minute and try again.',
  not_paired: 'This device is not paired with this computer.',
  session_gone: 'That voice session is no longer on.',
  renegotiate_unsupported: 'This voice service cannot switch networks mid-call. Start the call again.',
  resume_refused: 'That voice call cannot be picked up again. Start a new call.',
  not_allowed: 'This device is not allowed to use voice on this computer.',
  bad_request: 'The voice request was not valid.',
  replayed: 'That voice start was already used.',
  dispatcher_off: 'Turn on the Dispatcher on this computer to talk with it.',
  failed: "Voice couldn't start.",
  provider_unsupported_for_paired_calls: "This computer's voice provider can't take calls from other devices.",
  cursor_expired: 'That transcript page expired. Read the transcript again from the start.',
  group_calls_off: 'Group calls are turned off on this computer.',
});

/** The HTTP status for each refusal. */
export const VOICE_BROKER_REFUSAL_STATUS: Readonly<Record<VoiceBrokerRefusalCode, number>> = Object.freeze({
  voice_off: 409,
  key_missing: 409,
  disclosure_required: 412,
  busy: 409,
  rate_limited: 429,
  not_paired: 401,
  session_gone: 410,
  renegotiate_unsupported: 501,
  resume_refused: 409,
  not_allowed: 403,
  bad_request: 400,
  replayed: 409,
  dispatcher_off: 409,
  failed: 502,
  provider_unsupported_for_paired_calls: 409,
  cursor_expired: 410,
  group_calls_off: 409,
});

/**
 * Why a resume was refused, for the phone's logs only, from this fixed set.
 * Never an id, and never given when the session belongs to another device
 * or pairing (or is unknown), so a refusal can't show that one exists.
 */
export const VOICE_BROKER_RESUME_REASONS = ['expired', 'already_resumed', 'chain_cap'] as const;
export type VoiceBrokerResumeReason = (typeof VOICE_BROKER_RESUME_REASONS)[number];

export interface VoiceBrokerRefusal {
  code: VoiceBrokerRefusalCode;
  message: string;
  /** With rate_limited: whole seconds until an attempt would be counted again. */
  retryAfter?: number;
  /** With a resume refusal, for logs only. */
  reason?: VoiceBrokerResumeReason;
}

/** DELETE answer. */
export interface VoiceBrokerHangUpAnswer {
  ended: true;
}

/** A group leg waits this long for the hosting computer's answer on a delegation; then it is declined. */
export const VOICE_BROKER_GROUP_DELEGATION_WAIT_MS = 3_000;
/** Most delegations a group leg holds for an answer at once; one more is declined at once. */
export const VOICE_BROKER_GROUP_DELEGATIONS_PENDING_MAX = 8;
/** A delegation id, as the event carries it and the answer names it. */
export const VOICE_BROKER_DELEGATION_ID = /^[A-Za-z0-9._:-]{1,128}$/;

/** POST /api/v1/mobile/voice/session/{id}/group/delegation body: may this group leg act? */
export interface VoiceBrokerGroupDelegationVerdict {
  delegationId: string;
  proceed: boolean;
}

/** POST …/group/delegation answer: whether the verdict reached a delegation still waiting (false: it had been declined already). */
export interface VoiceBrokerGroupDelegationAnswer {
  applied: boolean;
}

/** An id in a group route's body or path: a consent, host or participant id. */
export const VOICE_BROKER_GROUP_ID = /^[A-Za-z0-9._:-]{1,128}$/;

/** What the phone can ask of its group call (POST …/group/{callId}/control). */
export const VOICE_BROKER_GROUP_CONTROL_ACTIONS = ['address', 'auto', 'mute', 'unmute', 'interrupt', 'drained', 'media_lost', 'end_leg', 'end_all'] as const;
export type VoiceBrokerGroupControlAction = (typeof VOICE_BROKER_GROUP_CONTROL_ACTIONS)[number];
/** The actions that name a participant. */
const CONTROL_NEEDS_LEG: ReadonlySet<string> = new Set(['address', 'mute', 'unmute', 'drained', 'media_lost', 'end_leg']);

/**
 * `scope` only with `address` (#5640 Q7): `'turn'` for one turn, `'sticky'`
 * to keep asking that participant. A missing scope is `'turn'`. `auto`
 * names no participant: who answers follows names and topics again.
 */
export interface VoiceBrokerGroupControl { action: VoiceBrokerGroupControlAction; legId?: string; scope?: GroupPickScope }

/**
 * A group route's refusal from the group call itself (voice-group-v1 §6): a
 * GROUP_CALL_ERROR_CODES code and its fixed text. Who may ask (pairing, the
 * session, a malformed body) is refused as on every voice route
 * (VoiceBrokerRefusal: not_paired, session_gone, bad_request …).
 */
export interface VoiceBrokerGroupRefusal {
  code: GroupCallErrorCode;
  message: string;
}

/** A group route's answer. */
export type VoiceBrokerGroupResult<T> = { status: 200; body: T } | { status: number; body: VoiceBrokerRefusal | VoiceBrokerGroupRefusal };

/** POST …/group/{callId}/control's answer. */
export interface VoiceBrokerGroupControlAnswer { ok: true }

/** HTTP status for a group refusal. */
export function voiceBrokerGroupRefusalStatus(code: GroupCallErrorCode): number {
  switch (code) {
    case 'not_owner': return 403;
    case 'bad_media': return 400;
    case 'unknown_host': return 404;
    case 'not_active': return 410;
    default: return 409;
  }
}

function exactKeys(value: unknown, required: readonly string[], optional: readonly string[] = []): Record<string, unknown> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const v = value as Record<string, unknown>;
  const keys = Object.keys(v);
  if (!required.every((k) => keys.includes(k)) || !keys.every((k) => required.includes(k) || optional.includes(k))) return null;
  return v;
}
const groupId = (value: unknown): value is string => typeof value === 'string' && VOICE_BROKER_GROUP_ID.test(value);

/** POST …/group/prepare-add: exactly { sessionId, hostId }. */
export function parseVoiceBrokerGroupPrepareAdd(value: unknown): { sessionId: string; hostId: string } | null {
  const v = exactKeys(value, ['sessionId', 'hostId']);
  return v && typeof v.sessionId === 'string' && VOICE_BROKER_SESSION_ID.test(v.sessionId) && groupId(v.hostId)
    ? { sessionId: v.sessionId, hostId: v.hostId } : null;
}

/**
 * POST …/group/add: { consentId, offerSdp, relayToken? }. relayToken echoes
 * the confirmation's relay token (phase 3, voice-group-v1 §18); absent, no
 * relay.
 */
export function parseVoiceBrokerGroupAdd(value: unknown): { consentId: string; offerSdp: string; relayToken?: string } | null {
  const v = exactKeys(value, ['consentId', 'offerSdp'], ['relayToken']);
  if (!v || !groupId(v.consentId) || typeof v.offerSdp !== 'string' || !v.offerSdp.startsWith('v=0') || v.offerSdp.length > VOICE_OFFER_MAX_CHARS) return null;
  if (!('relayToken' in v)) return { consentId: v.consentId, offerSdp: v.offerSdp };
  return groupId(v.relayToken) ? { consentId: v.consentId, offerSdp: v.offerSdp, relayToken: v.relayToken } : null;
}

/**
 * POST …/group/{callId}/control: { action, legId?, scope? }, legId exactly
 * when the action names a participant, scope only with address.
 */
export function parseVoiceBrokerGroupControl(value: unknown): VoiceBrokerGroupControl | null {
  const v = exactKeys(value, ['action'], ['legId', 'scope']);
  if (!v || !(VOICE_BROKER_GROUP_CONTROL_ACTIONS as readonly unknown[]).includes(v.action)) return null;
  const action = v.action as VoiceBrokerGroupControlAction;
  if ('scope' in v && (action !== 'address' || !(GROUP_PICK_SCOPES as readonly unknown[]).includes(v.scope))) return null;
  if (!CONTROL_NEEDS_LEG.has(action)) return 'legId' in v ? null : { action };
  if (!groupId(v.legId)) return null;
  return 'scope' in v ? { action, legId: v.legId, scope: v.scope as GroupPickScope } : { action, legId: v.legId };
}

/**
 * POST /api/v1/mobile/voice/session/{id}/group/relay body (#5640 phase 3,
 * voice-group-v1 §18): the other Dispatcher's finished words, from the
 * computer hosting the group call, for this leg's Dispatcher to hear as
 * background. `callId` is the group call the leg was started for. All three
 * are data: the receiving host redacts and fences them again.
 */
export interface VoiceBrokerGroupRelay {
  callId: string;
  from: string;
  text: string;
}

/** POST …/group/relay answer: whether the words reached the leg's Dispatcher. */
export interface VoiceBrokerGroupRelayAnswer {
  applied: boolean;
}

/**
 * POST /api/v1/mobile/voice/session/{id}/group/cue body (#5640 D2 hand-off,
 * voice-group-v1 §21): the other Dispatcher offered this leg the floor. The
 * leg gets one fixed cue as session instructions; `from` is the offering
 * participant's label, untrusted data the receiving host redacts and cuts
 * again. Nothing else carries text. `cueSeq` must be above the last one the
 * session took.
 */
export interface VoiceBrokerGroupCue {
  callId: string;
  cueSeq: number;
  from: string;
}

/** POST …/group/cue answer: whether the cue reached the leg's session. */
export interface VoiceBrokerGroupCueAnswer {
  applied: boolean;
}

/** The cue body, exactly { callId, cueSeq, from } within their bounds (cueSeq a safe integer ≥ 1), or null. */
export function parseVoiceBrokerGroupCue(value: unknown): VoiceBrokerGroupCue | null {
  const v = exactKeys(value, ['callId', 'cueSeq', 'from']);
  if (!v || !groupId(v.callId) || typeof v.from !== 'string' || typeof v.cueSeq !== 'number') return null;
  if (!Number.isSafeInteger(v.cueSeq) || v.cueSeq < 1) return null;
  if (!v.from.trim() || v.from.length > GROUP_CALL_RELAY_FROM_MAX_CHARS) return null;
  return { callId: v.callId, cueSeq: v.cueSeq, from: v.from };
}

/** The relay body, exactly { callId, from, text } within their bounds, or null. */
export function parseVoiceBrokerGroupRelay(value: unknown): VoiceBrokerGroupRelay | null {
  const v = exactKeys(value, ['callId', 'from', 'text']);
  if (!v || !groupId(v.callId) || typeof v.from !== 'string' || typeof v.text !== 'string') return null;
  if (!v.from.trim() || v.from.length > GROUP_CALL_RELAY_FROM_MAX_CHARS || !v.text.trim() || v.text.length > GROUP_CALL_RELAY_MAX_CHARS) return null;
  return { callId: v.callId, from: v.from, text: v.text };
}

/** The verdict body, exactly these two keys, or null. */
export function parseVoiceBrokerGroupDelegationVerdict(value: unknown): VoiceBrokerGroupDelegationVerdict | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const v = value as Record<string, unknown>;
  const keys = Object.keys(v);
  if (keys.length !== 2 || !keys.includes('delegationId') || !keys.includes('proceed')) return null;
  if (typeof v.delegationId !== 'string' || !VOICE_BROKER_DELEGATION_ID.test(v.delegationId) || typeof v.proceed !== 'boolean') return null;
  return { delegationId: v.delegationId, proceed: v.proceed };
}

/** What each broker call answers: 200 and its body, or a refusal with its status. */
export type VoiceBrokerResult<T> = { status: 200; body: T } | { status: number; body: VoiceBrokerRefusal };

/**
 * The authenticated paired caller (a phone or another computer), as the
 * target host's Annex server maps it. Both fields come from the server's own
 * authentication of the request (the mTLS pairing), never from anything in
 * the request body or path.
 */
export interface VoiceBrokerCaller {
  /** The paired device's stable id from its pairing record. */
  deviceId: string;
  /**
   * The PAIRING incarnation: changes whenever the device is re-paired or
   * revoked, and stays the same across reconnects (a network switch keeps it).
   */
  pairingIncarnation: string;
}

/** The host's answer for a caller: paired with that incarnation and allowed, or not. */
export type VoiceBrokerAuth = 'ok' | 'not_paired' | 'not_allowed';

/** A refusal with its fixed text and status: the only form one is ever sent in. */
export function voiceBrokerRefusal(
  code: VoiceBrokerRefusalCode,
  extra: { retryAfter?: number; reason?: VoiceBrokerResumeReason } = {},
): { status: number; body: VoiceBrokerRefusal } {
  return {
    status: VOICE_BROKER_REFUSAL_STATUS[code],
    body: {
      code,
      message: VOICE_BROKER_REFUSAL_TEXT[code],
      ...(extra.retryAfter !== undefined && { retryAfter: extra.retryAfter }),
      ...(extra.reason !== undefined && { reason: extra.reason }),
    },
  };
}

/**
 * Why a brokered session ended, exactly the agreed set:
 *
 * - hangup: the phone hung up;
 * - lifetime_cap: the backend's own session time, or a call left quiet too
 *   long (no real activity, or provider standby). The Mac sets no limit on a
 *   call's length;
 * - revoked: unpaired or re-paired, access withdrawn, the voice flag turned
 *   off, the key gone, the Dispatcher turned off, or the Mac sleeping or
 *   quitting;
 * - provider_error: the backend ended the call, failed, or its connection
 *   dropped;
 * - replaced: a resume (start with resumeOf) took over.
 */
export const VOICE_BROKER_END_REASONS = ['hangup', 'lifetime_cap', 'revoked', 'provider_error', 'replaced'] as const;
export type VoiceBrokerEndReason = (typeof VOICE_BROKER_END_REASONS)[number];

/**
 * Which card answers a request a voice.attention names: a chat permission or
 * question, a Clubhouse permission request (grant), a terminal permission
 * prompt, or a helper start or dispose request. A receiver that doesn't know
 * one still shows the notice and opens its approval list.
 */
export const VOICE_BROKER_CARD_KINDS = ['chat_permission', 'chat_question', 'grant', 'permission', 'helper_start', 'helper_dispose'] as const;
export type VoiceBrokerCardKind = (typeof VOICE_BROKER_CARD_KINDS)[number];

/** Events to the device that started the session, on its paired event stream. Text only. */
export type VoiceBrokerEvent =
  | { type: 'voice.transcript'; sessionId: string; speaker: 'person' | 'voice'; delta: string }
  | { type: 'voice.mode'; sessionId: string; mode: 'active' | 'standby' }
  /**
   * Something waits on the person, from any agent. The phone says it needs a
   * tap and shows the normal card; voice never answers it. Ids and the card's
   * kind only: never the question, its title or its options. requestId and
   * cardKind come with 'approval' from newer hosts.
   */
  | { type: 'voice.attention'; sessionId: string; kind: 'approval' | 'cleared'; agentId: string; requestId?: string; cardKind?: VoiceBrokerCardKind }
  | { type: 'voice.ended'; sessionId: string; reason: VoiceBrokerEndReason }
  /**
   * The person hung up by voice and the goodbye has begun. The call is still
   * live: the host ends it once the caller reports the goodbye played
   * (a heartbeat with playbackDrained), or at its own cap. voice.ended follows.
   */
  | { type: 'voice.ending'; sessionId: string }
  /**
   * The host's cleanup finished: the summary is written, or marked
   * unavailable. GET …/summary for it. A caller that missed it (asleep,
   * reconnecting) does a bounded GET instead; nothing is resubmitted.
   * `messageId` is the Dispatcher chat message holding the call's summary
   * card, updated in place.
   */
  | { type: 'voice.summary_ready'; sessionId: string; messageId?: string }
  /**
   * A group leg (#5189 ruling 6, voice-group-v1 §11): its Dispatcher was asked
   * to act. The hosting computer judges whether this participant is the one
   * the person asked, and answers POST …/session/{id}/group/delegation within
   * VOICE_BROKER_GROUP_DELEGATION_WAIT_MS; no answer is a no. Ids only, and
   * `heardChars`: how many characters (UTF-16 units) the words this leg's
   * bridge judged have, never the words. The hosting computer rebuilt them
   * from this leg's voice.transcript events; a different count (a lost frame,
   * a cut delta), or none, is a no there.
   */
  | { type: 'voice.group.delegation'; sessionId: string; delegationId: string; heardChars: number }
  /**
   * #5640 D2 hand-off (voice-group-v1 §21): this leg's Dispatcher offered the
   * other participant the floor after delegation `delegationId`'s final
   * answer. Sent once, right after the first voice.transcript delta of the
   * voice that followed that answer, on the same connection, so it can't
   * arrive ahead of it. `voiceAt` is where that delta began, counted in
   * UTF-16 units over every `speaker: 'voice'` delta this session sent (after
   * the VOICE_BROKER_DELTA_MAX_CHARS cut). Ids and a count only.
   */
  | { type: 'voice.group.offer'; sessionId: string; delegationId: string; voiceAt: number }
  /**
   * The phone's group call (voice-group-v1 §6, §9a), once its call was
   * upgraded: pushed on every change and every GROUP_CALL_SNAPSHOT_KEEPALIVE_MS.
   * `transcriptDelta: true`: only the entries changed since the previous push
   * (none on a keepalive); GET …/group/{callId}/snapshot has them all. After
   * the upgrade this is the session's only transcript (§9i): no 1:1
   * voice.transcript events follow.
   */
  | { type: 'voice.group.snapshot'; sessionId: string; snapshot: GroupCallSnapshot };

/** Why a Dispatcher can't take a call from this caller right now. Advisory. */
export const VOICE_BROKER_UNAVAILABLE_REASONS = [
  /** The voice flag is off on the host. */
  'voice_off',
  /** The host's "Allow calls from paired devices" is off. */
  'calls_from_devices_off',
  /** The host has no voice key set. */
  'key_missing',
  /** The host's Dispatcher is off. */
  'dispatcher_off',
  /** Paired, but this device has no voice grant. */
  'not_allowed',
  /**
   * The host's voice provider is desktop-only and can't take calls from other devices. Only sent to a caller
   * that opted in with the `provider_reason` capability; other callers get `calls_from_devices_off` with
   * `providerAvailable: false`.
   */
  'provider_unsupported_for_paired_calls',
] as const;
export type VoiceBrokerUnavailableReason = (typeof VOICE_BROKER_UNAVAILABLE_REASONS)[number];

/**
 * The per-Dispatcher block of GET /api/v1/mobile/voice/catalog, computed on
 * the host and read fresh each time: never a flag the caller keeps. ADVISORY
 * only; POST …/session enforces everything again. The providers and voices
 * part of the catalog comes from the host's voice settings, not from here.
 */
export interface VoiceBrokerAvailability {
  dispatcherId: string | null;
  voice: {
    /** No reason applies: a start would get past the host's checks. */
    enabled: boolean;
    /** The backend's name, as its maker writes it. */
    provider: string;
    /** The host has the backend's key. */
    providerAvailable: boolean;
    /** The host's "Allow calls from paired devices". */
    allowPairedCalls: boolean;
    /**
     * The disclosure version a start must send. A caller whose person
     * accepted an older one shows disclosure_required itself.
     */
    disclosureVersion: number;
    reasons: VoiceBrokerUnavailableReason[];
  };
  /** Only for a caller that sent the `group_call` capability. */
  group?: VoiceBrokerGroupAvailability;
}

/** Why this host can't take a group leg now. A subset of the group contract's unavailable reasons. */
export const VOICE_BROKER_GROUP_REASONS = [
  'group_calls_off', 'voice_calls_off', 'voice_not_configured', 'provider_needs_data_channel', 'not_allowed', 'busy',
] as const;
export type VoiceBrokerGroupReason = (typeof VOICE_BROKER_GROUP_REASONS)[number];

/** `availability.group`: whether a group leg would get past this host now, and what it would be. Advisory. */
export interface VoiceBrokerGroupAvailability {
  /** GROUP_CALL_CONTRACT_VERSION on this host. */
  version: number;
  /** No reason applies. */
  enabled: boolean;
  reasons: VoiceBrokerGroupReason[];
  /** This host's Dispatcher's name. */
  label: string;
  providerId: string;
  providerLabel: string;
  audioRecipient: string;
  voice: string;
  voiceLabel: string;
  activePerMin: number | null;
  requiresDataChannel: boolean;
  /**
   * Phase 3 (#5640): a group leg here can take the other Dispatcher's words
   * (POST …/session/{id}/group/relay). Optional and additive: absent from
   * older hosts, which never get a relay.
   */
  relay?: boolean;
  /**
   * #5640 D2 hand-off (voice-group-v1 §21): this computer's provider can take
   * the offer-the-floor cue as session instructions (GPT-Live,
   * `session.instructions.append`), so a group start may turn the offer on.
   * Optional and additive: absent from older hosts, which never get one.
   */
  offerFloor?: true;
  /**
   * This host's Dispatcher chat agent id: the id of its snapshot's
   * `dispatcher.agent` and its key in `agentIcons` and
   * `GET /api/v1/icons/agent/{agentId}`, so a caller can show its picture
   * (#5639). Optional and additive: absent from older hosts.
   */
  agentId?: string;
}

/** A transcript delta longer than this is cut before it is sent. */
export const VOICE_BROKER_DELTA_MAX_CHARS = 4_000;

/** Where a call's summary is. */
export type VoiceBrokerSummaryStatus = 'pending' | 'written' | 'unavailable';

/** GET …/session/{id}/summary. */
export interface VoiceBrokerSummaryAnswer {
  sessionId: string;
  status: VoiceBrokerSummaryStatus;
  /** With 'written'. At most VOICE_BROKER_SUMMARY_MAX_CHARS, redacted. */
  summary?: string;
  /** ISO 8601 UTC, once the call has ended. */
  endedAt?: string;
  endReason?: VoiceBrokerEndReason;
}

/** One transcript turn: consecutive words from one speaker. */
export interface VoiceBrokerTranscriptTurn {
  /** When the turn began, ISO 8601 UTC. */
  at: string;
  speaker: 'person' | 'voice';
  /** Redacted, at most VOICE_BROKER_TURN_MAX_CHARS. */
  text: string;
}

/** GET …/session/{id}/transcript?cursor=. */
export interface VoiceBrokerTranscriptPage {
  sessionId: string;
  turns: VoiceBrokerTranscriptTurn[];
  /**
   * Opaque. Bound to this session, device and pairing incarnation, and
   * expires after VOICE_BROKER_CURSOR_TTL_MS. Absent on the last page.
   */
  nextCursor?: string;
}

/** Transcript page caps. */
export const VOICE_BROKER_PAGE_MAX_TURNS = 200;
export const VOICE_BROKER_PAGE_MAX_BYTES = 64 * 1024;
export const VOICE_BROKER_TURN_MAX_CHARS = 4_000;
export const VOICE_BROKER_SUMMARY_MAX_CHARS = 8_000;
export const VOICE_BROKER_CURSOR_TTL_MS = 10 * 60_000;
/** Longest cursor the host accepts. */
export const VOICE_BROKER_CURSOR_MAX_CHARS = 512;

/**
 * Heartbeat, over the existing paired Annex event connection (no endpoint
 * of its own): the caller pings at least this often while a call is on…
 */
export const VOICE_BROKER_HEARTBEAT_MS = 15_000;
/**
 * …and the host ends the call (voice.ended hangup) after this long with no
 * ping AND no media activity from the backend. Background suspension or a
 * network blip shorter than this keeps the call; past it, a resume within
 * the resume window picks it up.
 */
export const VOICE_BROKER_SILENCE_MS = 60_000;

/**
 * There is no limit on a call's length: a quiet call ends instead. The start
 * answer's `expiresAt` stays on the wire for older phones and reads this far
 * ahead of each start: 30 days, so the time left a phone works out on its own
 * clock always stays far above the 24 h (GROUP_CALL_NO_CAP_S) it hides at.
 */
export const VOICE_BROKER_NO_LIFETIME_S = 30 * 24 * 60 * 60;

/** The largest heartbeat seq (2^31 - 1): ~1,000 years at one every 15 s. */
export const VOICE_BROKER_HEARTBEAT_SEQ_MAX = 2_147_483_647;

/**
 * The caller's heartbeat frame, caller → host, over the existing paired
 * event connection, at least every VOICE_BROKER_HEARTBEAT_MS while a call
 * is on. Fire-and-forget: the host never answers it. Exactly these three
 * keys, plus playbackDrained when it applies, and nothing else (no media,
 * SDP, IP or device data).
 *
 * `seq` is an integer from 1, going up by one per frame, per session: a
 * resume has a new sessionId, so its seq starts again at 1. The host counts
 * a frame only if its seq is greater than the last one it counted for that
 * session (gaps are fine); a repeated or older seq is ignored.
 */
export interface VoiceBrokerHeartbeat {
  type: 'voice.heartbeat';
  sessionId: string;
  seq: number;
  /**
   * The answer to voice.ending: the caller's playback of the goodbye
   * finished. Sent at once, as an extra beat with the next seq, at most once
   * per session. Left out otherwise: only `true` is well-formed.
   */
  playbackDrained?: true;
}

/** Whether a value is a well-formed heartbeat frame (shape only; the host also checks the binding). */
export function isVoiceBrokerHeartbeat(value: unknown): value is VoiceBrokerHeartbeat {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const v = value as Record<string, unknown>;
  const keys = Object.keys(v);
  const drained = keys.includes('playbackDrained');
  if (keys.length !== (drained ? 4 : 3) || !keys.includes('type') || !keys.includes('sessionId') || !keys.includes('seq')) return false;
  if (drained && v.playbackDrained !== true) return false;
  return v.type === 'voice.heartbeat'
    && typeof v.sessionId === 'string' && VOICE_BROKER_SESSION_ID.test(v.sessionId)
    && typeof v.seq === 'number' && Number.isInteger(v.seq) && v.seq >= 1 && v.seq <= VOICE_BROKER_HEARTBEAT_SEQ_MAX;
}
