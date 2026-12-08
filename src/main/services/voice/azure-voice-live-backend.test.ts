/**
 * Azure Voice Live as a VoiceBackend, on mocks only: a fake control socket
 * stands in for Azure, `ws` and fetch refuse to be used, and every credential
 * is a fake value. Covers the create handshake, neutral events, answers,
 * ends, the credential's redaction, what the module exports, and every word
 * the voice model is sent.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { format, inspect } from 'util';

const net = vi.hoisted(() => ({ ws: vi.fn() }));
vi.mock('ws', async (importOriginal) => ({ ...(await importOriginal<typeof import('ws')>()), WebSocket: net.ws }));
vi.mock('../log-service', () => ({ appLog: vi.fn() }));
vi.mock('./dispatcher-port', () => ({ createDispatcherPort: () => ({}) }));

import { DEFAULT_DISPATCHER_NAME, DISPATCHER_CONTROLLER_NAME } from '../../../shared/dispatcher-name';
import type { VoiceMediaOffer } from '../../../shared/voice';
import type { VoiceBackendClosed, VoiceBackendSession, VoiceEvent, VoiceSessionSettings } from './backend';
import { THIRD_PERSON_WORDS, voiceInstructions } from './voice-session-service';
import * as azure from './azure-voice-live-backend';
import {
  AZURE_DELEGATION_TOOL, AZURE_VOICE_LIVE_API_VERSION, AZURE_VOICE_LIVE_DESCRIPTOR, AZURE_VOICE_LIVE_VOICES,
  AzureVoiceCredential, AzureVoiceLiveError, azureVoiceLiveCallCreate, azureVoiceLiveCallsUrl, createAzureVoiceLiveBackend,
  type AzureVoiceLiveDeps, type AzureVoiceLiveLog, type AzureVoiceLiveSocket,
} from './azure-voice-live-backend';

const MARK = 'LEAKSENTINEL';
const TOKEN = `eyJ0eXAiOiJKV1Qi.${MARK}-entra-token.c2ln`;
const KEY = `${MARK}-resource-key-0123456789abcdef`;
const PROVIDER_TEXT = `${MARK} provider said: invalid api-key ${KEY}`;
const AUDIO = 'UklGRiQAAABXQVZFZm10IBAAAAABAAEA';
const OFFER: VoiceMediaOffer = { transport: 'webrtc', offerSdp: 'v=0\r\no=- 1 2 IN IP4 127.0.0.1\r\na=ice-pwd:offerpwd\r\n' };
const ANSWER = 'v=0\r\no=- 3 4 IN IP4 127.0.0.1\r\na=ice-pwd:answerpwd\r\n';
const SETTINGS: VoiceSessionSettings = { instructions: 'Speak briefly.', idleTimeoutS: 60, voice: 'en-US-Harper:MAI-Voice-2.1-Flash' };
const CONFIG = { endpoint: 'https://my-voice.services.ai.azure.com/', model: 'gpt-realtime' };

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

const clock = { now: 1_800_000_000_000 };

function harness(over: Partial<AzureVoiceLiveDeps> = {}) {
  const sockets: FakeSocket[] = [];
  const deferred: Array<() => void> = [];
  const log = vi.fn<AzureVoiceLiveLog>();
  const credential = vi.fn(async (): Promise<AzureVoiceCredential | null> => AzureVoiceCredential.entraToken(TOKEN));
  const deps: AzureVoiceLiveDeps = {
    config: () => CONFIG,
    credential,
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
  return { ...h, socket, session };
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

describe('the descriptor', () => {
  it('offers its default voice, each voice once, and the MAI voices by their documented suffix', () => {
    const ids = AZURE_VOICE_LIVE_VOICES.map((v) => v.id);
    expect(ids).toContain(AZURE_VOICE_LIVE_DESCRIPTOR.defaultVoice);
    expect(new Set(ids).size).toBe(ids.length);
    const mai = ids.filter((id) => id.includes(':MAI-'));
    expect(mai.length).toBeGreaterThan(0);
    for (const id of mai) expect(id).toMatch(/^en-US-[A-Z][a-z]+:MAI-Voice-2\.1-Flash$/);
    expect(Object.isFrozen(AZURE_VOICE_LIVE_DESCRIPTOR)).toBe(true);
  });

  it('advertises announce and cancel, and its sessions have both', async () => {
    expect(AZURE_VOICE_LIVE_DESCRIPTOR.supportsAnnounce).toBe(true);
    expect(AZURE_VOICE_LIVE_DESCRIPTOR.supportsCancelSpeech).toBe(true);
    const { session } = await attachedCall();
    expect(typeof session.announce).toBe('function');
    expect(typeof session.cancelSpeech).toBe('function');
  });

  it('claims no per-minute price and says it bills per token', () => {
    expect(AZURE_VOICE_LIVE_DESCRIPTOR.activePerMin).toBe(0);
    expect(AZURE_VOICE_LIVE_DESCRIPTOR.standbyPerMin).toBe(0);
    expect(AZURE_VOICE_LIVE_DESCRIPTOR.pricingSource).toMatch(/per token/);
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

describe('create', () => {
  it('refuses when Azure voice is not set up, before fetching a credential', async () => {
    const h = harness({ config: () => null });
    const err = await refusal(h.backend.create(OFFER, SETTINGS));
    expect(err.code).toBe('off');
    expect(h.credential).not.toHaveBeenCalled();
    expect(h.sockets).toHaveLength(0);
  });

  it('refuses a malformed offer before fetching a credential', async () => {
    const h = harness();
    const err = await refusal(h.backend.create({ transport: 'webrtc', offerSdp: 'not sdp' }, SETTINGS));
    expect(err.code).toBe('bad_offer');
    expect(h.credential).not.toHaveBeenCalled();
  });

  it.each<[string, () => Promise<AzureVoiceCredential | null>]>([
    ['none was found', async () => null],
    ['finding one failed', async () => { throw new Error(`az said ${TOKEN}`); }],
    ['it is not a wrapped credential', async () => ({ kind: 'entra' }) as unknown as AzureVoiceCredential],
  ])('refuses with no_key when %s, and connects nowhere', async (_what, credential) => {
    const h = harness({ credential });
    const err = await refusal(h.backend.create(OFFER, SETTINGS));
    expect(err.code).toBe('no_key');
    expect(err.message).not.toContain(MARK);
    expect(h.sockets).toHaveLength(0);
  });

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

  it('sends the offer and session settings once the socket opens, and takes the SDP answer', async () => {
    const h = harness();
    const creating = h.backend.create(OFFER, SETTINGS);
    await settle();
    const socket = h.sockets[0];
    expect(socket.sent).toEqual([]);
    socket.fire('open');
    expect(socket.sent).toEqual([azureVoiceLiveCallCreate(OFFER.offerSdp, SETTINGS)]);
    expect(socket.sent[0]).toMatchObject({
      type: 'rtc.call.sdp.create',
      sdp_offer: OFFER.offerSdp,
      session: {
        instructions: 'Speak briefly.',
        voice: { name: 'en-US-Harper:MAI-Voice-2.1-Flash', type: 'azure-standard' },
        tools: [{ type: 'function', name: AZURE_DELEGATION_TOOL }],
      },
    });
    socket.receive({ type: 'rtc.call.sdp.created', sdp_answer: ANSWER });
    const session = await creating;
    expect(session.answerSdp).toBe(ANSWER);
    expect(session.id).toMatch(/^azvl_[0-9a-f]{32}$/);
    expect(session.isClosed).toBe(false);
  });

  it('uses the default voice for one it does not offer', () => {
    const event = azureVoiceLiveCallCreate(OFFER.offerSdp, { ...SETTINGS, voice: 'marin' });
    expect(event).toMatchObject({ session: { voice: { name: AZURE_VOICE_LIVE_DESCRIPTOR.defaultVoice, type: 'azure-standard' } } });
  });

  it('turns a refusal into a fixed message and a short code, never the provider text', async () => {
    const h = harness();
    const creating = h.backend.create(OFFER, SETTINGS);
    await settle();
    h.sockets[0].fire('open');
    h.sockets[0].receive({ type: 'rtc.call.error', operation: 'rtc.call.sdp.create', error: { type: 'invalid_request_error', code: 'missing_sdp', message: PROVIDER_TEXT } });
    const err = await refusal(creating);
    expect(err.code).toBe('create_failed');
    expect(err.message).not.toContain(MARK);
    expect(err).not.toHaveProperty('cause');
    expect(JSON.stringify(h.log.mock.calls)).not.toContain(MARK);
    expect(h.log).toHaveBeenCalledWith('warn', expect.any(String), expect.objectContaining({ code: 'missing_sdp' }));
    expect(h.sockets[0].closes).toEqual([1000]);
  });

  it('fails the start on a plain error before the answer, without its text', async () => {
    const h = harness();
    const creating = h.backend.create(OFFER, SETTINGS);
    await settle();
    h.sockets[0].fire('open');
    h.sockets[0].receive({ type: 'error', error: { code: 'invalid_value', message: PROVIDER_TEXT } });
    const err = await refusal(creating);
    expect(err.code).toBe('create_failed');
    expect(err.message).not.toContain(MARK);
  });

  it('still settles when the wiring\'s logger throws', async () => {
    const h = harness({ log: () => { throw new Error('logger down'); } });
    const creating = h.backend.create(OFFER, SETTINGS);
    await settle();
    h.sockets[0].fire('close', 1006);
    expect((await refusal(creating)).code).toBe('create_failed');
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

describe('events in neutral terms', () => {
  it.each<[string, unknown[], VoiceEvent[]]>([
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
    ['audio', [{ type: 'response.audio.delta', delta: AUDIO }, { type: 'input_audio_buffer.append', audio: AUDIO }], []],
    ['response lifecycle and limits', [
      { type: 'response.created', response: {} },
      { type: 'response.done', response: { usage: { total_tokens: 10 } } },
      { type: 'rate_limits.updated', rate_limits: [] },
      { type: 'warning', warning: { message: PROVIDER_TEXT } },
      { type: 'session.updated', session: { instructions: PROVIDER_TEXT } },
    ], []],
    ['anything malformed', ['not json', '[1,2]', { type: 42 }, { type: 'conversation.item.input_audio_transcription.delta', delta: 7 }], []],
    ['an oversized frame', [{ type: 'response.audio_transcript.delta', item_id: 'item_6', delta: 'x'.repeat(1024 * 1024) }], []],
  ])('%s', async (_what, frames, expected) => {
    const { socket, events } = await attachedCall();
    for (const frame of frames) socket.receive(frame);
    expect(events).toEqual(expected);
    expect(JSON.stringify(events)).not.toContain(MARK);
    expect(JSON.stringify(events)).not.toContain(AUDIO);
  });

  it('holds events from before attach and delivers them, in order, once attached', async () => {
    const call = await startCall();
    call.socket.receive({ type: 'input_audio_buffer.speech_started' });
    call.socket.receive({ type: 'response.function_call_arguments.done', call_id: 'call_early', arguments: '{}' });
    await call.session.attach();
    const events: VoiceEvent[] = [];
    call.session.onEvent((event) => events.push(event));
    call.socket.receive({ type: 'response.audio_transcript.delta', item_id: 'item_7', delta: 'later' });
    expect(events).toEqual([]);
    call.runDeferred();
    expect(events).toEqual([{ type: 'speech_started' }, { type: 'delegation', id: 'call_early' }, { type: 'transcript', speaker: 'voice', delta: 'later' }]);
    // The held delegation is open for an answer.
    expect(() => call.session.answer('call_early', 'Done.', 'final')).not.toThrow();
  });

  it('holds every delegation from before attach, even past the cap on held events', async () => {
    const call = await startCall();
    for (let i = 0; i < 70; i++) call.socket.receive({ type: 'input_audio_buffer.speech_started' });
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
    call.socket.receive({ type: 'input_audio_buffer.speech_started' });
    expect(call.events).toEqual([{ type: 'speech_started' }]);
    expect(after).toEqual([{ type: 'speech_started' }]);
    expect(JSON.stringify(call.log.mock.calls)).not.toContain(MARK);
  });
});

describe('answers', () => {
  async function delegated() {
    const call = await attachedCall();
    call.socket.receive({ type: 'response.function_call_arguments.done', call_id: 'call_1', arguments: '{}' });
    call.socket.sent.length = 0;
    return call;
  }

  it('speaks an interim answer as given, and keeps the request open', async () => {
    const { session, socket } = await delegated();
    session.answer('call_1', 'Still checking.', 'interim');
    session.answer('call_1', 'Still working on it.', 'interim');
    expect(socket.sent).toEqual(['Still checking.', 'Still working on it.'].map((text) => ({
      type: 'response.create',
      response: { pre_generated_assistant_message: { type: 'message', role: 'assistant', content: [{ type: 'text', text }] } },
    })));
  });

  it('returns a final answer as the tool output, asks for a response, and closes the request', async () => {
    const { session, socket } = await delegated();
    session.answer('call_1', 'Two agents are running.', 'final');
    expect(socket.sent).toEqual([
      { type: 'conversation.item.create', item: { type: 'function_call_output', call_id: 'call_1', output: 'Two agents are running.' } },
      { type: 'response.create' },
    ]);
    expect(() => session.answer('call_1', 'Again.', 'final')).toThrow(expect.objectContaining({ code: 'bad_delegation' }));
  });

  it('refuses a request that was never opened', async () => {
    const { session, socket } = await delegated();
    expect(() => session.answer('call_other', 'Hi.', 'final')).toThrow(expect.objectContaining({ code: 'bad_delegation' }));
    expect(socket.sent).toEqual([]);
  });

  it('cuts a long answer', async () => {
    const { session, socket } = await delegated();
    session.answer('call_1', 'a'.repeat(5000), 'final');
    const item = (socket.sent[0] as { item: { output: string } }).item;
    expect(item.output).toHaveLength(2000);
  });

  it('announces with no request open, and cancels speech', async () => {
    const { session, socket } = await attachedCall();
    socket.sent.length = 0;
    session.announce!('Since we last spoke: a helper finished.');
    session.cancelSpeech!();
    expect(socket.sent).toEqual([
      { type: 'response.create', response: { pre_generated_assistant_message: { type: 'message', role: 'assistant', content: [{ type: 'text', text: 'Since we last spoke: a helper finished.' }] } } },
      { type: 'response.cancel' },
    ]);
  });

  it('refuses to send before attach and after the end', async () => {
    const { session } = await startCall();
    expect(() => session.announce!('Hi.')).toThrow(expect.objectContaining({ code: 'not_attached' }));
    expect(() => session.cancelSpeech!()).toThrow(expect.objectContaining({ code: 'not_attached' }));
    const attached = await attachedCall();
    await attached.session.close();
    expect(() => attached.session.announce!('Hi.')).toThrow(expect.objectContaining({ code: 'not_attached' }));
    expect(() => attached.session.answer('call_1', 'Hi.', 'final')).toThrow(expect.objectContaining({ code: 'not_attached' }));
  });
});

describe('ends', () => {
  function closedOf(session: VoiceBackendSession): VoiceBackendClosed[] {
    const closed: VoiceBackendClosed[] = [];
    session.onClosed((c) => closed.push(c));
    return closed;
  }

  it('closes as requested, once', async () => {
    const { session, socket } = await attachedCall();
    const closed = closedOf(session);
    expect(await session.close()).toEqual({ reason: 'requested' });
    expect(await session.close()).toEqual({ reason: 'requested' });
    expect(closed).toEqual([{ reason: 'requested' }]);
    expect(socket.closes).toEqual([1000]);
    expect(session.isClosed).toBe(true);
    socket.fire('close', 1000);
    expect(closed).toHaveLength(1);
  });

  it('reads a dropped control socket as connection_lost', async () => {
    const { session, socket } = await attachedCall();
    const closed = closedOf(session);
    socket.fire('close', 1006);
    expect(closed).toEqual([{ reason: 'connection_lost' }]);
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
    call.socket.receive({ type: 'input_audio_buffer.speech_started' });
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
    try { AzureVoiceCredential.entraToken(value); } catch (err) { expect((err as Error).message).toBe('That Azure credential is not usable.'); }
  });
});

describe('nothing leaves but the call', () => {
  it('keeps the credential, provider text, SDP and audio out of logs, events and errors over a whole call', async () => {
    const call = await attachedCall();
    call.socket.receive({ type: 'session.created', session: { expires_at: clock.now / 1000 + 60, instructions: PROVIDER_TEXT } });
    call.socket.receive({ type: 'response.audio.delta', delta: AUDIO });
    call.socket.receive({ type: 'error', error: { code: 'rate_limited', message: PROVIDER_TEXT } });
    call.socket.receive({ type: 'response.function_call_arguments.done', call_id: 'call_1', arguments: PROVIDER_TEXT });
    call.session.answer('call_1', 'Done.', 'final');
    call.socket.fire('close', 1006);
    const seen = JSON.stringify([call.events, call.log.mock.calls]);
    for (const secret of [MARK, AUDIO, 'offerpwd', 'answerpwd']) expect(seen).not.toContain(secret);
    // What went to Azure: the offer and the answer text, never the credential in a frame.
    expect(JSON.stringify(call.socket.sent)).not.toContain(TOKEN);
  });
});

describe('what the module exports', () => {
  it('is exactly the reviewed surface', () => {
    expect(Object.keys(azure).sort()).toEqual([
      'AZURE_DELEGATION_TOOL', 'AZURE_VOICE_LIVE_API_VERSION', 'AZURE_VOICE_LIVE_DESCRIPTOR', 'AZURE_VOICE_LIVE_VOICES',
      'AzureVoiceCredential', 'AzureVoiceLiveError', 'azureVoiceLiveCallCreate', 'azureVoiceLiveCallsUrl', 'azureVoiceLiveSession',
      'createAzureVoiceLiveBackend',
    ]);
  });
});

describe('every word the voice model is sent', () => {
  const NAMES = ['Juniper', '', '  ', DEFAULT_DISPATCHER_NAME, DISPATCHER_CONTROLLER_NAME, 'my dispatcher', 'The Controller'];

  it.each(NAMES)('speaks of no one else, for the name %j', (name) => {
    const instructions = voiceInstructions(AZURE_VOICE_LIVE_DESCRIPTOR, name);
    const sent = { ...azureVoiceLiveCallCreate(OFFER.offerSdp, { ...SETTINGS, instructions }), sdp_offer: undefined };
    for (const text of [AZURE_VOICE_LIVE_DESCRIPTOR.delegationInstruction, instructions, JSON.stringify(sent)]) {
      expect(text).not.toMatch(/\bdispatcher\b|\bcontroller\b/i);
      expect(text).not.toMatch(THIRD_PERSON_WORDS);
    }
    expect(instructions).toContain(AZURE_DELEGATION_TOOL);
  });

  it('names the tool it defines, and the tool takes nothing', () => {
    expect(AZURE_VOICE_LIVE_DESCRIPTOR.delegationInstruction).toContain(`call ${AZURE_DELEGATION_TOOL}`);
    expect(azureVoiceLiveCallCreate(OFFER.offerSdp, SETTINGS)).toMatchObject({
      session: { tools: [{ type: 'function', name: AZURE_DELEGATION_TOOL, parameters: { type: 'object', properties: {} } }] },
    });
  });
});
