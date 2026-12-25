import { EventEmitter } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createLiveSession, liveCreateBody, LiveSessionError, type LiveSocket } from './live-session';
import { LIVE_EVENT_MAX_BYTES } from './live-protocol';
import { VoiceApiKey } from './voice-credentials';

const WebSocket = vi.hoisted(() => vi.fn());
vi.mock('ws', () => ({ WebSocket }));
vi.mock('../log-service', () => ({ appLog: vi.fn() }));

const secret = 'private.test+credential';
const offer = 'v=0\r\na=ice-pwd:private-media';
const answer = 'v=0\r\na=ice-ufrag:answer-only';
const options = { instructions: 'Ask before acting.' };
const response = (sdp = answer, id = 'live_42') => JSON.stringify({ session: { id }, transport: { sdp } });

class Socket extends EventEmitter implements LiveSocket {
  send = vi.fn<(data: string) => void>();
  close = vi.fn();
  terminate = vi.fn();
  receive(event: unknown) { this.emit('message', Buffer.from(JSON.stringify(event))); }
}

function setup() {
  const socket = new Socket();
  const log = vi.fn();
  const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async () => new Response(response()));
  const connect = vi.fn(() => socket);
  const deps = { log, fetch, connect, isEnabled: () => true, resolveKey: () => new VoiceApiKey(secret) };
  const create = () => createLiveSession(offer, options, deps);
  async function attached() {
    const session = await create();
    const attaching = session.attach();
    socket.emit('open');
    await attaching;
    return session;
  }
  return { socket, deps, create, attached };
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('Live session creation', () => {
  it('requests client delegation without storage and clamps idle time', () => {
    expect(liveCreateBody(offer, { ...options, voice: 'marin', idleTimeoutS: 100 })).toEqual({
      session: {
        model: 'gpt-live-1.1', ...options, audio: { output: { voice: 'marin' } },
        delegation: { type: 'client' }, idle_timeout_s: 60, store: false,
      },
      transport: { type: 'webrtc', sdp: offer },
    });
    const voice = 'v'.repeat(32);
    expect(liveCreateBody(offer, { ...options, voice, idleTimeoutS: 5.5 }).session).toMatchObject({
      idle_timeout_s: 6, audio: { output: { voice } },
    });
    expect(liveCreateBody(offer, { ...options, voice: voice + 'x' }).session).not.toHaveProperty('audio');
    expect(liveCreateBody(offer, { ...options, idleTimeoutS: 0 }).session).toMatchObject({ idle_timeout_s: 5 });
    expect(liveCreateBody(offer, { ...options, voice: 'bad voice', idleTimeoutS: NaN })).toEqual(liveCreateBody(offer, options));
  });

  it('allows the exact SDP and response limits and sets the create deadline', async () => {
    const { deps } = setup();
    const timeout = vi.spyOn(AbortSignal, 'timeout');
    const sdp = answer.padEnd(65536);
    deps.fetch.mockResolvedValue(new Response(response(sdp).padEnd(131072)));
    const session = await createLiveSession(offer.padEnd(65536), options, deps);
    expect(session.answerSdp).toBe(sdp);
    expect(timeout).toHaveBeenCalledWith(15000);
  });

  it('cancels an over-budget stream even when its prefix is a usable answer', async () => {
    const { deps, create } = setup();
    const cancel = vi.fn();
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(Buffer.from(response().padEnd(65536)));
        controller.enqueue(Buffer.alloc(65537, 32));
      },
      pull(controller) { controller.close(); },
      cancel,
    }, { highWaterMark: 0 });
    deps.fetch.mockResolvedValue(new Response(stream));
    await expect(create()).rejects.toMatchObject({ code: 'bad_answer' });
    expect(cancel).toHaveBeenCalledOnce();
  });

  it('checks enablement before credentials, and rejects missing credentials before fetch', async () => {
    const { deps } = setup();
    const resolveKey = vi.fn(() => null);
    await expect(createLiveSession(offer, options, { ...deps, isEnabled: () => false, resolveKey })).rejects.toMatchObject({ code: 'off' });
    expect(resolveKey).not.toHaveBeenCalled();
    await expect(createLiveSession(offer, options, { ...deps, resolveKey })).rejects.toMatchObject({ code: 'no_key' });
    expect(deps.fetch).not.toHaveBeenCalled();
  });

  it('rejects malformed or oversized offers locally', async () => {
    const { deps } = setup();
    for (const invalid of [null, 'xv=0', offer.padEnd(65537)]) {
      await expect(createLiveSession(invalid, options, deps)).rejects.toMatchObject({ code: 'bad_offer' });
    }
    expect(deps.fetch).not.toHaveBeenCalled();
  });

  it('posts the offer and attaches once with the same credential over WSS', async () => {
    const { deps, socket, create } = setup();
    const session = await create();
    expect(session).toMatchObject({ id: 'live_42', answerSdp: answer, status: 'created', closed: null });
    expect(deps.fetch).toHaveBeenCalledWith('https://api.openai.com/v1/live/sessions', {
      method: 'POST', headers: { Authorization: `Bearer ${secret}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(liveCreateBody(offer, options)), signal: expect.any(AbortSignal),
    });
    expect(() => session.send({ type: 'session.close' })).toThrow(LiveSessionError);
    const promise = session.attach();
    expect(session.status).toBe('attaching');
    const duplicate = session.attach();
    socket.emit('open');
    await expect(duplicate).rejects.toMatchObject({ code: 'attach_failed' });
    expect(deps.connect).toHaveBeenCalledExactlyOnceWith('wss://api.openai.com/v1/live/sessions/live_42/attach', { Authorization: `Bearer ${secret}` });
    await promise;
    expect(session.status).toBe('attached');
    expect(JSON.stringify(deps.log.mock.calls)).not.toMatch(/credential|private-media|answer-only/);
  });

  it.each(['not JSON', response(answer, '../id'), response('invalid'), response(offer.padEnd(65537))])(
    'rejects unusable server answers without logging the body (case %#)', async (body) => {
      const { deps, create } = setup();
      deps.fetch.mockResolvedValue(new Response(body));
      await expect(create()).rejects.toMatchObject({ code: 'bad_answer' });
      expect(JSON.stringify(deps.log.mock.calls)).not.toMatch(/private-media|answer-only/);
    },
  );

  it.each(['network', 'refusal'])('scrubs %s errors without retaining a cause', async (failure) => {
    const { deps, create } = setup();
    const message = `denied ${secret} Authorization: Bearer token-only\n${offer}`;
    if (failure === 'network') deps.fetch.mockRejectedValue(new Error(message));
    else deps.fetch.mockResolvedValue(Response.json({ error: { message }, unrelated: 'hidden' }, { status: 403 }));
    const error = await create().catch((e: Error) => e);
    expect(error).toMatchObject({ code: 'create_failed', message: expect.stringContaining('denied'), status: failure === 'network' ? undefined : 403 });
    expect(error).not.toHaveProperty('cause');
    expect(JSON.stringify([String(error), deps.log.mock.calls])).not.toMatch(/credential|private-media|token-only|hidden/);
  });
});

describe('Live control socket', () => {
  it('bounds the default WebSocket handshake and payload and handles an early close', async () => {
    const { deps, socket } = setup();
    WebSocket.mockImplementation(function () { return socket; });
    const session = await createLiveSession(offer, options, { ...deps, connect: undefined, baseUrl: 'http://example.test///' });
    const attaching = session.attach();
    socket.emit('close', 1006);
    await expect(attaching).rejects.toMatchObject({ code: 'attach_failed', message: expect.stringContaining('1006') });
    expect(WebSocket).toHaveBeenCalledWith('ws://example.test/v1/live/sessions/live_42/attach', {
      headers: { Authorization: `Bearer ${secret}` }, handshakeTimeout: 10000, maxPayload: LIVE_EVENT_MAX_BYTES + 1024,
    });
    expect(session.closed).toEqual({ reason: 'connection_lost' });
  });

  it.each(['throw', 'error'])('redacts a connection failure (%s) and never reopens', async (failure) => {
    const { create, socket, deps } = setup();
    const error = new Error(secret);
    if (failure === 'throw') deps.connect.mockImplementation(() => { throw error; });
    const session = await create();
    const attaching = session.attach();
    if (failure === 'error') socket.emit('error', error);
    const rejected = await attaching.catch((e: Error) => e);
    expect(rejected).toMatchObject({ code: 'attach_failed' });
    expect(rejected).not.toHaveProperty('cause');
    socket.emit('open');
    expect(session.closed).toEqual({ reason: 'connection_lost' });
    expect(JSON.stringify([String(rejected), deps.log.mock.calls])).not.toContain(secret);
  });

  it('keeps a session closed if open races a local close', async () => {
    const { create, socket } = setup();
    const session = await create();
    const attaching = session.attach();
    await expect(session.close()).resolves.toEqual({ reason: 'close_requested' });
    socket.emit('open');
    await expect(attaching).rejects.toMatchObject({ code: 'attach_failed' });
    expect(session.status).toBe('closed');
    expect(socket.send).not.toHaveBeenCalled();
  });

  it('distinguishes a dropped socket and ignores errors after key disposal', async () => {
    const { attached, socket, deps } = setup();
    const session = await attached();
    socket.emit('error', new Error(secret));
    expect(session.status).toBe('attached');
    socket.emit('close', 1006);
    expect(session.closed).toEqual({ reason: 'connection_lost' });
    const count = deps.log.mock.calls.length;
    socket.emit('error', new Error(secret));
    expect(deps.log).toHaveBeenCalledTimes(count);
    expect(JSON.stringify(deps.log.mock.calls)).not.toContain(secret);
  });

  it('still ends locally when sending close fails, without allowing more sends', async () => {
    const { attached, socket, deps } = setup();
    const session = await attached();
    socket.send.mockImplementationOnce(() => { throw new Error(secret); });
    const closing = session.close();
    expect(() => session.appendInstructions('late')).toThrow(expect.objectContaining({ code: 'not_attached' }));
    socket.emit('close', 1000);
    await expect(closing).resolves.toEqual({ reason: 'close_requested' });
    expect(JSON.stringify(deps.log.mock.calls)).not.toContain(secret);
  });

  it('validates delegation IDs and sends bounded content with distinct event IDs', async () => {
    const { attached, socket } = setup();
    const session = await attached();
    expect(() => session.appendInstructions('a', '')).toThrow(expect.objectContaining({ code: 'bad_delegation' }));
    expect(() => session.appendCommentary('bad/id', 'b')).toThrow(expect.objectContaining({ code: 'bad_delegation' }));
    expect(session.appendInstructions('x'.repeat(1501))).toBe('ch_i_1');
    expect(session.appendCommentary('task', 'y'.repeat(2001))).toBe('ch_c_2');
    expect(session.appendInstructions('go', 'task')).toBe('ch_i_3');
    expect(socket.send.mock.calls.map(([frame]) => JSON.parse(frame))).toEqual([
      { type: 'session.instructions.append', event_id: 'ch_i_1', delegation_id: null, content: 'x'.repeat(1500) },
      { type: 'session.commentary.append', event_id: 'ch_c_2', delegation_id: 'task', content: 'y'.repeat(2000) },
      { type: 'session.instructions.append', event_id: 'ch_i_3', delegation_id: 'task', content: 'go' },
    ]);
  });

  it('drops replays and unknown events, isolates listeners and honors unsubscribe', async () => {
    const { attached, socket, deps } = setup();
    const session = await attached();
    session.onEvent(() => { throw new Error(secret); });
    const received = vi.fn();
    const off = session.onEvent(received);
    socket.receive({ type: 'unknown' });
    const started = { type: 'session.started', event_id: 'first' };
    socket.receive(started);
    socket.receive(started);
    off();
    socket.receive({ type: 'session.resumed' });
    expect(received).toHaveBeenCalledExactlyOnceWith({ type: 'session.started', eventId: 'first' });
    expect(JSON.stringify(deps.log.mock.calls)).not.toContain(secret);
  });

  it('shares one close, preserves a server end and ignores late frames', async () => {
    const { attached, socket } = setup();
    const session = await attached();
    const closed = vi.fn();
    session.onClosed(closed);
    const closing = session.close();
    expect(session.close()).toBe(closing);
    expect(session.status).toBe('closing');
    expect(socket.send).toHaveBeenCalledExactlyOnceWith('{"type":"session.close"}');
    socket.receive({ type: 'session.closed', reason: 'expired', usage: { seconds: 0 } });
    socket.emit('close', 1000);
    socket.receive({ type: 'session.closed', reason: 'content' });
    const end = { reason: 'expired', seconds: 0 };
    await expect(closing).resolves.toEqual(end);
    await expect(session.close()).resolves.toEqual(end);
    expect(closed).toHaveBeenCalledExactlyOnceWith(end);
    expect(session.status).toBe('closed');
    expect(socket.close).toHaveBeenCalledExactlyOnceWith(1000);
  });

  it('gives a silent server exactly three seconds to acknowledge close', async () => {
    vi.useFakeTimers();
    const { attached, socket } = setup();
    const session = await attached();
    const closing = session.close();
    await vi.advanceTimersByTimeAsync(2999);
    expect(socket.close).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(socket.close).toHaveBeenCalledWith(1000);
    await expect(closing).resolves.toEqual({ reason: 'close_requested' });
  });
});
