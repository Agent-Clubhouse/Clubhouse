/**
 * The GPT-Live session service against a fake Live server on 127.0.0.1: the
 * create request, the SDP exchange, the attach socket, events, and every way
 * a session ends. Also proves nothing it logs or throws carries the key, an
 * Authorization header or SDP auth material.
 *
 * No real OpenAI endpoint and no real key: the fake checks a sentinel key.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import * as http from 'node:http';
import { EventEmitter } from 'node:events';
import type { AddressInfo } from 'node:net';
import { WebSocketServer, type WebSocket } from 'ws';

vi.mock('../src/main/services/log-service', () => ({ appLog: vi.fn() }));
vi.mock('../src/main/services/experimental-settings', () => ({ getSettings: () => ({}), isGraduatedFeatureOn: () => false }));
vi.mock('../src/main/util/shell', () => ({ getShellEnvironment: () => ({}), readLoginShellEnvironmentUncached: async () => null }));

import { VoiceApiKey } from '../src/main/services/voice/voice-credentials';
import { createLiveSession, LiveSessionError, LIVE_MODEL, type LiveSession, type LiveSessionDeps, type LiveSocket } from '../src/main/services/voice/live-session';
import { LIVE_EVENT_MAX_BYTES, type LiveServerEvent } from '../src/main/services/voice/live-protocol';

// Key-shaped and SDP-shaped sentinels. Fake values only.
const MARK = 'LIVESENTINEL';
const KEY = `sk-test-${MARK}-0123456789abcdef0123`;
const OFFER = [
  'v=0', 'o=- 1 2 IN IP4 127.0.0.1', 's=-', 't=0 0', 'm=audio 9 UDP/TLS/RTP/SAVPF 111',
  `a=ice-ufrag:${MARK}ufrag`, `a=ice-pwd:${MARK}icepassword0123456789`,
  `a=fingerprint:sha-256 ${MARK}:AA:BB:CC`, 'a=setup:actpass', '',
].join('\r\n');
const ANSWER = ['v=0', 'o=- 3 4 IN IP4 127.0.0.1', 's=-', 't=0 0', 'm=audio 9 UDP/TLS/RTP/SAVPF 111', 'a=ice-ufrag:srv', 'a=ice-pwd:srvpassword', ''].join('\r\n');
const LEAKS = [MARK, 'Bearer sk-', 'ice-pwd:LIVE', 'icepassword', 'IN IP4 127.0.0.1', 'UDP/TLS'];
/** A key with no well-known shape: only the exact-value pass can catch it. */
const ODD_KEY = `plain${MARK}value42`;

type CreateReply = { status: number; body: unknown } | 'hang-up';
interface Fake {
  url: string;
  creates: Array<{ auth?: string; type?: string; body: Record<string, unknown> }>;
  attaches: Array<{ path?: string; auth?: string }>;
  received: unknown[];
  reply: CreateReply;
  rejectAttach: number | null;
  onAttach: (ws: WebSocket) => void;
  sockets: Set<WebSocket>;
}

let server: http.Server;
let wss: WebSocketServer;
const fake: Fake = {
  url: '', creates: [], attaches: [], received: [], reply: { status: 201, body: {} }, rejectAttach: null,
  onAttach: () => {}, sockets: new Set(),
};
const log = vi.fn();

function deps(extra: Partial<LiveSessionDeps> = {}): LiveSessionDeps {
  return { baseUrl: fake.url, isEnabled: () => true, resolveKey: () => new VoiceApiKey(KEY), log, ...extra };
}

const okReply = (id = 'live_123'): CreateReply => ({ status: 201, body: { session: { id }, transport: { type: 'webrtc', sdp: ANSWER } } });

beforeAll(async () => {
  server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      if (req.method !== 'POST' || req.url !== '/v1/live/sessions') { res.writeHead(404).end(); return; }
      fake.creates.push({ auth: req.headers.authorization, type: req.headers['content-type'], body: JSON.parse(raw) });
      if (fake.reply === 'hang-up') { req.socket.destroy(); return; }
      res.writeHead(fake.reply.status, { 'Content-Type': 'application/json' }).end(JSON.stringify(fake.reply.body));
    });
  });
  wss = new WebSocketServer({ noServer: true });
  server.on('upgrade', (req, socket, head) => {
    fake.attaches.push({ path: req.url, auth: req.headers.authorization });
    if (fake.rejectAttach) {
      socket.end(`HTTP/1.1 ${fake.rejectAttach} Unauthorized\r\nContent-Type: text/plain\r\n\r\nIncorrect API key provided: ${KEY}`);
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      fake.sockets.add(ws);
      ws.on('message', (data) => {
        const event = JSON.parse(String(data));
        fake.received.push(event);
        if (event.type === 'session.close') ws.send(JSON.stringify({ type: 'session.closed', event_id: 'evt_closed', reason: 'close_requested', usage: { seconds: 42 } }));
      });
      fake.onAttach(ws);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  fake.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  for (const ws of fake.sockets) ws.terminate();
  wss.close();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

beforeEach(() => {
  fake.creates = []; fake.attaches = []; fake.received = []; fake.reply = okReply(); fake.rejectAttach = null;
  fake.onAttach = () => {};
  log.mockClear();
});

function collect(session: LiveSession): LiveServerEvent[] {
  const events: LiveServerEvent[] = [];
  session.onEvent((e) => events.push(e));
  return events;
}

/** A control socket the test drives by hand. */
class FakeSocket extends EventEmitter {
  sent: Array<Record<string, unknown>> = [];
  closes = 0;
  /** Whether close() is answered with a 'close' event (a real socket that is still connecting may not). */
  answersClose = true;
  send(data: string): void { this.sent.push(JSON.parse(data)); }
  close(): void { this.closes++; if (this.answersClose) queueMicrotask(() => this.emit('close', 1000)); }
  terminate(): void { this.close(); }
  message(event: Record<string, unknown>): void { this.emit('message', Buffer.from(JSON.stringify(event))); }
}

function fakeConnect(socket: FakeSocket): NonNullable<LiveSessionDeps['connect']> {
  return () => socket as unknown as LiveSocket;
}

/** A session created against the fake server whose control socket is `socket`. */
async function sessionOver(socket: FakeSocket, extra: Partial<LiveSessionDeps> = {}): Promise<LiveSession> {
  return createLiveSession(OFFER, { instructions: '' }, deps({ connect: fakeConnect(socket), ...extra }));
}

async function attachedOver(socket: FakeSocket, extra: Partial<LiveSessionDeps> = {}): Promise<LiveSession> {
  const session = await sessionOver(socket, extra);
  const attached = session.attach();
  socket.emit('open');
  await attached;
  return session;
}

const waitFor = (check: () => boolean) => vi.waitFor(() => { if (!check()) throw new Error('not yet'); }, { timeout: 2000 });

describe('create', () => {
  it('posts the offer with the key in the Authorization header only, and returns the SDP answer', async () => {
    const session = await createLiveSession(OFFER, { instructions: 'Be brief.', voice: 'marin', idleTimeoutS: 90 }, deps());
    expect(session.id).toBe('live_123');
    expect(session.answerSdp).toBe(ANSWER);
    const [create] = fake.creates;
    expect(create.auth).toBe(`Bearer ${KEY}`);
    expect(create.type).toBe('application/json');
    expect(create.body).toEqual({
      session: {
        model: LIVE_MODEL, instructions: 'Be brief.', audio: { output: { voice: 'marin' } },
        delegation: { type: 'client' }, idle_timeout_s: 60, store: false,
      },
      transport: { type: 'webrtc', sdp: OFFER },
    });
    expect(LIVE_MODEL).toBe('gpt-live-1.1');
    expect(JSON.stringify(create.body)).not.toContain(KEY);
  });

  it('refuses when voice is off or there is no key, before any request', async () => {
    await expect(createLiveSession(OFFER, { instructions: '' }, deps({ isEnabled: () => false }))).rejects.toMatchObject({ code: 'off' });
    await expect(createLiveSession(OFFER, { instructions: '' }, deps({ resolveKey: () => null }))).rejects.toMatchObject({ code: 'no_key' });
    await expect(createLiveSession('not sdp', { instructions: '' }, deps())).rejects.toMatchObject({ code: 'bad_offer' });
    expect(fake.creates).toEqual([]);
  });

  it.each([
    ['no session id', { transport: { sdp: ANSWER } }],
    ['an id that is not a plain token', { session: { id: '../../x' }, transport: { sdp: ANSWER } }],
    ['no SDP answer', { session: { id: 'live_1' }, transport: {} }],
  ])('rejects an answer with %s', async (_n, body) => {
    fake.reply = { status: 201, body };
    await expect(createLiveSession(OFFER, { instructions: '' }, deps())).rejects.toMatchObject({ code: 'bad_answer' });
  });
});

describe('attach and events', () => {
  it('attaches with the key, passes known events once each, and drops replays, audio and unknown events', async () => {
    fake.onAttach = (ws) => {
      const send = (e: unknown) => ws.send(JSON.stringify(e));
      send({ type: 'session.started', event_id: 'e1', session: { id: 'live_123', expires_at: 1788307200, status: 'active' } });
      send({ type: 'session.input_transcript.delta', event_id: 'e2', delta: 'What is', start_ms: 1000, end_ms: 1200 });
      send({ type: 'session.input_transcript.delta', event_id: 'e2', delta: 'What is' }); // replayed after attach
      send({ type: 'session.output_audio.delta', event_id: 'e3', delta: 'AAAA', start_ms: 0, end_ms: 20 });
      send({ type: 'session.something_new', event_id: 'e4' });
      ws.send('not json');
      send({ type: 'session.delegation.created', event_id: 'e5', offset_ms: 1000, delegation: { id: 'item_9tA2', type: 'delegation', target: 'client' } });
      send({ type: 'session.output_transcript.delta', event_id: 'e6', delta: 'Checking.' });
    };
    const session = await createLiveSession(OFFER, { instructions: '' }, deps());
    const events = collect(session);
    await session.attach();
    expect(fake.attaches).toEqual([{ path: '/v1/live/sessions/live_123/attach', auth: `Bearer ${KEY}` }]);
    await waitFor(() => events.length >= 4);
    expect(events.map((e) => e.type)).toEqual([
      'session.started', 'session.input_transcript.delta', 'session.delegation.created', 'session.output_transcript.delta',
    ]);
    expect(events[2]).toMatchObject({ delegationId: 'item_9tA2', target: 'client' });

    const commentaryId = session.appendCommentary('item_9tA2', 'Checking with the Dispatcher.');
    session.appendThinking('item_9tA2', '');
    await waitFor(() => fake.received.length >= 2);
    expect(fake.received).toEqual([
      { type: 'session.commentary.append', event_id: commentaryId, delegation_id: 'item_9tA2', content: 'Checking with the Dispatcher.' },
      { type: 'session.thinking.append', event_id: expect.any(String), delegation_id: 'item_9tA2', content: '' },
    ]);
    await session.close();
  });

  it('ignores a listener that throws and keeps delivering', async () => {
    fake.onAttach = (ws) => {
      ws.send(JSON.stringify({ type: 'session.paused', event_id: 'p1' }));
      ws.send(JSON.stringify({ type: 'session.resumed', event_id: 'p2' }));
    };
    const session = await createLiveSession(OFFER, { instructions: '' }, deps());
    session.onEvent(() => { throw new Error(`listener broke near ${KEY}`); });
    const events = collect(session);
    await session.attach();
    await waitFor(() => events.length === 2);
    expect(JSON.stringify(log.mock.calls)).not.toContain(MARK);
    await session.close();
  });
});

describe('ending a session', () => {
  it('close sends session.close and reads the reason from session.closed', async () => {
    const session = await createLiveSession(OFFER, { instructions: '' }, deps());
    await session.attach();
    const closed = await session.close();
    expect(fake.received).toContainEqual({ type: 'session.close' });
    expect(closed).toEqual({ reason: 'close_requested', seconds: 42 });
    expect(session.status).toBe('closed');
    expect(() => session.appendCommentary('item_1', 'late')).toThrow(LiveSessionError);
  });

  it.each(['expired', 'content', 'remote_hangup'] as const)('reports a server-ended session as %s', async (reason) => {
    fake.onAttach = (ws) => ws.send(JSON.stringify({ type: 'session.closed', event_id: `c_${reason}`, reason, usage: { seconds: 3600 } }));
    const session = await createLiveSession(OFFER, { instructions: '' }, deps());
    const ended = new Promise((resolve) => session.onClosed(resolve));
    await session.attach();
    expect(await ended).toEqual({ reason, seconds: 3600 });
    expect(session.status).toBe('closed');
  });

  it('keeps an undocumented reason as other', async () => {
    fake.onAttach = (ws) => ws.send(JSON.stringify({ type: 'session.closed', reason: 'brand_new_reason' }));
    const session = await createLiveSession(OFFER, { instructions: '' }, deps());
    const ended = new Promise((resolve) => session.onClosed(resolve));
    await session.attach();
    expect(await ended).toEqual({ reason: 'other' });
  });

  it('reads a socket that drops without session.closed as connection_lost', async () => {
    fake.onAttach = (ws) => setTimeout(() => ws.terminate(), 10);
    const session = await createLiveSession(OFFER, { instructions: '' }, deps());
    const ended = new Promise((resolve) => session.onClosed(resolve));
    await session.attach();
    expect(await ended).toEqual({ reason: 'connection_lost' });
  });
});

describe('the control socket after the end', () => {
  it('delivers nothing once the session is closed', async () => {
    const socket = new FakeSocket();
    const session = await attachedOver(socket);
    const events = collect(session);
    socket.message({ type: 'session.closed', event_id: 'end', reason: 'expired' });
    socket.message({ type: 'session.paused', event_id: 'late' });
    expect(events.map((e) => e.type)).toEqual(['session.closed']);
  });

  it('an open that arrives after close() during attach does not reopen the session', async () => {
    const socket = new FakeSocket();
    // No 'close' event comes back first, so the late 'open' itself has to be refused.
    socket.answersClose = false;
    const session = await sessionOver(socket);
    const attaching = session.attach();
    await session.close();
    socket.emit('open');
    const err = await attaching.catch((e) => e);
    expect(err).toBeInstanceOf(LiveSessionError);
    expect(session.status).toBe('closed');
    expect(() => session.appendCommentary('item_1', 'x')).toThrow(LiveSessionError);
    expect(socket.closes).toBe(2);
  });

  it('a second close() while closing waits for the same end', async () => {
    const socket = new FakeSocket();
    const session = await attachedOver(socket);
    const first = session.close();
    const second = session.close();
    expect(session.status).toBe('closing');
    socket.message({ type: 'session.closed', event_id: 'end', reason: 'close_requested', usage: { seconds: 7 } });
    expect(await first).toEqual({ reason: 'close_requested', seconds: 7 });
    expect(await second).toEqual({ reason: 'close_requested', seconds: 7 });
    expect(socket.sent.filter((e) => e.type === 'session.close')).toHaveLength(1);
  });
});

describe('commentary', () => {
  it('reports a bad delegation id as such', async () => {
    const session = await attachedOver(new FakeSocket());
    const err = (() => { try { session.appendCommentary('not a valid id!', 'x'); } catch (e) { return e; } })();
    expect(err).toBeInstanceOf(LiveSessionError);
    expect((err as LiveSessionError).code).toBe('bad_delegation');
  });

  it('cuts long content without splitting a character', async () => {
    const socket = new FakeSocket();
    const session = await attachedOver(socket);
    session.appendCommentary('item_1', `${'a'.repeat(1999)}\u{1F600}tail`);
    const content = String(socket.sent.at(-1)?.content);
    expect(content).toBe('a'.repeat(1999));
    expect(content).not.toMatch(/[\uD800-\uDBFF]$/);
  });
});

describe('size limits', () => {
  it('ends the control socket on a frame larger than an event may be', async () => {
    fake.onAttach = (ws) => ws.send('x'.repeat(LIVE_EVENT_MAX_BYTES + 4096));
    const session = await createLiveSession(OFFER, { instructions: '' }, deps());
    const ended = new Promise((resolve) => session.onClosed(resolve));
    await session.attach();
    expect(await ended).toEqual({ reason: 'connection_lost' });
  });

  it.each([[201, 'bad_answer'], [400, 'create_failed']] as const)('stops reading an oversized %i body and cancels the rest', async (status, code) => {
    const cancel = vi.fn();
    let sent = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) { sent += 16 * 1024; controller.enqueue(new Uint8Array(16 * 1024).fill(0x61)); },
      cancel,
    });
    const err = await createLiveSession(OFFER, { instructions: '' }, deps({ fetch: (async () => new Response(body, { status })) as typeof fetch })).catch((e) => e);
    expect((err as LiveSessionError).code).toBe(code);
    expect(cancel).toHaveBeenCalled();
    expect(sent).toBeLessThan(512 * 1024);
  });
});

describe('create response size', () => {
  it('refuses an oversized answer without reading it all', async () => {
    fake.reply = { status: 201, body: { session: { id: 'live_big' }, transport: { type: 'webrtc', sdp: `v=0\r\n${'a=x\r\n'.repeat(60_000)}` } } };
    const err = await createLiveSession(OFFER, { instructions: '' }, deps()).catch((e) => e);
    expect(err).toBeInstanceOf(LiveSessionError);
    expect((err as LiveSessionError).code).toBe('bad_answer');
  });
});

describe('redaction (the key, Authorization and SDP never leave in logs or errors)', () => {
  /** Everything a failure exposes: message, stack, any cause chain, enumerable fields, and every log call. */
  function exposed(err: unknown): string {
    const parts: string[] = [];
    let e: unknown = err;
    for (let depth = 0; e && depth < 5; depth++) {
      if (e instanceof Error) parts.push(e.message, String(e.stack), JSON.stringify({ ...e }));
      else parts.push(String(e));
      e = (e as { cause?: unknown }).cause;
    }
    parts.push(JSON.stringify(log.mock.calls));
    return parts.join('\n');
  }

  function expectClean(err: unknown): void {
    expect(err).toBeInstanceOf(LiveSessionError);
    expect((err as Error).cause).toBeUndefined();
    const text = exposed(err);
    for (const leak of LEAKS) expect(text, `leaked ${leak}`).not.toContain(leak);
  }

  it('a refusal whose body echoes the key, the header and the offer', async () => {
    fake.reply = {
      status: 401,
      body: { error: { message: `Incorrect API key provided: ${KEY}. Authorization: Bearer ${KEY}. Offer was:\r\n${OFFER}`, type: 'invalid_request_error' } },
    };
    const err = await createLiveSession(OFFER, { instructions: '' }, deps()).catch((e) => e);
    expectClean(err);
    expect((err as LiveSessionError).status).toBe(401);
    expect((err as Error).message).toContain('HTTP 401');
  });

  it('a refusal with a plain-text body', async () => {
    fake.reply = { status: 500, body: `upstream failed for Authorization: Bearer ${KEY} ${OFFER}` };
    expectClean(await createLiveSession(OFFER, { instructions: '' }, deps()).catch((e) => e));
  });

  it('a network failure whose error quotes the request', async () => {
    const failingFetch = (async () => {
      throw new TypeError('fetch failed', { cause: new Error(`connect refused; headers {"Authorization":"Bearer ${KEY}"} body ${OFFER}`) });
    }) as unknown as typeof fetch;
    // The service sees only the outer error; give it the details a real undici error can carry.
    const wrapped = (async (...args: Parameters<typeof fetch>) => {
      try { return await failingFetch(...args); } catch (e) { const err = e as Error; err.message += ` (${(err.cause as Error).message})`; throw err; }
    }) as typeof fetch;
    expectClean(await createLiveSession(OFFER, { instructions: '' }, deps({ fetch: wrapped })).catch((e) => e));
  });

  it('a refusal with no error key whose body echoes the offer as JSON', async () => {
    fake.reply = { status: 400, body: { detail: 'Invalid SDP offer', request: { transport: { type: 'webrtc', sdp: OFFER } } } };
    const err = await createLiveSession(OFFER, { instructions: '' }, deps()).catch((e) => e);
    expectClean(err);
    expect((err as Error).message).toContain('HTTP 400');
  });

  it('a refusal whose error message quotes the request body as JSON', async () => {
    fake.reply = { status: 400, body: { error: { message: `Invalid request body: ${JSON.stringify({ transport: { sdp: OFFER } })}`, type: 'invalid_request_error' } } };
    const err = await createLiveSession(OFFER, { instructions: '' }, deps()).catch((e) => e);
    expectClean(err);
    expect((err as Error).message).toContain('Invalid request body');
  });

  it('an attach socket error that quotes a key of any shape and the offer', async () => {
    const socket = new FakeSocket();
    const session = await sessionOver(socket, { resolveKey: () => new VoiceApiKey(ODD_KEY) });
    const attaching = session.attach();
    socket.emit('error', new Error(`handshake failed: Authorization ${ODD_KEY}; offer ${JSON.stringify(OFFER)}`));
    expectClean(await attaching.catch((e) => e));
  });

  it('a socket error and a failing listener after attach, with a key of any shape', async () => {
    const socket = new FakeSocket();
    const session = await attachedOver(socket, { resolveKey: () => new VoiceApiKey(ODD_KEY) });
    session.onEvent(() => { throw new Error(`listener broke near ${ODD_KEY}`); });
    socket.message({ type: 'session.paused', event_id: 'e1' });
    socket.emit('error', new Error(`socket reset; key ${ODD_KEY} sdp ${OFFER}`));
    const text = JSON.stringify(log.mock.calls);
    for (const leak of LEAKS) expect(text, `leaked ${leak}`).not.toContain(leak);
    expect(log.mock.calls.some((c) => c[2] === 'Live session event listener failed')).toBe(true);
  });

  it('a listener that throws on session.closed, with a key of any shape', async () => {
    const socket = new FakeSocket();
    const session = await attachedOver(socket, { resolveKey: () => new VoiceApiKey(ODD_KEY) });
    session.onEvent((e) => { if (e.type === 'session.closed') throw new Error(`closing broke near ${ODD_KEY}`); });
    socket.message({ type: 'session.closed', event_id: 'end', reason: 'expired' });
    expect(session.status).toBe('closed');
    expect(log.mock.calls.some((c) => c[2] === 'Live session event listener failed')).toBe(true);
    expect(JSON.stringify(log.mock.calls)).not.toContain(MARK);
  });

  it('drops the key when the session ends', async () => {
    const socket = new FakeSocket();
    const session = await attachedOver(socket, { resolveKey: () => new VoiceApiKey(ODD_KEY) });
    socket.message({ type: 'session.closed', event_id: 'end', reason: 'expired' });
    expect(session.status).toBe('closed');
    // The session object, the only holder of the key, lets go of it.
    expect(Reflect.get(session, 'key')).toBeNull();
    // A key of no known shape: only the exact-value pass could catch it, and the key is gone.
    socket.emit('error', new Error(`late error ${ODD_KEY}`));
    expect(JSON.stringify(log.mock.calls)).not.toContain(MARK);
  });

  it('a server that hangs up mid-request', async () => {
    fake.reply = 'hang-up';
    expectClean(await createLiveSession(OFFER, { instructions: '' }, deps()).catch((e) => e));
  });

  it('an attach the server refuses, echoing the key', async () => {
    fake.rejectAttach = 401;
    const session = await createLiveSession(OFFER, { instructions: '' }, deps());
    expectClean(await session.attach().catch((e) => e));
  });

  it('an attach whose socket factory throws with the header in its message', async () => {
    const session = await createLiveSession(OFFER, { instructions: '' }, deps({
      connect: (_url, headers) => { throw new Error(`could not open socket with ${JSON.stringify(headers)}`); },
    }));
    expectClean(await session.attach().catch((e) => e));
  });
});
