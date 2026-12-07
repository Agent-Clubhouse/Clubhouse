/**
 * Experimental voice chat with the Dispatcher (GPT-Live): the flag, whether
 * an OpenAI key is in the environment, and the session shapes the renderer
 * sees. Clubhouse never stores a key; the renderer only learns whether one
 * was found. To start, it sends its WebRTC offer SDP and gets back the answer
 * SDP and a session id, nothing more.
 */

/** The preview-only experimental flag. Off unless turned on. */
export const VOICE_DISPATCHER_FLAG = 'voiceDispatcher';

/** The variable read from the login shell's environment. Only its name lives in code. */
export const VOICE_KEY_ENV_NAME = 'OPENAI_API_KEY';

export interface VoiceKeyStatus {
  /** The experimental flag is on in this build. When off, nothing is read and `key` is 'missing'. */
  enabled: boolean;
  key: 'found' | 'missing';
}

export function isVoiceKeyStatus(value: unknown): value is VoiceKeyStatus {
  if (!value || typeof value !== 'object') return false;
  const v = value as Record<string, unknown>;
  return Object.keys(v).length === 2
    && typeof v.enabled === 'boolean'
    && (v.key === 'found' || v.key === 'missing');
}

/** OpenAI's GPT-Live prices, per minute of session time. */
export const VOICE_RATE_ACTIVE_PER_MIN = 0.05;
export const VOICE_RATE_STANDBY_PER_MIN = 0.02;

export interface VoiceCapLimits {
  sessionMinutes: number;
  sessionDollars: number;
  dayMinutes: number;
  dayDollars: number;
  /** A session in standby (no speech) this long ends. */
  standbyMinutes: number;
}

/** Voice limits, enforced in main. Whichever comes first ends the session. */
export const VOICE_CAP_DEFAULTS: VoiceCapLimits = Object.freeze({
  sessionMinutes: 20,
  sessionDollars: 1,
  dayMinutes: 60,
  dayDollars: 3,
  standbyMinutes: 5,
});

/** Seconds of silence before OpenAI puts a session in standby (its maximum). */
export const VOICE_STANDBY_AFTER_S = 60;

/**
 * Raise this when the disclosure's text changes in substance: everyone sees
 * it again before their next start.
 */
export const VOICE_DISCLOSURE_VERSION = 1;

/** Longest offer SDP the renderer may send. */
export const VOICE_OFFER_MAX_CHARS = 64 * 1024;

/** Why a voice session ended. The first six are Clubhouse's; the rest come from OpenAI's session.closed. */
export const VOICE_END_REASONS = [
  'stopped', 'window_closed', 'turned_off', 'session_cap', 'day_cap', 'idle',
  'close_requested', 'expired', 'content', 'remote_hangup', 'connection_lost', 'other',
] as const;
export type VoiceEndReason = (typeof VOICE_END_REASONS)[number];

export const VOICE_START_ERROR_CODES = [
  'off', 'no_key', 'bad_offer', 'create_failed', 'bad_answer', 'attach_failed', 'dispatcher_off', 'busy', 'cancelled', 'day_cap', 'disclosure', 'failed',
] as const;
export type VoiceStartErrorCode = (typeof VOICE_START_ERROR_CODES)[number];

/** What starting a session answers: the SDP answer and session id, or why not. Never a key. */
export type VoiceStartResult =
  | { ok: true; sessionId: string; answerSdp: string }
  | { ok: false; code: VoiceStartErrorCode; message: string };

/** Sent to the window that started a session when it ends, however it ends. */
export interface VoiceSessionEnded {
  sessionId: string;
  reason: VoiceEndReason;
}

const isString = (v: unknown): v is string => typeof v === 'string';

export function isVoiceStartResult(value: unknown): value is VoiceStartResult {
  if (!value || typeof value !== 'object') return false;
  const v = value as Record<string, unknown>;
  if (v.ok === true) return Object.keys(v).length === 3 && isString(v.sessionId) && isString(v.answerSdp);
  return v.ok === false && Object.keys(v).length === 3 && isString(v.message)
    && (VOICE_START_ERROR_CODES as readonly unknown[]).includes(v.code);
}

export function isVoiceSessionEnded(value: unknown): value is VoiceSessionEnded {
  if (!value || typeof value !== 'object') return false;
  const v = value as Record<string, unknown>;
  return Object.keys(v).length === 2 && isString(v.sessionId) && (VOICE_END_REASONS as readonly unknown[]).includes(v.reason);
}
