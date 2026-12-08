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
/** One voice a backend can speak in. `detail` only where its maker documents one. */
export interface VoiceOption {
  id: string;
  label?: string;
  detail?: string;
}

export interface VoiceBackendInfo {
  /** A stable id for the backend, saved as the person's choice of provider. */
  id: string;
  /** The backend's own name, as its maker writes it. */
  label: string;
  /** The voices it can speak in, in its maker's order. Fixed for a session once it starts. */
  voices: readonly VoiceOption[];
  /** The voice used when none is chosen, or the chosen one is no longer offered. One of `voices`. */
  defaultVoice: string;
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
 * GPT-Live 1.1's built-in voices: exactly the `session.audio.output.voice`
 * names in the create-session reference, in its order
 * (https://developers.openai.com/api/reference/resources/live/methods/create/,
 * read 2026-12-07; "Defaults to `marin` and cannot change after startup").
 * Details are language · regional influence · presentation, only for the 28
 * voices in the "Voice options" table of
 * https://developers.openai.com/api/docs/guides/live-conversations (read
 * 2026-12-07). The other ten are not described there, so they have none.
 */
const voice = (id: string, detail?: string, label?: string): VoiceOption =>
  Object.freeze({ id, ...(label && { label }), ...(detail && { detail }) });
export const GPT_LIVE_VOICES: readonly VoiceOption[] = Object.freeze([
  voice('alloy'),
  voice('ash'),
  voice('ballad'),
  voice('beacon', 'English · Filipino · masculine'),
  voice('bossa', 'Portuguese · Brazilian · feminine'),
  voice('brise', 'French · feminine'),
  voice('calandria', 'Spanish · Argentine · feminine'),
  voice('cedar'),
  voice('cinder', 'English · Southern U.S. · masculine'),
  voice('compas', 'Spanish · Argentine · masculine', 'compás'),
  voice('coral'),
  voice('delta', 'English · Southern U.S. · feminine'),
  voice('destello', 'Spanish · Mexican · masculine'),
  voice('echo'),
  voice('flitz', 'German · masculine'),
  voice('gleam', 'English · North American · feminine'),
  voice('halo', 'English · British · feminine'),
  voice('harema', 'Japanese · feminine'),
  voice('hornero', 'Spanish · Argentine · masculine'),
  voice('juni', 'German · feminine'),
  voice('luciernaga', 'Spanish · Mexican · feminine', 'luciérnaga'),
  voice('marin'),
  voice('meridian', 'English · North American · masculine'),
  voice('nira', 'Hindi · feminine'),
  voice('noeul', 'Korean · feminine'),
  voice('nuri', 'German · feminine'),
  voice('pearl', 'English · Australian · feminine'),
  voice('quartz', 'English · Australian · feminine'),
  voice('ripple', 'English · Australian · masculine'),
  voice('sage'),
  voice('shida', 'Japanese · masculine'),
  voice('shimmer'),
  voice('sillage', 'French · masculine'),
  voice('stone', 'English · Irish · masculine'),
  voice('tempo', 'Portuguese · Brazilian · masculine'),
  voice('verse'),
  voice('vesper', 'English · British · masculine'),
  voice('willow', 'English · Irish · feminine'),
]);

/**
 * GPT-Live. Prices are used only to estimate cost for display; nothing stops
 * on them. 60 s is the most quiet GPT-Live allows before standby. "Delegate
 * to the client" is GPT-Live's client delegation (session.delegation.created).
 */
export const GPT_LIVE_DESCRIPTOR: VoiceBackendInfo = Object.freeze({
  id: 'gpt-live',
  label: 'GPT-Live',
  voices: GPT_LIVE_VOICES,
  defaultVoice: 'marin',
  provider: 'OpenAI',
  audioRecipient: 'OpenAI',
  keySource: Object.freeze({ source: 'env' as const, name: VOICE_KEY_ENV_NAME }),
  activePerMin: 0.05,
  standbyPerMin: 0.02,
  pricingSource: 'https://openai.com/api/pricing/ (GPT-Live, read 2026-12-07)',
  standbyAfterS: 60,
  delegationInstruction: 'For anything about their projects, agents or work, delegate to the client, then speak what comes back briefly, as your own answer.',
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

/** "12 min, about $0.84": none at all is "0 min", any use under a minute is "<1 min". */
export function formatVoiceUsage(usage: VoiceUsageToday): string {
  const minutes = usage.minutes > 0 && usage.minutes < 0.5 ? '<1 min' : `${Math.round(usage.minutes)} min`;
  return `${minutes}, about $${usage.dollars.toFixed(2)}`;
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

/** Sent to the window that started a session when a voice-initiated hang-up begins its goodbye. */
export interface VoiceSessionEnding {
  sessionId: string;
}

const isString = (v: unknown): v is string => typeof v === 'string';

export function isVoiceSessionEnding(value: unknown): value is VoiceSessionEnding {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const v = value as Record<string, unknown>;
  return Object.keys(v).length === 1 && isString(v.sessionId) && v.sessionId.length > 0;
}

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

/** The most turns of a live call's words its window is sent, the latest ones, and the most characters of any one (its end). */
export const VOICE_TRANSCRIPT_MAX_TURNS = 40;
export const VOICE_TRANSCRIPT_MAX_TURN_CHARS = 4_000;

/** One turn of a live call's words, redacted, for the call screen. */
export interface VoiceTranscriptTurn {
  /** The turn's number in the call, so a turn that is still growing keeps its identity. */
  seq: number;
  speaker: 'person' | 'voice';
  /** When the turn began, in ms. */
  at: number;
  text: string;
}

/** Sent to the window that started a session as words are heard: the latest turns, whole each time. */
export interface VoiceTranscriptChanged {
  sessionId: string;
  turns: VoiceTranscriptTurn[];
}

function isVoiceTranscriptTurn(value: unknown): value is VoiceTranscriptTurn {
  if (!value || typeof value !== 'object') return false;
  const v = value as Record<string, unknown>;
  return Number.isInteger(v.seq) && (v.speaker === 'person' || v.speaker === 'voice') && Number.isFinite(v.at) && typeof v.text === 'string';
}

export function isVoiceTranscriptChanged(value: unknown): value is VoiceTranscriptChanged {
  if (!value || typeof value !== 'object') return false;
  const v = value as Record<string, unknown>;
  return Object.keys(v).length === 2 && isString(v.sessionId) && Array.isArray(v.turns) && v.turns.every(isVoiceTranscriptTurn);
}

/** The voice to use: the chosen one if the backend still offers it, otherwise its default. */
export function resolveVoice(info: Pick<VoiceBackendInfo, 'voices' | 'defaultVoice'>, chosen: string | null | undefined): string {
  return chosen && info.voices.some((v) => v.id === chosen) ? chosen : info.defaultVoice;
}

/** One voice provider this build can use, as Dispatcher settings shows it. */
export interface VoiceProviderStatus {
  /** Whether main can explicitly request sample speech. */
  supportsPreview?: boolean;
  id: string;
  label: string;
  provider: string;
  activePerMin: number;
  keySource: VoiceKeySource;
  key: 'found' | 'missing';
  voices: readonly VoiceOption[];
  defaultVoice: string;
  /** The voice the next call uses with this provider: the saved choice, or the default. */
  voice: string;
}

/** Voice in Dispatcher settings: whether it can run, the providers this build has, and the choices. */
export interface VoiceSettingsState {
  /** The experimental flag. */
  enabled: boolean;
  disclosureAccepted: boolean;
  /** The provider the next call uses. One of `providers`. */
  provider: string;
  providers: VoiceProviderStatus[];
}

/** A change to the saved choice: a provider, and optionally that provider's voice. */
export interface VoiceChoiceUpdate {
  provider: string;
  voice?: string;
}

const VOICE_TOKEN = /^[a-z0-9_-]{1,64}$/;

export function isVoiceChoiceUpdate(value: unknown): value is VoiceChoiceUpdate {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const v = value as Record<string, unknown>;
  const keys = Object.keys(v);
  return keys.every((k) => k === 'provider' || k === 'voice')
    && typeof v.provider === 'string' && VOICE_TOKEN.test(v.provider)
    && (v.voice === undefined || (typeof v.voice === 'string' && VOICE_TOKEN.test(v.voice)));
}

/** The longest a voice sample plays: main ends its session by then. */
export const VOICE_SAMPLE_MAX_MS = 5_000;

export const VOICE_SAMPLE_ERROR_CODES = ['off', 'no_key', 'disclosure', 'busy', 'call_active', 'bad_offer', 'failed'] as const;
export type VoiceSampleErrorCode = (typeof VOICE_SAMPLE_ERROR_CODES)[number];

/** What Play sample answers: the media answer for a short session that main ends within `maxMs`, or why not. */
export type VoiceSampleResult =
  | { ok: true; sampleId: string; answerSdp: string; maxMs: number }
  | { ok: false; code: VoiceSampleErrorCode; message: string };

export function isVoiceSampleResult(value: unknown): value is VoiceSampleResult {
  if (!value || typeof value !== 'object') return false;
  const v = value as Record<string, unknown>;
  if (v.ok === true) {
    return Object.keys(v).length === 4 && isString(v.sampleId) && isString(v.answerSdp)
      && typeof v.maxMs === 'number' && v.maxMs > 0 && v.maxMs <= VOICE_SAMPLE_MAX_MS;
  }
  return v.ok === false && Object.keys(v).length === 3 && isString(v.message)
    && (VOICE_SAMPLE_ERROR_CODES as readonly unknown[]).includes(v.code);
}
