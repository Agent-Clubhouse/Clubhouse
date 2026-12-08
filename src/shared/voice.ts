/**
 * Experimental voice chat with the Dispatcher: the flag, whether the voice
 * backend's key is in the environment, and the session shapes the renderer
 * sees. Clubhouse never stores a key; the renderer only learns whether one
 * was found. To start, it sends its media offer and gets back the media
 * answer and a session id, nothing more.
 *
 * Voice is pluggable: whatever speaks with the person (a VoiceBackend in
 * main) is separate from the Dispatcher that thinks. Everything a person is
 * told about the backend comes from its descriptor (VoiceBackendInfo).
 */

/** The preview-only experimental flag. Off unless turned on. */
export const VOICE_DISPATCHER_FLAG = 'voiceDispatcher';

/**
 * Host setting: "Allow calls from paired devices". Off unless turned on, and
 * only counts while VOICE_DISPATCHER_FLAG is on. When off, a paired phone or
 * computer calling this one's Dispatcher is refused as voice_off and a call
 * in progress ends (voice.ended revoked).
 */
export const VOICE_REMOTE_CALLS_FLAG = 'voiceRemoteCalls';

/** GPT-Live's key variable, read from the login shell's environment. Only its name lives in code. */
export const VOICE_KEY_ENV_NAME = 'OPENAI_API_KEY';

/** Where a backend's key comes from. Only a name: never the value. */
export interface VoiceKeySource {
  source: 'env';
  /** The environment variable's name. */
  name: string;
}

export interface VoiceKeyStatus {
  /** The experimental flag is on in this build. When off, nothing is read and `key` is 'missing'. */
  enabled: boolean;
  key: 'found' | 'missing';
  /** Where the key is looked for, so the person knows what to set. */
  keySource: VoiceKeySource;
}

export function isVoiceKeySource(value: unknown): value is VoiceKeySource {
  if (!value || typeof value !== 'object') return false;
  const v = value as Record<string, unknown>;
  return Object.keys(v).length === 2 && v.source === 'env'
    && typeof v.name === 'string' && /^[A-Z][A-Z0-9_]{0,63}$/.test(v.name);
}

export function isVoiceKeyStatus(value: unknown): value is VoiceKeyStatus {
  if (!value || typeof value !== 'object') return false;
  const v = value as Record<string, unknown>;
  return Object.keys(v).length === 3
    && typeof v.enabled === 'boolean'
    && (v.key === 'found' || v.key === 'missing')
    && isVoiceKeySource(v.keySource);
}

/**
 * What the person is told about a voice backend, and what the usage estimate
 * prices it at. Backend-specific words and numbers live in a descriptor only;
 * the disclosure, the settings section, the end messages, the usage meter
 * and the voice model's instructions read them.
 */
export interface VoiceBackendInfo {
  /** The backend's own name, as its maker writes it. */
  label: string;
  /** Who runs the backend and bills for it, as the person knows them. */
  provider: string;
  /** Who hears the person's audio. */
  audioRecipient: string;
  /** Where the key comes from. */
  keySource: VoiceKeySource;
  /** Estimated price per minute while a call is active, in US dollars. */
  activePerMin: number;
  /** Estimated price per minute while a call waits in standby, in US dollars. */
  standbyPerMin: number;
  /** Where the prices come from, and when they were read. */
  pricingSource: string;
  /** Seconds of quiet before the backend moves a call to standby. */
  standbyAfterS: number;
  /**
   * The instruction that tells this backend's voice model to hand a request
   * to Clubhouse, in the backend's own terms. The rest of the instructions
   * are the same for every backend.
   */
  delegationInstruction: string;
  /**
   * The backend can be made to speak with no delegation open (its sessions
   * have announce()). Without it, news waits and is said before the next
   * answer.
   */
  supportsAnnounce: boolean;
  /**
   * Main can stop the voice mid-sentence when the person talks over it (its
   * sessions have cancelSpeech()). Without it, the bridge still holds back
   * its own lines, but what the backend already took is spoken.
   */
  supportsCancelSpeech: boolean;
}

/**
 * GPT-Live. Prices are used only to estimate cost for display; nothing stops
 * on them. 60 s is the most quiet GPT-Live allows before standby. "Delegate
 * to the client" is GPT-Live's client delegation (session.delegation.created).
 */
export const GPT_LIVE_DESCRIPTOR: VoiceBackendInfo = Object.freeze({
  label: 'GPT-Live',
  provider: 'OpenAI',
  audioRecipient: 'OpenAI',
  keySource: Object.freeze({ source: 'env' as const, name: VOICE_KEY_ENV_NAME }),
  activePerMin: 0.05,
  standbyPerMin: 0.02,
  pricingSource: 'https://openai.com/api/pricing/ (GPT-Live, read 2026-12-07)',
  standbyAfterS: 60,
  delegationInstruction: 'For anything about their projects, agents or work, delegate to the client: the Dispatcher answers, and you speak its answer briefly.',
  // GPT-Live documents no way to speak with no delegation open (live-delegation and
  // live-conversations guides, read 2026-12-07).
  supportsAnnounce: false,
  // GPT-Live has no client event that stops speech in progress. Its docs put
  // playback control at the client ("control playback at the client or media
  // relay": voice-server-controls guide, read 2026-12-07), and here audio
  // plays in the renderer, not main.
  supportsCancelSpeech: false,
});

/** The voice backend this build uses. */
export const VOICE_BACKEND: VoiceBackendInfo = GPT_LIVE_DESCRIPTOR;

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

/**
 * How the renderer's media reaches a backend: its WebRTC offer. The only
 * thing a start takes from the renderer. A backend with another transport
 * adds its own shape here.
 */
export interface VoiceMediaOffer {
  transport: 'webrtc';
  offerSdp: string;
}

export function isVoiceMediaOffer(value: unknown): value is VoiceMediaOffer {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const v = value as Record<string, unknown>;
  return Object.keys(v).length === 2 && v.transport === 'webrtc'
    && typeof v.offerSdp === 'string' && v.offerSdp.startsWith('v=0') && v.offerSdp.length <= VOICE_OFFER_MAX_CHARS;
}

/**
 * Why a backend ended a session, in any backend's terms: the session was
 * closed as asked, ran out its time, was ended by the provider (such as its
 * safety filter), or its connection dropped or went away.
 */
export const VOICE_BACKEND_ENDS = ['requested', 'expired', 'provider_ended', 'connection_lost', 'other'] as const;
export type VoiceBackendEnd = (typeof VOICE_BACKEND_ENDS)[number];

/** Why a voice session ended. The first four are Clubhouse's; the rest are the backend's. */
export const VOICE_END_REASONS = ['stopped', 'window_closed', 'turned_off', 'idle', ...VOICE_BACKEND_ENDS] as const;
export type VoiceEndReason = (typeof VOICE_END_REASONS)[number];

export const VOICE_START_ERROR_CODES = [
  'off', 'no_key', 'bad_offer', 'create_failed', 'bad_answer', 'attach_failed', 'dispatcher_off', 'busy', 'cancelled', 'disclosure', 'failed',
] as const;
export type VoiceStartErrorCode = (typeof VOICE_START_ERROR_CODES)[number];

/** What starting a session answers: the media (SDP) answer and session id, or why not. Never a key. */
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

/** Whether a live call is talking or waiting quietly in the backend's cheaper standby. */
export const VOICE_MODES = ['active', 'standby'] as const;
export type VoiceMode = (typeof VOICE_MODES)[number];

/** Sent to the window that started a session when the backend moves it between active and standby. */
export interface VoiceModeChanged {
  sessionId: string;
  mode: VoiceMode;
}

export function isVoiceModeChanged(value: unknown): value is VoiceModeChanged {
  if (!value || typeof value !== 'object') return false;
  const v = value as Record<string, unknown>;
  return Object.keys(v).length === 2 && isString(v.sessionId) && (VOICE_MODES as readonly unknown[]).includes(v.mode);
}
