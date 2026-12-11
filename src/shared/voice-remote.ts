/**
 * Voice calls to another paired computer's Dispatcher (experimental, behind
 * the voiceDispatcher flag). The contract between the calling desktop and the
 * host that brokers the call, the same one the Go phone uses.
 *
 * - The host holds its own OpenAI key, which never leaves it, and runs the
 *   voice as its own Dispatcher (name, voice, personality, memory, tools).
 * - The caller makes the WebRTC offer locally (microphone and speaker stay on
 *   the caller), sends only the offer SDP over the paired Annex connection,
 *   and gets the answer SDP back. Media flows caller ↔ OpenAI, never
 *   computer to computer.
 * - No key, token or SDP is logged, on either side.
 *
 * Routes (on the host):
 *   POST   /api/v1/mobile/voice/session              RemoteVoiceStartRequest → RemoteVoiceStartResponse
 *   DELETE /api/v1/mobile/voice/session/{id}         hang up
 *   GET    /api/v1/mobile/voice/catalog              { providers, availability }: whether a call would get past the host now
 *   PUT    /api/v1/mobile/voice/session/{id}/offer   { sessionId, offerSdp } → RemoteVoiceRestartResponse (ICE restart),
 *                                                    or refused with renegotiate_unsupported
 * A refusal is a non-2xx answer with a JSON body { code, message, retryAfter?, reason? }
 * (the wire types are the broker's, from shared/voice-broker.ts; this file is the
 * caller's reading of them and its own words). The host's message isn't shown: the caller words its own.
 *
 * Events (host → caller, on the paired connection's event stream), each with
 * the session it belongs to: voice.transcript, voice.mode, voice.ending,
 * voice.ended and voice.attention. Each event's fields are flat: { type, sessionId, ... }.
 */
import { VOICE_BACKEND, VOICE_OFFER_MAX_CHARS, type VoiceMode } from './voice';
import {
  VOICE_BROKER_CLIENT_SESSION_ID, VOICE_BROKER_END_REASONS, VOICE_BROKER_REFUSAL_CODES, VOICE_BROKER_UNAVAILABLE_REASONS,
  type VoiceBrokerAvailability, type VoiceBrokerEndReason, type VoiceBrokerRefusalCode, type VoiceBrokerRenegotiateAnswer,
  type VoiceBrokerStartAnswer, type VoiceBrokerStartRequest, type VoiceBrokerUnavailableReason,
  VOICE_BROKER_GROUP_REASONS, type VoiceBrokerGroupAvailability, type VoiceBrokerGroupReason,
} from './voice-broker';

export type { VoiceBrokerAvailability, VoiceBrokerUnavailableReason };

export const REMOTE_VOICE_SESSION_PATH = '/api/v1/mobile/voice/session';

/** POST: the hosting computer's verdict on a group leg's delegation (VoiceBrokerGroupDelegationVerdict). */
export function remoteVoiceGroupDelegationPath(sessionId: string): string {
  return `${remoteVoiceSessionPath(sessionId)}/group/delegation`;
}

/** POST: the other Dispatcher's finished words for a group leg (VoiceBrokerGroupRelay, #5640 phase 3). */
export function remoteVoiceGroupRelayPath(sessionId: string): string {
  return `${remoteVoiceSessionPath(sessionId)}/group/relay`;
}

/** POST: the offer-the-floor cue for a group leg (VoiceBrokerGroupCue, #5640 D2 hand-off). */
export function remoteVoiceGroupCuePath(sessionId: string): string {
  return `${remoteVoiceSessionPath(sessionId)}/group/cue`;
}

export function remoteVoiceSessionPath(sessionId: string): string {
  return `${REMOTE_VOICE_SESSION_PATH}/${encodeURIComponent(sessionId)}`;
}

export function remoteVoiceOfferPath(sessionId: string): string {
  return `${remoteVoiceSessionPath(sessionId)}/offer`;
}

/** Session and client-session ids: opaque, short, printable, no path or line breaks. */
export function isSafeRemoteVoiceId(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9._:-]{1,128}$/.test(value);
}

function isOfferSdp(value: unknown): value is string {
  return typeof value === 'string' && value.startsWith('v=0') && value.length <= VOICE_OFFER_MAX_CHARS;
}

function isAnswerSdp(value: unknown): value is string {
  return typeof value === 'string' && value.startsWith('v=0') && value.length <= VOICE_OFFER_MAX_CHARS;
}

export type RemoteVoiceStartRequest = VoiceBrokerStartRequest;

export function isRemoteVoiceStartRequest(value: unknown): value is RemoteVoiceStartRequest {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const v = value as Record<string, unknown>;
  const keys = Object.keys(v);
  const allowed = ['offerSdp', 'clientSessionId', 'disclosureVersion', 'resumeOf', 'capabilities', 'group'];
  return keys.every((k) => allowed.includes(k))
    && isOfferSdp(v.offerSdp) && typeof v.clientSessionId === 'string' && VOICE_BROKER_CLIENT_SESSION_ID.test(v.clientSessionId)
    && typeof v.disclosureVersion === 'number' && Number.isSafeInteger(v.disclosureVersion) && v.disclosureVersion > 0
    && (v.resumeOf === undefined || isSafeRemoteVoiceId(v.resumeOf));
}

export type RemoteVoiceStartResponse = VoiceBrokerStartAnswer;

export function isRemoteVoiceStartResponse(value: unknown): value is RemoteVoiceStartResponse {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const v = value as Record<string, unknown>;
  return isSafeRemoteVoiceId(v.sessionId) && isAnswerSdp(v.answerSdp)
    && typeof v.expiresAt === 'string' && Number.isFinite(Date.parse(v.expiresAt));
}

export type RemoteVoiceRestartResponse = VoiceBrokerRenegotiateAnswer;

export function isRemoteVoiceRestartResponse(value: unknown): value is RemoteVoiceRestartResponse {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  return isAnswerSdp((value as Record<string, unknown>).answerSdp);
}

/** What the host can refuse with: the broker's codes. */
export const REMOTE_VOICE_REFUSAL_CODES = VOICE_BROKER_REFUSAL_CODES;
export type RemoteVoiceRefusalCode = VoiceBrokerRefusalCode;

/** What the calling computer can say by itself, before or instead of the host answering. */
export const REMOTE_VOICE_LOCAL_CODES = ['off', 'disclosure', 'unreachable', 'bad_answer', 'cancelled'] as const;
export type RemoteVoiceLocalCode = (typeof REMOTE_VOICE_LOCAL_CODES)[number];

export type RemoteVoiceErrorCode = RemoteVoiceRefusalCode | RemoteVoiceLocalCode;

export function isRemoteVoiceRefusalCode(value: unknown): value is RemoteVoiceRefusalCode {
  return (REMOTE_VOICE_REFUSAL_CODES as readonly unknown[]).includes(value);
}

export function isRemoteVoiceErrorCode(value: unknown): value is RemoteVoiceErrorCode {
  return isRemoteVoiceRefusalCode(value) || (REMOTE_VOICE_LOCAL_CODES as readonly unknown[]).includes(value);
}

/** Why the host ended a call. */
export const REMOTE_VOICE_END_REASONS = VOICE_BROKER_END_REASONS;
export type RemoteVoiceEndReason = VoiceBrokerEndReason;

export type RemoteVoiceEvent =
  /** A piece of what was said: the person's words, or the voice's. Pieces of the same turn arrive in order. */
  | { type: 'voice.transcript'; sessionId: string; speaker: 'person' | 'voice'; delta: string }
  | { type: 'voice.mode'; sessionId: string; mode: VoiceMode }
  /** The person hung up by voice and the goodbye has begun; the caller reports playbackDrained once it plays. */
  | { type: 'voice.ending'; sessionId: string }
  | { type: 'voice.ended'; sessionId: string; reason: RemoteVoiceEndReason }
  /** Something waits on the person on the host, or cleared when resolved/cancelled/stopped (#5270). */
  | { type: 'voice.attention'; sessionId: string; kind: 'approval' | 'cleared'; agentId: string }
  /** A group leg's Dispatcher was asked to act: this computer (hosting the group call) answers whether it may. */
  /** `heardChars`: the length of the words that leg's bridge judged; absent from an older computer (then a no). */
  | { type: 'voice.group.delegation'; sessionId: string; delegationId: string; heardChars?: number }
  /**
   * #5640 D2 hand-off (voice-group-v1 §21): that leg's Dispatcher offered the
   * floor after `delegationId`'s final answer; `voiceAt` is where the voice
   * delta it follows began, in the session's voice characters.
   */
  | { type: 'voice.group.offer'; sessionId: string; delegationId: string; voiceAt: number };

export const REMOTE_VOICE_EVENT_TYPES = ['voice.transcript', 'voice.mode', 'voice.ending', 'voice.ended', 'voice.attention', 'voice.group.delegation', 'voice.group.offer'] as const;
export type RemoteVoiceEventType = (typeof REMOTE_VOICE_EVENT_TYPES)[number];

export function isRemoteVoiceEventType(value: unknown): value is RemoteVoiceEventType {
  return (REMOTE_VOICE_EVENT_TYPES as readonly unknown[]).includes(value);
}

/** Longest transcript line the caller shows; longer ones are cut. */
export const REMOTE_VOICE_TRANSCRIPT_MAX_CHARS = 4_000;

/**
 * One event frame from the host, validated and rebuilt with only its known
 * fields. Null when it isn't one.
 */
export function parseRemoteVoiceEvent(type: unknown, payload: unknown): RemoteVoiceEvent | null {
  if (!isRemoteVoiceEventType(type) || !payload || typeof payload !== 'object' || Array.isArray(payload)) return null;
  const p = payload as Record<string, unknown>;
  if (!isSafeRemoteVoiceId(p.sessionId)) return null;
  const sessionId = p.sessionId;
  switch (type) {
    case 'voice.transcript': {
      if ((p.speaker !== 'person' && p.speaker !== 'voice') || typeof p.delta !== 'string') return null;
      return { type, sessionId, speaker: p.speaker, delta: p.delta.slice(0, REMOTE_VOICE_TRANSCRIPT_MAX_CHARS) };
    }
    case 'voice.mode':
      return p.mode === 'active' || p.mode === 'standby' ? { type, sessionId, mode: p.mode } : null;
    case 'voice.ending':
      return { type, sessionId };
    case 'voice.ended':
      return (REMOTE_VOICE_END_REASONS as readonly unknown[]).includes(p.reason) ? { type, sessionId, reason: p.reason as RemoteVoiceEndReason } : null;
    case 'voice.attention':
      return (p.kind === 'approval' || p.kind === 'cleared') && isSafeRemoteVoiceId(p.agentId)
        ? { type, sessionId, kind: p.kind, agentId: p.agentId }
        : null;
    case 'voice.group.delegation':
      if (!isSafeRemoteVoiceId(p.delegationId)) return null;
      // Kept only as a whole count in range; anything else is left out, and a delegation without one is a no here.
      return {
        type, sessionId, delegationId: p.delegationId,
        ...(typeof p.heardChars === 'number' && Number.isInteger(p.heardChars) && p.heardChars >= 0 && p.heardChars <= 10_000_000 && { heardChars: p.heardChars }),
      };
    case 'voice.group.offer':
      // Ids and a whole count only; anything else is no offer.
      if (!isSafeRemoteVoiceId(p.delegationId) || typeof p.voiceAt !== 'number' || !Number.isSafeInteger(p.voiceAt) || p.voiceAt < 0) return null;
      return { type, sessionId, delegationId: p.delegationId, voiceAt: p.voiceAt };
  }
  return null;
}

/** What starting (or resuming) a remote call answers to the window. Never a key. */
export type RemoteVoiceStartResult =
  | { ok: true; sessionId: string; answerSdp: string; expiresAt: string }
  | { ok: false; code: RemoteVoiceErrorCode };

export type RemoteVoiceRestartResult =
  | { ok: true; answerSdp: string }
  | { ok: false; code: RemoteVoiceErrorCode };

export function isRemoteVoiceStartResult(value: unknown): value is RemoteVoiceStartResult {
  if (!value || typeof value !== 'object') return false;
  const v = value as Record<string, unknown>;
  if (v.ok === true) return Object.keys(v).length === 4 && isRemoteVoiceStartResponse(v);
  return v.ok === false && Object.keys(v).length === 2 && isRemoteVoiceErrorCode(v.code);
}

/** An event for the window that owns the call, with the computer it came from. */
export interface RemoteVoiceEventNotice {
  machine: string;
  event: RemoteVoiceEvent;
}

/**
 * A dropped call is picked back up at most this many times, and only while
 * it is still within its lifetime and wasn't ended by the host.
 */
export const REMOTE_VOICE_RESUME_MAX = 2;

/** Who the call is with, for messages: the host Dispatcher's name and the computer's. */
export interface RemoteVoicePeer {
  name: string;
  computer: string;
}

/**
 * What the person is told for each refusal, with a fix where there is one.
 * renegotiate_unsupported is never shown: the caller resumes instead.
 */
export function remoteVoiceErrorMessage(code: RemoteVoiceErrorCode, peer: RemoteVoicePeer): string {
  const { name, computer } = peer;
  switch (code) {
    case 'not_paired': return `This computer isn't paired with ${computer}. Pair them in Settings > Annex, then call again.`;
    case 'voice_off': return `${name}'s computer doesn't allow calls from paired devices. Turn it on in that computer's settings.`;
    case 'key_missing': return `${computer} has no ${VOICE_BACKEND.provider} key for voice. Set ${VOICE_BACKEND.keySource.name} on ${computer}, then call again.`;
    case 'disclosure_required': return `Read and accept how voice works on this computer, then call again. If you already did, update Clubhouse here or on ${computer}.`;
    case 'busy': return `${name} is already on a call. Try again when it ends.`;
    case 'rate_limited': return `${computer} has had too many calls just now. Wait a minute, then call again.`;
    case 'not_allowed': return `${computer} doesn't allow this computer to call. Check this computer's access in ${computer}'s Annex settings.`;
    case 'dispatcher_off': return `${name} is off on ${computer}. Turn the Dispatcher on there, then call again.`;
    case 'bad_request':
    case 'replayed':
    case 'cursor_expired': return `${computer} couldn't take the call. Call again, and update Clubhouse on both computers if it keeps happening.`;
    case 'session_gone': return `The call with ${name} has already ended. Call again.`;
    case 'resume_refused': return `${name} couldn't pick the call back up. Call again.`;
    case 'renegotiate_unsupported': return `The call with ${name} lost its connection.`;
    case 'provider_unsupported_for_paired_calls': return `${computer}'s voice provider can't take calls from paired devices.`;
    case 'group_calls_off': return `Group calls are turned off on ${computer}. Turn them on in that computer's Experimental settings.`;
    case 'off': return 'Voice is turned off in Dispatcher settings.';
    case 'disclosure': return 'Read and accept how voice works before calling.';
    case 'unreachable': return `${computer} isn't connected right now. Check that it's on and paired, then call again.`;
    case 'bad_answer': return `${computer} answered in a way this computer doesn't understand. Update Clubhouse on both computers.`;
    case 'cancelled': return 'The call was stopped while it started.';
    case 'failed': return `The call to ${name} couldn't start.`;
  }
}

/** What the person is told when the host ends a call. */
export function remoteVoiceEndedMessage(reason: RemoteVoiceEndReason, peer: RemoteVoicePeer): string {
  const { name, computer } = peer;
  switch (reason) {
    case 'hangup': return `${name} ended the call.`;
    // No limit on a call's length (voice-broker-v1 Delta 1): a quiet call, or the provider's own session time.
    case 'lifetime_cap': return 'The call ended after a quiet stretch, or the voice provider ended the session.';
    case 'revoked': return `${computer} stopped allowing calls from this computer.`;
    case 'provider_error': return `${VOICE_BACKEND.provider} ended the call on ${computer}.`;
    case 'replaced': return 'This call was replaced by a newer one.';
  }
}

// Per-Dispatcher voice availability, from the host's catalog
// (GET /api/v1/mobile/voice/catalog → { providers, availability }; see
// docs/contracts/voice-broker-v1.md#catalog). The host computes it fresh on
// each read; it is advisory (a start checks everything again), and the caller
// never keeps it as a flag or infers it.

export const REMOTE_VOICE_CATALOG_PATH = '/api/v1/mobile/voice/catalog';

function isVoiceBrokerAvailability(value: unknown): value is VoiceBrokerAvailability {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const v = value as Record<string, unknown>;
  if (v.dispatcherId !== null && typeof v.dispatcherId !== 'string') return false;
  const voice = v.voice as Record<string, unknown> | undefined;
  return !!voice && typeof voice === 'object' && !Array.isArray(voice)
    && typeof voice.enabled === 'boolean' && typeof voice.provider === 'string' && voice.provider.length <= 100
    && typeof voice.providerAvailable === 'boolean' && typeof voice.allowPairedCalls === 'boolean'
    && typeof voice.disclosureVersion === 'number' && Number.isSafeInteger(voice.disclosureVersion)
    && Array.isArray(voice.reasons) && voice.reasons.length <= 16
    && voice.reasons.every((r) => typeof r === 'string' && r.length <= 64);
}

/** The availability block from the catalog's answer, rebuilt with only its known fields. Unknown reasons are dropped. */
export function availabilityFromCatalog(body: unknown): VoiceBrokerAvailability | null {
  const raw = body && typeof body === 'object' && !Array.isArray(body) ? (body as { availability?: unknown }).availability : undefined;
  if (!isVoiceBrokerAvailability(raw)) return null;
  const v = raw.voice;
  return {
    dispatcherId: raw.dispatcherId,
    voice: {
      enabled: v.enabled, provider: v.provider, providerAvailable: v.providerAvailable, allowPairedCalls: v.allowPairedCalls,
      disclosureVersion: v.disclosureVersion,
      reasons: v.reasons.filter((r): r is VoiceBrokerUnavailableReason => (VOICE_BROKER_UNAVAILABLE_REASONS as readonly string[]).includes(r)),
    },
  };
}

/** What a Dispatcher's agent id in a group block may be (#5639). */
const GROUP_AGENT_ID = /^[A-Za-z0-9._:-]{1,128}$/;

/**
 * The catalog's `availability.group` block (voice-group-v1 §4), rebuilt with
 * only its known fields; unknown reasons are dropped. Null when the host sent
 * none (it doesn't know group calls) or it isn't well formed.
 */
export function groupAvailabilityFromCatalog(body: unknown): VoiceBrokerGroupAvailability | null {
  const availability = body && typeof body === 'object' && !Array.isArray(body) ? (body as { availability?: unknown }).availability : undefined;
  const raw = availability && typeof availability === 'object' && !Array.isArray(availability) ? (availability as { group?: unknown }).group : undefined;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const g = raw as Record<string, unknown>;
  const text = (v: unknown, max: number): v is string => typeof v === 'string' && v.length > 0 && v.length <= max;
  if (typeof g.version !== 'number' || !Number.isSafeInteger(g.version) || g.version < 1) return null;
  if (typeof g.enabled !== 'boolean' || typeof g.requiresDataChannel !== 'boolean') return null;
  if (!Array.isArray(g.reasons) || g.reasons.length > 16 || !g.reasons.every((r) => typeof r === 'string' && r.length <= 64)) return null;
  if (!text(g.label, 128) || !text(g.providerId, 100) || !text(g.providerLabel, 100) || !text(g.audioRecipient, 200)
    || !text(g.voice, 100) || !text(g.voiceLabel, 100)) return null;
  if (g.activePerMin !== null && (typeof g.activePerMin !== 'number' || !Number.isFinite(g.activePerMin) || g.activePerMin < 0)) return null;
  return {
    version: g.version,
    enabled: g.enabled,
    reasons: g.reasons.filter((r): r is VoiceBrokerGroupReason => (VOICE_BROKER_GROUP_REASONS as readonly string[]).includes(r)),
    label: g.label, providerId: g.providerId, providerLabel: g.providerLabel, audioRecipient: g.audioRecipient,
    voice: g.voice, voiceLabel: g.voiceLabel, activePerMin: g.activePerMin as number | null, requiresDataChannel: g.requiresDataChannel,
    // #5639: optional; one that isn't a plain id is dropped, never a refusal.
    ...(typeof g.agentId === 'string' && GROUP_AGENT_ID.test(g.agentId) && { agentId: g.agentId }),
    // #5734 (§18): optional; kept only as exactly `true`, so a paired computer's relay support isn't lost here.
    ...(g.relay === true && { relay: true }),
    // §21: optional; kept only as exactly `true`.
    ...(g.offerFloor === true && { offerFloor: true as const }),
  };
}

export type RemoteVoiceAvailabilityResult =
  | { ok: true; availability: VoiceBrokerAvailability; group?: VoiceBrokerGroupAvailability }
  | { ok: false; code: RemoteVoiceErrorCode };

/**
 * Why a call can't be made now, in plain words, read only from what the host
 * said (its reasons, and a disclosure version this build doesn't show). Empty
 * when it said nothing is in the way.
 */
export function remoteVoiceWhyNot(availability: VoiceBrokerAvailability, peer: RemoteVoicePeer, localDisclosureVersion: number): string[] {
  const { name, computer } = peer;
  const lines = availability.voice.reasons.map((reason) => {
    switch (reason) {
      case 'voice_off': return `Voice is off on ${computer}. Turn it on in that computer's Dispatcher settings.`;
      case 'calls_from_devices_off':
        if (availability.voice.allowPairedCalls && !availability.voice.providerAvailable) {
          return `${computer}'s voice provider can't take calls from paired devices.`;
        }
        return remoteVoiceErrorMessage('voice_off', peer);
      case 'provider_unsupported_for_paired_calls': return `${computer}'s voice provider can't take calls from paired devices.`;
      case 'key_missing': return remoteVoiceErrorMessage('key_missing', peer);
      case 'dispatcher_off': return remoteVoiceErrorMessage('dispatcher_off', peer);
      case 'not_allowed': return remoteVoiceErrorMessage('not_allowed', peer);
    }
  });
  if (availability.voice.disclosureVersion !== localDisclosureVersion) {
    lines.push(`${computer} and this computer show different voice terms. Update Clubhouse on both computers, then call ${name}.`);
  }
  return lines;
}
