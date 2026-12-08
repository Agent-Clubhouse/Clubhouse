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
 *   PUT    /api/v1/mobile/voice/session/{id}/offer   RemoteVoiceRestartRequest → RemoteVoiceRestartResponse (ICE restart),
 *                                                    or refused with renegotiate_unsupported
 * A refusal is a non-2xx answer with a JSON body { code, message, retryAfter?, reason? }
 * (the broker's shapes live in shared/voice-broker.ts; this file is the caller's
 * reading of them). The host's message isn't shown: the caller words its own.
 *
 * Events (host → caller, on the paired connection's event stream), each with
 * the session it belongs to: voice.transcript, voice.mode, voice.ended and
 * voice.attention. Each event's fields are flat: { type, sessionId, ... }.
 */
import { VOICE_BACKEND, VOICE_OFFER_MAX_CHARS, type VoiceMode } from './voice';

export const REMOTE_VOICE_SESSION_PATH = '/api/v1/mobile/voice/session';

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

export interface RemoteVoiceStartRequest {
  offerSdp: string;
  /** The caller's own id for this call, so a retried POST can't start two calls. */
  clientSessionId: string;
  /** The VOICE_DISCLOSURE_VERSION the person accepted on the calling device. */
  disclosureVersion: number;
  /** Picks a dropped call back up: the session it replaces. */
  resumeOf?: string;
}

export function isRemoteVoiceStartRequest(value: unknown): value is RemoteVoiceStartRequest {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const v = value as Record<string, unknown>;
  const keys = Object.keys(v);
  const allowed = ['offerSdp', 'clientSessionId', 'disclosureVersion', 'resumeOf'];
  return keys.every((k) => allowed.includes(k))
    && isOfferSdp(v.offerSdp) && isSafeRemoteVoiceId(v.clientSessionId)
    && typeof v.disclosureVersion === 'number' && Number.isSafeInteger(v.disclosureVersion) && v.disclosureVersion > 0
    && (v.resumeOf === undefined || isSafeRemoteVoiceId(v.resumeOf));
}

export interface RemoteVoiceStartResponse {
  sessionId: string;
  answerSdp: string;
  /** ISO time the host ends the call by itself (its lifetime cap). */
  expiresAt: string;
}

export function isRemoteVoiceStartResponse(value: unknown): value is RemoteVoiceStartResponse {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const v = value as Record<string, unknown>;
  return isSafeRemoteVoiceId(v.sessionId) && isAnswerSdp(v.answerSdp)
    && typeof v.expiresAt === 'string' && Number.isFinite(Date.parse(v.expiresAt));
}

export interface RemoteVoiceRestartRequest {
  offerSdp: string;
}

export interface RemoteVoiceRestartResponse {
  answerSdp: string;
}

export function isRemoteVoiceRestartResponse(value: unknown): value is RemoteVoiceRestartResponse {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  return isAnswerSdp((value as Record<string, unknown>).answerSdp);
}

/** What the host can refuse with. */
export const REMOTE_VOICE_REFUSAL_CODES = [
  'not_paired', 'voice_off', 'key_missing', 'disclosure_required', 'busy', 'rate_limited', 'session_gone', 'resume_refused',
  'renegotiate_unsupported', 'not_allowed', 'bad_request', 'replayed', 'dispatcher_off', 'failed',
] as const;
export type RemoteVoiceRefusalCode = (typeof REMOTE_VOICE_REFUSAL_CODES)[number];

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
export const REMOTE_VOICE_END_REASONS = ['hangup', 'lifetime_cap', 'revoked', 'provider_error', 'replaced'] as const;
export type RemoteVoiceEndReason = (typeof REMOTE_VOICE_END_REASONS)[number];

export type RemoteVoiceEvent =
  /** A piece of what was said: the person's words, or the voice's. Pieces of the same turn arrive in order. */
  | { type: 'voice.transcript'; sessionId: string; speaker: 'person' | 'voice'; delta: string }
  | { type: 'voice.mode'; sessionId: string; mode: VoiceMode }
  | { type: 'voice.ended'; sessionId: string; reason: RemoteVoiceEndReason }
  /** Something waits on the person on the host: only a tap answers it, under the host's rules. */
  | { type: 'voice.attention'; sessionId: string; kind: 'approval'; agentId: string };

export const REMOTE_VOICE_EVENT_TYPES = ['voice.transcript', 'voice.mode', 'voice.ended', 'voice.attention'] as const;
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
    case 'voice.ended':
      return (REMOTE_VOICE_END_REASONS as readonly unknown[]).includes(p.reason) ? { type, sessionId, reason: p.reason as RemoteVoiceEndReason } : null;
    case 'voice.attention':
      return p.kind === 'approval' && isSafeRemoteVoiceId(p.agentId) ? { type, sessionId, kind: 'approval', agentId: p.agentId } : null;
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
    case 'replayed': return `${computer} couldn't take the call. Call again, and update Clubhouse on both computers if it keeps happening.`;
    case 'session_gone': return `The call with ${name} has already ended. Call again.`;
    case 'resume_refused': return `${name} couldn't pick the call back up. Call again.`;
    case 'renegotiate_unsupported': return `The call with ${name} lost its connection.`;
    case 'off': return 'Voice is turned off in Experimental settings.';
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
    case 'lifetime_cap': return 'The call reached its time limit.';
    case 'revoked': return `${computer} stopped allowing calls from this computer.`;
    case 'provider_error': return `${VOICE_BACKEND.provider} ended the call on ${computer}.`;
    case 'replaced': return 'This call was replaced by a newer one.';
  }
}

// ---------------------------------------------------------------------------
// Per-Dispatcher voice availability, from the host's catalog
// (GET /api/v1/mobile/voice/catalog, docs/contracts/voice-broker-v1.md#catalog).
// MIRROR of VoiceBrokerAvailability in shared/voice-broker.ts: replace with an
// import once that file is on main. The host computes it fresh on each read;
// it is advisory (a start checks everything again), and the caller never
// keeps it as a flag or infers it.
// ---------------------------------------------------------------------------

export const REMOTE_VOICE_CATALOG_PATH = '/api/v1/mobile/voice/catalog';

export const VOICE_BROKER_UNAVAILABLE_REASONS = ['voice_off', 'calls_from_devices_off', 'key_missing', 'dispatcher_off', 'not_allowed'] as const;
export type VoiceBrokerUnavailableReason = (typeof VOICE_BROKER_UNAVAILABLE_REASONS)[number];

export interface VoiceBrokerAvailability {
  dispatcherId: string | null;
  voice: {
    /** True when no reason applies. */
    enabled: boolean;
    provider: string;
    /** The host has the backend's key. */
    providerAvailable: boolean;
    /** The host's "Allow calls from paired devices". */
    allowPairedCalls: boolean;
    /** The disclosure version a start must send. */
    disclosureVersion: number;
    reasons: VoiceBrokerUnavailableReason[];
  };
}

export function isVoiceBrokerAvailability(value: unknown): value is VoiceBrokerAvailability {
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
  const raw = body && typeof body === 'object' && !Array.isArray(body) && 'availability' in body
    ? (body as { availability: unknown }).availability
    : body;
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

export type RemoteVoiceAvailabilityResult =
  | { ok: true; availability: VoiceBrokerAvailability }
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
      case 'voice_off': return `Voice is off on ${computer}. Turn it on in that computer's Experimental settings.`;
      case 'calls_from_devices_off': return remoteVoiceErrorMessage('voice_off', peer);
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
