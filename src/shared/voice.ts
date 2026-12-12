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

/**
 * Voice in Settings > Dispatcher (graduated for v1.0): kept in
 * experimental-settings.json. A missing key means on; a saved false stays off.
 */
export const VOICE_DISPATCHER_FLAG = 'voiceDispatcher';

/**
 * The old preview switch for Azure Voice Live. Since v1.0 the saved value is
 * ignored: Azure is offered whenever voiceDispatcher is on, so a leftover false
 * can't hide it with no switch to undo. Offered never selects it: GPT-Live stays
 * the default provider. Kept for older readers of the remote settings rows.
 */
export const VOICE_AZURE_FLAG = 'voiceAzureLive';

/** Stable provider id of the Azure Voice Live backend. */
export const AZURE_VOICE_LIVE_PROVIDER_ID = 'azure-voice-live';

/** WebRTC data channel label required by Azure Voice Live. */
export const AZURE_VOICE_LIVE_DATA_CHANNEL_LABEL = 'voice-live-events';

/** Default Voice Live model paired with a user's Foundry resource endpoint. */
export const AZURE_VOICE_LIVE_DEFAULT_MODEL = 'gpt-realtime';

/** Entra OAuth2 scope requested via Azure CLI v2 (`--scope`) for Foundry Voice Live. */
export const AZURE_VOICE_LIVE_TOKEN_SCOPE = 'https://ai.azure.com/.default';

/**
 * Host setting: "Allow calls from paired devices". A permission, so it is off
 * unless saved true, in every build, and only counts while VOICE_DISPATCHER_FLAG is on. When off, a paired phone or
 * computer calling this one's Dispatcher is refused as voice_off and a call
 * in progress ends (voice.ended revoked).
 */
export const VOICE_REMOTE_CALLS_FLAG = 'voiceRemoteCalls';

/**
 * Host setting: "Spoken approvals". Off unless saved true, in every build, and
 * only counts while VOICE_DISPATCHER_FLAG is on and the provider supports it
 * (supportsVoiceApprovals). When off, approvals wait for a tap: no consent
 * arbiter is made for a call, the gate refuses, and the voice is told so.
 */
export const VOICE_SPOKEN_APPROVALS_FLAG = 'voiceSpokenApprovals';

/**
 * Whether a call on this backend may answer approvals by voice, from the saved
 * flags: the backend supports it (never Azure Voice Live) and Spoken approvals
 * is saved true. Pure: the caller passes the flags it read.
 */
export function spokenApprovalsFor(info: { readonly supportsVoiceApprovals?: boolean }, flags: Readonly<Record<string, boolean>>): boolean {
  return info.supportsVoiceApprovals === true && flags.voiceSpokenApprovals === true;
}

/** GPT-Live's key variable, read from the login shell's environment. Only its name lives in code. */
export const VOICE_KEY_ENV_NAME = 'OPENAI_API_KEY';

/** Explicit pricing mode for a voice backend. `unknown` must never display as $0 or free. */
export const VOICE_PRICING_MODES = ['per-minute', 'token', 'unknown'] as const;
export type VoicePricingMode = (typeof VOICE_PRICING_MODES)[number];

/** Where a backend's auth comes from. Never holds a key or token value. */
export type VoiceKeySource =
  | {
    source: 'env';
    /** The environment variable's name. */
    name: string;
  }
  | {
    source: 'entra';
    /** Human-readable CLI command used to sign in (e.g. `az login`). */
    command: string;
  };

export interface VoiceKeyStatus {
  /** The experimental flag is on in this build. When off, nothing is read and `key` is 'missing'. */
  enabled: boolean;
  key: 'found' | 'missing';
  /** Where the key is looked for, so the person knows what to set. */
  keySource: VoiceKeySource;
}

export function isVoiceKeySource(value: unknown): value is VoiceKeySource {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const v = value as Record<string, unknown>;
  if (Object.keys(v).length !== 2) return false;
  if (v.source === 'env') {
    return typeof v.name === 'string' && /^[A-Z][A-Z0-9_]{0,63}$/.test(v.name);
  }
  if (v.source === 'entra') {
    return typeof v.command === 'string' && v.command.length > 0 && v.command.length <= 128;
  }
  return false;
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
  /** Where the key or sign-in comes from. */
  keySource: VoiceKeySource;
  /** Explicit pricing mode. `unknown` must never display as $0 or free. */
  pricingMode?: VoicePricingMode;
  /** Estimated price per minute while a call is active, in US dollars, or null when not priced per minute. */
  activePerMin: number | null;
  /** Estimated price per minute while a call waits in standby, in US dollars, or null when not priced per minute. */
  standbyPerMin: number | null;
  /** Where the prices come from, and when they were read. */
  pricingSource: string;
  /** Seconds of quiet before the backend moves a call to standby (0 when standby is unsupported). */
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
   * The backend can be asked to speak first once, right after a session starts
   * (its sessions have promptStart()). Used for the call greeting and Test
   * this voice. Omitted or false sends nothing.
   */
  supportsOpeningPrompt?: boolean;
  /**
   * Phase 3 (#5640): the backend can take another Dispatcher's finished words
   * mid-call as background (its sessions have relayContext()). Omitted or
   * false: a group call with it never offers the relay.
   */
  supportsRelay?: boolean;
  /**
   * #5640 D2 hand-off (voice-group-v1 §21): the backend can take the fixed
   * offer-the-floor cue mid-call as session instructions (its sessions have
   * cueContext()). Omitted or false: this computer never advertises
   * `offerFloor`, and a group call with it never offers the floor.
   */
  supportsCue?: boolean;
  /**
   * Main can stop the voice mid-sentence when the person talks over it (its
   * sessions have cancelSpeech()). Without it, the bridge still holds back
   * its own lines, but what the backend already took is spoken.
   */
  supportsCancelSpeech: boolean;
  /**
   * Whether spoken voice approvals (ConsentArbiter) are allowed for this backend.
   * Fail closed: omitted or false keeps spoken approvals off.
   */
  supportsVoiceApprovals?: boolean;
  /** Whether the renderer must create a per-call WebRTC data channel before createOffer. */
  requiresDataChannel?: boolean;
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
export type GptLiveDescriptor = VoiceBackendInfo & {
  readonly keySource: { readonly source: 'env'; readonly name: string };
};

export const GPT_LIVE_DESCRIPTOR: GptLiveDescriptor = Object.freeze({
  id: 'gpt-live',
  label: 'GPT-Live',
  voices: GPT_LIVE_VOICES,
  defaultVoice: 'marin',
  provider: 'OpenAI',
  audioRecipient: 'OpenAI',
  keySource: Object.freeze({ source: 'env' as const, name: VOICE_KEY_ENV_NAME }),
  pricingMode: 'per-minute',
  activePerMin: 0.05,
  standbyPerMin: 0.02,
  pricingSource: 'https://openai.com/api/pricing/ (GPT-Live, read 2026-12-07)',
  standbyAfterS: 60,
  delegationInstruction: 'For anything about their projects, agents or work, delegate to the client, then speak what comes back briefly, as your own answer.',
  // GPT-Live documents no way to speak with no delegation open (live-delegation and
  // live-conversations guides, read 2026-12-07).
  supportsAnnounce: false,
  // `session.instructions.append` with `delegation_id: null` (gpt-live-backend.ts).
  supportsOpeningPrompt: true,
  // Phase 3: the same `session.instructions.append`, fenced as background (group-instructions.ts).
  supportsRelay: true,
  // §21: the offer-the-floor cue, the same `session.instructions.append` (group-instructions.ts).
  supportsCue: true,
  // GPT-Live has no client event that stops speech in progress. Its docs put
  // playback control at the client ("control playback at the client or media
  // relay": voice-server-controls guide, read 2026-12-07), and here audio
  // plays in the renderer, not main.
  supportsCancelSpeech: false,
  supportsVoiceApprovals: true,
  requiresDataChannel: false,
});

/** The voice backend this build uses. */
export const VOICE_BACKEND: GptLiveDescriptor = GPT_LIVE_DESCRIPTOR;

/** Seconds of silence before the backend puts a session in standby. */
export const VOICE_STANDBY_AFTER_S = VOICE_BACKEND.standbyAfterS;

/** A call that stays in standby (no speech) this many minutes ends. Clubhouse's rule, for any backend. */
export const VOICE_STANDBY_END_MINUTES = 5;

/** Today's voice use on this computer, for display only. */
export interface VoiceUsageToday {
  /** Minutes of session time today, active and standby together. */
  minutes: number;
  /** Estimated cost in US dollars when priced per minute; null when token-billed or unknown. */
  dollars: number | null;
  /** Explicit pricing mode. Omitted reads as 'per-minute' for backwards compatibility. */
  pricingMode?: VoicePricingMode;
}

/** Resolve the effective pricing mode for display. Never falls back to $0 for unknown rates. */
export function resolveVoicePricingMode(info: { pricingMode?: VoicePricingMode; activePerMin: number | null }): VoicePricingMode {
  if (info.pricingMode && (VOICE_PRICING_MODES as readonly string[]).includes(info.pricingMode)) {
    if (info.pricingMode === 'per-minute' && (typeof info.activePerMin !== 'number' || !Number.isFinite(info.activePerMin) || info.activePerMin < 0)) {
      return 'unknown';
    }
    return info.pricingMode;
  }
  return typeof info.activePerMin === 'number' && Number.isFinite(info.activePerMin) && info.activePerMin >= 0 ? 'per-minute' : 'unknown';
}

/** Human-readable provider pricing line. `unknown` never displays as $0 or free. */
export function formatVoiceProviderPricing(info: { pricingMode?: VoicePricingMode; activePerMin: number | null }): string {
  const mode = resolveVoicePricingMode(info);
  if (mode === 'per-minute' && typeof info.activePerMin === 'number' && Number.isFinite(info.activePerMin)) {
    return `About $${info.activePerMin.toFixed(2)}/min while active.`;
  }
  if (mode === 'token') {
    return 'Billed per token (price unknown).';
  }
  return 'Price unknown.';
}

/** "12 min, about $0.84": none at all is "0 min", any use under a minute is "<1 min". Unknown never shows $0 or free. */
export function formatVoiceUsage(usage: VoiceUsageToday): string {
  const minutes = usage.minutes > 0 && usage.minutes < 0.5 ? '<1 min' : `${Math.round(usage.minutes)} min`;
  const mode = usage.pricingMode ?? (typeof usage.dollars === 'number' && Number.isFinite(usage.dollars) ? 'per-minute' : 'unknown');
  if (mode === 'unknown') return `${minutes}, price unknown`;
  if (mode === 'token') return `${minutes}, billed per token (price unknown)`;
  if (typeof usage.dollars !== 'number' || !Number.isFinite(usage.dollars)) return `${minutes}, price unknown`;
  return `${minutes}, about $${usage.dollars.toFixed(2)}`;
}

export function isVoiceUsageToday(value: unknown): value is VoiceUsageToday {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const v = value as Record<string, unknown>;
  const keys = Object.keys(v);
  const validMinutes = typeof v.minutes === 'number' && Number.isFinite(v.minutes) && v.minutes >= 0;
  if (!validMinutes) return false;
  if (keys.length === 2 && 'minutes' in v && 'dollars' in v) {
    return typeof v.dollars === 'number' && Number.isFinite(v.dollars) && v.dollars >= 0;
  }
  if (keys.length === 3 && 'minutes' in v && 'dollars' in v && 'pricingMode' in v) {
    const mode = v.pricingMode;
    if (!(VOICE_PRICING_MODES as readonly unknown[]).includes(mode)) return false;
    if (mode === 'per-minute') return typeof v.dollars === 'number' && Number.isFinite(v.dollars) && v.dollars >= 0;
    return v.dollars === null;
  }
  return false;
}

/**
 * Raise this when the GPT-Live / phone v1 disclosure text changes in substance.
 * Kept at 2 so the paired-device (phone) v1 wire and existing GPT-Live
 * acceptances stay valid. Non-GPT-Live providers version their own notices
 * separately (e.g. AZURE_VOICE_DISCLOSURE_VERSION).
 */
export const VOICE_DISCLOSURE_VERSION = 2;

/** Separate disclosure version for Azure Voice Live, bound to its own notice hash and intended host. */
export const AZURE_VOICE_DISCLOSURE_VERSION = 1;

/** Custom-subdomain Azure Foundry / Cognitive Services host, https only. */
const AZURE_VOICE_RESOURCE_HOST_RE = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?\.(?:services\.ai\.azure\.com|cognitiveservices\.azure\.com)$/;

/** Extract and validate a custom-subdomain Azure Voice Live hostname from an https URL. */
export function azureVoiceEndpointHost(raw: string): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 256) return null;
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return null;
  }
  const host = url.hostname.toLowerCase();
  if (url.protocol !== 'https:' || url.username || url.password || url.port || url.search || url.hash) return null;
  if (url.pathname !== '/' && url.pathname !== '') return null;
  if (!AZURE_VOICE_RESOURCE_HOST_RE.test(host)) return null;
  return host;
}

/** Normalize a validated Azure Foundry resource endpoint to `https://<host>`, or null if invalid. */
export function normalizeAzureVoiceEndpoint(raw: string): string | null {
  const host = azureVoiceEndpointHost(raw);
  return host ? `https://${host}` : null;
}

/**
 * Consent binding for provider-aware disclosure v3. No secrets ever appear here:
 * only provider id, disclosure version, notice text hash, validated host, and opaque session id.
 */
export interface VoiceDisclosureBinding {
  provider: string;
  version: number;
  noticeHash: string;
  intendedHost: string;
  session: string;
}

/** Full provider-aware disclosure prompt sent from main to the host window. */
export interface VoiceDisclosurePrompt extends VoiceDisclosureBinding {
  accepted: boolean;
  providerLabel: string;
  audioRecipient: string;
  bullets: readonly string[];
  /** True when the selected provider still needs non-secret configuration (e.g. Azure endpoint) before consent. */
  needsConfig?: boolean;
}

const DISCLOSURE_HASH_RE = /^[a-f0-9]{16,128}$/;
const DISCLOSURE_HOST_RE = /^[a-z0-9.-]{1,253}$/;
const DISCLOSURE_SESSION_RE = /^[a-zA-Z0-9_-]{8,128}$/;

export function isVoiceDisclosureBinding(value: unknown): value is VoiceDisclosureBinding {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const v = value as Record<string, unknown>;
  const keys = Object.keys(v);
  return keys.length === 5
    && typeof v.provider === 'string' && PROVIDER_TOKEN.test(v.provider)
    && typeof v.version === 'number' && Number.isInteger(v.version) && v.version > 0
    && typeof v.noticeHash === 'string' && DISCLOSURE_HASH_RE.test(v.noticeHash)
    && typeof v.intendedHost === 'string' && DISCLOSURE_HOST_RE.test(v.intendedHost)
    && typeof v.session === 'string' && DISCLOSURE_SESSION_RE.test(v.session);
}

/**
 * The disclosure line while Spoken approvals is on. One context serves every call
 * from this computer (a group call checks the same acceptance), so it says where
 * spoken approvals apply: only a call with your Dispatcher from this computer.
 */
export const SPOKEN_APPROVALS_ON_DISCLOSURE = "Spoken approvals are on for one-to-one calls with your Dispatcher from this computer: a clear yes on the call picks the waiting permission request's allow-once option, after the operation and its target are read back to you with a check code. The yes is tied to the whole request, including parts that aren't read out. It adds no new authority beyond the option it picks: an option that covers the rest of a turn says so, and one answer can allow more than one operation. A misheard word, another voice in the room or echo from your speakers can count as a yes. Group calls and calls from paired devices never answer approvals. Anything that can't be read back waits for a tap in Clubhouse.";

/** Inputs needed to build deterministic provider-aware disclosure v3 bullets. */
export interface VoiceDisclosureNoticeInput {
  provider: string;
  label: string;
  providerOwner: string;
  audioRecipient: string;
  intendedHost: string;
  keySource: VoiceKeySource;
  pricingMode?: VoicePricingMode;
  activePerMin: number | null;
  standbyPerMin: number | null;
  standbyAfterS: number;
  supportsVoiceApprovals?: boolean;
  /** The host's Spoken approvals setting (VOICE_SPOKEN_APPROVALS_FLAG). Missing reads as off. */
  spokenApprovals?: boolean;
  pairedDevicesUnavailable?: boolean;
}

/** Deterministic provider-aware disclosure bullets, shared by main (hashing) and renderer (display). */
export function buildVoiceDisclosureBullets(input: VoiceDisclosureNoticeInput): readonly string[] {
  const dollars = (n: number) => `$${n.toFixed(2)}`;
  const bullets: string[] = [
    `Your voice, Dispatcher call context, and replies go to ${input.audioRecipient} (${input.intendedHost}), which hears you and speaks the Dispatcher's replies. What you say also shows in the Dispatcher chat.`,
  ];
  if (input.keySource.source === 'entra') {
    bullets.push(
      `Voice uses your existing Microsoft Entra sign-in (${input.keySource.command}) with no API keys stored in Clubhouse, and ${input.providerOwner} bills that account.`,
    );
  } else {
    bullets.push(
      `Voice uses ${input.keySource.name} from your environment, so ${input.providerOwner} bills that key's account.`,
    );
  }
  const pricingMode = resolveVoicePricingMode(input);
  if (pricingMode === 'per-minute' && typeof input.activePerMin === 'number' && typeof input.standbyPerMin === 'number') {
    const quietBeforeStandby = input.standbyAfterS === 60 ? 'a minute' : `${input.standbyAfterS} seconds`;
    bullets.push(
      `A call costs about ${dollars(input.activePerMin)} a minute while it is active, dropping to ${dollars(input.standbyPerMin)} a minute after ${quietBeforeStandby} of quiet. A call ends after ${VOICE_STANDBY_END_MINUTES} quiet minutes.`,
    );
  } else if (pricingMode === 'token') {
    bullets.push(
      `Voice Live is billed per token by ${input.providerOwner}; the cost of a call is price unknown in advance and there is no automatic standby discount. Clubhouse still ends a quiet call after ${VOICE_STANDBY_END_MINUTES} minutes.`,
    );
  } else {
    bullets.push('Pricing for this voice provider is price unknown.');
  }
  if (input.supportsVoiceApprovals === false) {
    bullets.push('Voice never answers approvals or permission requests. Spoken approvals are off for this provider; approvals wait for a tap in Clubhouse.');
  } else if (input.spokenApprovals === true) {
    bullets.push(SPOKEN_APPROVALS_ON_DISCLOSURE);
  } else {
    bullets.push('Voice never answers approvals or permission requests. Those wait for you in Clubhouse.');
  }
  if (input.pairedDevicesUnavailable) {
    bullets.push('Paired-device (phone) calls are not available for this provider in this preview.');
  }
  return Object.freeze(bullets);
}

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

/** Maximum text frame size relayed over the per-call WebRTC data port (1 MiB). */
export const VOICE_DATA_PORT_MAX_FRAME_BYTES = 1024 * 1024;

/** Strict format for a per-call data-port id allocated by main. */
const VOICE_DATA_PORT_ID_RE = /^vdp_[a-f0-9]{16,64}$/;

export function isVoiceDataPortId(value: unknown): value is string {
  return typeof value === 'string' && VOICE_DATA_PORT_ID_RE.test(value);
}

/** Main → renderer frame on a per-call data port. */
export interface VoiceDataPortSendPayload {
  portId: string;
  seq: number;
  frame: string;
}

/** Main ↔ renderer teardown notice for a per-call data port. */
export interface VoiceDataPortClosePayload {
  portId: string;
}

export function isVoiceDataPortSendPayload(value: unknown): value is VoiceDataPortSendPayload {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const v = value as Record<string, unknown>;
  return Object.keys(v).length === 3
    && isVoiceDataPortId(v.portId)
    && typeof v.seq === 'number' && Number.isInteger(v.seq) && v.seq >= 0
    && typeof v.frame === 'string' && v.frame.length <= VOICE_DATA_PORT_MAX_FRAME_BYTES;
}

export function isVoiceDataPortClosePayload(value: unknown): value is VoiceDataPortClosePayload {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const v = value as Record<string, unknown>;
  return Object.keys(v).length === 1 && isVoiceDataPortId(v.portId);
}

/** What voice:prepare answers: the window may now ask for the microphone once, or why not. */
export type VoicePrepareResult =
  | { ok: true; dataChannel?: { portId: string; label: string } }
  | { ok: false; code: 'off' | 'disclosure'; message: string };

/** Longest offer SDP the renderer may send. */
export const VOICE_OFFER_MAX_CHARS = 64 * 1024;

/**
 * How the renderer's media reaches a backend: its WebRTC offer. The only
 * thing a start takes from the renderer (plus the main-issued per-call
 * dataPortId when a desktop backend requires a WebRTC data channel).
 * The v1 phone wire carries only `{ transport, offerSdp }`.
 */
export interface VoiceMediaOffer {
  transport: 'webrtc';
  offerSdp: string;
  dataPortId?: string;
}

export function isVoiceMediaOffer(value: unknown): value is VoiceMediaOffer {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const v = value as Record<string, unknown>;
  const keys = Object.keys(v);
  const baseOk = v.transport === 'webrtc'
    && typeof v.offerSdp === 'string' && v.offerSdp.startsWith('v=0') && v.offerSdp.length <= VOICE_OFFER_MAX_CHARS;
  if (!baseOk) return false;
  if (keys.length === 2) return true;
  if (keys.length === 3 && 'dataPortId' in v) return isVoiceDataPortId(v.dataPortId);
  return false;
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

/** Azure Entra CLI auth state for Settings UI (never carries token text). */
export type VoiceAzureAuthStatus = 'ready' | 'sign_in_required' | 'cli_missing';

/** One voice provider this build can use, as Dispatcher settings shows it. */
export interface VoiceProviderStatus {
  /** Whether main can explicitly request sample speech. */
  supportsPreview?: boolean;
  id: string;
  label: string;
  provider: string;
  /** Explicit pricing mode. Omitted reads as 'per-minute' for backwards compatibility. */
  pricingMode?: VoicePricingMode;
  activePerMin: number | null;
  keySource: VoiceKeySource;
  key: 'found' | 'missing';
  voices: readonly VoiceOption[];
  defaultVoice: string;
  /** The voice the next call uses with this provider: the saved choice, or the default. */
  voice: string;
  /** Non-secret configured Foundry endpoint (Azure Voice Live only). */
  azureEndpoint?: string;
  /** Optional tenant the Azure token is requested for (Azure Voice Live only). Unset uses the az default. */
  azureTenantId?: string;
  /** Distinct Azure CLI / Entra sign-in status (Azure Voice Live only). */
  azureAuthStatus?: VoiceAzureAuthStatus;
  /** Whether the Azure endpoint is missing or invalid (Azure Voice Live only). */
  needsConfig?: boolean;
  /** Whether this provider supports Test this voice. */
  supportsSample?: boolean;
  /** Whether paired-device (phone) calls are unavailable for this provider. */
  pairedDevicesUnavailable?: boolean;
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

/** Non-secret Azure Voice Live settings update (resource endpoint and optional tenant ID; never a key or token). */
export interface VoiceAzureConfigUpdate {
  endpoint: string;
  /** '' clears the saved tenant; omitted leaves it as it is. */
  tenantId?: string;
}

const AZURE_TENANT_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** A tenant ID as a lower-case GUID, '' for none, or null for anything else. */
export function normalizeAzureTenantId(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const value = raw.trim().toLowerCase();
  return value === '' || AZURE_TENANT_ID_RE.test(value) ? value : null;
}

const PROVIDER_TOKEN = /^[a-z0-9_-]{1,64}$/;
const VOICE_TOKEN = /^[A-Za-z0-9_:-]{1,64}$/;

export function isVoiceChoiceUpdate(value: unknown): value is VoiceChoiceUpdate {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const v = value as Record<string, unknown>;
  const keys = Object.keys(v);
  return keys.every((k) => k === 'provider' || k === 'voice')
    && typeof v.provider === 'string' && PROVIDER_TOKEN.test(v.provider)
    && (v.voice === undefined || (typeof v.voice === 'string' && VOICE_TOKEN.test(v.voice)));
}

export function isVoiceAzureConfigUpdate(value: unknown): value is VoiceAzureConfigUpdate {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const v = value as Record<string, unknown>;
  return Object.keys(v).every((k) => k === 'endpoint' || k === 'tenantId')
    && typeof v.endpoint === 'string' && v.endpoint.length <= 256
    && (v.tenantId === undefined || (typeof v.tenantId === 'string' && v.tenantId.length <= 64));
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
