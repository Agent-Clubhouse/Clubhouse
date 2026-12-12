/**
 * Azure Voice Live as a VoiceBackend, on the person's own Azure subscription.
 * Not registered anywhere, and it fails closed: create() refuses until the
 * owner of the voice backends supplies the renderer's data channel (see
 * AzureVoiceLiveDataChannel). This module reads no environment, runs no
 * `az`, and has no account of its own.
 *
 * Transport: WebRTC (in preview: "Smart turn detection and WebRTC remain in
 * preview", API reference), with two channels, each used only for what
 * Microsoft routes to it
 * (https://learn.microsoft.com/en-us/azure/ai-services/speech-service/voice-live-webrtc,
 * read 2026-12-07, page updated 2026-11-30):
 *
 * - The control WebSocket, opened by main at
 *   `wss://<resource>/voice-live/realtime/calls?api-version=2026-07-15&model=<model>`.
 *   It "carries session control messages, error notifications, and
 *   tool/function call events that need to reach your backend". Main sends
 *   `rtc.call.sdp.create` (`sdp_offer`, `session`) and reads
 *   `rtc.call.sdp.created` (`sdp_answer`), `rtc.call.error`,
 *   `session.created`/`session.updated`, `error` and
 *   `response.function_call_arguments.done` (in the control table only).
 *   Answers are sent here too (#5301): no page says which channel takes
 *   them, and on a live call none sent on the data channel was spoken. The
 *   `rtc.call.*` frames appear only in the guide's sample code, not in the
 *   API reference or the SDK.
 * - The data channel `voice-live-events`, in the renderer's peer connection:
 *   "To send and receive non-audio client and server events and response
 *   metadata, use the WebRTC peer connection's data channel." It "carries
 *   voice activity, response lifecycle, and transcription events". Speech
 *   start and `response.done` (in the data table only) are read only from
 *   it. Transcripts are too by the guide, but a live call also sent them on
 *   the control socket, so either is read: one channel's deltas per
 *   transcript. The renderer holds the channel, so main reaches it through a
 *   port its owner supplies, and create() refuses without it.
 *
 * A delegation needs both channels to agree: the arguments frame's call_id,
 * item_id and response_id, and that response's `response.done`, completed,
 * listing the call by call_id under the name ask_clubhouse. Arguments alone
 * can belong to a response later cancelled or cut short. Each transcript is
 * tracked by item and content part, so nothing repeats or follows its final
 * text, and a delegation waits for the person's words still coming. A frame
 * that can't be read, or a known one missing those ids, ends the call. Every
 * table is bounded and ends the call when full rather than forget an id.
 *
 * Auth: Entra as `Authorization: Bearer <token>` (CLI v2 scope
 * `https://ai.azure.com/.default`, which Clubhouse's wiring uses exclusively
 * with no API-key path), or the adapter's resource-key wrapper as `api-key`,
 * both as headers (voice-live-how-to, read 2026-12-07, updated 2026-12-01).
 *
 * Client frames follow the Voice Live API reference
 * (https://learn.microsoft.com/en-us/azure/ai-services/speech-service/voice-live-api-reference-2026-07-15,
 * read 2026-12-07, updated 2026-11-30): a final answer is
 * `conversation.item.create` with a `function_call_output` item (`call_id`,
 * `output`), then `response.create`; an interim answer is `response.create`
 * with `pre_generated_assistant_message` (one text part, role assistant).
 *
 * Not offered: announce and cancelSpeech. No page says how an unprompted
 * spoken line or `response.cancel` behaves on a WebRTC call, so
 * supportsAnnounce and supportsCancelSpeech are false and the session has
 * neither method.
 *
 * Not stated here at all: a price per minute, standby, or where the key or
 * sign-in comes from. Voice Live bills per token by model tier and documents
 * no standby, so the descriptor fields that need those come from the owner
 * (AzureVoiceLiveOwnerFields). This module never makes one up.
 *
 * Nothing here logs, throws or emits a credential, provider error text, SDP
 * or audio: log lines and error messages are fixed text plus a short code.
 */
import { randomUUID } from 'crypto';
import { inspect } from 'util';
import { WebSocket } from 'ws';
import {
  VOICE_OFFER_MAX_CHARS, isVoiceMediaOffer, resolveVoice,
  type VoiceBackendEnd, type VoiceBackendInfo, type VoiceMediaOffer, type VoiceOption,
} from '../../../shared/voice';
import type {
  VoiceAnswerKind, VoiceBackend, VoiceBackendClosed, VoiceBackendSession, VoiceEvent, VoiceSessionSettings,
} from './backend';
import { delegationToolInstruction, voiceDelegationTool } from './voice-delegation';

/** The Voice Live API version of the WebRTC guide and the current reference. */
export const AZURE_VOICE_LIVE_API_VERSION = '2026-07-15';
/** The function the voice model calls to hand a request to Clubhouse. */
export const AZURE_DELEGATION_TOOL = 'ask_clubhouse';

const CALLS_PATH = '/voice-live/realtime/calls';
const CREATE_TIMEOUT_MS = 15_000;
/** How long the credential function may take. */
const CREDENTIAL_TIMEOUT_MS = 15_000;
/** How long after attach the data channel has to open before the call ends. */
const OPEN_TIMEOUT_MS = 15_000;
/** A larger frame ends the call: ws maxPayload closes the control socket, and parse() refuses it from the data channel. */
const EVENT_MAX_BYTES = 1024 * 1024;
const ID_MAX = 128;
const TEXT_MAX = 16 * 1024;
const ANSWER_TEXT_MAX_CHARS = 2_000;
/** Events held between create and attach. Past it the call ends: nothing held is dropped. */
const PENDING_MAX = 64;
/** Function call ids one call remembers, so none is delivered twice. Past it the call ends. */
const CALLS_MAX = 256;
/** Calls matching, waiting for words, or delivered and unanswered, at once. Past it the call ends. */
const OUTSTANDING_MAX = 8;
/** Transcripts one call remembers, so none repeats or grows after its final text. Past it the call ends. */
const ITEMS_MAX = 4096;
/** Transcripts streaming at once (deltas in, final text not yet). Past it the call ends. */
const STREAMS_MAX = 64;
/** Event ids one streaming transcript remembers, to drop a repeated delta. Past it the call ends. */
const STREAM_EVENTS_MAX = 4096;
/**
 * Finished responses one call remembers, with the calls each listed, so a
 * retired response can't be reused for a call it never listed. Past it the
 * call ends rather than forget one.
 */
const RESPONSES_MAX = 1024;
/** How long a call's two halves (arguments, and the response that lists it) have to meet. */
const CORRELATE_MS = 10_000;
/** How long a matched call waits for the person's words still coming. */
const WORDS_WAIT_MS = 10_000;
/** How long a response may stay unfinished before the next one is asked for anyway. */
const AZURE_RESPONSE_WAIT_MS = 15_000;
const REDACTED = '[redacted]';

// ---------------------------------------------------------------------------
// Credential

export type AzureVoiceCredentialKind = 'entra' | 'key';

/** Only this module can read a credential's value. */
const secrets = new WeakMap<AzureVoiceCredential, string>();

function hasControlCharacter(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const c = value.charCodeAt(i);
    if (c < 0x20 || c === 0x7f) return true;
  }
  return false;
}

/**
 * An Entra access token or a resource key, wrapped so it never prints.
 * Main's wiring makes one; only this module reads its value, for the one
 * header that needs it. Printing, inspecting or serializing it gives
 * "[redacted]", and it has no method or property that returns the value.
 */
export class AzureVoiceCredential {
  private constructor(readonly kind: AzureVoiceCredentialKind) {}

  /** A token for CLI v2 scope `https://ai.azure.com/.default`, sent as `Authorization: Bearer` (Clubhouse's sole auth path). */
  static entraToken(token: string): AzureVoiceCredential {
    return AzureVoiceCredential.wrap('entra', token);
  }

  /** The Foundry resource's key, sent as the `api-key` header. */
  static apiKey(key: string): AzureVoiceCredential {
    return AzureVoiceCredential.wrap('key', key);
  }

  private static wrap(kind: AzureVoiceCredentialKind, value: string): AzureVoiceCredential {
    const trimmed = typeof value === 'string' ? value.trim() : '';
    // A header value: no line breaks or other control characters.
    if (!trimmed || trimmed.length > 16 * 1024 || hasControlCharacter(trimmed)) {
      throw new TypeError('That Azure credential is not usable.');
    }
    const credential = new AzureVoiceCredential(kind);
    secrets.set(credential, trimmed);
    return Object.freeze(credential);
  }

  toString(): string { return REDACTED; }
  toJSON(): string { return REDACTED; }
  [inspect.custom](): string { return REDACTED; }
}

function authHeaders(credential: AzureVoiceCredential): Record<string, string> | null {
  const value = secrets.get(credential);
  if (!value) return null;
  return credential.kind === 'entra' ? { Authorization: `Bearer ${value}` } : { 'api-key': value };
}

// ---------------------------------------------------------------------------
// What the adapter states about itself

const voice = (id: string, label: string, detail: string): VoiceOption => Object.freeze({ id, label, detail });

/**
 * Voices this adapter sends, as `voice: { name, type: 'azure-standard' }`.
 * Only names Microsoft gives for a Voice Live session:
 * - `en-US-AvaNeural`: the WebRTC guide's own azure-standard default.
 * - `en-US-AvaMultilingualNeural`, `en-US-Ava:DragonHDLatestNeural` and
 *   `en-US-Harper:MAI-Voice-2-Flash`: the voice-live-how-to examples ("Audio
 *   output through Azure text to speech"), which the WebRTC guide's sample
 *   carries over ("If migrating from websocket to webrtc, you can use the
 *   same session config used in websocket"). HD voices are served only in
 *   southeastasia, centralindia, swedencentral, westeurope, eastus, eastus2
 *   and westus2; MAI-Voice-2-Flash is marked preview.
 *
 * Azure's wider catalog (600+ voices, and the MAI voices page's
 * `:MAI-Voice-2.1` and `:MAI-Voice-2.1-Flash` names) is not offered: no
 * Voice Live page gives those names for a Voice Live session.
 */
export const AZURE_VOICE_LIVE_VOICES: readonly VoiceOption[] = Object.freeze([
  voice('en-US-AvaNeural', 'Ava', 'English · U.S. · Azure neural voice'),
  voice('en-US-AvaMultilingualNeural', 'Ava (multilingual)', 'English · U.S. · Azure neural voice'),
  voice('en-US-Ava:DragonHDLatestNeural', 'Ava HD', 'English · U.S. · Azure HD voice, some regions only'),
  voice('en-US-Harper:MAI-Voice-2-Flash', 'Harper (MAI)', 'English · U.S. · MAI-Voice-2-Flash, preview'),
]);

/**
 * Everything the descriptor says that this adapter can state as fact. The
 * rest of VoiceBackendInfo (price, standby, key source) comes from the owner.
 */
export const AZURE_VOICE_LIVE_FACTS = Object.freeze({
  id: 'azure-voice-live',
  label: 'Azure Voice Live',
  voices: AZURE_VOICE_LIVE_VOICES,
  defaultVoice: 'en-US-AvaNeural',
  provider: 'Microsoft Azure (your subscription)',
  audioRecipient: 'Microsoft Azure',
  // From the shared delegation rules (voice-delegation.ts): gpt-realtime has no built-in delegation, so "delegate" is mapped to the tool here.
  delegationInstruction: delegationToolInstruction(AZURE_DELEGATION_TOOL),
  supportsAnnounce: false,
  // The opening greeting: one pre-generated line once the call's data channel is open (promptStart).
  supportsOpeningPrompt: true,
  supportsCancelSpeech: false,
} satisfies Partial<VoiceBackendInfo>);

/**
 * The descriptor fields this adapter can't state: Voice Live bills per token
 * (no price per minute is published), has no standby, and the sign-in or key
 * comes from the wiring. The owner supplies them, and must not supply a made-
 * up figure: the shared contract has no way to say "unknown" yet.
 */
export type AzureVoiceLiveOwnerFields = Omit<VoiceBackendInfo, keyof typeof AZURE_VOICE_LIVE_FACTS>;

/** How Voice Live bills, as Microsoft states it. Not a price. */
export const AZURE_VOICE_LIVE_BILLING = Object.freeze({
  unit: 'tokens',
  tiers: Object.freeze(['Pro', 'Standard', 'Lite']),
  perMinutePublished: false,
  source: 'https://learn.microsoft.com/en-us/azure/ai-services/speech-service/voice-live-faq ("Estimate by audio minutes; tokens are billing unit", read 2026-12-07)',
});

/**
 * The tool the voice model calls, in Voice Live's flat function shape. It
 * takes nothing: the person's words reach Clubhouse as their transcript. Its
 * name, description and parameters come from the shared delegation source
 * (voice-delegation.ts); only the wire shape is Azure's.
 */
const DELEGATION_TOOL = Object.freeze({ type: 'function', ...voiceDelegationTool(AZURE_DELEGATION_TOOL) });

// ---------------------------------------------------------------------------
// Configuration

/** What the wiring supplies from settings. Neither is a secret. */
export interface AzureVoiceLiveConfig {
  /** The Foundry resource endpoint, e.g. `https://<name>.services.ai.azure.com/`. */
  endpoint: string;
  /** The Voice Live `model`, e.g. `gpt-realtime`. */
  model: string;
}

const RESOURCE_HOST = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?\.(?:services\.ai\.azure\.com|cognitiveservices\.azure\.com)$/;
const MODEL = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

/**
 * The control socket's URL, or null when the config isn't usable. Only an
 * https Foundry or Cognitive Services resource host is accepted, so a
 * credential is never sent anywhere else.
 */
export function azureVoiceLiveCallsUrl(config: AzureVoiceLiveConfig): string | null {
  if (!config || typeof config.endpoint !== 'string' || typeof config.model !== 'string' || !MODEL.test(config.model)) return null;
  let url: URL;
  try {
    url = new URL(config.endpoint.trim());
  } catch {
    // telemetry-exempt: a malformed endpoint is a settings value, reported to the caller as not set up.
    return null;
  }
  const host = url.hostname.toLowerCase();
  if (url.protocol !== 'https:' || url.username || url.password || url.port || url.search || url.hash) return null;
  if (url.pathname !== '/' && url.pathname !== '') return null;
  if (!RESOURCE_HOST.test(host)) return null;
  return `wss://${host}${CALLS_PATH}?api-version=${AZURE_VOICE_LIVE_API_VERSION}&model=${encodeURIComponent(config.model)}`;
}

/**
 * The session settings sent with the offer. Transcription is
 * `mai-transcribe-2`: the reference lists it for every model, and the
 * overview says it is "available in all supported Voice Live resource
 * regions" (`azure-speech` is listed only for non-multimodal models).
 * Exported for tests.
 */
export function azureVoiceLiveSession(settings: VoiceSessionSettings): Record<string, unknown> {
  return {
    modalities: ['text', 'audio'],
    instructions: settings.instructions,
    voice: { name: resolveVoice(AZURE_VOICE_LIVE_FACTS, settings.voice), type: 'azure-standard' },
    turn_detection: { type: 'server_vad' },
    input_audio_transcription: { model: 'mai-transcribe-2' },
    tools: [DELEGATION_TOOL],
    // Explicit: the reference lists auto, none, required or a function, with no default. Auto lets the model
    // decide each turn, as GPT-Live's built-in delegation does; required would call it on small talk too.
    tool_choice: 'auto',
  };
}

/** The `rtc.call.sdp.create` event that starts the call. Exported for tests. */
export function azureVoiceLiveCallCreate(offerSdp: string, settings: VoiceSessionSettings): Record<string, unknown> {
  return { type: 'rtc.call.sdp.create', sdp_offer: offerSdp, session: azureVoiceLiveSession(settings) };
}

// ---------------------------------------------------------------------------
// Protocol

type Speaker = 'person' | 'voice';
/** `response.status` as the reference lists it once a response is done; anything else is 'other'. */
type ResponseStatus = 'completed' | 'cancelled' | 'incomplete' | 'failed' | 'other';
const RESPONSE_STATUSES: ReadonlySet<string> = new Set(['completed', 'cancelled', 'incomplete', 'failed']);

/** A function call as `response.done` lists it in `output`. `finished` only when the item's own status is `completed`. */
interface ResponseCall { callId: string; name: string; itemId?: string; finished: boolean }

type Parsed =
  | { type: 'answer'; sdp: string }
  | { type: 'bad_answer' }
  | { type: 'call_error'; code?: string }
  | { type: 'expires'; at: number }
  | { type: 'speech_started'; itemId: string }
  /** `key` is speaker, item and content part: one transcript's identity. */
  | { type: 'transcript'; speaker: Speaker; key: string; text: string; whole: boolean; eventId?: string }
  /** The person's transcription failed: those words will never come. */
  | { type: 'words_lost'; key: string }
  | { type: 'call_args'; callId: string; itemId: string; responseId: string; name?: string }
  | { type: 'response_done'; responseId: string; status: ResponseStatus; calls: ResponseCall[] }
  | { type: 'response_started' }
  /** The voice's audio for a response started or came. Only the response's id is kept, never the audio. */
  | { type: 'voice_audio'; responseId?: string }
  | { type: 'error'; code?: string }
  /** A frame that can't be read, or a known event missing what identifies it. `kind` is fixed text. */
  | { type: 'malformed'; kind: 'frame' | 'speech' | 'transcript' | 'call' | 'response' }
  | { type: 'ignored' };

type Channel = 'control' | 'data';

/**
 * Which channel each event may come from, as the WebRTC guide's tables route
 * them: `response.function_call_arguments.done` is in the control table only,
 * and `response.done` and speech in the data channel's only. Anything
 * elsewhere is dropped. Transcripts, `response.created` and the voice's
 * audio starting are not listed: they are read from either (see transcript()
 * and voiceAudio()).
 */
const ROUTES: ReadonlyMap<Parsed['type'], Channel> = new Map<Parsed['type'], Channel>([
  ['answer', 'control'],
  ['bad_answer', 'control'],
  ['call_error', 'control'],
  ['expires', 'control'],
  ['call_args', 'control'],
  ['error', 'control'],
  ['speech_started', 'data'],
  ['words_lost', 'data'],
  ['response_done', 'data'],
]);

type Json = Record<string, unknown>;
const isObj = (v: unknown): v is Json => !!v && typeof v === 'object' && !Array.isArray(v);
const isId = (v: unknown): v is string => typeof v === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(v);
const isName = (v: unknown): v is string => typeof v === 'string' && v.length > 0 && v.length <= ID_MAX;

/** A short error code, or nothing. The error's message is never kept: it can quote what was sent. */
function codeOf(error: unknown): string | undefined {
  const code = isObj(error) ? error.code : undefined;
  return typeof code === 'string' && /^[a-z0-9_]{1,96}$/.test(code) ? code : undefined;
}

/** A content part's index: absent is the first. Null when it is there but not an index. */
function partOf(v: unknown): number | null {
  if (v === undefined) return 0;
  return typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= 1024 ? v : null;
}

function parseTranscript(type: string, e: Json): Parsed {
  const whole = type.endsWith('.completed') || type.endsWith('.done');
  const value = whole ? e.transcript : e.delta;
  const part = partOf(e.content_index);
  // event_id: optional on every server event (the SDK's ServerEvent.eventId?), absent from the
  // reference's tables for these events. When a frame has one it must be usable; it tells a repeated
  // delta from the same words said again.
  if (!isId(e.item_id) || part === null || typeof value !== 'string' || value.length > TEXT_MAX
    || (e.event_id !== undefined && !isId(e.event_id))) return { type: 'malformed', kind: 'transcript' };
  const speaker: Speaker = type.startsWith('conversation.') ? 'person' : 'voice';
  return {
    type: 'transcript', speaker, key: `${speaker}:${e.item_id}:${part}`, text: value, whole,
    ...(e.event_id !== undefined && { eventId: e.event_id as string }),
  };
}

function parseResponseDone(e: Json): Parsed {
  const response = e.response;
  if (!isObj(response) || !isId(response.id) || typeof response.status !== 'string') return { type: 'malformed', kind: 'response' };
  const status = RESPONSE_STATUSES.has(response.status) ? response.status as ResponseStatus : 'other';
  const output = response.output === undefined ? [] : response.output;
  if (!Array.isArray(output)) return { type: 'malformed', kind: 'response' };
  const calls: ResponseCall[] = [];
  for (const item of output) {
    if (!isObj(item) || item.type !== 'function_call') continue;
    // The reference's response item lists call_id and name; an item id, when given, must match too.
    // An id or status that is present must be usable (null included): otherwise the frame is malformed.
    if (!isId(item.call_id) || !isName(item.name) || (item.id !== undefined && !isId(item.id))
      || (item.status !== undefined && typeof item.status !== 'string')) return { type: 'malformed', kind: 'response' };
    calls.push({
      // The SDK's ResponseFunctionCallItem has a required status (ResponseItemStatus: in_progress,
      // completed, incomplete). Missing, unknown or unfinished: not finished, so the call is withheld.
      callId: item.call_id, name: item.name, finished: item.status === 'completed',
      ...(item.id !== undefined && { itemId: item.id as string }),
    });
  }
  return { type: 'response_done', responseId: response.id, status, calls };
}

function parse(raw: Buffer | ArrayBuffer | Buffer[] | string): Parsed {
  let e: unknown;
  try {
    // A string's UTF-8 size is at least its length, so a long one is refused before it is copied.
    if (typeof raw === 'string' && raw.length > EVENT_MAX_BYTES) return { type: 'malformed', kind: 'frame' };
    const buf = Array.isArray(raw) ? Buffer.concat(raw) : typeof raw === 'string' ? Buffer.from(raw, 'utf8') : Buffer.from(raw as ArrayBuffer);
    if (buf.byteLength > EVENT_MAX_BYTES) return { type: 'malformed', kind: 'frame' };
    e = JSON.parse(buf.toString('utf8'));
  } catch {
    // telemetry-exempt: reported as malformed with fixed text; the frame's text could quote anything.
    return { type: 'malformed', kind: 'frame' };
  }
  if (!isObj(e) || typeof e.type !== 'string') return { type: 'malformed', kind: 'frame' };
  const type = e.type;
  switch (type) {
    case 'rtc.call.sdp.created': {
      const sdp = e.sdp_answer;
      return typeof sdp === 'string' && sdp.startsWith('v=0') && sdp.length <= VOICE_OFFER_MAX_CHARS ? { type: 'answer', sdp } : { type: 'bad_answer' };
    }
    case 'rtc.call.error':
      return { type: 'call_error', code: codeOf(e.error) };
    case 'session.created':
    case 'session.updated': {
      const at = isObj(e.session) ? e.session.expires_at : undefined;
      return typeof at === 'number' && Number.isFinite(at) && at > 0 ? { type: 'expires', at } : { type: 'ignored' };
    }
    case 'input_audio_buffer.speech_started':
      // item_id: "The ID of the user message item created when speech stops." Without it the words
      // can't be tied to a delegation, so the call ends rather than deliver one before them.
      return isId(e.item_id) ? { type: 'speech_started', itemId: e.item_id } : { type: 'malformed', kind: 'speech' };
    case 'conversation.item.input_audio_transcription.failed': {
      // In the reference (item_id, content_index, error); the error is never read.
      const part = partOf(e.content_index);
      return isId(e.item_id) && part !== null ? { type: 'words_lost', key: `person:${e.item_id}:${part}` } : { type: 'malformed', kind: 'transcript' };
    }
    case 'conversation.item.input_audio_transcription.delta':
    case 'conversation.item.input_audio_transcription.completed':
    case 'response.audio_transcript.delta':
    case 'response.audio_transcript.done':
      return parseTranscript(type, e);
    case 'response.function_call_arguments.done': {
      // The arguments are the model's own text and are never read. The reference lists response_id,
      // item_id and call_id; `name` is only in the SDK's type, so it is checked when present and the
      // call's name is taken from its response instead.
      if (!isId(e.call_id) || !isId(e.item_id) || !isId(e.response_id) || (e.name !== undefined && !isName(e.name))) return { type: 'malformed', kind: 'call' };
      return { type: 'call_args', callId: e.call_id, itemId: e.item_id, responseId: e.response_id, ...(e.name !== undefined && { name: e.name as string }) };
    }
    case 'response.done':
      return parseResponseDone(e);
    case 'response.created':
      return { type: 'response_started' };
    case 'response.audio.delta':
    case 'response.output_audio.delta':
    case 'output_audio_buffer.started':
      // Real output audio (#5720): a response that only calls a tool has none. These were ignored
      // before, so an unusable id is dropped rather than ending the call; the audio is never read.
      return { type: 'voice_audio', ...(isId(e.response_id) && { responseId: e.response_id }) };
    case 'error':
      return { type: 'error', code: codeOf(e.error) };
    default:
      // Other audio and response lifecycle events, rate limits, warnings and anything new: not acted on.
      return { type: 'ignored' };
  }
}

/** Cut to at most `max` UTF-16 units without splitting a surrogate pair. */
function cutText(value: string, max: number): string {
  if (value.length <= max) return value;
  const high = value.charCodeAt(max - 1);
  return value.slice(0, high >= 0xd800 && high <= 0xdbff ? max - 1 : max);
}

// ---------------------------------------------------------------------------
// Session

export type AzureVoiceLiveErrorCode =
  | 'off' | 'not_supported' | 'no_key' | 'bad_offer' | 'create_failed' | 'bad_answer' | 'attach_failed' | 'not_attached'
  | 'bad_delegation' | 'send_failed' | 'answer_uncertain';

/** Fixed text only, and never a cause: an upstream error could quote a header. */
export class AzureVoiceLiveError extends Error {
  constructor(readonly code: AzureVoiceLiveErrorCode, message: string) {
    super(message);
    this.name = 'AzureVoiceLiveError';
  }
}

const NOT_STARTED = "Azure didn't start voice. Check the endpoint, model and sign-in in Settings.";
const ENDED_EARLY = 'The voice connection closed before the call started.';

/** The part of a `ws` socket the session uses, so tests can stand in. */
export interface AzureVoiceLiveSocket {
  on(event: 'open', listener: () => void): unknown;
  on(event: 'message', listener: (data: Buffer | ArrayBuffer | Buffer[]) => void): unknown;
  on(event: 'close', listener: (code: number) => void): unknown;
  on(event: 'error', listener: (err: Error) => void): unknown;
  send(data: string): void;
  close(code?: number): void;
}

/**
 * Proposed: the renderer's `voice-live-events` data channel for one call,
 * reached from main. Its owner builds it (renderer, IPC and the media
 * contract are theirs); this adapter only reads frames from it and sends
 * frames on it. What the owner's port must guarantee (frame size, order,
 * bounded queues, one call per port) is in docs/azure-voice-live-setup.md.
 */
export interface AzureVoiceLiveDataChannel {
  /** The channel opened. Fires at once if it already is. */
  onOpen(listener: () => void): () => void;
  /** Each text frame the renderer receives on the data channel, unchanged and in order. */
  onFrame(listener: (frame: string) => void): () => void;
  /** Send one text frame on the data channel. Throws, having sent nothing, when it can't take it now. */
  send(frame: string): void;
  /**
   * The channel closed, failed to open, or the renderer holding it went
   * away. Fires at once if that already happened.
   */
  onClosed(listener: () => void): () => void;
  /**
   * Stop relaying, called once when the call ends or its start is refused.
   * It stops frames between main and the renderer only: closing the peer
   * connection and the microphone is the owner's.
   */
  close(): void;
}

export type AzureVoiceLiveLog = (level: 'info' | 'warn', message: string, meta?: Record<string, string | number>) => void;

export interface AzureVoiceLiveDeps {
  /** The descriptor fields this adapter can't state. See AzureVoiceLiveOwnerFields. */
  ownerFields: AzureVoiceLiveOwnerFields;
  /** Endpoint and model from settings; null when Azure voice isn't set up (or voice is off). */
  config: () => AzureVoiceLiveConfig | null;
  /** Main only: a wrapped Entra token or key, or null when neither is found. Called once per create. */
  credential: () => Promise<AzureVoiceCredential | null>;
  /**
   * The data channel for the call this offer starts. Until its owner builds
   * one, leave it out: create() then refuses with not_supported.
   */
  dataChannel?: (media: VoiceMediaOffer) => AzureVoiceLiveDataChannel | null;
  /** Opens the control socket; a test stands in. */
  connect?: (url: string, headers: Record<string, string>) => AzureVoiceLiveSocket;
  /** Fixed messages and short codes only. Defaults to nothing. */
  log?: AzureVoiceLiveLog;
  now?: () => number;
  /** Runs held events after attach; a test runs them by hand. */
  defer?: (run: () => void) => void;
}

function defaultConnect(url: string, headers: Record<string, string>): AzureVoiceLiveSocket {
  return new WebSocket(url, { headers, handshakeTimeout: CREATE_TIMEOUT_MS, maxPayload: EVENT_MAX_BYTES }) as unknown as AzureVoiceLiveSocket;
}

type State = 'connecting' | 'created' | 'attached' | 'closed';

/**
 * One function call's progress toward a delegation. Kept for the whole call
 * (up to CALLS_MAX), so a repeat of any call id is never delivered again.
 *
 * - correlating: waiting for both halves: the control channel's arguments
 *   frame and the data channel's `response.done` that lists the call.
 * - gated: matched, waiting for the person's words before it to finish.
 * - open: delivered; waiting for a final answer.
 * - done: answered, withheld or refused. Never delivered again.
 */
interface CallRecord {
  readonly id: string;
  stage: 'correlating' | 'gated' | 'open' | 'done';
  args?: { itemId: string; responseId: string; name?: string };
  listed?: { responseId: string; status: ResponseStatus; name: string; itemId?: string };
  /** Person transcripts that must finish first. */
  waitFor?: Set<string>;
  timer?: ReturnType<typeof setTimeout>;
}

/** A transcript's progress: heard (speech started, or empty deltas), streaming (words went out), final (whole text in). */
type ItemState = 'heard' | 'streaming' | 'final';

class AzureVoiceLiveSession implements VoiceBackendSession {
  private state: State = 'connecting';
  private socket: AzureVoiceLiveSocket | null = null;
  private channel: AzureVoiceLiveDataChannel | null;
  private readonly unsubscribe: Array<() => void> = [];
  private opened = false;
  private openTimer: ReturnType<typeof setTimeout> | undefined;
  /** Settles a start still in progress when the call ends. */
  private abortStart: (() => void) | null = null;
  /** Wrong-channel kinds already logged, so a stream of them logs once. */
  private readonly misrouted = new Set<string>();
  private sdp = '';
  private expiresAt: number | undefined;
  /** Events before attach, delivered just after it; null once delivered. */
  private pending: VoiceEvent[] | null = [];
  private readonly calls = new Map<string, CallRecord>();
  /** Calls not yet done (correlating, gated or open). */
  private outstanding = 0;
  /** Matched calls waiting for words, in the order they matched. */
  private readonly gated: string[] = [];
  /** Every response done in this call, with the calls it listed: kept until the end, never dropped. */
  private readonly responses = new Map<string, { status: ResponseStatus; listed: ReadonlySet<string> }>();
  private readonly items = new Map<string, ItemState>();
  /** Person transcripts heard or streaming, not yet final. */
  private readonly unfinished = new Set<string>();
  /** Transcripts streaming now: their words so far and the event ids already taken. Gone once final. */
  private readonly streams = new Map<string, { text: string; events: Set<string> }>();
  /** The channel each streaming transcript's deltas come from. */
  private readonly deltaFrom = new Map<string, Channel>();
  /** A response is being made: asking for another now would be refused. */
  private responding = false;
  private respondTimer: ReturnType<typeof setTimeout> | undefined;
  /** Asked for while one was being made: the final answer's response, or else the latest interim line. */
  private finalDue = false;
  private interimDue: Record<string, unknown> | null = null;
  /** The last response asked for, kept to ask again if Azure says one was still active. */
  private lastAsked: Record<string, unknown> | null = null;
  /** The current response's voice has started (#5720); cleared when Azure creates the next response. */
  private voiced = false;
  /** The id of the last response whose voice started, when its audio named one. */
  private voicedResponse: string | null = null;
  /** The opening greeting, waiting for the data channel to open and for the person not to have spoken first. */
  private openingLine: string | null = null;
  private opening = false;
  private repeatLogged = false;
  private voiceDiffLogged = false;
  private readonly eventListeners = new Set<(event: VoiceEvent) => void>();
  private readonly closedListeners = new Set<(closed: VoiceBackendClosed) => void>();
  private closedWith: VoiceBackendClosed | null = null;
  private markEnded: () => void = () => undefined;
  /** Settles when the call ends, however it ends. */
  readonly ended = new Promise<void>((resolve) => { this.markEnded = resolve; });

  constructor(readonly id: string, channel: AzureVoiceLiveDataChannel, private readonly deps: AzureVoiceLiveDeps) {
    this.channel = channel;
    try {
      this.follow(channel.onFrame((frame) => {
        if (this.state !== 'closed') this.receive(parse(frame), 'data');
      }));
      this.follow(channel.onOpen(() => {
        this.opened = true;
        if (this.openTimer) clearTimeout(this.openTimer);
        this.sayOpening();
      }));
      // Without the data channel there are no transcripts and no answers: the call ends.
      this.follow(channel.onClosed(() => this.end('connection_lost')));
    } catch {
      // telemetry-exempt: logged with fixed text; a channel that can't be followed ends the call before it starts.
      this.log('warn', 'Azure Voice Live data channel could not be followed');
      this.end('connection_lost');
    }
  }

  get answerSdp(): string { return this.sdp; }
  get isClosed(): boolean { return this.state === 'closed'; }

  /** Keep an unsubscribe, or run it now if the call already ended while subscribing. */
  private follow(off: () => void): void {
    if (this.state !== 'closed') { this.unsubscribe.push(off); return; }
    try { off(); } catch { /* telemetry-exempt: the call is over; a failed unsubscribe changes nothing. */ }
  }

  private log(level: 'info' | 'warn', message: string, meta?: Record<string, string | number>): void {
    try {
      this.deps.log?.(level, message, meta);
    } catch {
      // telemetry-exempt: the wiring's logger failed; the call's state must not depend on it.
    }
  }

  private now(): number { return (this.deps.now ?? Date.now)(); }

  /** End a call refused before its start: no credential, so nothing was opened. */
  abandon(): void { this.end('other'); }

  /**
   * Open the control socket and exchange SDP. Resolves once the answer is in;
   * rejects at once if the call ends first, however it ends.
   */
  connect(url: string, headers: Record<string, string>, createEvent: Record<string, unknown>): Promise<void> {
    const started = this.now();
    return new Promise<void>((resolve, reject) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const fail = (code: 'create_failed' | 'bad_answer', why: string, message: string, providerCode?: string): void => {
        if (settled) return;
        settled = true;
        this.abortStart = null;
        if (timer) clearTimeout(timer);
        this.log('warn', `Azure Voice Live call not started: ${why}`, { durationMs: this.now() - started, ...(providerCode !== undefined ? { code: providerCode } : {}) });
        this.end('connection_lost');
        reject(new AzureVoiceLiveError(code, message));
      };
      // The data channel already went away (or couldn't be followed): nothing is opened.
      if (this.state === 'closed') { fail('create_failed', 'ended before connecting', ENDED_EARLY); return; }
      this.abortStart = () => fail('create_failed', 'ended while connecting', ENDED_EARLY);
      let socket: AzureVoiceLiveSocket;
      try {
        socket = (this.deps.connect ?? defaultConnect)(url, headers);
      } catch {
        // telemetry-exempt: logged by fail() with fixed text; the thrown text could quote a header.
        fail('create_failed', 'could not connect', NOT_STARTED);
        return;
      }
      if (settled) {
        // The call ended while the socket was being made: it is closed, never written to. ws reports a
        // close mid-handshake as an error, so a listener takes it.
        try { socket.on('error', () => undefined); } catch { /* telemetry-exempt: the close below still runs; nothing was sent. */ }
        try { socket.close(1000); } catch { /* telemetry-exempt: the start already failed; nothing was sent. */ }
        return;
      }
      this.socket = socket;
      timer = setTimeout(() => fail('create_failed', 'timed out', NOT_STARTED), CREATE_TIMEOUT_MS);
      try {
        // The error listener goes first: ws reports a socket closed mid-handshake as an error.
        socket.on('error', () => { if (!settled) fail('create_failed', 'connection failed', NOT_STARTED); });
        socket.on('close', () => {
          if (!settled) { fail('create_failed', 'closed before answering', NOT_STARTED); return; }
          const expired = this.expiresAt !== undefined && this.now() >= this.expiresAt * 1000;
          this.end(expired ? 'expired' : 'connection_lost');
        });
        socket.on('open', () => {
          // Fenced: an open after the start failed, or the call ended, writes nothing.
          if (settled || this.state === 'closed') return;
          try {
            socket.send(JSON.stringify(createEvent));
          } catch {
            // telemetry-exempt: logged by fail() with fixed text.
            fail('create_failed', 'offer not sent', NOT_STARTED);
          }
        });
        socket.on('message', (data) => {
          if (this.state === 'closed') return;
          const event = parse(data);
          if (!settled) {
            if (event.type === 'answer') {
              settled = true;
              this.abortStart = null;
              if (timer) clearTimeout(timer);
              this.sdp = event.sdp;
              this.state = 'created';
              this.log('info', 'Azure Voice Live call created', { durationMs: this.now() - started });
              resolve();
              return;
            }
            if (event.type === 'bad_answer') { fail('bad_answer', 'unusable answer', 'Azure answered without a usable voice call.'); return; }
            if (event.type === 'call_error' || event.type === 'error') { fail('create_failed', 'refused', NOT_STARTED, event.code); return; }
          }
          this.receive(event, 'control');
        });
      } catch {
        // telemetry-exempt: logged by fail() with fixed text; fail() closes the socket.
        fail('create_failed', 'could not listen', NOT_STARTED);
      }
    });
  }

  attach(): Promise<void> {
    if (this.state !== 'created') return Promise.reject(new AzureVoiceLiveError('attach_failed', 'This voice call is not waiting to attach.'));
    this.state = 'attached';
    // A channel that never opens would leave the call deaf and mute: it ends instead.
    if (!this.opened) {
      this.openTimer = setTimeout(() => {
        if (!this.opened) {
          this.log('warn', 'Azure Voice Live data channel did not open');
          this.end('connection_lost');
        }
      }, OPEN_TIMEOUT_MS);
    }
    // Held events go out once the caller has subscribed, which it does right after attach.
    const defer = this.deps.defer ?? ((run: () => void): void => { setImmediate(run); });
    defer(() => this.flush());
    return Promise.resolve();
  }

  onEvent(listener: (event: VoiceEvent) => void): () => void {
    if (this.state === 'closed') return () => undefined;
    this.eventListeners.add(listener);
    return () => { this.eventListeners.delete(listener); };
  }

  /** A listener added after the end hears that end at once, once. */
  onClosed(listener: (closed: VoiceBackendClosed) => void): () => void {
    const closed = this.closedWith;
    if (closed) {
      try { listener(closed); } catch { /* telemetry-exempt: a closed listener's failure can't change the outcome. */ }
      return () => undefined;
    }
    this.closedListeners.add(listener);
    return () => { this.closedListeners.delete(listener); };
  }

  answer(delegationId: string, content: string, kind: VoiceAnswerKind): void {
    if (this.state !== 'attached') throw new AzureVoiceLiveError('not_attached', 'Voice controls are not connected.');
    const record = this.calls.get(delegationId);
    if (!record || record.stage !== 'open') throw new AzureVoiceLiveError('bad_delegation', 'That request is not open.');
    const said = cutText(content, ANSWER_TEXT_MAX_CHARS);
    if (kind === 'interim') {
      const frame = {
        type: 'response.create',
        response: { pre_generated_assistant_message: { type: 'message', role: 'assistant', content: [{ type: 'text', text: said }] } },
      };
      if (this.responding) { this.interimDue = frame; return; }
      this.sendOrEnd(frame);
      this.asked(frame);
      return;
    }
    this.sendOrEnd({ type: 'conversation.item.create', item: { type: 'function_call_output', call_id: delegationId, output: said } });
    // The output is with Azure now: the request is done, whatever happens next, and is never sent again.
    this.settle(record);
    // An interim line still waiting is stale once the answer is in.
    this.interimDue = null;
    if (this.responding) { this.finalDue = true; return; }
    if (!this.askForAnswer()) throw new AzureVoiceLiveError('answer_uncertain', 'Only part of that answer reached Azure, so the call ended instead of repeating it.');
  }

  /** Ask Azure to speak the answer it was just given. False, with the call ended, when that couldn't be sent. */
  private askForAnswer(): boolean {
    const frame = { type: 'response.create' };
    if (this.put(frame)) { this.asked(frame); return true; }
    this.log('warn', 'Azure Voice Live answer only partly sent; ending the call');
    this.deliver({ type: 'error', code: 'answer_uncertain' });
    this.end('other');
    return false;
  }

  private asked(frame: Record<string, unknown>): void {
    this.lastAsked = frame;
    this.busy();
  }

  private busy(): void {
    this.responding = true;
    if (this.respondTimer) clearTimeout(this.respondTimer);
    this.respondTimer = setTimeout(() => this.idle(), AZURE_RESPONSE_WAIT_MS);
  }

  /** No response is being made now: what waited is asked for, the answer first. */
  private idle(): void {
    if (this.respondTimer) clearTimeout(this.respondTimer);
    this.respondTimer = undefined;
    this.responding = false;
    if (this.state !== 'attached') return;
    if (this.finalDue) {
      this.finalDue = false;
      this.askForAnswer();
    } else if (this.interimDue) {
      const frame = this.interimDue;
      this.interimDue = null;
      if (this.put(frame)) this.asked(frame);
    }
  }

  /** Azure refused a response because one was active: what was asked waits for it to finish. */
  private askAgain(): void {
    const frame = this.lastAsked;
    this.lastAsked = null;
    if (!frame) return;
    if ('response' in frame) this.interimDue ??= frame; else this.finalDue = true;
    this.busy();
  }

  /**
   * Open the call with `spoken`, once: a pre-generated line (no model
   * inference), sent when the data channel is open so the first words aren't
   * lost, and dropped if the person speaks first. A failure to send never ends
   * the call.
   */
  promptStart(_instruction: string, spoken?: string): void {
    if (this.opening || this.state === 'closed' || !spoken) return;
    this.opening = true;
    this.openingLine = cutText(spoken, ANSWER_TEXT_MAX_CHARS);
    this.sayOpening();
  }

  private sayOpening(): void {
    const text = this.openingLine;
    if (text === null || !this.opened || this.state !== 'attached') return;
    this.openingLine = null;
    if (this.responding) return;
    const frame = {
      type: 'response.create',
      response: { pre_generated_assistant_message: { type: 'message', role: 'assistant', content: [{ type: 'text', text }] } },
    };
    if (this.put(frame)) {
      this.asked(frame);
      this.log('info', 'Azure Voice Live opening greeting sent', { chars: text.length });
    }
  }

  /** New instructions for the rest of the call (a 1:1 call that became a group call). Never ends the call. */
  updateInstructions(instructions: string): boolean {
    if (this.state !== 'attached') return false;
    const sent = this.put({ type: 'session.update', session: { instructions } });
    this.log(sent ? 'info' : 'warn', sent ? 'Azure Voice Live instructions updated' : 'Azure Voice Live instructions update not sent', { chars: instructions.length });
    return sent;
  }

  close(): Promise<VoiceBackendClosed> {
    if (this.state !== 'closed') this.end('requested');
    return Promise.resolve(this.closedWith ?? { reason: 'requested' });
  }

  /**
   * One client event on the control socket. False when it wasn't taken: the
   * socket threw or the call isn't attached.
   */
  private put(event: Record<string, unknown>): boolean {
    const socket = this.socket;
    if (this.state !== 'attached' || !socket) return false;
    try {
      socket.send(JSON.stringify(event));
      return true;
    } catch {
      // telemetry-exempt: the caller logs fixed text and reports a fixed code; the socket's error text is never kept.
      return false;
    }
  }

  /** Send, or end the call and throw a fixed code: nothing of this event went out. */
  private sendOrEnd(event: Record<string, unknown>): void {
    if (this.state !== 'attached' || !this.socket) throw new AzureVoiceLiveError('not_attached', 'Voice controls are not connected.');
    if (this.put(event)) return;
    this.log('warn', 'Azure Voice Live control socket did not take a frame; ending the call');
    this.end('connection_lost');
    throw new AzureVoiceLiveError('send_failed', 'The voice connection could not take that, so the call ended.');
  }

  private receive(event: Parsed, from: Channel): void {
    if (this.state === 'closed' || event.type === 'ignored') return;
    if (event.type === 'malformed') {
      // Dropping it could lose a transcript's end or a call's identity: the call ends instead.
      this.log('warn', 'Azure Voice Live frame not usable; ending the call', { channel: from, kind: event.kind });
      this.end('other');
      return;
    }
    const route = ROUTES.get(event.type);
    if (route !== undefined && route !== from) {
      // Not where the WebRTC guide routes it: dropped, so nothing arrives twice or from an unchecked source.
      const kind = `${from}:${event.type}`;
      if (!this.misrouted.has(kind)) {
        this.misrouted.add(kind);
        this.log('warn', 'Azure Voice Live event on an unexpected channel', { channel: from, kind: event.type });
      }
      return;
    }
    switch (event.type) {
      case 'expires':
        this.expiresAt = event.at;
        return;
      case 'speech_started':
        this.speechStarted(event.itemId);
        return;
      case 'transcript':
        this.transcript(from, event.speaker, event.key, event.text, event.whole, event.eventId);
        return;
      case 'words_lost':
        this.wordsLost(event.key);
        return;
      case 'call_args':
        this.callArgs(event.callId, { itemId: event.itemId, responseId: event.responseId, ...(event.name !== undefined && { name: event.name }) });
        return;
      case 'response_done':
        // Idle first: what this response delegates may answer at once, and starts the next one.
        this.lastAsked = null;
        this.idle();
        this.responseDone(event.responseId, event.status, event.calls);
        return;
      case 'response_started':
        this.voiced = false;
        this.busy();
        return;
      case 'voice_audio':
        this.voiceAudio(event.responseId);
        return;
      case 'error':
      case 'call_error':
        this.log('warn', 'Azure Voice Live error event', event.code ? { code: event.code } : undefined);
        this.deliver(event.code ? { type: 'error', code: event.code } : { type: 'error' });
        // OpenAI's code is conversation_already_has_active_response; Azure's reference names none, so any code about an active response counts. Otherwise the wait timer asks.
        if (event.code && /response/i.test(event.code) && /active|already|in_progress/i.test(event.code)) this.askAgain();
        return;
      default:
        // A second answer after the start: nothing to do.
        return;
    }
  }

  /**
   * The voice started speaking a response: `voice_started` once per response
   * (#5720), whichever of its audio events comes first. A response's id, when
   * the event names one, keeps a late event (the output buffer starting after
   * response.done) from counting twice.
   */
  private voiceAudio(responseId: string | undefined): void {
    if (responseId !== undefined ? responseId === this.voicedResponse || (this.voiced && this.voicedResponse === null) : this.voiced) return;
    this.voiced = true;
    this.voicedResponse = responseId ?? null;
    this.deliver({ type: 'voice_started' });
  }

  // --- Transcripts -----------------------------------------------------------

  /** Record a transcript's state. False, with the call ended, when there's no room left to remember it. */
  private track(key: string, next: ItemState): boolean {
    if (!this.items.has(key) && this.items.size >= ITEMS_MAX) { this.overflow('transcripts'); return false; }
    this.items.set(key, next);
    if (key.startsWith('person:')) {
      if (next === 'final') this.unfinished.delete(key); else this.unfinished.add(key);
    }
    return true;
  }

  private speechStarted(itemId: string): void {
    // Input audio has one content part; its transcript arrives as content_index 0.
    const key = `person:${itemId}:0`;
    if (this.items.has(key)) return; // A repeat, or speech for words already in.
    // They spoke first: the greeting would talk over them.
    this.openingLine = null;
    if (!this.track(key, 'heard')) return;
    this.deliver({ type: 'speech_started', utterance: key });
  }

  /**
   * Those words will never come. A call waiting for them, or still matching
   * (its response may have started before they were lost), would go to
   * Clubhouse without them, so the call ends. Later calls don't wait on them.
   */
  private wordsLost(key: string): void {
    if (this.items.get(key) === 'final') return;
    this.streams.delete(key);
    if (!this.track(key, 'final')) return;
    for (const record of this.calls.values()) {
      if (record.stage === 'correlating' || (record.stage === 'gated' && record.waitFor?.has(key))) {
        this.refuse(null, 'words lost');
        return;
      }
    }
  }

  /**
   * One transcript event. Deltas are identified by event_id when the frame
   * has one: a repeat is dropped, while the same words in a new event are
   * kept. Without an event_id a repeated delta can't be told from words said
   * twice, so it is passed on, and the final-text check below is what
   * detects it, after the fact: nothing already passed on is recalled.
   */
  private transcript(from: Channel, speaker: Speaker, key: string, words: string, whole: boolean, eventId: string | undefined): void {
    const was = this.items.get(key);
    // After a transcript's final text: a repeat, or a late delta. Dropped.
    if (was === 'final') return;
    if (!whole) {
      // The other channel's copy of a delta would say the words twice. Either channel's final text counts.
      const source = this.deltaFrom.get(key);
      if (source !== undefined && source !== from) return;
      let stream = this.streams.get(key);
      if (!stream) {
        if (this.streams.size >= STREAMS_MAX) { this.overflow('streaming transcripts'); return; }
        stream = { text: '', events: new Set<string>() };
        this.streams.set(key, stream);
        this.deltaFrom.set(key, from);
      }
      if (eventId !== undefined) {
        if (stream.events.has(eventId)) {
          if (!this.repeatLogged) { this.repeatLogged = true; this.log('warn', 'Azure Voice Live repeated transcript event dropped'); }
          return;
        }
        if (stream.events.size >= STREAM_EVENTS_MAX) { this.overflow('transcript events'); return; }
        stream.events.add(eventId);
      }
      if (stream.text.length + words.length > TEXT_MAX) { this.overflow('transcript text'); return; }
      stream.text += words;
      // Streaming once words have gone out; an empty delta only says words are coming.
      if (!this.track(key, words || was === 'streaming' ? 'streaming' : 'heard')) return;
      if (words) this.deliver({ type: 'transcript', speaker, delta: words, ...(speaker === 'person' && { utterance: key }) });
      return;
    }
    const streamed = this.streams.get(key)?.text ?? '';
    this.streams.delete(key);
    this.deltaFrom.delete(key);
    if (!this.track(key, 'final')) return;
    if (was !== 'streaming') {
      // Whole text only when its words never came as deltas.
      if (words) this.deliver({ type: 'transcript', speaker, delta: words, ...(speaker === 'person' && { utterance: key }) });
    } else if (streamed.trim() !== words.trim()) {
      // The final text isn't what the deltas said: a delta was lost, repeated or revised. For the
      // person the call ends, which withholds only a delegation still gated on these words; deltas and
      // delegations already passed on are not recalled. The voice's own words are only shown.
      if (speaker === 'person') {
        this.log('warn', "Azure Voice Live person's final words differ from their deltas; ending the call");
        this.end('other');
        return;
      }
      if (!this.voiceDiffLogged) { this.voiceDiffLogged = true; this.log('warn', "Azure Voice Live voice's final words differ from their deltas"); }
    }
    if (speaker === 'person') this.wordsIn(key);
  }

  // --- Delegations -----------------------------------------------------------
  //
  // A delegation is delivered only when both halves agree: the control
  // channel's `response.function_call_arguments.done` (call_id, item_id,
  // response_id) and the data channel's `response.done` for that response,
  // completed, listing a function_call with that call_id named ask_clubhouse.
  // Arguments alone are not enough: they can come from a response that is
  // later cancelled or left incomplete.

  /** A new call's record, or null (call ended) when the call has no room for it. */
  private admit(callId: string, stage: CallRecord['stage']): CallRecord | null {
    // Never forget a call id to make room: the call ends first, so no id is delivered twice.
    if (this.calls.size >= CALLS_MAX) { this.overflow('requests'); return null; }
    if (stage !== 'done' && this.outstanding >= OUTSTANDING_MAX) { this.overflow('open requests'); return null; }
    const record: CallRecord = { id: callId, stage };
    this.calls.set(callId, record);
    if (stage !== 'done') {
      this.outstanding++;
      record.timer = setTimeout(() => {
        if (record.stage !== 'correlating') return;
        this.settle(record);
        this.log('warn', 'Azure Voice Live request never matched its response; ending the call');
        this.end('other');
      }, CORRELATE_MS);
    }
    return record;
  }

  /** Done, for good: answered, withheld or refused. */
  private settle(record: CallRecord): void {
    if (record.timer) clearTimeout(record.timer);
    record.timer = undefined;
    record.waitFor = undefined;
    // After the end the tables are already cleared and the count is zero.
    if (record.stage !== 'done' && this.state !== 'closed') this.outstanding--;
    record.stage = 'done';
  }

  private refuse(record: CallRecord | null, why: 'unknown name' | 'not listed' | 'mismatch' | 'words lost' | 'response reused'): void {
    if (record) this.settle(record);
    this.log('warn', 'Azure Voice Live request refused; ending the call', { why });
    this.end('other');
  }

  private callArgs(callId: string, args: NonNullable<CallRecord['args']>): void {
    const known = this.calls.get(callId);
    // A repeat of a call's arguments is dropped, whatever stage the call is at.
    if (known?.args || (known && known.stage !== 'correlating')) return;
    if (args.name !== undefined && args.name !== AZURE_DELEGATION_TOOL) { this.refuse(known ?? null, 'unknown name'); return; }
    const record = known ?? this.admit(callId, 'correlating');
    if (!record) return;
    record.args = args;
    this.correlate(record);
  }

  private responseDone(responseId: string, status: ResponseStatus, calls: ResponseCall[]): void {
    const retired = this.responses.get(responseId);
    if (retired) {
      // A repeat is dropped. A retired response that now says something else (another status, or a
      // call it never listed) is being reused: nothing it lists can be trusted, so the call ends.
      if (retired.status !== status || calls.some((call) => !retired.listed.has(call.callId))) this.refuse(null, 'response reused');
      return;
    }
    // Never forget a response to make room: the call ends first, so none can be reused.
    if (this.responses.size >= RESPONSES_MAX) { this.overflow('responses'); return; }
    // Each listed id is the call record's own string, so all responses' lists refer to at most
    // CALLS_MAX distinct id strings. Memberships are bounded separately: up to RESPONSES_MAX lists of
    // at most CALLS_MAX entries each.
    const listed = new Set<string>();
    this.responses.set(responseId, { status, listed });
    for (const call of calls) {
      if (call.name !== AZURE_DELEGATION_TOOL) { this.refuse(null, 'unknown name'); return; }
      const known = this.calls.get(call.callId);
      if (known) listed.add(known.id);
      if (known && (known.listed || known.stage !== 'correlating')) continue;
      // A call in a response that didn't complete, or listed as not itself completed, is withheld for
      // good, even if its arguments come later.
      const record = known ?? this.admit(call.callId, status === 'completed' && call.finished ? 'correlating' : 'done');
      if (!record) return;
      listed.add(record.id);
      if (record.stage === 'done') continue;
      // A call the response lists as not itself completed is withheld like an unfinished response.
      const callStatus: ResponseStatus = status === 'completed' && !call.finished ? 'incomplete' : status;
      record.listed = { responseId, status: callStatus, name: call.name, ...(call.itemId !== undefined && { itemId: call.itemId }) };
      this.correlate(record);
      if (this.state === 'closed') return;
    }
    // Arguments that named this response, which didn't list their call.
    for (const record of [...this.calls.values()]) {
      if (record.stage === 'correlating' && record.args?.responseId === responseId && !record.listed) {
        this.correlate(record);
        if (this.state === 'closed') return;
      }
    }
  }

  private correlate(record: CallRecord): void {
    const { args, listed } = record;
    if (!args) return;
    if (!listed) {
      const done = this.responses.get(args.responseId);
      if (done === undefined) return; // Its response isn't done yet.
      // Its response is retired without listing this call: a completed one is being reused.
      if (done.status === 'completed') { this.refuse(record, 'not listed'); return; }
      this.withhold(record, done.status);
      return;
    }
    if (listed.responseId !== args.responseId || (listed.itemId !== undefined && listed.itemId !== args.itemId)) {
      this.refuse(record, 'mismatch');
      return;
    }
    if (listed.name !== AZURE_DELEGATION_TOOL || (args.name !== undefined && args.name !== AZURE_DELEGATION_TOOL)) {
      this.refuse(record, 'unknown name');
      return;
    }
    if (listed.status !== 'completed') { this.withhold(record, listed.status); return; }
    this.matched(record);
  }

  /** Its response was cancelled, cut short or failed: nobody asked Clubhouse anything. */
  private withhold(record: CallRecord, status: ResponseStatus): void {
    this.settle(record);
    this.log('info', 'Azure Voice Live request withheld: its response did not complete', { status });
  }

  /** Matched. It waits for the person's words still coming, so the request carries them. */
  private matched(record: CallRecord): void {
    if (record.timer) clearTimeout(record.timer);
    record.timer = undefined;
    if (this.unfinished.size === 0 && this.gated.length === 0) { this.openCall(record); return; }
    record.stage = 'gated';
    record.waitFor = new Set(this.unfinished);
    record.timer = setTimeout(() => {
      if (record.stage !== 'gated') return;
      this.settle(record);
      this.log('warn', "Azure Voice Live request waited too long for the person's words; ending the call");
      this.end('other');
    }, WORDS_WAIT_MS);
    this.gated.push(record.id);
    this.release();
  }

  private wordsIn(key: string): void {
    for (const callId of this.gated) this.calls.get(callId)?.waitFor?.delete(key);
    this.release();
  }

  /** Open matched calls whose words are in, in the order they matched. */
  private release(): void {
    while (this.gated.length > 0 && this.state !== 'closed') {
      const record = this.calls.get(this.gated[0]);
      if (record && record.stage === 'gated' && record.waitFor && record.waitFor.size > 0) return;
      this.gated.shift();
      if (record && record.stage === 'gated') this.openCall(record);
    }
  }

  private openCall(record: CallRecord): void {
    if (record.timer) clearTimeout(record.timer);
    record.timer = undefined;
    record.waitFor = undefined;
    record.stage = 'open';
    this.deliver({ type: 'delegation', id: record.id });
  }

  // --- Delivery and end ------------------------------------------------------

  private overflow(what: 'transcripts' | 'streaming transcripts' | 'transcript events' | 'transcript text' | 'requests' | 'open requests' | 'held events' | 'responses'): void {
    this.log('warn', 'Azure Voice Live limit reached; ending the call', { what });
    this.end('other');
  }

  private deliver(event: VoiceEvent): void {
    if (this.state === 'closed') return;
    if (this.state === 'attached' && this.pending === null) { this.emit(event); return; }
    // Nothing held is dropped: past the limit the call ends.
    if (!this.pending || this.pending.length >= PENDING_MAX) { this.overflow('held events'); return; }
    this.pending.push(event);
  }

  /** Deliver held events in order, including any a listener causes while they drain. */
  private flush(): void {
    const held = this.pending;
    if (!held) return;
    while (held.length > 0 && this.state === 'attached') {
      const event = held.shift();
      if (event) this.emit(event);
    }
    if (this.state === 'attached') this.pending = null;
  }

  private emit(event: VoiceEvent): void {
    for (const listener of [...this.eventListeners]) {
      if (this.state === 'closed') return;
      try { listener(event); } catch {
        // telemetry-exempt: logged with fixed text only; a listener's failure must not stop the others.
        this.log('warn', 'Azure Voice Live event listener failed');
      }
    }
  }

  private end(reason: VoiceBackendEnd): void {
    if (this.state === 'closed') return;
    this.state = 'closed';
    // Set first, so anything the closes below set off reads the real reason.
    const closed: VoiceBackendClosed = { reason };
    this.closedWith = closed;
    if (this.openTimer) clearTimeout(this.openTimer);
    if (this.respondTimer) clearTimeout(this.respondTimer);
    this.deltaFrom.clear();
    const socket = this.socket;
    const channel = this.channel;
    this.socket = null;
    this.channel = null;
    this.pending = null;
    for (const record of this.calls.values()) if (record.timer) clearTimeout(record.timer);
    this.calls.clear();
    this.gated.length = 0;
    this.outstanding = 0;
    this.responses.clear();
    this.items.clear();
    this.unfinished.clear();
    this.streams.clear();
    this.eventListeners.clear();
    for (const off of this.unsubscribe.splice(0)) {
      try { off(); } catch { /* telemetry-exempt: the call is over; a failed unsubscribe changes nothing. */ }
    }
    // ws reports a close mid-handshake as an error: a listener takes it even if registering the real one failed.
    try { socket?.on('error', () => undefined); } catch { /* telemetry-exempt: the close below still runs. */ }
    try { socket?.close(1000); } catch { /* telemetry-exempt: the socket is already closing; the end is recorded below. */ }
    try { channel?.close(); } catch { /* telemetry-exempt: the relay is the owner's; the end is recorded below. */ }
    this.log('info', 'Azure Voice Live call ended', { reason });
    // A start still in progress fails now, not at its timeout.
    const abort = this.abortStart;
    this.abortStart = null;
    abort?.();
    this.markEnded();
    const listeners = [...this.closedListeners];
    this.closedListeners.clear();
    for (const listener of listeners) {
      try { listener(closed); } catch { /* telemetry-exempt: a closed listener's failure can't change the outcome. */ }
    }
  }
}

// ---------------------------------------------------------------------------
// Backend

/**
 * Azure Voice Live as a VoiceBackend. The wiring passes the descriptor fields
 * this adapter can't state, where settings live, how a credential is found,
 * and the data channel; nothing here reads any of them on its own.
 */
export function createAzureVoiceLiveBackend(deps: AzureVoiceLiveDeps): VoiceBackend {
  // The adapter's facts win: the owner can't turn on a capability it doesn't have.
  const info: VoiceBackendInfo = Object.freeze({ ...deps.ownerFields, ...AZURE_VOICE_LIVE_FACTS });
  return Object.freeze({
    info,
    async create(media: VoiceMediaOffer, settings: VoiceSessionSettings): Promise<VoiceBackendSession> {
      const config = deps.config();
      const url = config ? azureVoiceLiveCallsUrl(config) : null;
      if (!url) throw new AzureVoiceLiveError('off', 'Azure Voice Live is not set up. Add its endpoint and model in Settings.');
      // The offer is checked before anything else is asked for.
      if (!isVoiceMediaOffer(media)) throw new AzureVoiceLiveError('bad_offer', 'The voice connection offer was not valid.');
      // Fail closed: without the data channel the call would lose its transcripts and answers.
      let channel: AzureVoiceLiveDataChannel | null = null;
      try {
        channel = deps.dataChannel?.(media) ?? null;
      } catch {
        // telemetry-exempt: reported as not_supported with fixed text.
        channel = null;
      }
      if (!channel) throw new AzureVoiceLiveError('not_supported', "Azure Voice Live can't take calls in this build yet.");
      // Followed from here on, so a channel that goes away during sign-in ends the start at once.
      const session = new AzureVoiceLiveSession(`azvl_${randomUUID().replace(/-/g, '')}`, channel, deps);
      // Gone already (or couldn't be followed): no credential is asked for.
      if (session.isClosed) throw new AzureVoiceLiveError('create_failed', ENDED_EARLY);
      let credential: AzureVoiceCredential | null;
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        // A sign-in that hangs (an `az` prompt, say) must not hold the start, or the channel, forever.
        const late = new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), CREDENTIAL_TIMEOUT_MS); });
        const gone = session.ended.then((): null => null);
        credential = await Promise.race([deps.credential(), late, gone]);
      } catch {
        // telemetry-exempt: reported as no_key with fixed text; the thrown text could quote a token.
        credential = null;
      } finally {
        if (timer) clearTimeout(timer);
      }
      if (session.isClosed) throw new AzureVoiceLiveError('create_failed', ENDED_EARLY);
      const headers = credential instanceof AzureVoiceCredential ? authHeaders(credential) : null;
      if (!headers) {
        session.abandon();
        throw new AzureVoiceLiveError('no_key', 'No Azure sign-in or key was found for voice.');
      }
      await session.connect(url, headers, azureVoiceLiveCallCreate(media.offerSdp, settings));
      return session;
    },
  });
}
