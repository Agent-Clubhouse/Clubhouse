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
 * What the person is told about the voice backend this build uses, and what
 * the usage estimate prices it at. Backend-specific words and numbers live
 * here only; the disclosure, the usage meter and its display read them.
 */
export interface VoiceBackendInfo {
  /** Who receives the audio and bills for it, as the person knows them. */
  provider: string;
  /** The environment variable the key comes from. */
  keyEnvName: string;
  /** Estimated price per minute while a call is active, in US dollars. */
  activePerMin: number;
  /** Estimated price per minute while a call waits in standby, in US dollars. */
  standbyPerMin: number;
  /** Seconds of quiet before the backend moves a call to standby. */
  standbyAfterS: number;
}

/**
 * GPT-Live. Prices from OpenAI's API pricing page (GPT-Live); used only to
 * estimate cost for display, nothing stops on them. 60 s is the most quiet
 * GPT-Live allows before standby.
 */
export const VOICE_BACKEND: VoiceBackendInfo = Object.freeze({
  provider: 'OpenAI',
  keyEnvName: VOICE_KEY_ENV_NAME,
  activePerMin: 0.05,
  standbyPerMin: 0.02,
  standbyAfterS: 60,
});

/** Seconds of silence before the backend puts a session in standby. */
export const VOICE_STANDBY_AFTER_S = VOICE_BACKEND.standbyAfterS;

/** A call that stays in standby (no speech) this many minutes ends. Clubhouse's rule, for any backend. */
export const VOICE_STANDBY_END_MINUTES = 5;

/** Today's voice use on this computer, for display only. */
export interface VoiceUsageToday {
  /** Minutes of session time today, active and standby together. */
  minutes: number;
  /** Estimated cost in US dollars at VOICE_BACKEND's rates. */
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

/**
 * Which gate refused the microphone, as far as this computer can tell: asked
 * after a refusal, so the person is told where to fix it.
 */
export interface VoiceMicStatus {
  /** Clubhouse's own permission handler: its answer to this window's last request since voice:prepare. */
  clubhouse: 'granted' | 'refused' | 'none';
  /** The operating system's microphone access for Clubhouse. macOS and Windows report it; Linux has none to report. */
  system: 'granted' | 'denied' | 'restricted' | 'not-determined' | 'unknown';
  platform: 'darwin' | 'win32' | 'linux' | 'other';
}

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
