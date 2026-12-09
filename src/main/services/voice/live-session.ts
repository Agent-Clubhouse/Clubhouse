/**
 * A GPT-Live session for voice chat with the Dispatcher, run from main.
 *
 * - create: main posts the renderer's WebRTC offer to `POST /v1/live/sessions`
 *   with the key and gets back the session id and the SDP answer. The
 *   renderer never sees the key (OpenAI issues no client secrets for Live).
 * - attach: main opens `wss://…/v1/live/sessions/{id}/attach` for server
 *   control (delegation, commentary, transcripts, closing).
 * - close: `session.close`, then the socket ends. `session.closed` gives the
 *   reason (expired, content, remote_hangup, …); a socket that drops without
 *   one reads as connection_lost.
 *
 * Shapes are from https://developers.openai.com/api/docs/guides/voice-webrtc?api=live,
 * …/guides/voice-server-controls?api=live and …/guides/live-conversations
 * (read 2026-12-07). See live-protocol for events.
 *
 * Nothing here logs or throws the key, an Authorization header or SDP: every
 * log line and error message is built from fixed text plus live-redaction's
 * scrubbed detail, and no error keeps an upstream error as its cause.
 */
import { WebSocket } from 'ws';
import { appLog } from '../log-service';
import { isVoiceEnabled, resolveVoiceKey, type VoiceApiKey } from './voice-credentials';
import { liveErrorDetail } from './live-redaction';
import { VOICE_ANSWER_MAX_CHARS } from './backend';
import {
  LIVE_EVENT_MAX_BYTES, LiveEventDeduper, isLiveId, parseLiveServerEvent,
  type LiveClientEvent, type LiveCloseReason, type LiveServerEvent,
} from './live-protocol';

const NS = 'voice:live';
export const LIVE_MODEL = 'gpt-live-1.1';
export const OPENAI_API_BASE = 'https://api.openai.com';
const CREATE_TIMEOUT_MS = 15_000;
const ATTACH_TIMEOUT_MS = 10_000;
const CLOSE_GRACE_MS = 3_000;
const OFFER_MAX_CHARS = 64 * 1024;
const ERROR_BODY_MAX_BYTES = 8 * 1024;
/** The create answer: a session id and an SDP answer no longer than an offer, with room for the rest. */
const ANSWER_BODY_MAX_BYTES = OFFER_MAX_CHARS * 2;
const COMMENTARY_MAX_CHARS = VOICE_ANSWER_MAX_CHARS;
/** Documented limit for `session.instructions.append` is 500 tokens per append. */
const INSTRUCTIONS_APPEND_MAX_CHARS = 1_500;

export interface LiveSessionOptions {
  instructions: string;
  /** Default `marin`. Fixed for the session. */
  voice?: string;
  /** Standby after this many seconds with no transcript activity, 5–60. */
  idleTimeoutS?: number;
}

export type LiveSessionErrorCode = 'off' | 'no_key' | 'bad_offer' | 'create_failed' | 'bad_answer' | 'attach_failed' | 'not_attached' | 'bad_delegation';

/** Never carries a cause: an upstream error could quote a header or the key. */
export class LiveSessionError extends Error {
  constructor(readonly code: LiveSessionErrorCode, message: string, readonly status?: number) {
    super(message);
    this.name = 'LiveSessionError';
  }
}

/** The part of a `ws` socket the session uses, so tests can stand in. */
export interface LiveSocket {
  on(event: 'open', listener: () => void): unknown;
  on(event: 'message', listener: (data: Buffer | ArrayBuffer | Buffer[]) => void): unknown;
  on(event: 'close', listener: (code: number) => void): unknown;
  on(event: 'error', listener: (err: Error) => void): unknown;
  send(data: string): void;
  close(code?: number): void;
  terminate(): void;
}

export interface LiveSessionDeps {
  /** OpenAI's API origin; a test points this at a fake server. */
  baseUrl?: string;
  fetch?: typeof fetch;
  connect?: (url: string, headers: Record<string, string>) => LiveSocket;
  isEnabled?: () => boolean;
  resolveKey?: () => VoiceApiKey | null;
  log?: typeof appLog;
}

export interface LiveSessionClosed {
  reason: LiveCloseReason;
  seconds?: number;
}

type Logger = typeof appLog;

function defaultConnect(url: string, headers: Record<string, string>): LiveSocket {
  // A frame larger than parseLiveServerEvent reads (plus slack for framing) ends the socket instead of being buffered.
  return new WebSocket(url, { headers, handshakeTimeout: ATTACH_TIMEOUT_MS, maxPayload: LIVE_EVENT_MAX_BYTES + 1024 }) as unknown as LiveSocket;
}

function wsOrigin(baseUrl: string): string {
  return baseUrl.replace(/^http(s?):/i, 'ws$1:').replace(/\/+$/, '');
}

function validVoice(voice: string | undefined): string | undefined {
  return voice && /^[a-z0-9_-]{1,32}$/.test(voice) ? voice : undefined;
}

function clampIdle(seconds: number | undefined): number | undefined {
  if (seconds === undefined || !Number.isFinite(seconds)) return undefined;
  return Math.min(60, Math.max(5, Math.round(seconds)));
}

/** The create request's body. Exported for tests. */
export function liveCreateBody(offerSdp: string, options: LiveSessionOptions): Record<string, unknown> {
  const voice = validVoice(options.voice);
  const idle = clampIdle(options.idleTimeoutS);
  return {
    session: {
      model: LIVE_MODEL,
      instructions: options.instructions,
      ...(voice && { audio: { output: { voice } } }),
      delegation: { type: 'client' },
      ...(idle !== undefined && { idle_timeout_s: idle }),
      store: false,
    },
    transport: { type: 'webrtc', sdp: offerSdp },
  };
}

/** Read at most `maxBytes` of a body, then stop reading. `over` says there was more. */
async function readCapped(res: Response, maxBytes: number): Promise<{ text: string; over: boolean }> {
  try {
    const reader = res.body?.getReader();
    if (!reader) {
      const text = await res.text();
      return { text: text.slice(0, maxBytes), over: text.length > maxBytes };
    }
    const chunks: Uint8Array[] = [];
    let size = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (size + value.byteLength > maxBytes) {
        chunks.push(value.subarray(0, maxBytes - size));
        // telemetry-exempt: cancelling the rest of a body we stopped reading; nothing to report.
        await reader.cancel().catch((): void => undefined);
        return { text: Buffer.concat(chunks).toString('utf8'), over: true };
      }
      size += value.byteLength;
      chunks.push(value);
    }
    return { text: Buffer.concat(chunks).toString('utf8'), over: false };
  } catch {
    // telemetry-exempt: an unreadable body leaves only the status, which the caller reports.
    return { text: '', over: false };
  }
}

/** Cut to at most `max` UTF-16 units without splitting a surrogate pair. */
function cutText(text: string, max: number): string {
  if (text.length <= max) return text;
  const high = text.charCodeAt(max - 1);
  const end = high >= 0xd800 && high <= 0xdbff ? max - 1 : max;
  return text.slice(0, end);
}

/** OpenAI's `{ error: { message } }`, or the raw text; scrubbed either way. */
function upstreamDetail(body: string, key: VoiceApiKey): string {
  let message: unknown = body;
  try {
    const parsed = JSON.parse(body) as { error?: { message?: unknown } | string };
    message = typeof parsed.error === 'string' ? parsed.error : parsed.error?.message ?? body;
  } catch {
    // telemetry-exempt: a body that isn't JSON is scrubbed as text below.
  }
  return liveErrorDetail(typeof message === 'string' ? message : '', key);
}

/**
 * Create a Live session from the renderer's SDP offer. Returns the session,
 * whose `answerSdp` goes back to the renderer; call attach() for control.
 */
export async function createLiveSession(offerSdp: unknown, options: LiveSessionOptions, deps: LiveSessionDeps = {}): Promise<LiveSession> {
  const log = deps.log ?? appLog;
  const enabled = (deps.isEnabled ?? isVoiceEnabled)();
  if (!enabled) throw new LiveSessionError('off', 'Voice is turned off in Experimental settings.');
  const key = (deps.resolveKey ?? resolveVoiceKey)();
  if (!key) throw new LiveSessionError('no_key', 'OPENAI_API_KEY was not found. Set it in your shell, then choose Check again.');
  if (typeof offerSdp !== 'string' || !offerSdp.startsWith('v=0') || offerSdp.length > OFFER_MAX_CHARS) {
    throw new LiveSessionError('bad_offer', 'The voice connection offer was not valid.');
  }

  const baseUrl = (deps.baseUrl ?? OPENAI_API_BASE).replace(/\/+$/, '');
  const doFetch = deps.fetch ?? fetch;
  const started = Date.now();
  let res: Response;
  try {
    res = await doFetch(`${baseUrl}/v1/live/sessions`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${key.reveal()}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(liveCreateBody(offerSdp, options)),
      signal: AbortSignal.timeout(CREATE_TIMEOUT_MS),
    });
  } catch (err) {
    const detail = liveErrorDetail(err, key);
    log(NS, 'warn', 'Live session create could not reach OpenAI', { meta: { detail, durationMs: Date.now() - started } });
    throw new LiveSessionError('create_failed', `Couldn't reach OpenAI to start voice (${detail || 'network error'}).`);
  }

  if (!res.ok) {
    const detail = upstreamDetail((await readCapped(res, ERROR_BODY_MAX_BYTES)).text, key);
    log(NS, 'warn', 'Live session create refused', { meta: { status: res.status, detail, durationMs: Date.now() - started } });
    throw new LiveSessionError('create_failed', `OpenAI didn't start voice (HTTP ${res.status})${detail ? `: ${detail}` : '.'}`, res.status);
  }

  let parsed: unknown = null;
  const answerBody = await readCapped(res, ANSWER_BODY_MAX_BYTES);
  if (!answerBody.over) {
    try {
      parsed = JSON.parse(answerBody.text);
    } catch {
      // telemetry-exempt: reported as bad_answer just below, without the body.
      parsed = null;
    }
  }
  const body = parsed as { session?: { id?: unknown }; transport?: { sdp?: unknown } } | null;
  const id = body?.session?.id;
  const answer = body?.transport?.sdp;
  if (!isLiveId(id) || typeof answer !== 'string' || !answer.startsWith('v=0') || answer.length > OFFER_MAX_CHARS) {
    log(NS, 'warn', 'Live session create answered without a session id or SDP answer', { meta: { status: res.status } });
    throw new LiveSessionError('bad_answer', 'OpenAI answered without a usable voice session.');
  }
  log(NS, 'info', 'Live session created', { meta: { durationMs: Date.now() - started } });
  return new LiveSession(id, answer, key, baseUrl, deps, log);
}

export class LiveSession {
  private socket: LiveSocket | null = null;
  private state: 'created' | 'attaching' | 'attached' | 'closing' | 'closed' = 'created';
  private key: VoiceApiKey | null;
  private readonly deduper = new LiveEventDeduper();
  private readonly eventListeners = new Set<(event: LiveServerEvent) => void>();
  private readonly closedListeners = new Set<(closed: LiveSessionClosed) => void>();
  private closedWith: LiveSessionClosed | null = null;
  private eventCounter = 0;
  private closing: Promise<LiveSessionClosed> | null = null;

  constructor(
    readonly id: string,
    readonly answerSdp: string,
    key: VoiceApiKey,
    private readonly baseUrl: string,
    private readonly deps: LiveSessionDeps,
    private readonly log: Logger,
  ) {
    this.key = key;
  }

  get status(): 'created' | 'attaching' | 'attached' | 'closing' | 'closed' { return this.state; }
  get closed(): LiveSessionClosed | null { return this.closedWith; }

  onEvent(listener: (event: LiveServerEvent) => void): () => void {
    this.eventListeners.add(listener);
    return () => { this.eventListeners.delete(listener); };
  }

  onClosed(listener: (closed: LiveSessionClosed) => void): () => void {
    this.closedListeners.add(listener);
    return () => { this.closedListeners.delete(listener); };
  }

  /** Open the server-control socket. Resolves once it is open. */
  attach(): Promise<void> {
    if (this.state !== 'created' || !this.key) return Promise.reject(new LiveSessionError('attach_failed', 'This voice session is not waiting to attach.'));
    this.state = 'attaching';
    const url = `${wsOrigin(this.baseUrl)}/v1/live/sessions/${encodeURIComponent(this.id)}/attach`;
    const connect = this.deps.connect ?? defaultConnect;
    return new Promise<void>((resolve, reject) => {
      let settled = false;
      const fail = (detail: string) => {
        if (settled) return;
        settled = true;
        this.log(NS, 'warn', 'Live session attach failed', { meta: { detail } });
        this.finish({ reason: 'connection_lost' });
        reject(new LiveSessionError('attach_failed', `Couldn't connect voice controls (${detail || 'connection failed'}).`));
      };
      let socket: LiveSocket;
      try {
        // Built and used here only; none of the handlers below can reach it.
        socket = connect(url, { Authorization: `Bearer ${this.key?.reveal() ?? ''}` });
      } catch (err) {
        // telemetry-exempt: logged scrubbed by fail(), which rejects with a LiveSessionError.
        fail(liveErrorDetail(err, this.key));
        return;
      }
      this.socket = socket;
      // The handlers read this.key, never a copy: finish() drops it, so nothing here keeps it alive.
      socket.on('open', () => {
        if (settled) return;
        if (this.state !== 'attaching') {
          // close() ran while connecting: the session stays closed.
          settled = true;
          try { socket.close(1000); } catch { /* telemetry-exempt: the session is already closed. */ }
          reject(new LiveSessionError('attach_failed', 'This voice session ended while connecting.'));
          return;
        }
        settled = true;
        this.state = 'attached';
        this.log(NS, 'info', 'Live session attached');
        resolve();
      });
      socket.on('message', (data) => this.receive(data));
      socket.on('error', (err) => {
        if (!settled) fail(liveErrorDetail(err, this.key));
        // After the end the key is gone, so the text couldn't be scrubbed of it: say nothing.
        else if (this.state !== 'closed') this.log(NS, 'warn', 'Live session socket error', { meta: { detail: liveErrorDetail(err, this.key) } });
      });
      socket.on('close', (code) => {
        if (!settled) { fail(`socket closed (${code})`); return; }
        this.finish(this.closedWith ?? { reason: this.state === 'closing' ? 'close_requested' : 'connection_lost' });
      });
    });
  }

  /** Send a client event. Throws when the control socket isn't open. */
  send(event: LiveClientEvent): void {
    if (this.state !== 'attached' || !this.socket) throw new LiveSessionError('not_attached', 'Voice controls are not connected.');
    this.socket.send(JSON.stringify(event));
  }

  /** Spoken progress or a result for a delegation (`session.commentary.append`). */
  appendCommentary(delegationId: string, content: string): string {
    return this.appendText('session.commentary.append', delegationId, content);
  }

  /** Silent progress for a delegation (`session.thinking.append`). */
  appendThinking(delegationId: string, content: string): string {
    return this.appendText('session.thinking.append', delegationId, content);
  }

  /**
   * Append session-wide (`delegationId: null`) or delegation-scoped developer
   * instructions (`session.instructions.append`) on the sideband WebSocket.
   */
  appendInstructions(content: string, delegationId: string | null = null): string {
    if (delegationId !== null && !isLiveId(delegationId)) {
      throw new LiveSessionError('bad_delegation', 'That delegation id is not valid.');
    }
    const eventId = `ch_i_${++this.eventCounter}`;
    this.send({
      type: 'session.instructions.append',
      event_id: eventId,
      delegation_id: delegationId,
      content: cutText(content, INSTRUCTIONS_APPEND_MAX_CHARS),
    });
    return eventId;
  }

  /** End the session: `session.close`, then the socket, whatever OpenAI answers. A second call waits for the same end. */
  close(): Promise<LiveSessionClosed> {
    if (this.state === 'closed') return Promise.resolve(this.closedWith ?? { reason: 'close_requested' });
    this.closing ??= this.closeOnce();
    return this.closing;
  }

  private async closeOnce(): Promise<LiveSessionClosed> {
    const socket = this.socket;
    if (this.state === 'attached' && socket) {
      this.state = 'closing';
      try {
        socket.send(JSON.stringify({ type: 'session.close' } satisfies LiveClientEvent));
      } catch (err) {
        // telemetry-exempt: logged scrubbed; the socket is ended just below either way.
        this.log(NS, 'warn', 'Live session close could not be sent', { meta: { detail: liveErrorDetail(err, this.key) } });
      }
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, CLOSE_GRACE_MS);
        const off = this.onClosed(() => { clearTimeout(timer); off(); resolve(); });
      });
    }
    // Read through the getter: the session may have closed while close() waited.
    if (this.status !== 'closed') {
      try { socket?.close(1000); } catch { /* telemetry-exempt: already closing; finish() below records the end. */ }
      this.finish(this.closedWith ?? { reason: 'close_requested' });
    }
    return this.closedWith ?? { reason: 'close_requested' };
  }

  private appendText(type: 'session.commentary.append' | 'session.thinking.append', delegationId: string, content: string): string {
    if (!isLiveId(delegationId)) throw new LiveSessionError('bad_delegation', 'That delegation id is not valid.');
    const eventId = `ch_${type === 'session.commentary.append' ? 'c' : 't'}_${++this.eventCounter}`;
    this.send({ type, event_id: eventId, delegation_id: delegationId, content: cutText(content, COMMENTARY_MAX_CHARS) });
    return eventId;
  }

  private receive(data: Buffer | ArrayBuffer | Buffer[]): void {
    if (this.state === 'closed') return;
    // Held for this delivery, so a listener's error is scrubbed of the key even if a listener ends the session.
    const key = this.key;
    const event = parseLiveServerEvent(data);
    if (event.type === 'ignored') return;
    if (!this.deduper.first(event.eventId)) return;
    if (event.type === 'error') {
      this.log(NS, 'warn', 'Live session error event', { meta: { code: event.code, errorType: event.errorType } });
    }
    for (const listener of this.eventListeners) {
      try { listener(event); } catch (err) {
        // telemetry-exempt: a listener's failure is logged scrubbed and must not stop the others.
        this.log(NS, 'warn', 'Live session event listener failed', { meta: { detail: liveErrorDetail(err, key) } });
      }
    }
    if (event.type === 'session.closed') {
      this.closedWith = { reason: event.reason, ...(event.seconds !== undefined && { seconds: event.seconds }) };
      try { this.socket?.close(1000); } catch { /* telemetry-exempt: already closed by the server. */ }
      this.finish(this.closedWith);
    }
  }

  private finish(closed: LiveSessionClosed): void {
    if (this.state === 'closed') return;
    this.state = 'closed';
    this.closedWith = closed;
    this.key = null;
    this.socket = null;
    this.log(NS, 'info', 'Live session closed', { meta: { reason: closed.reason, seconds: closed.seconds } });
    for (const listener of this.closedListeners) {
      try { listener(closed); } catch { /* telemetry-exempt: a closed listener's failure can't change the outcome. */ }
    }
  }
}
