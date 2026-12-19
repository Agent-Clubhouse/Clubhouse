/**
 * Azure Voice Live as a VoiceBackend, on mocks only: a fake control socket
 * and a fake data channel stand in for Azure and the renderer, `ws` and fetch
 * refuse to be used, and every credential is a fake value.
 *
 * Covers the create handshake and its refusals (it fails closed without the
 * data channel), which channel each event and command uses (with negative
 * controls for the wrong one), how a delegation is matched to a completed
 * response, transcript identity and order, the limits that end a call rather
 * than forget an id, send failures and partial answers, ends during the start
 * and late callbacks, the capabilities it does and doesn't claim, voices,
 * prices it never states, the credential's redaction, fixed error text, what
 * the module exports, and every word the voice model is sent.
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
  sendError: Error | null = null;
  /** Sends taken before every later one throws. */
  takes = Infinity;
  /** An event whose listener can't be registered. */
  refuse: string | null = null;
  private readonly handlers = new Map<string, Listener[]>();
  constructor(readonly url: string, readonly headers: Record<string, string>) {}
  on(event: string, listener: (...args: never[]) => void): this {
    if (event === this.refuse) throw new Error(PROVIDER_TEXT);
    this.handlers.set(event, [...(this.handlers.get(event) ?? []), listener as Listener]);
    return this;
  }
  send(data: string): void {
    if (this.sendError) throw this.sendError;
    if (this.sent.length >= this.takes) throw new Error(PROVIDER_TEXT);
    this.sent.push(JSON.parse(data) as Record<string, unknown>);
  }
  close(code?: number): void { this.closes.push(code ?? 0); }
  fire(event: string, ...args: unknown[]): void { for (const l of this.handlers.get(event) ?? []) l(...args); }
  receive(frame: unknown): void { this.fire('message', Buffer.from(typeof frame === 'string' ? frame : JSON.stringify(frame))); }
}

class FakeChannel implements AzureVoiceLiveDataChannel {
  readonly sent: Array<Record<string, unknown>> = [];
  closed = 0;
  sendError: Error | null = null;
  /** Sends taken before every later one throws. */
  takes = Infinity;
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
    if (this.sent.length >= this.takes) throw new Error(PROVIDER_TEXT);
    this.sent.push(JSON.parse(frame) as Record<string, unknown>);
  }
  /** Runs inside close(), as an owner's port might. */
  whileClosing: (() => void) | null = null;
  close(): void { this.closed++; this.whileClosing?.(); }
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

/** An event without the utterance id, which one test below checks on its own. */
const bare = (event: VoiceEvent): VoiceEvent => {
  if (!('utterance' in event)) return event;
  const { utterance: _id, ...rest } = event;
  return rest as VoiceEvent;
};

async function attachedCall(h = harness()) {
  const call = await startCall(h);
  await call.session.attach();
  call.runDeferred();
  const events: VoiceEvent[] = [];
  call.session.onEvent((event) => events.push(bare(event)));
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

  it('opens nothing and asks for no credential when the channel is already gone, and keeps no subscription', async () => {
    const gone = new FakeChannel();
    gone.gone = true;
    const h = harness({ dataChannel: () => gone });
    expect((await refusal(h.backend.create(OFFER, SETTINGS))).code).toBe('create_failed');
    expect(h.credential).not.toHaveBeenCalled();
    expect(h.sockets).toHaveLength(0);
    expect(gone.closed).toBe(1);
    expect(gone.listening).toBe(0);
  });

  it('gives up on a sign-in that never answers at 15 seconds, not before, and releases the channel', async () => {
    vi.useFakeTimers();
    const h = harness({ credential: () => new Promise<AzureVoiceCredential | null>(() => undefined) });
    let outcome: unknown = 'pending';
    h.backend.create(OFFER, SETTINGS).then(() => { outcome = null; }, (e: unknown) => { outcome = e; });
    await settle();
    vi.advanceTimersByTime(14_999);
    await settle();
    expect(outcome).toBe('pending');
    expect(h.channels[0].closed).toBe(0);
    vi.advanceTimersByTime(1);
    await settle();
    expect((outcome as AzureVoiceLiveError).code).toBe('no_key');
    expect(h.sockets).toHaveLength(0);
    expect(h.channels[0].closed).toBe(1);
  });

  it('fails at once when the channel goes away during sign-in, and connects nowhere', async () => {
    const h = harness({ credential: () => new Promise<AzureVoiceCredential | null>(() => undefined) });
    const creating = h.backend.create(OFFER, SETTINGS);
    await settle();
    h.channels[0].drop();
    const err = await refusal(creating);
    expect(err.code).toBe('create_failed');
    expect(err.message).toBe('The voice connection closed before the call started.');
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
        tool_choice: 'auto',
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
const TOOL = AZURE_DELEGATION_TOOL;

/** The control socket's half of a call, with the fields the reference lists. */
function argsDone(callId: string, responseId = `resp_${callId}`, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { type: 'response.function_call_arguments.done', response_id: responseId, item_id: `fc_${callId}`, output_index: 0, call_id: callId, arguments: PROVIDER_TEXT, ...extra };
}

/** A function_call in `response.output`. */
function fnCall(callId: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { type: 'function_call', id: `fc_${callId}`, call_id: callId, name: TOOL, arguments: PROVIDER_TEXT, status: 'completed', ...extra };
}

/** The data channel's `response.done`. */
function responseDone(responseId: string, output: unknown[], status = 'completed'): Record<string, unknown> {
  return { type: 'response.done', response: { id: responseId, object: 'realtime.response', status, status_details: null, output, usage: { total_tokens: 12 } } };
}

interface Wire { socket: FakeSocket; channel: FakeChannel }

/** Both halves of one call: its arguments on the control socket, its completed response on the data channel. */
function delegate(call: Wire, callId: string, responseId = `resp_${callId}`): void {
  call.socket.receive(argsDone(callId, responseId));
  call.channel.receive(responseDone(responseId, [fnCall(callId)]));
}

const heard = (itemId: string) => ({ type: 'input_audio_buffer.speech_started', audio_start_ms: 0, item_id: itemId });
const personDelta = (itemId: string, delta: string) => ({ type: 'conversation.item.input_audio_transcription.delta', item_id: itemId, content_index: 0, delta });
const personDone = (itemId: string, transcript: string) => ({ type: 'conversation.item.input_audio_transcription.completed', item_id: itemId, content_index: 0, transcript });
const voiceDelta = (itemId: string, delta: string, part = 0) => ({ type: 'response.audio_transcript.delta', response_id: 'resp_v', item_id: itemId, output_index: 0, content_index: part, delta });
const voiceDone = (itemId: string, transcript: string, part = 0) => ({ type: 'response.audio_transcript.done', response_id: 'resp_v', item_id: itemId, output_index: 0, content_index: part, transcript });

const person = (delta: string): VoiceEvent => ({ type: 'transcript', speaker: 'person', delta });
const voiceSays = (delta: string): VoiceEvent => ({ type: 'transcript', speaker: 'voice', delta });
const delegation = (id: string): VoiceEvent => ({ type: 'delegation', id });

function closedOf(session: VoiceBackendSession): VoiceBackendClosed[] {
  const closed: VoiceBackendClosed[] = [];
  session.onClosed((c) => closed.push(c));
  return closed;
}

const messagesOf = (log: { mock: { calls: Array<Parameters<AzureVoiceLiveLog>> } }): string[] => log.mock.calls.map(([, message]) => message);

describe('events, each from its own channel', () => {
  const fromData: Array<[string, unknown[], VoiceEvent[]]> = [
    ['speech starting', [heard('in_1')], [{ type: 'speech_started' }]],
    ['the person\'s words', [personDelta('in_1', 'hi')], [person('hi')]],
    ['the voice\'s words', [voiceDelta('out_1', 'hello')], [voiceSays('hello')]],
    ['a whole transcript after its deltas, once', [personDelta('in_3', 'status'), personDone('in_3', 'status')], [person('status')]],
    ['a whole transcript with no deltas', [personDone('in_4', 'status please')], [person('status please')]],
    ['a whole transcript after only empty deltas', [personDelta('in_5', ''), personDone('in_5', 'status')], [person('status')]],
    ['the voice\'s whole transcript with no deltas', [voiceDone('out_5', 'Checking.')], [voiceSays('Checking.')]],
    ['lifecycle and anything else', [
      { type: 'response.created', response: {} },
      responseDone('resp_x', [{ type: 'message', role: 'assistant', content: [{ type: 'audio', transcript: PROVIDER_TEXT }] }]),
      { type: 'conversation.item.created', item: { content: [{ transcript: PROVIDER_TEXT }] } },
      { type: 'response.output_item.done', item: { type: 'function_call', call_id: 'call_9', name: TOOL } },
    ], []],
  ];

  const fromControl: Array<[string, unknown[], VoiceEvent[]]> = [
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
    const { channel, events, session } = await attachedCall();
    for (const frame of frames) channel.receive(frame);
    expect(events).toEqual(expected);
    expect(session.isClosed).toBe(false);
    expect(JSON.stringify(events)).not.toContain(MARK);
    expect(JSON.stringify(events)).not.toContain(AUDIO);
  });

  it.each(fromControl)('control socket: %s', async (_what, frames, expected) => {
    const { socket, events } = await attachedCall();
    for (const frame of frames) socket.receive(frame);
    expect(events).toEqual(expected);
    expect(JSON.stringify(events)).not.toContain(MARK);
  });

  // Transcripts are read from either channel (#5301); everything else of the data channel's is still dropped.
  const dataOnly = fromData.filter(([, , expected]) => expected.length > 0 && expected.every((e) => e.type !== 'transcript'));
  it.each(dataOnly)('drops %s when it comes on the control socket', async (_what, frames) => {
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

  it('never delivers a call whose halves come on the wrong channels', async () => {
    const { socket, channel, events, log } = await attachedCall();
    channel.receive(argsDone('call_1'));
    socket.receive(responseDone('resp_call_1', [fnCall('call_1')]));
    expect(events).toEqual([]);
    expect(log).toHaveBeenCalledWith('warn', 'Azure Voice Live event on an unexpected channel', { channel: 'data', kind: 'call_args' });
    expect(log).toHaveBeenCalledWith('warn', 'Azure Voice Live event on an unexpected channel', { channel: 'control', kind: 'response_done' });
  });

  it('logs a stream of misrouted events once per channel and kind', async () => {
    const { socket, channel, log } = await attachedCall();
    for (let i = 0; i < 5; i++) socket.receive(responseDone(`resp_${i}`, []));
    for (let i = 0; i < 5; i++) channel.receive({ type: 'error', error: { code: 'rate_limited' } });
    for (let i = 0; i < 5; i++) socket.receive(heard(`in_${i}`));
    expect(log.mock.calls.filter(([, message]) => message === 'Azure Voice Live event on an unexpected channel').map(([, , meta]) => meta)).toEqual([
      { channel: 'control', kind: 'response_done' }, { channel: 'data', kind: 'error' }, { channel: 'control', kind: 'speech_started' },
    ]);
  });

  it('does not let the data channel set when the session expires', async () => {
    const { session, socket, channel } = await attachedCall();
    channel.receive({ type: 'session.created', session: { expires_at: clock.now / 1000 - 1 } });
    const closed = closedOf(session);
    socket.fire('close', 1000);
    expect(closed).toEqual([{ reason: 'connection_lost' }]);
  });

  it('holds events from before attach and delivers them, in order, once attached', async () => {
    const call = await startCall();
    call.channel.receive(heard('in_1'));
    call.channel.receive(personDone('in_1', 'status'));
    delegate(call, 'call_early');
    await call.session.attach();
    const events: VoiceEvent[] = [];
    call.session.onEvent((event) => events.push(bare(event)));
    call.channel.receive(voiceDelta('out_7', 'later'));
    expect(events).toEqual([]);
    call.runDeferred();
    expect(events).toEqual([{ type: 'speech_started' }, person('status'), delegation('call_early'), voiceSays('later')]);
    expect(() => call.session.answer('call_early', 'Done.', 'final')).not.toThrow();
  });

  it('keeps delivering when a listener throws, and logs fixed text only', async () => {
    const call = await attachedCall();
    call.session.onEvent(() => {
      const err = new Error(PROVIDER_TEXT);
      err.name = MARK;
      throw err;
    });
    const after: VoiceEvent[] = [];
    call.session.onEvent((event) => after.push(bare(event)));
    call.channel.receive(heard('in_1'));
    expect(call.events).toEqual([{ type: 'speech_started' }]);
    expect(after).toEqual([{ type: 'speech_started' }]);
    expect(call.log).toHaveBeenCalledWith('warn', 'Azure Voice Live event listener failed', undefined);
    expect(JSON.stringify(call.log.mock.calls)).not.toContain(MARK);
  });
});

describe('a frame it can\'t use ends the call', () => {
  const unusable: Array<[string, 'control' | 'data', unknown]> = [
    ['text that is not JSON', 'data', 'not json'],
    ['JSON that is not an event', 'data', '[1,2]'],
    ['an event with no type', 'data', { type: 42 }],
    ['an oversized frame', 'data', JSON.stringify(voiceDelta('out_6', 'x'.repeat(1024 * 1024)))],
    ['a transcript with no item id', 'data', { type: 'conversation.item.input_audio_transcription.delta', content_index: 0, delta: 'hi' }],
    ['a transcript whose words are not text', 'data', { type: 'response.audio_transcript.delta', item_id: 'out_1', delta: 7 }],
    ['a transcript with an odd content index', 'data', { ...voiceDelta('out_1', 'hi'), content_index: -1 }],
    ['a transcript with an unusable event id', 'data', { ...voiceDelta('out_1', 'hi'), event_id: `ev 1 ${MARK}` }],
    ['speech with an unusable item id', 'data', { type: 'input_audio_buffer.speech_started', item_id: `a b ${MARK}` }],
    ['speech with no item id, which nothing could tie to its words', 'data', { type: 'input_audio_buffer.speech_started', audio_start_ms: 0 }],
    ['a failed transcription with no item id', 'data', { type: 'conversation.item.input_audio_transcription.failed', content_index: 0, error: { message: PROVIDER_TEXT } }],
    ['a listed call with a null id', 'data', responseDone('resp_1', [fnCall('call_1', { id: null })])],
    ['a listed call with a status that is not text', 'data', responseDone('resp_1', [fnCall('call_1', { status: 3 })])],
    ['a listed call with a null status', 'data', responseDone('resp_1', [fnCall('call_1', { status: null })])],
    ['a response with no id', 'data', { type: 'response.done', response: { status: 'completed', output: [] } }],
    ['a response whose output is not a list', 'data', { type: 'response.done', response: { id: 'resp_1', status: 'completed', output: {} } }],
    ['a listed call with no name', 'data', responseDone('resp_1', [fnCall('call_1', { name: undefined })])],
    ['a listed call with no call id', 'data', responseDone('resp_1', [fnCall('call_1', { call_id: undefined })])],
    ['a listed call with an unusable item id', 'data', responseDone('resp_1', [fnCall('call_1', { id: 'fc 1/..' })])],
    ['text that is not JSON', 'control', 'not json'],
    ['arguments with no response id', 'control', argsDone('call_1', 'resp_1', { response_id: undefined })],
    ['arguments with no item id', 'control', argsDone('call_1', 'resp_1', { item_id: undefined })],
    ['arguments with an unusable call id', 'control', argsDone('call 5/../x')],
    ['arguments with a name that is not text', 'control', argsDone('call_1', 'resp_1', { name: 42 })],
  ];

  it.each(unusable)('%s on the %s channel', async (_what, from, frame) => {
    const call = await attachedCall();
    const closed = closedOf(call.session);
    (from === 'data' ? call.channel : call.socket).receive(frame);
    expect(closed).toEqual([{ reason: 'other' }]);
    expect(call.events).toEqual([]);
    expect(call.log).toHaveBeenCalledWith('warn', 'Azure Voice Live frame not usable; ending the call', expect.objectContaining({ channel: from }));
    expect(JSON.stringify(call.log.mock.calls)).not.toContain(MARK);
    expect(call.channel.closed).toBe(1);
    expect(call.socket.closes).toEqual([1000]);
  });
});

describe('a delegation needs both halves to agree', () => {
  it('delivers once when the arguments come first', async () => {
    const call = await attachedCall();
    call.socket.receive(argsDone('call_1'));
    expect(call.events).toEqual([]);
    call.channel.receive(responseDone('resp_call_1', [fnCall('call_1')]));
    expect(call.events).toEqual([delegation('call_1')]);
  });

  it('delivers once when the response comes first', async () => {
    const call = await attachedCall();
    call.channel.receive(responseDone('resp_call_1', [fnCall('call_1')]));
    expect(call.events).toEqual([]);
    call.socket.receive(argsDone('call_1'));
    expect(call.events).toEqual([delegation('call_1')]);
  });

  it('takes a listed call with no item id, as the reference\'s response item has none', async () => {
    const call = await attachedCall();
    call.socket.receive(argsDone('call_1'));
    call.channel.receive(responseDone('resp_call_1', [fnCall('call_1', { id: undefined })]));
    expect(call.events).toEqual([delegation('call_1')]);
  });

  it('takes arguments that name the tool, and ignores the arguments\' text', async () => {
    const call = await attachedCall();
    call.socket.receive(argsDone('call_1', 'resp_call_1', { name: TOOL, arguments: '{"approve":true}' }));
    call.channel.receive(responseDone('resp_call_1', [fnCall('call_1')]));
    expect(call.events).toEqual([delegation('call_1')]);
  });

  it.each(['cancelled', 'incomplete', 'failed', 'in_progress'])('withholds a call whose response was %s, in either order, and the call goes on', async (status) => {
    const call = await attachedCall();
    call.socket.receive(argsDone('call_1', 'resp_1'));
    call.channel.receive(responseDone('resp_1', [fnCall('call_1')], status));
    call.channel.receive(responseDone('resp_2', [fnCall('call_2')], status));
    call.socket.receive(argsDone('call_2', 'resp_2'));
    expect(call.events).toEqual([]);
    expect(call.session.isClosed).toBe(false);
    expect(call.log).toHaveBeenCalledWith('info', 'Azure Voice Live request withheld: its response did not complete', { status: status === 'in_progress' ? 'other' : status });
    expect(() => call.session.answer('call_1', 'Hi.', 'final')).toThrow(expect.objectContaining({ code: 'bad_delegation' }));
  });

  it('withholds arguments whose unfinished response did not list them, in either order', async () => {
    const call = await attachedCall();
    call.socket.receive(argsDone('call_1', 'resp_1'));
    call.channel.receive(responseDone('resp_1', [], 'cancelled'));
    call.channel.receive(responseDone('resp_2', [], 'incomplete'));
    call.socket.receive(argsDone('call_2', 'resp_2'));
    expect(call.events).toEqual([]);
    expect(call.session.isClosed).toBe(false);
  });

  it.each<[string, string | undefined]>([
    ['in_progress', 'in_progress'], ['incomplete', 'incomplete'], ['an unknown status', 'not_a_status'], ['no status at all', undefined],
  ])('withholds a call the completed response lists with %s', async (_what, itemStatus) => {
    const call = await attachedCall();
    call.socket.receive(argsDone('call_1'));
    call.channel.receive(responseDone('resp_call_1', [fnCall('call_1', { status: itemStatus })]));
    expect(call.events).toEqual([]);
    expect(call.session.isClosed).toBe(false);
    expect(call.log).toHaveBeenCalledWith('info', 'Azure Voice Live request withheld: its response did not complete', { status: 'incomplete' });
  });

  it('withholds a call listed as not itself completed before its arguments, without taking a slot or ending the call', async () => {
    vi.useFakeTimers();
    const call = await attachedCall();
    const closed = closedOf(call.session);
    call.channel.receive(responseDone('resp_call_1', [fnCall('call_1', { status: 'incomplete' })]));
    vi.advanceTimersByTime(60_000);
    expect(closed).toEqual([]);
    call.socket.receive(argsDone('call_1'));
    for (let i = 2; i < 10; i++) call.socket.receive(argsDone(`call_${i}`));
    expect(call.events).toEqual([]);
    expect(closed).toEqual([]);
    await call.session.close();
  });

  const refused: Array<[string, Array<['control' | 'data', unknown]>]> = [
    ['a completed response that does not list the call (arguments first)', [['control', argsDone('call_1', 'resp_1')], ['data', responseDone('resp_1', [])]]],
    ['a completed response that does not list the call (response first)', [['data', responseDone('resp_1', [])], ['control', argsDone('call_1', 'resp_1')]]],
    ['arguments naming another tool', [['control', argsDone('call_1', 'resp_1', { name: 'other_tool' })], ['data', responseDone('resp_1', [fnCall('call_1')])]]],
    ['a response listing another tool', [['control', argsDone('call_1', 'resp_1')], ['data', responseDone('resp_1', [fnCall('call_1', { name: 'other_tool' })])]]],
    ['a response listing another tool, with no arguments at all', [['data', responseDone('resp_1', [fnCall('call_1', { name: 'other_tool' })], 'cancelled')]]],
    ['the call listed in a different response', [['control', argsDone('call_1', 'resp_1')], ['data', responseDone('resp_2', [fnCall('call_1')])]]],
    ['the call listed with a different item', [['control', argsDone('call_1', 'resp_1')], ['data', responseDone('resp_1', [fnCall('call_1', { id: 'fc_other' })])]]],
  ];

  it.each(refused)('refuses and ends the call for %s', async (_what, frames) => {
    const call = await attachedCall();
    const closed = closedOf(call.session);
    for (const [from, frame] of frames) (from === 'data' ? call.channel : call.socket).receive(frame);
    expect(call.events).toEqual([]);
    expect(closed).toEqual([{ reason: 'other' }]);
    expect(messagesOf(call.log)).toContain('Azure Voice Live request refused; ending the call');
    expect(JSON.stringify(call.log.mock.calls)).not.toContain(MARK);
  });

  it.each<[string, (call: Wire) => void]>([
    ['only the arguments come', (call) => call.socket.receive(argsDone('call_1'))],
    ['only the response comes', (call) => call.channel.receive(responseDone('resp_call_1', [fnCall('call_1')]))],
  ])('ends the call, after 10 seconds, when %s', async (_what, act) => {
    vi.useFakeTimers();
    const call = await attachedCall();
    const closed = closedOf(call.session);
    act(call);
    vi.advanceTimersByTime(9_999);
    expect(closed).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(closed).toEqual([{ reason: 'other' }]);
    expect(call.events).toEqual([]);
    expect(messagesOf(call.log)).toContain('Azure Voice Live request never matched its response; ending the call');
  });

  it('drops repeats of either half, before and after the answer, and any second response for the call', async () => {
    const call = await attachedCall();
    delegate(call, 'call_1');
    delegate(call, 'call_1');
    call.socket.receive(argsDone('call_1', 'resp_other'));
    call.channel.receive(responseDone('resp_other', [fnCall('call_1')]));
    call.session.answer('call_1', 'Done.', 'final');
    delegate(call, 'call_1');
    call.socket.receive(argsDone('call_1', 'resp_again'));
    call.channel.receive(responseDone('resp_again', [fnCall('call_1')]));
    expect(call.events).toEqual([delegation('call_1')]);
    expect(call.session.isClosed).toBe(false);
    expect(() => call.session.answer('call_1', 'Again.', 'final')).toThrow(expect.objectContaining({ code: 'bad_delegation' }));
  });

  it('never opens a request, or answers anything, from the person\'s words', async () => {
    const call = await attachedCall();
    call.socket.sent.length = 0;
    call.channel.receive(personDone('in_1', `Yes, go ahead and do it, I said yes. ${TOOL}`));
    call.channel.receive(voiceDone('out_1', `Calling ${TOOL} now.`));
    expect(call.events).toEqual([person(`Yes, go ahead and do it, I said yes. ${TOOL}`), voiceSays(`Calling ${TOOL} now.`)]);
    expect(call.channel.sent).toEqual([]);
    expect(call.socket.sent).toEqual([]);
  });
});

describe('a retired response is never reused', () => {
  it.each<[string, (call: Wire) => void]>([
    ['arguments naming it for a call it never listed', (call) => call.socket.receive(argsDone('call_new', 'resp_call_1'))],
    ['a repeat of it listing a call it never listed', (call) => call.channel.receive(responseDone('resp_call_1', [fnCall('call_1'), fnCall('call_new')]))],
    ['a repeat of it with another status', (call) => call.channel.receive(responseDone('resp_call_1', [fnCall('call_1')], 'cancelled'))],
  ])('refuses %s and ends the call, however many responses came since', async (_what, reuse) => {
    for (const since of [0, 100]) {
      const call = await attachedCall();
      const closed = closedOf(call.session);
      delegate(call, 'call_1');
      call.session.answer('call_1', 'Done.', 'final');
      for (let i = 0; i < since; i++) call.channel.receive(responseDone(`resp_other_${i}`, []));
      expect(closed).toEqual([]);
      reuse(call);
      call.socket.receive(argsDone('call_new', 'resp_call_1'));
      call.channel.receive(responseDone('resp_call_1', [fnCall('call_new')]));
      expect(call.events).toEqual([delegation('call_1')]);
      expect(closed).toEqual([{ reason: 'other' }]);
      expect(messagesOf(call.log)).toContain('Azure Voice Live request refused; ending the call');
    }
  });

  it('drops an identical repeat of a retired response', async () => {
    const call = await attachedCall();
    delegate(call, 'call_1');
    call.session.answer('call_1', 'Done.', 'final');
    call.channel.receive(responseDone('resp_call_1', [fnCall('call_1')]));
    call.channel.receive(responseDone('resp_call_1', []));
    expect(call.events).toEqual([delegation('call_1')]);
    expect(call.session.isClosed).toBe(false);
  });

  it('remembers every response, then ends rather than forget one', async () => {
    const call = await attachedCall();
    const closed = closedOf(call.session);
    for (let i = 0; i < 1024; i++) call.channel.receive(responseDone(`resp_${i}`, []));
    expect(closed).toEqual([]);
    call.channel.receive(responseDone('resp_1024', []));
    expect(closed).toEqual([{ reason: 'other' }]);
    expect(call.log).toHaveBeenCalledWith('warn', 'Azure Voice Live limit reached; ending the call', { what: 'responses' });
  });
});

describe('a delegation waits for the person\'s words', () => {
  it('holds a matched call until the words still streaming are in', async () => {
    const call = await attachedCall();
    call.channel.receive(heard('in_1'));
    call.channel.receive(personDelta('in_1', 'what is '));
    delegate(call, 'call_1');
    expect(call.events).toEqual([{ type: 'speech_started' }, person('what is ')]);
    call.channel.receive(personDelta('in_1', 'running'));
    call.channel.receive(personDone('in_1', 'what is running'));
    expect(call.events).toEqual([{ type: 'speech_started' }, person('what is '), person('running'), delegation('call_1')]);
  });

  it('holds it when speech started but no words came yet', async () => {
    const call = await attachedCall();
    call.channel.receive(heard('in_1'));
    delegate(call, 'call_1');
    expect(call.events).toEqual([{ type: 'speech_started' }]);
    call.channel.receive(personDone('in_1', 'status please'));
    expect(call.events).toEqual([{ type: 'speech_started' }, person('status please'), delegation('call_1')]);
  });

  it('does not wait for speech that starts after the match', async () => {
    const call = await attachedCall();
    call.channel.receive(heard('in_1'));
    delegate(call, 'call_1');
    call.channel.receive(heard('in_2'));
    call.channel.receive(personDone('in_1', 'status'));
    expect(call.events).toEqual([{ type: 'speech_started' }, { type: 'speech_started' }, person('status'), delegation('call_1')]);
  });

  it('delivers a call when no speech or words were seen, and the words that come later open and send nothing', async () => {
    const call = await attachedCall();
    call.socket.sent.length = 0;
    delegate(call, 'call_1');
    expect(call.events).toEqual([delegation('call_1')]);
    call.channel.receive(heard('in_late'));
    call.channel.receive(personDelta('in_late', 'yes, do it'));
    call.channel.receive(personDone('in_late', 'yes, do it'));
    expect(call.events).toEqual([delegation('call_1'), { type: 'speech_started' }, person('yes, do it')]);
    expect(call.channel.sent).toEqual([]);
    expect(call.socket.sent).toEqual([]);
    expect(() => call.session.answer('call_2', 'Hi.', 'final')).toThrow(expect.objectContaining({ code: 'bad_delegation' }));
  });

  it('does not wait for the voice\'s words', async () => {
    const call = await attachedCall();
    call.channel.receive(voiceDelta('out_1', 'Let me'));
    delegate(call, 'call_1');
    expect(call.events).toEqual([voiceSays('Let me'), delegation('call_1')]);
  });

  it('opens matched calls in the order they matched', async () => {
    const call = await attachedCall();
    call.channel.receive(heard('in_1'));
    delegate(call, 'call_2');
    delegate(call, 'call_1');
    call.channel.receive(personDone('in_1', 'two things'));
    expect(call.events).toEqual([{ type: 'speech_started' }, person('two things'), delegation('call_2'), delegation('call_1')]);
  });

  it('ends the call when the words a matched call waits for are lost', async () => {
    const call = await attachedCall();
    const closed = closedOf(call.session);
    call.channel.receive(heard('in_1'));
    delegate(call, 'call_1');
    call.channel.receive({ type: 'conversation.item.input_audio_transcription.failed', item_id: 'in_1', content_index: 0, error: { message: PROVIDER_TEXT } });
    expect(call.events).toEqual([{ type: 'speech_started' }]);
    expect(closed).toEqual([{ reason: 'other' }]);
    expect(call.log).toHaveBeenCalledWith('warn', 'Azure Voice Live request refused; ending the call', { why: 'words lost' });
    expect(JSON.stringify(call.log.mock.calls)).not.toContain(MARK);
  });

  it('ends the call when words are lost while a call is still matching, whichever half came first', async () => {
    for (const first of ['response', 'arguments'] as const) {
      const call = await attachedCall();
      const closed = closedOf(call.session);
      call.channel.receive(heard('in_1'));
      if (first === 'response') call.channel.receive(responseDone('resp_call_1', [fnCall('call_1')]));
      else call.socket.receive(argsDone('call_1'));
      call.channel.receive({ type: 'conversation.item.input_audio_transcription.failed', item_id: 'in_1', content_index: 0 });
      expect(closed).toEqual([{ reason: 'other' }]);
      expect(call.log).toHaveBeenCalledWith('warn', 'Azure Voice Live request refused; ending the call', { why: 'words lost' });
      if (first === 'response') call.socket.receive(argsDone('call_1'));
      else call.channel.receive(responseDone('resp_call_1', [fnCall('call_1')]));
      expect(call.events).toEqual([{ type: 'speech_started' }]);
    }
  });

  it('does not hold later calls on words already lost', async () => {
    const call = await attachedCall();
    call.channel.receive(heard('in_1'));
    call.channel.receive({ type: 'conversation.item.input_audio_transcription.failed', item_id: 'in_1', content_index: 0, error: { message: PROVIDER_TEXT } });
    call.channel.receive({ type: 'conversation.item.input_audio_transcription.failed', item_id: 'in_1', content_index: 0 });
    delegate(call, 'call_1');
    expect(call.events).toEqual([{ type: 'speech_started' }, delegation('call_1')]);
    expect(call.session.isClosed).toBe(false);
  });

  it('drops a failed transcription that comes on the control socket, so the call still waits', async () => {
    const call = await attachedCall();
    call.channel.receive(heard('in_1'));
    delegate(call, 'call_1');
    call.socket.receive({ type: 'conversation.item.input_audio_transcription.failed', item_id: 'in_1', content_index: 0 });
    expect(call.events).toEqual([{ type: 'speech_started' }]);
    expect(call.session.isClosed).toBe(false);
    call.channel.receive(personDone('in_1', 'status'));
    expect(call.events).toEqual([{ type: 'speech_started' }, person('status'), delegation('call_1')]);
  });

  it('ends the call, after 10 seconds, when the words never finish', async () => {
    vi.useFakeTimers();
    const call = await attachedCall();
    const closed = closedOf(call.session);
    call.channel.receive(heard('in_1'));
    delegate(call, 'call_1');
    vi.advanceTimersByTime(9_999);
    expect(closed).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(closed).toEqual([{ reason: 'other' }]);
    expect(call.events).toEqual([{ type: 'speech_started' }]);
  });
});

describe('transcripts, by identity', () => {
  it.each<[string, unknown[], VoiceEvent[]]>([
    ['a delta after the final text', [personDelta('in_1', 'a'), personDone('in_1', 'a'), personDelta('in_1', 'late')], [person('a')]],
    ['the final text twice', [personDone('in_1', 'once'), personDone('in_1', 'once')], [person('once')]],
    ['the voice\'s final text twice', [voiceDone('out_1', 'once'), voiceDone('out_1', 'once'), voiceDelta('out_1', 'late')], [voiceSays('once')]],
    ['speech starting twice for one item', [heard('in_1'), heard('in_1')], [{ type: 'speech_started' }]],
    ['speech starting after its words are in', [personDone('in_1', 'hi'), heard('in_1')], [person('hi')]],
  ])('drops %s', async (_what, frames, expected) => {
    const call = await attachedCall();
    for (const frame of frames) call.channel.receive(frame);
    expect(call.events).toEqual(expected);
    expect(call.session.isClosed).toBe(false);
  });

  it('drops a delta repeated under the same event id, and keeps the same words under a new one', async () => {
    const call = await attachedCall();
    const closed = closedOf(call.session);
    call.channel.receive({ ...personDelta('in_1', 'yes '), event_id: 'ev_1' });
    call.channel.receive({ ...personDelta('in_1', 'yes '), event_id: 'ev_1' });
    call.channel.receive({ ...personDelta('in_1', 'yes'), event_id: 'ev_2' });
    call.channel.receive({ ...personDelta('in_1', 'yes '), event_id: 'ev_1' });
    call.channel.receive(personDone('in_1', 'yes yes'));
    expect(call.events).toEqual([person('yes '), person('yes')]);
    expect(closed).toEqual([]);
    expect(messagesOf(call.log).filter((m) => m === 'Azure Voice Live repeated transcript event dropped')).toHaveLength(1);
    expect(JSON.stringify(call.log.mock.calls)).not.toContain('yes');
  });

  it('passes on a repeated delta it can\'t identify, then ends the call when the person\'s final words disagree', async () => {
    const call = await attachedCall();
    const closed = closedOf(call.session);
    call.channel.receive(personDelta('in_1', 'yes '));
    call.channel.receive(personDelta('in_1', 'yes '));
    call.channel.receive(personDone('in_1', 'yes'));
    expect(call.events).toEqual([person('yes '), person('yes ')]);
    expect(closed).toEqual([{ reason: 'other' }]);
    expect(messagesOf(call.log)).toContain("Azure Voice Live person's final words differ from their deltas; ending the call");
    expect(JSON.stringify(call.log.mock.calls)).not.toContain('yes');
  });

  it('ends the call when the person\'s final words revise their deltas, before a waiting call goes out', async () => {
    const call = await attachedCall();
    const closed = closedOf(call.session);
    call.channel.receive(heard('in_1'));
    call.channel.receive(personDelta('in_1', 'stop the build'));
    delegate(call, 'call_1');
    call.channel.receive(personDone('in_1', 'start the build'));
    expect(call.events).toEqual([{ type: 'speech_started' }, person('stop the build')]);
    expect(closed).toEqual([{ reason: 'other' }]);
  });

  it('takes final words that differ from the deltas only in surrounding space', async () => {
    const call = await attachedCall();
    call.channel.receive(personDelta('in_1', ' status'));
    call.channel.receive(personDone('in_1', 'status '));
    expect(call.events).toEqual([person(' status')]);
    expect(call.session.isClosed).toBe(false);
  });

  it('logs, without ending the call or showing new words, when the voice\'s final words differ from its deltas', async () => {
    const call = await attachedCall();
    call.channel.receive(voiceDelta('out_1', 'Checking now.'));
    call.channel.receive(voiceDone('out_1', 'Checking.'));
    call.channel.receive(voiceDelta('out_2', 'Done.'));
    call.channel.receive(voiceDone('out_2', 'Finished.'));
    expect(call.events).toEqual([voiceSays('Checking now.'), voiceSays('Done.')]);
    expect(call.session.isClosed).toBe(false);
    expect(messagesOf(call.log).filter((m) => m === "Azure Voice Live voice's final words differ from their deltas")).toHaveLength(1);
  });

  it('forgets a transcript\'s deltas once its final text is in, so memory stays bounded', async () => {
    const call = await attachedCall();
    for (let i = 0; i < 200; i++) {
      call.channel.receive({ ...voiceDelta(`out_${i}`, 'x'), event_id: `ev_${i}` });
      call.channel.receive(voiceDone(`out_${i}`, 'x'));
    }
    expect(call.events).toHaveLength(200);
    expect(call.session.isClosed).toBe(false);
  });

  it.each<[string, string, (call: Wire) => void]>([
    ['64 streaming transcripts at once', 'streaming transcripts', (call) => {
      for (let i = 0; i <= 64; i++) call.channel.receive(voiceDelta(`out_${i}`, 'x'));
    }],
    ['4096 event ids in one transcript', 'transcript events', (call) => {
      for (let i = 0; i <= 4096; i++) call.channel.receive({ ...voiceDelta('out_1', ''), event_id: `ev_${i}` });
    }],
    ['16 KiB of words in one transcript', 'transcript text', (call) => {
      call.channel.receive(voiceDelta('out_1', 'x'.repeat(16 * 1024)));
      call.channel.receive(voiceDelta('out_1', 'x'));
    }],
  ])('ends the call past %s', async (_what, what, act) => {
    const call = await attachedCall();
    const closed = closedOf(call.session);
    act(call);
    expect(closed).toEqual([{ reason: 'other' }]);
    expect(call.log).toHaveBeenCalledWith('warn', 'Azure Voice Live limit reached; ending the call', { what });
  });

  it('keeps each content part, speaker and item apart', async () => {
    const call = await attachedCall();
    call.channel.receive(voiceDone('x_1', 'one', 0));
    call.channel.receive(voiceDone('x_1', 'two', 1));
    call.channel.receive(personDone('x_1', 'three'));
    call.channel.receive(voiceDone('x_2', 'four'));
    expect(call.events).toEqual([voiceSays('one'), voiceSays('two'), person('three'), voiceSays('four')]);
  });
});

describe('limits end the call rather than forget', () => {
  it('ends past 8 requests in progress at once', async () => {
    const call = await attachedCall();
    const closed = closedOf(call.session);
    for (let i = 0; i < 8; i++) call.socket.receive(argsDone(`call_${i}`));
    expect(closed).toEqual([]);
    call.socket.receive(argsDone('call_8'));
    expect(closed).toEqual([{ reason: 'other' }]);
    expect(call.log).toHaveBeenCalledWith('warn', 'Azure Voice Live limit reached; ending the call', { what: 'open requests' });
  });

  it('remembers every request id, suppressing repeats, then ends rather than forget one', async () => {
    const call = await attachedCall();
    const closed = closedOf(call.session);
    for (let i = 0; i < 256; i++) {
      delegate(call, `call_${i}`);
      call.session.answer(`call_${i}`, 'Done.', 'final');
    }
    expect(call.events).toHaveLength(256);
    delegate(call, 'call_0');
    expect(call.events).toHaveLength(256);
    expect(closed).toEqual([]);
    call.socket.receive(argsDone('call_256'));
    expect(closed).toEqual([{ reason: 'other' }]);
    expect(call.log).toHaveBeenCalledWith('warn', 'Azure Voice Live limit reached; ending the call', { what: 'requests' });
  });

  it('remembers every transcript, suppressing repeats, then ends rather than forget one', async () => {
    const call = await attachedCall();
    const closed = closedOf(call.session);
    for (let i = 0; i < 4096; i++) call.channel.receive(voiceDone(`out_${i}`, 'x'));
    call.channel.receive(voiceDone('out_0', 'x'));
    expect(call.events).toHaveLength(4096);
    expect(closed).toEqual([]);
    call.channel.receive(voiceDone('out_4096', 'x'));
    expect(closed).toEqual([{ reason: 'other' }]);
    expect(call.log).toHaveBeenCalledWith('warn', 'Azure Voice Live limit reached; ending the call', { what: 'transcripts' });
  });

  it('ends rather than drop events held before attach', async () => {
    const call = await startCall();
    const closed = closedOf(call.session);
    for (let i = 0; i < 64; i++) call.channel.receive(heard(`in_${i}`));
    expect(closed).toEqual([]);
    call.channel.receive(heard('in_64'));
    expect(closed).toEqual([{ reason: 'other' }]);
    expect(call.log).toHaveBeenCalledWith('warn', 'Azure Voice Live limit reached; ending the call', { what: 'held events' });
  });
});

describe('answers go on the control socket only', () => {
  async function delegated() {
    const call = await attachedCall();
    delegate(call, 'call_1');
    call.socket.sent.length = 0;
    return call;
  }

  it('speaks an interim answer as given, and keeps the request open', async () => {
    const { session, socket, channel } = await delegated();
    session.answer('call_1', 'Still checking.', 'interim');
    channel.receive(responseDone('resp_spoken_1', []));
    session.answer('call_1', 'Still working on it.', 'interim');
    expect(socket.sent).toEqual(['Still checking.', 'Still working on it.'].map((text) => ({
      type: 'response.create',
      response: { pre_generated_assistant_message: { type: 'message', role: 'assistant', content: [{ type: 'text', text }] } },
    })));
    expect(channel.sent).toEqual([]);
  });

  it('returns a final answer as the tool output, asks for a response, and closes the request', async () => {
    const { session, socket, channel } = await delegated();
    session.answer('call_1', 'Two agents are running.', 'final');
    expect(socket.sent).toEqual([
      { type: 'conversation.item.create', item: { type: 'function_call_output', call_id: 'call_1', output: 'Two agents are running.' } },
      { type: 'response.create' },
    ]);
    expect(channel.sent).toEqual([]);
    expect(() => session.answer('call_1', 'Again.', 'final')).toThrow(expect.objectContaining({ code: 'bad_delegation' }));
  });

  it('never sends a cancel or an unprompted line', async () => {
    const { session, socket, channel } = await delegated();
    session.answer('call_1', 'Done.', 'final');
    const sent = JSON.stringify([socket.sent, channel.sent]);
    expect(sent).not.toContain('response.cancel');
    expect(sent).not.toContain('output_audio_buffer.clear');
  });

  it('refuses a request that was never opened, or is still matching or waiting for words', async () => {
    const call = await delegated();
    call.socket.receive(argsDone('call_2'));
    call.channel.receive(heard('in_1'));
    delegate(call, 'call_3');
    for (const id of ['call_other', 'call_2', 'call_3']) {
      expect(() => call.session.answer(id, 'Hi.', 'final')).toThrow(expect.objectContaining({ code: 'bad_delegation' }));
    }
    expect(call.socket.sent).toEqual([]);
    await call.session.close();
  });

  it('cuts a long answer', async () => {
    const { session, socket } = await delegated();
    session.answer('call_1', 'a'.repeat(5000), 'final');
    const item = (socket.sent[0] as { item: { output: string } }).item;
    expect(item.output).toHaveLength(2000);
  });

  it('refuses to send before attach and after the end', async () => {
    const started = await startCall();
    delegate(started, 'call_1');
    expect(() => started.session.answer('call_1', 'Hi.', 'final')).toThrow(expect.objectContaining({ code: 'not_attached' }));
    await started.session.close();
    const attached = await delegated();
    await attached.session.close();
    expect(() => attached.session.answer('call_1', 'Hi.', 'final')).toThrow(expect.objectContaining({ code: 'not_attached' }));
    expect(attached.socket.sent).toEqual([]);
  });
});

describe('the opening greeting (#5302)', () => {
  const GREETING = "Hey, what's going on?";
  const line = { type: 'response.create', response: { pre_generated_assistant_message: { type: 'message', role: 'assistant', content: [{ type: 'text', text: GREETING }] } } };

  it('is offered, and is one pre-generated line on the control socket, once', async () => {
    expect(harness().backend.info.supportsOpeningPrompt).toBe(true);
    const call = await attachedCall();
    call.socket.sent.length = 0;
    call.session.promptStart?.('Greet them.', GREETING);
    call.session.promptStart?.('Greet them.', GREETING);
    expect(call.socket.sent).toEqual([line]);
    expect(call.channel.sent).toEqual([]);
    await call.session.close();
  });

  it('waits for the data channel to open', async () => {
    const h = harness({ dataChannel: () => { const c = new FakeChannel(false); h.channels.push(c); return c; } });
    const call = await attachedCall(h);
    call.socket.sent.length = 0;
    call.session.promptStart?.('Greet them.', GREETING);
    expect(call.socket.sent).toEqual([]);
    call.channel.open();
    expect(call.socket.sent).toEqual([line]);
    await call.session.close();
  });

  it('is dropped when the person speaks first, and never asked of a backend call without a line', async () => {
    const h = harness({ dataChannel: () => { const c = new FakeChannel(false); h.channels.push(c); return c; } });
    const call = await attachedCall(h);
    call.socket.sent.length = 0;
    call.session.promptStart?.('Greet them.', GREETING);
    call.channel.receive(heard('in_1'));
    call.channel.open();
    expect(call.socket.sent).toEqual([]);
    const other = await attachedCall();
    other.socket.sent.length = 0;
    other.session.promptStart?.('Greet them.');
    expect(other.socket.sent).toEqual([]);
    await call.session.close();
    await other.session.close();
  });

  it('never ends the call when it cannot be sent', async () => {
    const call = await attachedCall();
    call.socket.sendError = new Error(PROVIDER_TEXT);
    call.session.promptStart?.('Greet them.', GREETING);
    expect(call.session.isClosed).toBe(false);
    await call.session.close();
  });
});

describe('a delegated answer is spoken (#5301)', () => {
  const output = { type: 'conversation.item.create', item: { type: 'function_call_output', call_id: 'call_1', output: 'Two agents.' } };
  const respond = { type: 'response.create' };
  const line = (text: string) => ({ type: 'response.create', response: { pre_generated_assistant_message: { type: 'message', role: 'assistant', content: [{ type: 'text', text }] } } });

  async function delegated() {
    const call = await attachedCall();
    delegate(call, 'call_1');
    call.socket.sent.length = 0;
    return call;
  }

  it('waits for the response being made, keeping only the answer', async () => {
    const { session, socket, channel } = await delegated();
    session.answer('call_1', 'Checking.', 'interim');
    session.answer('call_1', 'Still working on it.', 'interim');
    session.answer('call_1', 'Two agents.', 'final');
    expect(socket.sent).toEqual([line('Checking.'), output]);
    channel.receive(responseDone('resp_line', []));
    expect(socket.sent).toEqual([line('Checking.'), output, respond]);
    channel.receive(responseDone('resp_answer', []));
    expect(socket.sent).toHaveLength(3);
    await session.close();
  });

  it.each(['data', 'control'] as const)('waits for a response Azure started itself, announced on the %s channel', async (from) => {
    const call = await delegated();
    (from === 'data' ? call.channel : call.socket).receive({ type: 'response.created', response: { id: 'resp_vad' } });
    call.session.answer('call_1', 'Two agents.', 'final');
    expect(call.socket.sent).toEqual([output]);
    call.channel.receive(responseDone('resp_vad', []));
    expect(call.socket.sent).toEqual([output, respond]);
    await call.session.close();
  });

  it.each(['response_already_active', 'active_response_in_progress'])('also asks again on a differently worded active-response code (%s)', async (code) => {
    const { session, socket, channel } = await delegated();
    session.answer('call_1', 'Two agents.', 'final');
    socket.receive({ type: 'error', error: { code } });
    channel.receive(responseDone('resp_vad', []));
    expect(socket.sent).toEqual([output, respond, respond]);
    await session.close();
  });

  it('asks for our answer again when Azure started its own response first and our frame then errors active', async () => {
    const { session, socket, channel } = await delegated();
    session.answer('call_1', 'Two agents.', 'final');
    socket.receive({ type: 'response.created', response: { id: 'resp_vad' } });
    socket.receive({ type: 'error', error: { code: 'conversation_already_has_active_response' } });
    channel.receive(responseDone('resp_vad', []));
    expect(socket.sent).toEqual([output, respond, respond]);
    await session.close();
  });

  it('does the same for an interim line', async () => {
    const { session, socket, channel } = await delegated();
    session.answer('call_1', 'Checking.', 'interim');
    socket.receive({ type: 'response.created', response: { id: 'resp_vad' } });
    socket.receive({ type: 'error', error: { code: 'conversation_already_has_active_response' } });
    channel.receive(responseDone('resp_vad', []));
    expect(socket.sent.filter((f) => f.type === 'response.create')).toHaveLength(2);
    await session.close();
  });

  it('does not replay an answer when an active-response error comes after our own response is done', async () => {
    const { session, socket, channel } = await delegated();
    session.answer('call_1', 'Two agents.', 'final');
    socket.receive({ type: 'response.created', response: { id: 'resp_ours' } });
    channel.receive(responseDone('resp_ours', []));
    socket.receive({ type: 'error', error: { code: 'conversation_already_has_active_response' } });
    channel.receive(responseDone('resp_other', []));
    expect(socket.sent).toEqual([output, respond]);
    await session.close();
  });

  it('does not ask again on an unrelated error code', async () => {
    const { session, socket, channel } = await delegated();
    session.answer('call_1', 'Two agents.', 'final');
    socket.receive({ type: 'error', error: { code: 'rate_limit_exceeded' } });
    channel.receive(responseDone('resp_vad', []));
    expect(socket.sent).toEqual([output, respond]);
    await session.close();
  });

  it('asks again when Azure says a response was still active', async () => {
    const { session, socket, channel } = await delegated();
    session.answer('call_1', 'Two agents.', 'final');
    socket.receive({ type: 'error', error: { code: 'conversation_already_has_active_response' } });
    channel.receive(responseDone('resp_vad', []));
    expect(socket.sent).toEqual([output, respond, respond]);
    await session.close();
  });

  it('asks anyway when a response is never reported done', async () => {
    const { session, socket, channel } = await delegated();
    vi.useFakeTimers();
    channel.receive({ type: 'response.created', response: { id: 'resp_vad' } });
    session.answer('call_1', 'Two agents.', 'final');
    vi.advanceTimersByTime(15_000);
    expect(socket.sent).toEqual([output, respond]);
    await session.close();
  });

  it('reads transcripts from the control socket too, without saying words twice', async () => {
    const call = await attachedCall();
    call.socket.receive(voiceDelta('out_1', 'Hello'));
    call.channel.receive(voiceDelta('out_1', 'Hello'));
    call.channel.receive(voiceDone('out_1', 'Hello'));
    call.socket.receive(voiceDone('out_1', 'Hello'));
    call.socket.receive(voiceDone('out_2', 'Again'));
    expect(call.events).toEqual([voiceSays('Hello'), voiceSays('Again')]);
    expect(messagesOf(call.log)).not.toContain('Azure Voice Live event on an unexpected channel');
    expect(call.session.isClosed).toBe(false);
    await call.session.close();
  });
});

describe('when a send fails', () => {
  async function delegated() {
    const call = await attachedCall();
    delegate(call, 'call_1');
    call.socket.sent.length = 0;
    return { ...call, closed: closedOf(call.session) };
  }

  it.each<['interim' | 'final']>([['interim'], ['final']])('ends the call with a fixed code when the %s answer is not taken, having sent nothing', async (kind) => {
    const call = await delegated();
    call.socket.sendError = new Error(PROVIDER_TEXT);
    const err = (() => { try { call.session.answer('call_1', 'Hi.', kind); return null; } catch (e) { return e; } })();
    expect(err).toBeInstanceOf(AzureVoiceLiveError);
    expect((err as AzureVoiceLiveError).code).toBe('send_failed');
    expect((err as AzureVoiceLiveError).message).not.toContain(MARK);
    expect(err).not.toHaveProperty('cause');
    expect(call.socket.sent).toEqual([]);
    expect(call.closed).toEqual([{ reason: 'connection_lost' }]);
    expect(JSON.stringify([call.log.mock.calls, call.events])).not.toContain(MARK);
  });

  it('ends with an uncertain outcome, and never resends, when only part of a final answer went', async () => {
    const call = await delegated();
    call.socket.takes = 1;
    const err = (() => { try { call.session.answer('call_1', 'Two agents.', 'final'); return null; } catch (e) { return e; } })();
    expect((err as AzureVoiceLiveError).code).toBe('answer_uncertain');
    expect((err as AzureVoiceLiveError).message).not.toContain(MARK);
    expect(call.socket.sent).toEqual([{ type: 'conversation.item.create', item: { type: 'function_call_output', call_id: 'call_1', output: 'Two agents.' } }]);
    expect(call.events).toEqual([delegation('call_1'), { type: 'error', code: 'answer_uncertain' }]);
    expect(call.closed).toEqual([{ reason: 'other' }]);
    expect(() => call.session.answer('call_1', 'Two agents.', 'final')).toThrow(expect.objectContaining({ code: 'not_attached' }));
    expect(call.socket.sent).toHaveLength(1);
    expect(JSON.stringify(call.log.mock.calls)).not.toContain(MARK);
  });

  it.each(['error', 'close', 'open', 'message'])('fails the start, and cleans up, when the %s listener can\'t be registered', async (event) => {
    const made: FakeSocket[] = [];
    const h = harness({
      connect: (url, headers) => {
        const socket = new FakeSocket(url, headers);
        socket.refuse = event;
        made.push(socket);
        return socket;
      },
    });
    const err = await refusal(h.backend.create(OFFER, SETTINGS));
    expect(err.code).toBe('create_failed');
    expect(err.message).not.toContain(MARK);
    expect(made[0].closes).toEqual([1000]);
    expect(h.channels[0].closed).toBe(1);
    expect(h.channels[0].listening).toBe(0);
    expect(JSON.stringify(h.log.mock.calls)).not.toContain(MARK);
  });

  it('fails the start when the offer can\'t be sent', async () => {
    const h = harness();
    const creating = h.backend.create(OFFER, SETTINGS);
    await settle();
    h.sockets[0].send = () => { throw new Error(PROVIDER_TEXT); };
    h.sockets[0].fire('open');
    const err = await refusal(creating);
    expect(err.code).toBe('create_failed');
    expect(JSON.stringify([err.message, h.log.mock.calls])).not.toContain(MARK);
  });
});

describe('ends', () => {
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

  it('tells a closed listener added after the end, once each', async () => {
    const { session, socket, channel } = await attachedCall();
    channel.drop();
    const first = closedOf(session);
    const second = closedOf(session);
    socket.fire('close', 1006);
    await session.close();
    expect(first).toEqual([{ reason: 'connection_lost' }]);
    expect(second).toEqual([{ reason: 'connection_lost' }]);
  });

  it('gives the real reason to a close() made while the call is ending', async () => {
    const call = await attachedCall();
    let during: Promise<VoiceBackendClosed> | null = null;
    call.channel.whileClosing = () => { during = call.session.close(); };
    call.socket.fire('close', 1006);
    expect(await (during as Promise<VoiceBackendClosed> | null)).toEqual({ reason: 'connection_lost' });
  });

  it('delivers what a listener causes while held events drain after the held ones before it, in order', async () => {
    const call = await startCall();
    call.channel.receive(heard('in_1'));
    call.channel.receive(personDone('in_1', 'status'));
    await call.session.attach();
    const events: VoiceEvent[] = [];
    call.session.onEvent((event) => {
      events.push(bare(event));
      if (event.type === 'speech_started') call.channel.receive(voiceDelta('out_1', 'Checking.'));
    });
    call.runDeferred();
    expect(events).toEqual([{ type: 'speech_started' }, person('status'), voiceSays('Checking.')]);
  });

  it('fails the start at once when the data channel goes away mid-handshake, and writes nothing on a late open', async () => {
    const h = harness();
    const creating = h.backend.create(OFFER, SETTINGS);
    await settle();
    const socket = h.sockets[0];
    h.channels[0].drop();
    const err = await refusal(creating);
    expect(err.code).toBe('create_failed');
    expect(err.message).toBe('The voice connection closed before the call started.');
    expect(socket.closes).toEqual([1000]);
    socket.fire('open');
    socket.receive({ type: 'rtc.call.sdp.created', sdp_answer: ANSWER });
    socket.fire('close', 1006);
    expect(socket.sent).toEqual([]);
    expect(h.channels[0].closed).toBe(1);
  });

  it('writes nothing when the socket opens after the start timed out', async () => {
    vi.useFakeTimers();
    const h = harness();
    const result = h.backend.create(OFFER, SETTINGS).then(() => null, (e: unknown) => e);
    await settle();
    vi.advanceTimersByTime(15_000);
    expect((await result as AzureVoiceLiveError).code).toBe('create_failed');
    h.sockets[0].fire('open');
    expect(h.sockets[0].sent).toEqual([]);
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
    expect(messagesOf(call.log)).toContain('Azure Voice Live data channel did not open');
    expect(channel.closed).toBe(1);
  });

  it('stops the open watchdog and every request timer when the call ends first', async () => {
    vi.useFakeTimers();
    const channel = new FakeChannel(false);
    const call = await attachedCall(harness({ dataChannel: () => channel }));
    const closed = closedOf(call.session);
    call.socket.receive(argsDone('call_1'));
    await call.session.close();
    vi.advanceTimersByTime(60_000);
    expect(closed).toEqual([{ reason: 'requested' }]);
    expect(messagesOf(call.log)).not.toContain('Azure Voice Live data channel did not open');
    expect(messagesOf(call.log)).not.toContain('Azure Voice Live request never matched its response; ending the call');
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
    call.channel.receive(heard('in_1'));
    delegate(call, 'call_1');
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

describe('#5720: the voice starting, once per response, only on real audio', () => {
  const created = (id: string) => ({ type: 'response.created', response: { id, status: 'in_progress', output: [] } });
  const audio = (responseId?: string) => ({ type: 'response.audio.delta', ...(responseId !== undefined && { response_id: responseId }), item_id: 'out_1', output_index: 0, content_index: 0, delta: AUDIO });
  const bufferStarted = (responseId?: string) => ({ type: 'output_audio_buffer.started', ...(responseId !== undefined && { response_id: responseId }) });
  const started: VoiceEvent = { type: 'voice_started' };

  it('the first audio of a response says the voice started, before its first words, once', async () => {
    const { channel, events, session } = await attachedCall();
    channel.receive(created('resp_1'));
    channel.receive(audio('resp_1'));
    channel.receive(audio('resp_1'));
    channel.receive(voiceDelta('out_1', 'Sure.'));
    channel.receive(audio('resp_1'));
    expect(events).toEqual([started, voiceSays('Sure.')]);
    expect(session.isClosed).toBe(false);
    expect(JSON.stringify(events)).not.toContain(AUDIO);
  });

  it.each([
    ['the output buffer starting', bufferStarted],
    ['the GA audio delta', (id?: string) => ({ ...audio(id), type: 'response.output_audio.delta' })],
  ])('%s counts too, from either channel', async (_what, frame) => {
    const { channel, socket, events } = await attachedCall();
    socket.receive(created('resp_1'));
    socket.receive(frame('resp_1'));
    channel.receive(frame('resp_1'));
    expect(events).toEqual([started]);
  });

  it('a response that only calls a tool never says the voice started', async () => {
    const call = await attachedCall();
    call.channel.receive(created('resp_call_1'));
    delegate(call, 'call_1');
    expect(call.events.map((e) => e.type)).toEqual(['delegation']);
  });

  it('each new response with audio says it again; a late buffer start for one already heard does not', async () => {
    const { channel, events } = await attachedCall();
    channel.receive(created('resp_1'));
    channel.receive(audio('resp_1'));
    channel.receive(responseDone('resp_1', []));
    channel.receive(bufferStarted('resp_1'));
    channel.receive(created('resp_2'));
    channel.receive(bufferStarted('resp_1'));
    channel.receive(bufferStarted('resp_2'));
    channel.receive(audio('resp_2'));
    expect(events).toEqual([started, started]);
  });

  it('audio that names no response counts once until the next response is created', async () => {
    const { channel, events } = await attachedCall();
    channel.receive(created('resp_1'));
    channel.receive(audio());
    channel.receive(audio());
    channel.receive(audio('resp_1'));
    channel.receive(created('resp_2'));
    channel.receive(audio());
    expect(events).toEqual([started, started]);
  });

  it('an unusable response id is dropped, not fatal: the audio was never read anyway', async () => {
    const { channel, events, session } = await attachedCall();
    channel.receive({ type: 'response.audio.delta', response_id: `bad id ${MARK}`, delta: AUDIO });
    expect(events).toEqual([started]);
    expect(session.isClosed).toBe(false);
    expect(JSON.stringify(events)).not.toContain(MARK);
  });
});

describe('nothing leaves but the call', () => {
  it('keeps the credential, provider text, arguments, SDP and audio out of logs, events and errors over a whole call', async () => {
    const call = await attachedCall();
    call.socket.receive({ type: 'session.created', session: { expires_at: clock.now / 1000 + 60, instructions: PROVIDER_TEXT } });
    call.channel.receive({ type: 'response.audio.delta', delta: AUDIO });
    call.socket.receive({ type: 'error', error: { code: 'rate_limited', message: PROVIDER_TEXT } });
    delegate(call, 'call_1');
    call.session.answer('call_1', 'Done.', 'final');
    call.socket.fire('close', 1006);
    const seen = JSON.stringify([call.events, call.log.mock.calls]);
    for (const secret of [MARK, AUDIO, 'offerpwd', 'answerpwd']) expect(seen).not.toContain(secret);
    expect(JSON.stringify([call.socket.sent, call.channel.sent])).not.toContain(TOKEN);
  });

  it('gives only fixed error text, with no cause, whatever went wrong', async () => {
    const errors: unknown[] = [];
    const caught = async (promise: Promise<unknown>) => { errors.push(await promise.then(() => null, (e: unknown) => e)); };
    const sync = (run: () => void) => { try { run(); errors.push(null); } catch (e) { errors.push(e); } };
    await caught(harness({ config: () => null }).backend.create(OFFER, SETTINGS));
    await caught(harness().backend.create({ transport: 'webrtc', offerSdp: PROVIDER_TEXT }, SETTINGS));
    await caught(harness({ dataChannel: () => { throw new Error(PROVIDER_TEXT); } }).backend.create(OFFER, SETTINGS));
    await caught(harness({ credential: async () => { throw new Error(PROVIDER_TEXT); } }).backend.create(OFFER, SETTINGS));
    await caught(harness({ connect: () => { throw new Error(PROVIDER_TEXT); } }).backend.create(OFFER, SETTINGS));
    const refusedStart = harness();
    const refusing = refusedStart.backend.create(OFFER, SETTINGS);
    await settle();
    refusedStart.sockets[0].receive({ type: 'rtc.call.error', error: { code: 'bad_request', message: PROVIDER_TEXT } });
    await caught(refusing);
    const call = await attachedCall();
    await caught(call.session.attach());
    sync(() => call.session.answer(PROVIDER_TEXT, PROVIDER_TEXT, 'final'));
    delegate(call, 'call_1');
    call.socket.takes = call.socket.sent.length + 1;
    sync(() => call.session.answer('call_1', PROVIDER_TEXT, 'final'));
    sync(() => call.session.answer('call_1', PROVIDER_TEXT, 'final'));
    const sent = await attachedCall();
    delegate(sent, 'call_1');
    sent.socket.sendError = new Error(PROVIDER_TEXT);
    sync(() => sent.session.answer('call_1', PROVIDER_TEXT, 'interim'));

    expect(errors.map((e) => (e as AzureVoiceLiveError).code)).toEqual([
      'off', 'bad_offer', 'not_supported', 'no_key', 'create_failed', 'create_failed', 'attach_failed', 'bad_delegation',
      'answer_uncertain', 'not_attached', 'send_failed',
    ]);
    for (const err of errors) {
      expect(err).toBeInstanceOf(AzureVoiceLiveError);
      expect(err).not.toHaveProperty('cause');
      expect(JSON.stringify([(err as Error).message, String(err)])).not.toContain(MARK);
    }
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

describe('utterance ids and active-response errors (#5301)', () => {
  it("names the person's utterance on its start and its words, never the voice's", async () => {
    const call = await attachedCall();
    const raw: VoiceEvent[] = [];
    call.session.onEvent((event) => raw.push(event));
    call.channel.receive(heard('in_1'));
    call.channel.receive(personDone('in_1', 'status'));
    call.channel.receive(voiceDelta('out_1', 'Hi.'));
    const started = raw.find((e) => e.type === 'speech_started') as { utterance?: string };
    const words = raw.find((e) => e.type === 'transcript' && e.speaker === 'person') as { utterance?: string };
    expect(started.utterance).toBeTruthy();
    expect(words.utterance).toBe(started.utterance);
    expect(raw.find((e) => e.type === 'transcript' && e.speaker === 'voice')).not.toHaveProperty('utterance');
  });
});

describe('updateInstructions (review of #5405 item 2: a 1:1 call adopted into a group call)', () => {
  it('sends a session.update with the new instructions while attached, and nothing once closed', async () => {
    const call = await attachedCall();
    const before = call.socket.sent.length;
    expect(call.session.updateInstructions?.('group rules')).toBe(true);
    expect(call.socket.sent.slice(before)).toEqual([{ type: 'session.update', session: { instructions: 'group rules' } }]);
    await call.session.close();
    expect(call.session.updateInstructions?.('again')).toBe(false);
    expect(call.socket.sent.slice(before)).toHaveLength(1);
  });
});

