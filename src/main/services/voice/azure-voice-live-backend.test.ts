/**
 * Azure Voice Live as a VoiceBackend, on mocks only: a fake control socket
 * and a fake data channel stand in for Azure and the renderer, `ws` and fetch
 * refuse to be used, and every credential is a fake value.
 *
 * Covers the create handshake and its refusals (it fails closed without the
 * data channel), which channel each event and command uses (with negative
 * controls for the wrong one), the capabilities it does and doesn't claim,
 * voices, prices it never states, ends, the credential's redaction, what the
 * module exports, and every word the voice model is sent.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { format, inspect } from 'util';

const net = vi.hoisted(() => ({ ws: vi.fn() }));
vi.mock('ws', async (importOriginal) => ({ ...(await importOriginal<typeof import('ws')>()), WebSocket: net.ws }));
vi.mock('../log-service', () => ({ appLog: vi.fn() }));
vi.mock('./dispatcher-port', () => ({ createDispatcherPort: () => ({}) }));

import { DEFAULT_DISPATCHER_NAME, DISPATCHER_CONTROLLER_NAME } from '../../../shared/dispatcher-name';
import type { VoiceBackendInfo, VoiceMediaOffer } from '../../../shared/voice';
import type { VoiceBackendClosed, VoiceBackendSession, VoiceEvent, VoiceSessionSettings } from './backend';
import { THIRD_PERSON_WORDS, voiceInstructions } from './voice-session-service';
import * as azure from './azure-voice-live-backend';
import {
  AZURE_DELEGATION_TOOL, AZURE_VOICE_LIVE_API_VERSION, AZURE_VOICE_LIVE_BILLING, AZURE_VOICE_LIVE_FACTS, AZURE_VOICE_LIVE_VOICES,
  AzureVoiceCredential, AzureVoiceLiveError, azureVoiceLiveCallCreate, azureVoiceLiveCallsUrl, createAzureVoiceLiveBackend,
  type AzureVoiceLiveDataChannel, type AzureVoiceLiveDeps, type AzureVoiceLiveLog, type AzureVoiceLiveOwnerFields, type AzureVoiceLiveSocket,
} from './azure-voice-live-backend';

const MARK = 'LEAKSENTINEL';
const TOKEN = `eyJ0eXAiOiJKV1Qi.${MARK}-entra-token.c2ln`;
const KEY = `${MARK}-resource-key-0123456789abcdef`;
const PROVIDER_TEXT = `${MARK} provider said: invalid api-key ${KEY}`;
const AUDIO = 'UklGRiQAAABXQVZFZm10IBAAAAABAAEA';
const OFFER: VoiceMediaOffer = { transport: 'webrtc', offerSdp: 'v=0\r\no=- 1 2 IN IP4 127.0.0.1\r\na=ice-pwd:offerpwd\r\n' };
const ANSWER = 'v=0\r\no=- 3 4 IN IP4 127.0.0.1\r\na=ice-pwd:answerpwd\r\n';
const SETTINGS: VoiceSessionSettings = { instructions: 'Speak briefly.', idleTimeoutS: 60, voice: 'en-US-Harper:MAI-Voice-2-Flash' };
const CONFIG = { endpoint: 'https://my-voice.services.ai.azure.com/', model: 'gpt-realtime' };
/** What the owner supplies. Test values: the adapter must pass them through, never set its own. */
const OWNER: AzureVoiceLiveOwnerFields = Object.freeze({
  keySource: Object.freeze({ source: 'env' as const, name: 'TEST_AZURE_KEY' }),
  activePerMin: 0.123,
  standbyPerMin: 0.045,
  pricingSource: 'owner test fixture',
  standbyAfterS: 42,
});
const PRICE_FIELDS = ['activePerMin', 'standbyPerMin', 'pricingSource', 'standbyAfterS', 'keySource'];

type Listener = (...args: unknown[]) => void;

class FakeSocket implements AzureVoiceLiveSocket {
  readonly sent: Array<Record<string, unknown>> = [];
  readonly closes: number[] = [];
  private readonly handlers = new Map<string, Listener[]>();
  constructor(readonly url: string, readonly headers: Record<string, string>) {}
  on(event: string, listener: (...args: never[]) => void): this {
    this.handlers.set(event, [...(this.handlers.get(event) ?? []), listener as Listener]);
    return this;
  }
  send(data: string): void { this.sent.push(JSON.parse(data) as Record<string, unknown>); }
  close(code?: number): void { this.closes.push(code ?? 0); }
  fire(event: string, ...args: unknown[]): void { for (const l of this.handlers.get(event) ?? []) l(...args); }
  receive(frame: unknown): void { this.fire('message', Buffer.from(typeof frame === 'string' ? frame : JSON.stringify(frame))); }
}

class FakeChannel implements AzureVoiceLiveDataChannel {
  readonly sent: Array<Record<string, unknown>> = [];
  closed = 0;
  sendError: Error | null = null;
  /** Already closed when the adapter subscribes: onClosed fires at once. */
  gone = false;
  private readonly frames = new Set<(frame: string) => void>();
  private readonly opens = new Set<() => void>();
  private readonly closes = new Set<() => void>();
  constructor(public isOpen = true) {}
  onOpen(listener: () => void): () => void {
    this.opens.add(listener);
    if (this.isOpen) listener();
    return () => { this.opens.delete(listener); };
  }
  onFrame(listener: (frame: string) => void): () => void { this.frames.add(listener); return () => { this.frames.delete(listener); }; }
  onClosed(listener: () => void): () => void {
    this.closes.add(listener);
    if (this.gone) listener();
    return () => { this.closes.delete(listener); };
  }
  open(): void { this.isOpen = true; for (const l of this.opens) l(); }
  send(frame: string): void {
    if (this.sendError) throw this.sendError;
    this.sent.push(JSON.parse(frame) as Record<string, unknown>);
  }
  close(): void { this.closed++; }
  receive(frame: unknown): void { for (const l of this.frames) l(typeof frame === 'string' ? frame : JSON.stringify(frame)); }
  drop(): void { for (const l of this.closes) l(); }
  get listening(): number { return this.frames.size + this.opens.size + this.closes.size; }
}

const clock = { now: 1_800_000_000_000 };

function harness(over: Partial<AzureVoiceLiveDeps> = {}) {
  const sockets: FakeSocket[] = [];
  const channels: FakeChannel[] = [];
  const deferred: Array<() => void> = [];
  const log = vi.fn<AzureVoiceLiveLog>();
  const credential = vi.fn(async (): Promise<AzureVoiceCredential | null> => AzureVoiceCredential.entraToken(TOKEN));
  const deps: AzureVoiceLiveDeps = {
    ownerFields: OWNER,
    config: () => CONFIG,
    credential,
    dataChannel: () => {
      const channel = new FakeChannel();
      channels.push(channel);
      return channel;
    },
    connect: (url, headers) => {
      const socket = new FakeSocket(url, headers);
      sockets.push(socket);
      return socket;
    },
    log,
    now: () => clock.now,
    defer: (run) => { deferred.push(run); },
    ...over,
  };
  return {
    backend: createAzureVoiceLiveBackend(deps),
    sockets,
    channels,
    log,
    credential,
    runDeferred: () => { for (const run of deferred.splice(0)) run(); },
  };
}

/** Let create's awaits (the credential) run. */
async function settle(): Promise<void> {
  for (let i = 0; i < 10; i++) await Promise.resolve();
}

async function startCall(h = harness()) {
  const creating = h.backend.create(OFFER, SETTINGS);
  await settle();
  const socket = h.sockets[0];
  socket.fire('open');
  socket.receive({ type: 'rtc.call.sdp.created', sdp_answer: ANSWER });
  const session = await creating;
  return { ...h, socket, channel: h.channels[0], session };
}

async function attachedCall(h = harness()) {
  const call = await startCall(h);
  await call.session.attach();
  call.runDeferred();
  const events: VoiceEvent[] = [];
  call.session.onEvent((event) => events.push(event));
  return { ...call, events };
}

async function refusal(promise: Promise<unknown>): Promise<AzureVoiceLiveError> {
  const err = await promise.then(() => null, (e: unknown) => e);
  expect(err).toBeInstanceOf(AzureVoiceLiveError);
  return err as AzureVoiceLiveError;
}

/** Every key anywhere inside a value. */
function keysIn(value: unknown, seen = new Set<unknown>()): string[] {
  if (!value || typeof value !== 'object' || seen.has(value)) return [];
  seen.add(value);
  return Object.entries(value).flatMap(([k, v]) => [k, ...keysIn(v, seen)]);
}

const fetchSpy = vi.fn();
beforeEach(() => {
  clock.now = 1_800_000_000_000;
  fetchSpy.mockReset();
  vi.stubGlobal('fetch', fetchSpy);
});
afterEach(() => {
  // No test reaches the network: no real socket, no fetch.
  expect(net.ws).not.toHaveBeenCalled();
  expect(fetchSpy).not.toHaveBeenCalled();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('what it claims', () => {
  it('claims neither announce nor cancel, and its sessions have neither method', async () => {
    const { backend } = harness();
    expect(backend.info.supportsAnnounce).toBe(false);
    expect(backend.info.supportsCancelSpeech).toBe(false);
    const { session } = await attachedCall();
    expect('announce' in session).toBe(false);
    expect('cancelSpeech' in session).toBe(false);
  });

  it('keeps its own facts even if the owner passes a capability', () => {
    const sneaky = { ...OWNER, supportsAnnounce: true, supportsCancelSpeech: true, voices: [{ id: 'en-US-JennyNeural' }] } as unknown as AzureVoiceLiveOwnerFields;
    const { backend } = harness({ ownerFields: sneaky });
    expect(backend.info.supportsAnnounce).toBe(false);
    expect(backend.info.supportsCancelSpeech).toBe(false);
    expect(backend.info.voices).toBe(AZURE_VOICE_LIVE_VOICES);
  });

  it('offers only the voice names Microsoft gives for a Voice Live session', () => {
    expect(AZURE_VOICE_LIVE_VOICES.map((v) => v.id)).toEqual([
      'en-US-AvaNeural', 'en-US-AvaMultilingualNeural', 'en-US-Ava:DragonHDLatestNeural', 'en-US-Harper:MAI-Voice-2-Flash',
    ]);
    expect(AZURE_VOICE_LIVE_FACTS.defaultVoice).toBe('en-US-AvaNeural');
  });

  it.each([
    'en-US-Harper:MAI-Voice-2.1-Flash', // the MAI voices page's catalog name, not given for Voice Live
    'en-US-Harper:MAI-Voice-2.1',
    'en-US-JennyNeural', // in Azure's catalog, not given for Voice Live
    'diya', // an azure-realtime-native voice
    'marin', // GPT-Live's
  ])('sends the default voice, never %s', (unsupported) => {
    const sent = azureVoiceLiveCallCreate(OFFER.offerSdp, { ...SETTINGS, voice: unsupported });
    expect(sent).toMatchObject({ session: { voice: { name: 'en-US-AvaNeural', type: 'azure-standard' } } });
    expect(JSON.stringify(sent)).not.toContain(unsupported);
  });

  it('asks for the transcription model listed for every Voice Live model', () => {
    expect(azureVoiceLiveCallCreate(OFFER.offerSdp, SETTINGS)).toMatchObject({ session: { input_audio_transcription: { model: 'mai-transcribe-2' } } });
  });
});

describe('prices it never states', () => {
  it('exports no price, standby or key-source field anywhere', () => {
    const found = keysIn(azure).filter((k) => PRICE_FIELDS.includes(k));
    expect(found).toEqual([]);
  });

  it('says how Voice Live bills without a figure', () => {
    expect(AZURE_VOICE_LIVE_BILLING).toMatchObject({ unit: 'tokens', perMinutePublished: false });
    expect(Object.values(AZURE_VOICE_LIVE_BILLING).filter((v) => typeof v === 'number')).toEqual([]);
  });

  it('takes the descriptor\'s price, standby and key source from the owner, unchanged', () => {
    const { backend } = harness();
    const info: VoiceBackendInfo = backend.info;
    expect({
      keySource: info.keySource, activePerMin: info.activePerMin, standbyPerMin: info.standbyPerMin,
      pricingSource: info.pricingSource, standbyAfterS: info.standbyAfterS,
    }).toEqual(OWNER);
  });
});

describe('the endpoint', () => {
  it('builds the WebRTC control URL for a Foundry or Cognitive Services resource', () => {
    expect(azureVoiceLiveCallsUrl(CONFIG)).toBe(
      `wss://my-voice.services.ai.azure.com/voice-live/realtime/calls?api-version=${AZURE_VOICE_LIVE_API_VERSION}&model=gpt-realtime`,
    );
    expect(azureVoiceLiveCallsUrl({ endpoint: 'https://legacy.cognitiveservices.azure.com', model: 'gpt-realtime-mini' }))
      .toBe(`wss://legacy.cognitiveservices.azure.com/voice-live/realtime/calls?api-version=${AZURE_VOICE_LIVE_API_VERSION}&model=gpt-realtime-mini`);
  });

  it.each([
    ['plain http', { endpoint: 'http://my-voice.services.ai.azure.com/', model: 'gpt-realtime' }],
    ['another host', { endpoint: 'https://example.com/', model: 'gpt-realtime' }],
    ['a look-alike host', { endpoint: 'https://my-voice.services.ai.azure.com.example.com/', model: 'gpt-realtime' }],
    ['a path', { endpoint: 'https://my-voice.services.ai.azure.com/other', model: 'gpt-realtime' }],
    ['a query', { endpoint: 'https://my-voice.services.ai.azure.com/?x=1', model: 'gpt-realtime' }],
    ['a port', { endpoint: 'https://my-voice.services.ai.azure.com:8443/', model: 'gpt-realtime' }],
    ['user info', { endpoint: 'https://u:p@my-voice.services.ai.azure.com/', model: 'gpt-realtime' }],
    ['not a URL', { endpoint: 'my-voice', model: 'gpt-realtime' }],
    ['a model with a space', { endpoint: CONFIG.endpoint, model: 'gpt realtime' }],
    ['a model that adds a parameter', { endpoint: CONFIG.endpoint, model: 'gpt-realtime&api-key=x' }],
    ['no model', { endpoint: CONFIG.endpoint, model: '' }],
  ])('refuses %s', (_what, config) => {
    expect(azureVoiceLiveCallsUrl(config)).toBeNull();
  });
});

describe('create fails closed', () => {
  it.each<[string, Partial<AzureVoiceLiveDeps>]>([
    ['no data channel is wired (today)', { dataChannel: undefined }],
    ['the owner has no channel for this offer', { dataChannel: () => null }],
    ['building the channel fails', { dataChannel: () => { throw new Error(PROVIDER_TEXT); } }],
  ])('refuses with not_supported when %s, before any credential or network', async (_what, over) => {
    const h = harness(over);
    const err = await refusal(h.backend.create(OFFER, SETTINGS));
    expect(err.code).toBe('not_supported');
    expect(err.message).not.toContain(MARK);
    expect(h.credential).not.toHaveBeenCalled();
    expect(h.sockets).toHaveLength(0);
  });

  it('refuses when Azure voice is not set up, before asking for a channel or credential', async () => {
    const dataChannel = vi.fn(() => new FakeChannel());
    const h = harness({ config: () => null, dataChannel });
    expect((await refusal(h.backend.create(OFFER, SETTINGS))).code).toBe('off');
    expect(dataChannel).not.toHaveBeenCalled();
    expect(h.credential).not.toHaveBeenCalled();
  });

  it('refuses a malformed offer before asking for a channel or credential', async () => {
    const dataChannel = vi.fn(() => new FakeChannel());
    const h = harness({ dataChannel });
    expect((await refusal(h.backend.create({ transport: 'webrtc', offerSdp: 'not sdp' }, SETTINGS))).code).toBe('bad_offer');
    expect(dataChannel).not.toHaveBeenCalled();
    expect(h.credential).not.toHaveBeenCalled();
  });

  it.each<[string, () => Promise<AzureVoiceCredential | null>]>([
    ['none was found', async () => null],
    ['finding one failed', async () => { throw new Error(`az said ${TOKEN}`); }],
    ['it is not a wrapped credential', async () => ({ kind: 'entra' }) as unknown as AzureVoiceCredential],
  ])('refuses with no_key when %s, connects nowhere and releases the channel', async (_what, credential) => {
    const h = harness({ credential });
    const err = await refusal(h.backend.create(OFFER, SETTINGS));
    expect(err.code).toBe('no_key');
    expect(err.message).not.toContain(MARK);
    expect(h.sockets).toHaveLength(0);
    expect(h.channels[0].closed).toBe(1);
  });

  it('opens nothing when the channel is already gone, and keeps no subscription', async () => {
    const gone = new FakeChannel();
    gone.gone = true;
    const h = harness({ dataChannel: () => gone });
    expect((await refusal(h.backend.create(OFFER, SETTINGS))).code).toBe('create_failed');
    expect(h.sockets).toHaveLength(0);
    expect(gone.closed).toBe(1);
    expect(gone.listening).toBe(0);
  });

  it('gives up on a sign-in that never answers, and releases the channel', async () => {
    vi.useFakeTimers();
    const h = harness({ credential: () => new Promise<AzureVoiceCredential | null>(() => undefined) });
    const result = h.backend.create(OFFER, SETTINGS).then(() => null, (e: unknown) => e);
    await settle();
    vi.advanceTimersByTime(15_000);
    expect((await result as AzureVoiceLiveError).code).toBe('no_key');
    expect(h.sockets).toHaveLength(0);
    expect(h.channels[0].closed).toBe(1);
  });

  it('opens nothing when the channel can\'t be followed', async () => {
    const broken = new FakeChannel();
    broken.onFrame = () => { throw new Error(PROVIDER_TEXT); };
    const h = harness({ dataChannel: () => broken });
    expect((await refusal(h.backend.create(OFFER, SETTINGS))).code).toBe('create_failed');
    expect(h.sockets).toHaveLength(0);
    expect(broken.closed).toBe(1);
  });
});

describe('create', () => {
  it('sends an Entra token as a bearer header and a key as api-key, never in the URL', async () => {
    const entra = await startCall();
    expect(entra.socket.headers).toEqual({ Authorization: `Bearer ${TOKEN}` });
    const keyed = await startCall(harness({ credential: async () => AzureVoiceCredential.apiKey(KEY) }));
    expect(keyed.socket.headers).toEqual({ 'api-key': KEY });
    for (const call of [entra, keyed]) {
      expect(call.socket.url).toBe(azureVoiceLiveCallsUrl(CONFIG));
      expect(call.socket.url).not.toContain(MARK);
    }
  });

  it('sends the offer and session settings on the control socket once it opens, and takes the SDP answer', async () => {
    const h = harness();
    const creating = h.backend.create(OFFER, SETTINGS);
    await settle();
    const socket = h.sockets[0];
    expect(socket.sent).toEqual([]);
    socket.fire('open');
    expect(socket.sent).toEqual([azureVoiceLiveCallCreate(OFFER.offerSdp, SETTINGS)]);
    expect(socket.sent[0]).toEqual({
      type: 'rtc.call.sdp.create',
      sdp_offer: OFFER.offerSdp,
      session: {
        modalities: ['text', 'audio'],
        instructions: 'Speak briefly.',
        voice: { name: 'en-US-Harper:MAI-Voice-2-Flash', type: 'azure-standard' },
        turn_detection: { type: 'server_vad' },
        input_audio_transcription: { model: 'mai-transcribe-2' },
        tools: [{ type: 'function', name: AZURE_DELEGATION_TOOL, description: expect.any(String), parameters: { type: 'object', properties: {} } }],
      },
    });
    socket.receive({ type: 'rtc.call.sdp.created', sdp_answer: ANSWER });
    const session = await creating;
    expect(session.answerSdp).toBe(ANSWER);
    expect(session.id).toMatch(/^azvl_[0-9a-f]{32}$/);
    expect(h.channels[0].sent).toEqual([]);
  });

  it.each<[string, unknown]>([
    ['a call error', { type: 'rtc.call.error', operation: 'rtc.call.sdp.create', error: { type: 'invalid_request_error', code: 'missing_sdp', message: PROVIDER_TEXT } }],
    ['a plain error', { type: 'error', error: { type: 'invalid_request_error', code: 'missing_sdp', message: PROVIDER_TEXT } }],
  ])('turns %s before the answer into a fixed message and a short code', async (_what, frame) => {
    const h = harness();
    const creating = h.backend.create(OFFER, SETTINGS);
    await settle();
    h.sockets[0].fire('open');
    h.sockets[0].receive(frame);
    const err = await refusal(creating);
    expect(err.code).toBe('create_failed');
    expect(err.message).not.toContain(MARK);
    expect(err).not.toHaveProperty('cause');
    expect(JSON.stringify(h.log.mock.calls)).not.toContain(MARK);
    expect(h.log).toHaveBeenCalledWith('warn', expect.any(String), expect.objectContaining({ code: 'missing_sdp' }));
    expect(h.sockets[0].closes).toEqual([1000]);
    expect(h.channels[0].closed).toBe(1);
  });

  it('refuses an answer with no usable SDP', async () => {
    const h = harness();
    const creating = h.backend.create(OFFER, SETTINGS);
    await settle();
    h.sockets[0].fire('open');
    h.sockets[0].receive({ type: 'rtc.call.sdp.created', sdp_answer: PROVIDER_TEXT });
    const err = await refusal(creating);
    expect(err.code).toBe('bad_answer');
    expect(err.message).not.toContain(MARK);
  });

  it('does not take an answer from the data channel', async () => {
    vi.useFakeTimers();
    const h = harness();
    const result = h.backend.create(OFFER, SETTINGS).then(() => null, (e: unknown) => e);
    await settle();
    h.sockets[0].fire('open');
    h.channels[0].receive({ type: 'rtc.call.sdp.created', sdp_answer: ANSWER });
    vi.advanceTimersByTime(15_000);
    expect((await result as AzureVoiceLiveError).code).toBe('create_failed');
  });

  it.each<[string, (s: FakeSocket) => void]>([
    ['the socket closes first', (s) => s.fire('close', 1006)],
    ['the socket errors first', (s) => s.fire('error', new Error(`handshake failed: Authorization: Bearer ${TOKEN}`))],
  ])('fails the start when %s', async (_what, act) => {
    const h = harness();
    const creating = h.backend.create(OFFER, SETTINGS);
    await settle();
    act(h.sockets[0]);
    const err = await refusal(creating);
    expect(err.code).toBe('create_failed');
    expect(err.message).not.toContain(MARK);
    expect(JSON.stringify(h.log.mock.calls)).not.toContain(MARK);
  });

  it('fails the start when connecting throws, without its text', async () => {
    const h = harness({ connect: () => { throw new Error(`bad header ${TOKEN}`); } });
    const err = await refusal(h.backend.create(OFFER, SETTINGS));
    expect(err.code).toBe('create_failed');
    expect(err.message).not.toContain(MARK);
    expect(JSON.stringify(h.log.mock.calls)).not.toContain(MARK);
  });

  it('still settles when the wiring\'s logger throws', async () => {
    const h = harness({ log: () => { throw new Error('logger down'); } });
    const creating = h.backend.create(OFFER, SETTINGS);
    await settle();
    h.sockets[0].fire('close', 1006);
    expect((await refusal(creating)).code).toBe('create_failed');
  });

  it('gives up when no answer comes', async () => {
    vi.useFakeTimers();
    const h = harness();
    const result = h.backend.create(OFFER, SETTINGS).then(() => null, (e: unknown) => e);
    await settle();
    h.sockets[0].fire('open');
    vi.advanceTimersByTime(15_000);
    const err = await result;
    expect(err).toBeInstanceOf(AzureVoiceLiveError);
    expect((err as AzureVoiceLiveError).code).toBe('create_failed');
    expect(h.sockets[0].closes).toEqual([1000]);
  });
});

describe('events, each from its own channel', () => {
  const fromData: Array<[string, unknown[], VoiceEvent[]]> = [
    ['speech starting', [{ type: 'input_audio_buffer.speech_started', audio_start_ms: 10, item_id: 'item_1' }], [{ type: 'speech_started' }]],
    ['the person\'s words', [{ type: 'conversation.item.input_audio_transcription.delta', item_id: 'item_1', content_index: 0, delta: 'hi' }],
      [{ type: 'transcript', speaker: 'person', delta: 'hi' }]],
    ['the voice\'s words', [{ type: 'response.audio_transcript.delta', item_id: 'item_2', delta: 'hello' }], [{ type: 'transcript', speaker: 'voice', delta: 'hello' }]],
    ['a whole transcript after its deltas, once', [
      { type: 'conversation.item.input_audio_transcription.delta', item_id: 'item_3', delta: 'status' },
      { type: 'conversation.item.input_audio_transcription.completed', item_id: 'item_3', transcript: 'status' },
    ], [{ type: 'transcript', speaker: 'person', delta: 'status' }]],
    ['a whole transcript with no deltas', [{ type: 'conversation.item.input_audio_transcription.completed', item_id: 'item_4', transcript: 'status please' }],
      [{ type: 'transcript', speaker: 'person', delta: 'status please' }]],
    ['the voice\'s whole transcript with no deltas', [{ type: 'response.audio_transcript.done', item_id: 'item_5', transcript: 'Checking.' }],
      [{ type: 'transcript', speaker: 'voice', delta: 'Checking.' }]],
    ['audio, lifecycle and anything else', [
      { type: 'response.audio.delta', delta: AUDIO },
      { type: 'response.created', response: {} },
      { type: 'response.done', response: { usage: { total_tokens: 10 } } },
      { type: 'conversation.item.created', item: { content: [{ transcript: PROVIDER_TEXT }] } },
      { type: 'response.output_item.done', item: { type: 'function_call', call_id: 'call_9', name: AZURE_DELEGATION_TOOL } },
    ], []],
    ['anything malformed', ['not json', '[1,2]', { type: 42 }, { type: 'conversation.item.input_audio_transcription.delta', delta: 7 }], []],
    ['an oversized frame', [{ type: 'response.audio_transcript.delta', item_id: 'item_6', delta: 'x'.repeat(1024 * 1024) }], []],
  ];

  const fromControl: Array<[string, unknown[], VoiceEvent[]]> = [
    ['a call to the delegation tool', [{ type: 'response.function_call_arguments.done', call_id: 'call_1', name: AZURE_DELEGATION_TOOL, arguments: PROVIDER_TEXT }],
      [{ type: 'delegation', id: 'call_1' }]],
    ['a call with no name (the only tool)', [{ type: 'response.function_call_arguments.done', call_id: 'call_2', arguments: '{}' }], [{ type: 'delegation', id: 'call_2' }]],
    ['a call to any other tool', [{ type: 'response.function_call_arguments.done', call_id: 'call_3', name: 'some_other_tool', arguments: '{}' }], []],
    ['the same call twice', [
      { type: 'response.function_call_arguments.done', call_id: 'call_4', arguments: '{}' },
      { type: 'response.function_call_arguments.done', call_id: 'call_4', arguments: '{}' },
    ], [{ type: 'delegation', id: 'call_4' }]],
    ['a call with an unusable id', [{ type: 'response.function_call_arguments.done', call_id: 'call 5/../x', arguments: '{}' }], []],
    ['an error, without its message', [{ type: 'error', error: { type: 'invalid_request_error', code: 'rate_limited', message: PROVIDER_TEXT } }],
      [{ type: 'error', code: 'rate_limited' }]],
    ['an error with an odd code', [{ type: 'error', error: { code: `Bad Code ${MARK}`, message: PROVIDER_TEXT } }], [{ type: 'error' }]],
    ['a call error after the start', [{ type: 'rtc.call.error', error: { code: 'server_error', message: PROVIDER_TEXT } }], [{ type: 'error', code: 'server_error' }]],
    ['rate limits, warnings and session updates', [
      { type: 'rate_limits.updated', rate_limits: [] },
      { type: 'warning', warning: { message: PROVIDER_TEXT } },
      { type: 'session.updated', session: { instructions: PROVIDER_TEXT } },
    ], []],
  ];

  it.each(fromData)('data channel: %s', async (_what, frames, expected) => {
    const { channel, events } = await attachedCall();
    for (const frame of frames) channel.receive(frame);
    expect(events).toEqual(expected);
    expect(JSON.stringify(events)).not.toContain(MARK);
    expect(JSON.stringify(events)).not.toContain(AUDIO);
  });

  it.each(fromControl)('control socket: %s', async (_what, frames, expected) => {
    const { socket, events } = await attachedCall();
    for (const frame of frames) socket.receive(frame);
    expect(events).toEqual(expected);
    expect(JSON.stringify(events)).not.toContain(MARK);
  });

  it.each(fromData.filter(([, , expected]) => expected.length > 0))('drops %s when it comes on the control socket', async (_what, frames) => {
    const { socket, events, log } = await attachedCall();
    for (const frame of frames) socket.receive(frame);
    expect(events).toEqual([]);
    expect(log).toHaveBeenCalledWith('warn', 'Azure Voice Live event on an unexpected channel', expect.objectContaining({ channel: 'control' }));
  });

  it.each(fromControl.filter(([, , expected]) => expected.length > 0))('drops %s when it comes on the data channel', async (_what, frames) => {
    const { channel, events, log } = await attachedCall();
    for (const frame of frames) channel.receive(frame);
    expect(events).toEqual([]);
    expect(log).toHaveBeenCalledWith('warn', 'Azure Voice Live event on an unexpected channel', expect.objectContaining({ channel: 'data' }));
  });

  it('logs a stream of misrouted events once', async () => {
    const { socket, log } = await attachedCall();
    for (let i = 0; i < 5; i++) socket.receive({ type: 'response.audio_transcript.delta', item_id: `item_${i}`, delta: 'x' });
    expect(log.mock.calls.filter(([, message]) => message === 'Azure Voice Live event on an unexpected channel')).toHaveLength(1);
  });

  it('does not let the data channel set when the session expires', async () => {
    const { session, socket, channel } = await attachedCall();
    channel.receive({ type: 'session.created', session: { expires_at: clock.now / 1000 - 1 } });
    const closed: VoiceBackendClosed[] = [];
    session.onClosed((c) => closed.push(c));
    socket.fire('close', 1000);
    expect(closed).toEqual([{ reason: 'connection_lost' }]);
  });

  it('holds events from before attach and delivers them, in order, once attached', async () => {
    const call = await startCall();
    call.channel.receive({ type: 'input_audio_buffer.speech_started' });
    call.socket.receive({ type: 'response.function_call_arguments.done', call_id: 'call_early', arguments: '{}' });
    await call.session.attach();
    const events: VoiceEvent[] = [];
    call.session.onEvent((event) => events.push(event));
    call.channel.receive({ type: 'response.audio_transcript.delta', item_id: 'item_7', delta: 'later' });
    expect(events).toEqual([]);
    call.runDeferred();
    expect(events).toEqual([{ type: 'speech_started' }, { type: 'delegation', id: 'call_early' }, { type: 'transcript', speaker: 'voice', delta: 'later' }]);
    expect(() => call.session.answer('call_early', 'Done.', 'final')).not.toThrow();
  });

  it('holds every delegation from before attach, even past the cap on held events', async () => {
    const call = await startCall();
    for (let i = 0; i < 70; i++) call.channel.receive({ type: 'input_audio_buffer.speech_started' });
    call.socket.receive({ type: 'response.function_call_arguments.done', call_id: 'call_late', arguments: '{}' });
    await call.session.attach();
    const events: VoiceEvent[] = [];
    call.session.onEvent((event) => events.push(event));
    call.runDeferred();
    expect(events).toHaveLength(65);
    expect(events[events.length - 1]).toEqual({ type: 'delegation', id: 'call_late' });
  });

  it('keeps delivering when a listener throws, and logs only its kind', async () => {
    const call = await attachedCall();
    call.session.onEvent(() => { throw new Error(PROVIDER_TEXT); });
    const after: VoiceEvent[] = [];
    call.session.onEvent((event) => after.push(event));
    call.channel.receive({ type: 'input_audio_buffer.speech_started' });
    expect(call.events).toEqual([{ type: 'speech_started' }]);
    expect(after).toEqual([{ type: 'speech_started' }]);
    expect(JSON.stringify(call.log.mock.calls)).not.toContain(MARK);
  });
});

describe('answers go on the data channel only', () => {
  async function delegated() {
    const call = await attachedCall();
    call.socket.receive({ type: 'response.function_call_arguments.done', call_id: 'call_1', arguments: '{}' });
    call.socket.sent.length = 0;
    return call;
  }

  it('speaks an interim answer as given, and keeps the request open', async () => {
    const { session, socket, channel } = await delegated();
    session.answer('call_1', 'Still checking.', 'interim');
    session.answer('call_1', 'Still working on it.', 'interim');
    expect(channel.sent).toEqual(['Still checking.', 'Still working on it.'].map((text) => ({
      type: 'response.create',
      response: { pre_generated_assistant_message: { type: 'message', role: 'assistant', content: [{ type: 'text', text }] } },
    })));
    expect(socket.sent).toEqual([]);
  });

  it('returns a final answer as the tool output, asks for a response, and closes the request', async () => {
    const { session, socket, channel } = await delegated();
    session.answer('call_1', 'Two agents are running.', 'final');
    expect(channel.sent).toEqual([
      { type: 'conversation.item.create', item: { type: 'function_call_output', call_id: 'call_1', output: 'Two agents are running.' } },
      { type: 'response.create' },
    ]);
    expect(socket.sent).toEqual([]);
    expect(() => session.answer('call_1', 'Again.', 'final')).toThrow(expect.objectContaining({ code: 'bad_delegation' }));
  });

  it('never sends a cancel or an unprompted line', async () => {
    const { session, socket, channel } = await delegated();
    session.answer('call_1', 'Done.', 'final');
    const sent = JSON.stringify([socket.sent, channel.sent]);
    expect(sent).not.toContain('response.cancel');
    expect(sent).not.toContain('output_audio_buffer.clear');
  });

  it('refuses a request that was never opened', async () => {
    const { session, channel } = await delegated();
    expect(() => session.answer('call_other', 'Hi.', 'final')).toThrow(expect.objectContaining({ code: 'bad_delegation' }));
    expect(channel.sent).toEqual([]);
  });

  it('throws when the channel can\'t take the answer', async () => {
    const { session, channel } = await delegated();
    channel.sendError = new Error('channel not open');
    expect(() => session.answer('call_1', 'Hi.', 'interim')).toThrow('channel not open');
  });

  it('cuts a long answer', async () => {
    const { session, channel } = await delegated();
    session.answer('call_1', 'a'.repeat(5000), 'final');
    const item = (channel.sent[0] as { item: { output: string } }).item;
    expect(item.output).toHaveLength(2000);
  });

  it('refuses to send before attach and after the end', async () => {
    const started = await startCall();
    started.socket.receive({ type: 'response.function_call_arguments.done', call_id: 'call_1', arguments: '{}' });
    expect(() => started.session.answer('call_1', 'Hi.', 'final')).toThrow(expect.objectContaining({ code: 'not_attached' }));
    const attached = await delegated();
    await attached.session.close();
    expect(() => attached.session.answer('call_1', 'Hi.', 'final')).toThrow(expect.objectContaining({ code: 'not_attached' }));
  });
});

describe('ends', () => {
  function closedOf(session: VoiceBackendSession): VoiceBackendClosed[] {
    const closed: VoiceBackendClosed[] = [];
    session.onClosed((c) => closed.push(c));
    return closed;
  }

  it('closes as requested, once, releasing both channels', async () => {
    const { session, socket, channel } = await attachedCall();
    const closed = closedOf(session);
    expect(await session.close()).toEqual({ reason: 'requested' });
    expect(await session.close()).toEqual({ reason: 'requested' });
    expect(closed).toEqual([{ reason: 'requested' }]);
    expect(socket.closes).toEqual([1000]);
    expect(channel.closed).toBe(1);
    expect(channel.listening).toBe(0);
    expect(session.isClosed).toBe(true);
    socket.fire('close', 1000);
    expect(closed).toHaveLength(1);
  });

  it('ends when the data channel never opens, rather than go on deaf', async () => {
    vi.useFakeTimers();
    const channel = new FakeChannel(false);
    const call = await attachedCall(harness({ dataChannel: () => channel }));
    const closed = closedOf(call.session);
    vi.advanceTimersByTime(14_999);
    expect(closed).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(closed).toEqual([{ reason: 'connection_lost' }]);
    expect(call.log.mock.calls.map(([, message]) => message)).toContain('Azure Voice Live data channel did not open');
    expect(channel.closed).toBe(1);
  });

  it('carries on when the data channel opens after attach', async () => {
    vi.useFakeTimers();
    const channel = new FakeChannel(false);
    const call = await attachedCall(harness({ dataChannel: () => channel }));
    const closed = closedOf(call.session);
    vi.advanceTimersByTime(5_000);
    channel.open();
    vi.advanceTimersByTime(60_000);
    expect(closed).toEqual([]);
    expect(call.session.isClosed).toBe(false);
  });

  it('ends when the data channel goes away, rather than go on deaf', async () => {
    const { session, socket, channel } = await attachedCall();
    const closed = closedOf(session);
    channel.drop();
    expect(closed).toEqual([{ reason: 'connection_lost' }]);
    expect(socket.closes).toEqual([1000]);
  });

  it('reads a dropped control socket as connection_lost', async () => {
    const { session, socket, channel } = await attachedCall();
    const closed = closedOf(session);
    socket.fire('close', 1006);
    expect(closed).toEqual([{ reason: 'connection_lost' }]);
    expect(channel.closed).toBe(1);
    expect(await session.close()).toEqual({ reason: 'connection_lost' });
  });

  it('reads a drop after the session expires as expired, and one before as connection_lost', async () => {
    const early = await attachedCall();
    early.socket.receive({ type: 'session.created', session: { expires_at: clock.now / 1000 + 60 } });
    const earlyClosed = closedOf(early.session);
    early.socket.fire('close', 1000);
    expect(earlyClosed).toEqual([{ reason: 'connection_lost' }]);

    const late = await attachedCall();
    late.socket.receive({ type: 'session.created', session: { expires_at: clock.now / 1000 + 60 } });
    const lateClosed = closedOf(late.session);
    clock.now += 61_000;
    late.socket.fire('close', 1000);
    expect(lateClosed).toEqual([{ reason: 'expired' }]);
  });

  it('attaches once, and drops events after the end', async () => {
    const call = await attachedCall();
    await expect(call.session.attach()).rejects.toMatchObject({ code: 'attach_failed' });
    await call.session.close();
    call.channel.receive({ type: 'input_audio_buffer.speech_started' });
    call.socket.receive({ type: 'response.function_call_arguments.done', call_id: 'call_1', arguments: '{}' });
    expect(call.events).toEqual([]);
  });
});

describe('the credential', () => {
  const both: Array<[string, string, AzureVoiceCredential]> = [
    ['an Entra token', TOKEN, AzureVoiceCredential.entraToken(TOKEN)],
    ['a key', KEY, AzureVoiceCredential.apiKey(KEY)],
  ];

  it.each(both)('never shows %s', (_what, secret, credential) => {
    const shown = [
      String(credential), `${credential}`, JSON.stringify(credential), JSON.stringify({ credential }),
      inspect(credential), inspect({ credential }, { depth: 5, showHidden: true }), format('%o %O %j %s', credential, credential, credential, credential),
      JSON.stringify(Object.entries(credential)), JSON.stringify({ ...credential }), JSON.stringify(structuredClone({ ...credential })),
      Reflect.ownKeys(credential).map(String).join(','),
    ];
    for (const text of shown) expect(text).not.toContain(secret);
    expect(String(credential)).toBe('[redacted]');
    expect(Object.isFrozen(credential)).toBe(true);
  });

  it('has nothing that returns its value', () => {
    const credential = AzureVoiceCredential.entraToken(TOKEN);
    expect(Reflect.ownKeys(credential)).toEqual(['kind']);
    expect(Object.getOwnPropertyNames(AzureVoiceCredential.prototype).sort()).toEqual(['constructor', 'toJSON', 'toString']);
    expect(Object.getOwnPropertySymbols(AzureVoiceCredential.prototype)).toEqual([inspect.custom]);
    for (const name of Object.getOwnPropertyNames(AzureVoiceCredential)) expect(name).not.toMatch(/reveal|secret|value|header/i);
  });

  it.each(['', '   ', 'a\r\nX-Injected: 1', 'tab\there'])('refuses an unusable value (%j) without quoting it', (value) => {
    expect(() => AzureVoiceCredential.apiKey(value)).toThrow(TypeError);
    expect(() => AzureVoiceCredential.entraToken(value)).toThrow('That Azure credential is not usable.');
  });
});

describe('nothing leaves but the call', () => {
  it('keeps the credential, provider text, SDP and audio out of logs, events and errors over a whole call', async () => {
    const call = await attachedCall();
    call.socket.receive({ type: 'session.created', session: { expires_at: clock.now / 1000 + 60, instructions: PROVIDER_TEXT } });
    call.channel.receive({ type: 'response.audio.delta', delta: AUDIO });
    call.socket.receive({ type: 'error', error: { code: 'rate_limited', message: PROVIDER_TEXT } });
    call.socket.receive({ type: 'response.function_call_arguments.done', call_id: 'call_1', arguments: PROVIDER_TEXT });
    call.session.answer('call_1', 'Done.', 'final');
    call.socket.fire('close', 1006);
    const seen = JSON.stringify([call.events, call.log.mock.calls]);
    for (const secret of [MARK, AUDIO, 'offerpwd', 'answerpwd']) expect(seen).not.toContain(secret);
    expect(JSON.stringify([call.socket.sent, call.channel.sent])).not.toContain(TOKEN);
  });
});

describe('what the module exports', () => {
  it('is exactly the reviewed surface', () => {
    expect(Object.keys(azure).sort()).toEqual([
      'AZURE_DELEGATION_TOOL', 'AZURE_VOICE_LIVE_API_VERSION', 'AZURE_VOICE_LIVE_BILLING', 'AZURE_VOICE_LIVE_FACTS', 'AZURE_VOICE_LIVE_VOICES',
      'AzureVoiceCredential', 'AzureVoiceLiveError', 'azureVoiceLiveCallCreate', 'azureVoiceLiveCallsUrl', 'azureVoiceLiveSession',
      'createAzureVoiceLiveBackend',
    ]);
  });
});

describe('every word the voice model is sent', () => {
  const NAMES = ['Juniper', '', '  ', DEFAULT_DISPATCHER_NAME, DISPATCHER_CONTROLLER_NAME, 'my dispatcher', 'The Controller'];

  it.each(NAMES)('speaks of no one else, for the name %j', (name) => {
    const instructions = voiceInstructions(harness().backend.info, name);
    const sent = { ...azureVoiceLiveCallCreate(OFFER.offerSdp, { ...SETTINGS, instructions }), sdp_offer: undefined };
    for (const text of [AZURE_VOICE_LIVE_FACTS.delegationInstruction, instructions, JSON.stringify(sent)]) {
      expect(text).not.toMatch(/\bdispatcher\b|\bcontroller\b/i);
      expect(text).not.toMatch(THIRD_PERSON_WORDS);
    }
    expect(instructions).toContain(AZURE_DELEGATION_TOOL);
  });

  it('names the tool it defines, and the tool takes nothing', () => {
    expect(AZURE_VOICE_LIVE_FACTS.delegationInstruction).toContain(`call ${AZURE_DELEGATION_TOOL}`);
    expect(azureVoiceLiveCallCreate(OFFER.offerSdp, SETTINGS)).toMatchObject({
      session: { tools: [{ type: 'function', name: AZURE_DELEGATION_TOOL, parameters: { type: 'object', properties: {} } }] },
    });
  });
});
