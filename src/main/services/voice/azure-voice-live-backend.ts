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
 *   `response.function_call_arguments.done`. The `rtc.call.*` frames appear
 *   only in the guide's sample code, not in the API reference or the SDK.
 * - The data channel `voice-live-events`, in the renderer's peer connection:
 *   "To send and receive non-audio client and server events and response
 *   metadata, use the WebRTC peer connection's data channel." It "carries
 *   voice activity, response lifecycle, and transcription events". Speech
 *   start and transcripts are read only from it, and answers are sent only on
 *   it. The renderer holds it, so main reaches it through a port its owner
 *   supplies. Without that port there is no transcript and no way to answer,
 *   so create() refuses rather than start a call that would lose them.
 *
 * Auth: Entra as `Authorization: Bearer <token>` (scope
 * `https://ai.azure.com/.default`), or the resource key as `api-key`, both as
 * headers (voice-live-how-to, read 2026-12-07, updated 2026-12-01).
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
/** A larger frame ends the control socket (ws maxPayload) and is dropped from the data channel. */
const EVENT_MAX_BYTES = 1024 * 1024;
const ID_MAX = 128;
const TEXT_MAX = 16 * 1024;
const ANSWER_TEXT_MAX_CHARS = 2_000;
/** Events held between create and attach. Delegations are always held. */
const PENDING_MAX = 64;
/** Ids remembered to drop repeats. */
const SEEN_MAX = 256;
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

  /** A token for scope `https://ai.azure.com/.default`, sent as `Authorization: Bearer`. */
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
  delegationInstruction: `For anything about their projects, agents or work, call ${AZURE_DELEGATION_TOOL}, then speak what comes back briefly, as your own answer.`,
  supportsAnnounce: false,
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

/** The tool the voice model calls. It takes nothing: the person's words reach Clubhouse as their transcript. */
const DELEGATION_TOOL = Object.freeze({
  type: 'function',
  name: AZURE_DELEGATION_TOOL,
  description: "Hand the person's request about their projects, agents or work to Clubhouse. What comes back is your answer: speak it briefly, as your own.",
  parameters: Object.freeze({ type: 'object', properties: Object.freeze({}) }),
});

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
  };
}

/** The `rtc.call.sdp.create` event that starts the call. Exported for tests. */
export function azureVoiceLiveCallCreate(offerSdp: string, settings: VoiceSessionSettings): Record<string, unknown> {
  return { type: 'rtc.call.sdp.create', sdp_offer: offerSdp, session: azureVoiceLiveSession(settings) };
}

// ---------------------------------------------------------------------------
// Protocol

type Parsed =
  | { type: 'answer'; sdp: string }
  | { type: 'bad_answer' }
  | { type: 'call_error'; code?: string }
  | { type: 'expires'; at: number }
  | { type: 'speech_started' }
  | { type: 'transcript'; speaker: 'person' | 'voice'; itemId?: string; text: string; whole: boolean }
  | { type: 'call'; callId: string; name?: string }
  | { type: 'error'; code?: string }
  | { type: 'ignored' };

type Channel = 'control' | 'data';

/** Which channel each event may come from, as the WebRTC guide's tables route them. Anything else is dropped. */
const ROUTES: ReadonlyMap<Parsed['type'], Channel> = new Map<Parsed['type'], Channel>([
  ['answer', 'control'],
  ['bad_answer', 'control'],
  ['call_error', 'control'],
  ['expires', 'control'],
  ['call', 'control'],
  ['error', 'control'],
  ['speech_started', 'data'],
  ['transcript', 'data'],
]);

type Json = Record<string, unknown>;
const isObj = (v: unknown): v is Json => !!v && typeof v === 'object' && !Array.isArray(v);
const isId = (v: unknown): v is string => typeof v === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(v);
const text = (v: unknown): string | undefined => (typeof v === 'string' && v.length <= TEXT_MAX ? v : undefined);

/** A short error code, or nothing. The error's message is never kept: it can quote what was sent. */
function codeOf(error: unknown): string | undefined {
  const code = isObj(error) ? error.code : undefined;
  return typeof code === 'string' && /^[a-z0-9_]{1,96}$/.test(code) ? code : undefined;
}

function parse(raw: Buffer | ArrayBuffer | Buffer[] | string): Parsed {
  let e: unknown;
  try {
    // A string's UTF-8 size is at least its length, so a long one is dropped before it is copied.
    if (typeof raw === 'string' && raw.length > EVENT_MAX_BYTES) return { type: 'ignored' };
    const buf = Array.isArray(raw) ? Buffer.concat(raw) : typeof raw === 'string' ? Buffer.from(raw, 'utf8') : Buffer.from(raw as ArrayBuffer);
    if (buf.byteLength > EVENT_MAX_BYTES) return { type: 'ignored' };
    e = JSON.parse(buf.toString('utf8'));
  } catch {
    // telemetry-exempt: an unreadable frame is dropped unlogged; its text could quote anything.
    return { type: 'ignored' };
  }
  if (!isObj(e)) return { type: 'ignored' };
  const type = e.type;
  if (typeof type !== 'string') return { type: 'ignored' };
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
      return { type: 'speech_started' };
    case 'conversation.item.input_audio_transcription.delta':
    case 'response.audio_transcript.delta':
    case 'conversation.item.input_audio_transcription.completed':
    case 'response.audio_transcript.done': {
      const whole = type.endsWith('.completed') || type.endsWith('.done');
      const value = text(whole ? e.transcript : e.delta);
      if (value === undefined || value === '') return { type: 'ignored' };
      const speaker = type.startsWith('conversation.') ? 'person' : 'voice';
      return { type: 'transcript', speaker, itemId: isId(e.item_id) ? e.item_id : undefined, text: value, whole };
    }
    case 'response.function_call_arguments.done': {
      // The arguments are the model's own text and are never read. `name` is in the SDK's type but
      // not the reference's, so a call without one is taken as the only tool's.
      if (!isId(e.call_id)) return { type: 'ignored' };
      const name = typeof e.name === 'string' && e.name.length <= ID_MAX ? e.name : undefined;
      return { type: 'call', callId: e.call_id, ...(name !== undefined && { name }) };
    }
    case 'error':
      return { type: 'error', code: codeOf(e.error) };
    default:
      // Audio, response lifecycle, rate limits, warnings and anything new: not acted on.
      return { type: 'ignored' };
  }
}

/** A bounded set of ids, oldest dropped first. */
class Seen {
  private readonly ids = new Set<string>();
  has(id: string): boolean { return this.ids.has(id); }
  add(id: string): void {
    this.ids.add(id);
    if (this.ids.size > SEEN_MAX) this.ids.delete(this.ids.values().next().value as string);
  }
  clear(): void { this.ids.clear(); }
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
  | 'off' | 'not_supported' | 'no_key' | 'bad_offer' | 'create_failed' | 'bad_answer' | 'attach_failed' | 'not_attached' | 'bad_delegation';

/** Fixed text only, and never a cause: an upstream error could quote a header. */
export class AzureVoiceLiveError extends Error {
  constructor(readonly code: AzureVoiceLiveErrorCode, message: string) {
    super(message);
    this.name = 'AzureVoiceLiveError';
  }
}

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
 * frames on it.
 */
export interface AzureVoiceLiveDataChannel {
  /** The channel opened. Fires at once if it already is. */
  onOpen(listener: () => void): () => void;
  /** Each text frame the renderer receives on the data channel, unchanged. */
  onFrame(listener: (frame: string) => void): () => void;
  /** Send one text frame on the data channel. Throws when it can't. */
  send(frame: string): void;
  /**
   * The channel closed, failed to open, or the renderer holding it went
   * away. Fires at once if that already happened.
   */
  onClosed(listener: () => void): () => void;
  /** Stop relaying. Called once, when the call ends or its start is refused. */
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

class AzureVoiceLiveSession implements VoiceBackendSession {
  private state: State = 'connecting';
  private socket: AzureVoiceLiveSocket | null = null;
  private channel: AzureVoiceLiveDataChannel | null;
  private readonly unsubscribe: Array<() => void> = [];
  private opened = false;
  private openTimer: ReturnType<typeof setTimeout> | undefined;
  /** Wrong-channel kinds already logged, so a stream of them logs once. */
  private readonly misrouted = new Set<string>();
  private sdp = '';
  private expiresAt: number | undefined;
  /** Events before attach, delivered just after it; null once delivered. */
  private pending: VoiceEvent[] | null = [];
  private readonly open = new Set<string>();
  private readonly calls = new Seen();
  private readonly streamed = new Seen();
  private readonly eventListeners = new Set<(event: VoiceEvent) => void>();
  private readonly closedListeners = new Set<(closed: VoiceBackendClosed) => void>();
  private closedWith: VoiceBackendClosed | null = null;

  constructor(readonly id: string, channel: AzureVoiceLiveDataChannel, private readonly deps: AzureVoiceLiveDeps) {
    this.channel = channel;
    try {
      this.follow(channel.onFrame((frame) => {
        if (this.state !== 'closed') this.receive(parse(frame), 'data');
      }));
      this.follow(channel.onOpen(() => {
        this.opened = true;
        if (this.openTimer) clearTimeout(this.openTimer);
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

  /** Open the control socket and exchange SDP. Resolves once the answer is in. */
  connect(url: string, headers: Record<string, string>, createEvent: Record<string, unknown>): Promise<void> {
    const started = this.now();
    return new Promise<void>((resolve, reject) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const fail = (code: 'create_failed' | 'bad_answer', why: string, providerCode?: string): void => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        this.log('warn', `Azure Voice Live call not started: ${why}`, { durationMs: this.now() - started, ...(providerCode !== undefined ? { code: providerCode } : {}) });
        this.end('connection_lost');
        reject(new AzureVoiceLiveError(code, code === 'bad_answer'
          ? 'Azure answered without a usable voice call.'
          : "Azure didn't start voice. Check the endpoint, model and sign-in in Settings."));
      };
      // The data channel already went away (or couldn't be followed): nothing is opened.
      if (this.state === 'closed') { fail('create_failed', 'data channel unavailable'); return; }
      let socket: AzureVoiceLiveSocket;
      try {
        socket = (this.deps.connect ?? defaultConnect)(url, headers);
      } catch {
        // telemetry-exempt: logged by fail() with fixed text; the thrown text could quote a header.
        fail('create_failed', 'could not connect');
        return;
      }
      this.socket = socket;
      timer = setTimeout(() => fail('create_failed', 'timed out'), CREATE_TIMEOUT_MS);
      socket.on('open', () => {
        if (settled) return;
        try {
          socket.send(JSON.stringify(createEvent));
        } catch {
          // telemetry-exempt: logged by fail() with fixed text.
          fail('create_failed', 'offer not sent');
        }
      });
      socket.on('message', (data) => {
        if (this.state === 'closed') return;
        const event = parse(data);
        if (!settled) {
          if (event.type === 'answer') {
            settled = true;
            if (timer) clearTimeout(timer);
            this.sdp = event.sdp;
            this.state = 'created';
            this.log('info', 'Azure Voice Live call created', { durationMs: this.now() - started });
            resolve();
            return;
          }
          if (event.type === 'bad_answer') { fail('bad_answer', 'unusable answer'); return; }
          if (event.type === 'call_error' || event.type === 'error') { fail('create_failed', 'refused', event.code); return; }
        }
        this.receive(event, 'control');
      });
      // A socket error is followed by close; before the answer it fails the start.
      socket.on('error', () => { if (!settled) fail('create_failed', 'connection failed'); });
      socket.on('close', () => {
        if (!settled) { fail('create_failed', 'closed before answering'); return; }
        const expired = this.expiresAt !== undefined && this.now() >= this.expiresAt * 1000;
        this.end(expired ? 'expired' : 'connection_lost');
      });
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
    this.eventListeners.add(listener);
    return () => { this.eventListeners.delete(listener); };
  }

  onClosed(listener: (closed: VoiceBackendClosed) => void): () => void {
    this.closedListeners.add(listener);
    return () => { this.closedListeners.delete(listener); };
  }

  answer(delegationId: string, content: string, kind: VoiceAnswerKind): void {
    if (this.state !== 'attached') throw new AzureVoiceLiveError('not_attached', 'Voice controls are not connected.');
    if (!this.open.has(delegationId)) throw new AzureVoiceLiveError('bad_delegation', 'That request is not open.');
    const said = cutText(content, ANSWER_TEXT_MAX_CHARS);
    if (kind === 'interim') {
      this.send({
        type: 'response.create',
        response: { pre_generated_assistant_message: { type: 'message', role: 'assistant', content: [{ type: 'text', text: said }] } },
      });
      return;
    }
    this.send({ type: 'conversation.item.create', item: { type: 'function_call_output', call_id: delegationId, output: said } });
    this.open.delete(delegationId);
    this.send({ type: 'response.create' });
  }

  close(): Promise<VoiceBackendClosed> {
    if (this.state !== 'closed') this.end('requested');
    return Promise.resolve(this.closedWith ?? { reason: 'requested' });
  }

  /** Client events go on the data channel, the one the WebRTC guide names for them. */
  private send(event: Record<string, unknown>): void {
    if (this.state !== 'attached' || !this.channel) throw new AzureVoiceLiveError('not_attached', 'Voice controls are not connected.');
    this.channel.send(JSON.stringify(event));
  }

  private receive(event: Parsed, from: Channel): void {
    if (event.type === 'ignored') return;
    if (ROUTES.get(event.type) !== from) {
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
        this.deliver({ type: 'speech_started' });
        return;
      case 'transcript': {
        const key = event.itemId && `${event.speaker}:${event.itemId}`;
        if (!event.whole) {
          if (key) this.streamed.add(key);
          this.deliver({ type: 'transcript', speaker: event.speaker, delta: event.text });
        } else if (key && !this.streamed.has(key)) {
          // A whole transcript only when its words never came as deltas.
          this.streamed.add(key);
          this.deliver({ type: 'transcript', speaker: event.speaker, delta: event.text });
        }
        return;
      }
      case 'call':
        if (event.name !== undefined && event.name !== AZURE_DELEGATION_TOOL) return;
        if (this.calls.has(event.callId)) return;
        this.calls.add(event.callId);
        this.open.add(event.callId);
        this.deliver({ type: 'delegation', id: event.callId });
        return;
      case 'error':
      case 'call_error':
        this.log('warn', 'Azure Voice Live error event', event.code ? { code: event.code } : undefined);
        this.deliver(event.code ? { type: 'error', code: event.code } : { type: 'error' });
        return;
      default:
        return;
    }
  }

  private deliver(event: VoiceEvent): void {
    if (this.state === 'closed') return;
    if (this.state === 'attached' && this.pending === null) { this.emit(event); return; }
    // A delegation is always held: its request is open and must reach the bridge.
    if (this.pending && (this.pending.length < PENDING_MAX || event.type === 'delegation')) this.pending.push(event);
  }

  private flush(): void {
    const held = this.pending ?? [];
    this.pending = null;
    for (const event of held) {
      if (this.state !== 'attached') return;
      this.emit(event);
    }
  }

  private emit(event: VoiceEvent): void {
    for (const listener of this.eventListeners) {
      try { listener(event); } catch (err) {
        // telemetry-exempt: a listener's failure is logged by kind and must not stop the others.
        this.log('warn', 'Azure Voice Live event listener failed', { kind: err instanceof Error ? err.name : typeof err });
      }
    }
  }

  private end(reason: VoiceBackendEnd): void {
    if (this.state === 'closed') return;
    this.state = 'closed';
    if (this.openTimer) clearTimeout(this.openTimer);
    const socket = this.socket;
    const channel = this.channel;
    this.socket = null;
    this.channel = null;
    this.pending = null;
    this.open.clear();
    this.calls.clear();
    this.streamed.clear();
    for (const off of this.unsubscribe.splice(0)) {
      try { off(); } catch { /* telemetry-exempt: the call is over; a failed unsubscribe changes nothing. */ }
    }
    try { socket?.close(1000); } catch { /* telemetry-exempt: the socket is already closing; the end is recorded below. */ }
    try { channel?.close(); } catch { /* telemetry-exempt: the relay is the owner's; the end is recorded below. */ }
    this.closedWith = { reason };
    this.log('info', 'Azure Voice Live call ended', { reason });
    for (const listener of this.closedListeners) {
      try { listener(this.closedWith); } catch { /* telemetry-exempt: a closed listener's failure can't change the outcome. */ }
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
      let credential: AzureVoiceCredential | null;
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        // A sign-in that hangs (an `az` prompt, say) must not hold the start, or the channel, forever.
        const late = new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), CREDENTIAL_TIMEOUT_MS); });
        credential = await Promise.race([deps.credential(), late]);
      } catch {
        // telemetry-exempt: reported as no_key with fixed text; the thrown text could quote a token.
        credential = null;
      } finally {
        if (timer) clearTimeout(timer);
      }
      const headers = credential instanceof AzureVoiceCredential ? authHeaders(credential) : null;
      if (!headers) {
        try { channel.close(); } catch { /* telemetry-exempt: the relay is the owner's; the start is refused below. */ }
        throw new AzureVoiceLiveError('no_key', 'No Azure sign-in or key was found for voice.');
      }
      const session = new AzureVoiceLiveSession(`azvl_${randomUUID().replace(/-/g, '')}`, channel, deps);
      await session.connect(url, headers, azureVoiceLiveCallCreate(media.offerSdp, settings));
      return session;
    },
  });
}
