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

/**
 * GPT-Live's price per minute of session time, active and in standby. Source:
 * OpenAI's API pricing page (GPT-Live). Used only to estimate cost for
 * display; nothing stops on it.
 */
export const VOICE_RATE_ACTIVE_PER_MIN = 0.05;
export const VOICE_RATE_STANDBY_PER_MIN = 0.02;

/** Seconds of silence before OpenAI puts a session in standby (its maximum). */
export const VOICE_STANDBY_AFTER_S = 60;

/** A call that stays in standby (no speech) this many minutes ends. */
export const VOICE_STANDBY_END_MINUTES = 5;

/** Today's voice use on this computer, for display only. */
export interface VoiceUsageToday {
  /** Minutes of session time today, active and standby together. */
  minutes: number;
  /** Estimated cost in US dollars at the rates above. */
  dollars: number;
}

export function isVoiceUsageToday(value: unknown): value is VoiceUsageToday {
  if (!value || typeof value !== 'object') return false;
  const v = value as Record<string, unknown>;
  return Object.keys(v).length === 2
    && typeof v.minutes === 'number' && Number.isFinite(v.minutes) && v.minutes >= 0
    && typeof v.dollars === 'number' && Number.isFinite(v.dollars) && v.dollars >= 0;
}

/**
 * Raise this when the disclosure's text changes in substance: everyone sees
 * it again before their next start.
 */
export const VOICE_DISCLOSURE_VERSION = 2;

/** What voice:prepare answers: the window may now ask for the microphone once, or why not. */
export type VoicePrepareResult =
  | { ok: true }
  | { ok: false; code: 'off' | 'disclosure'; message: string };

/** Longest offer SDP the renderer may send. */
export const VOICE_OFFER_MAX_CHARS = 64 * 1024;

/** Why a voice session ended. The first four are Clubhouse's; the rest come from OpenAI's session.closed. */
export const VOICE_END_REASONS = [
  'stopped', 'window_closed', 'turned_off', 'idle',
  'close_requested', 'expired', 'content', 'remote_hangup', 'connection_lost', 'other',
] as const;
export type VoiceEndReason = (typeof VOICE_END_REASONS)[number];

export const VOICE_START_ERROR_CODES = [
  'off', 'no_key', 'bad_offer', 'create_failed', 'bad_answer', 'attach_failed', 'dispatcher_off', 'busy', 'cancelled', 'disclosure', 'failed',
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
