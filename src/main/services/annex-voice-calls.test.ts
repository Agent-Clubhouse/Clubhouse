import { EventEmitter } from 'node:events';
import type { WebSocket } from 'ws';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AnnexRouteContext } from './annex-route';
import type { AnnexVoiceHostDeps } from './annex-voice-host';
import { VOICE_BODY_MAX_BYTES, VOICE_ROUTES } from './annex-voice-routes';

const env = vi.hoisted(() => ({
  sockets: {
    wsAuthTypes: new WeakMap(), wsPeerPins: new WeakMap(), wsPeerFingerprints: new WeakMap(),
    wsPeerIncarnations: new WeakMap(), reverseSockets: new WeakSet(), wss: { clients: new Set<WebSocket>() },
    pairingIncarnationNow: vi.fn(), socketStillPaired: vi.fn(), tlsServer: true, serverGeneration: 1,
    authorizerDeps: { findPeer: vi.fn(), isSessionOnly: () => false, networkEnabled: () => true },
  },
  load: vi.fn(), broker: vi.fn(), revoke: vi.fn(), send: vi.fn(), read: vi.fn(), drain: vi.fn(), log: vi.fn(),
}));
vi.mock('./annex-sockets', () => env.sockets);
vi.mock('./annex-peers', () => ({ controlsThisMachine: () => true }));
vi.mock('./annex-live-frames', () => ({ safeSend: env.send }));
vi.mock('./log-service', () => ({ appLog: env.log }));
vi.mock('./voice-loaders', () => ({ loadAnnexVoiceHost: env.load }));
vi.mock('./agent-runtime/chat-attachments', () => ({ STAGED_TTL_MS: 60000 }));
vi.mock('./mobile-control', () => ({}));
vi.mock('./mobile-attachments', async importOriginal => ({
  ...await importOriginal<typeof import('./mobile-attachments')>(), readCappedBody: env.read,
}));
vi.mock('./annex-http', async importOriginal => ({
  ...await importOriginal<typeof import('./annex-http')>(), sendJsonAndDrain: env.drain,
}));

const { sockets } = env;
const sessionId = 'vb_' + 'a'.repeat(32);
const principal = { fingerprint: 'phone', role: 'member', pin: 'cert', via: 'direct' } as const;
const caller = { deviceId: 'phone', pairingIncarnation: 'pair:direct:cert' };
const event = { type: 'voice.summary_ready', sessionId } as const;
const beat = { type: 'voice.heartbeat', sessionId, seq: 1 };
const broker = { start: vi.fn(), hangUp: vi.fn(), heartbeat: vi.fn(), summary: vi.fn() };
const host = { annexVoiceBroker: env.broker, existingAnnexVoiceBroker: () => broker, voiceDeviceRevoked: env.revoke };
let calls: typeof import('./annex-voice-calls');
let callbacks: AnnexVoiceHostDeps;

beforeEach(async () => {
  // The lazy host and its admissions live for one server module's lifetime.
  vi.resetModules();
  calls = await import('./annex-voice-calls');
  sockets.tlsServer = true;
  sockets.serverGeneration = 1;
  sockets.pairingIncarnationNow.mockReturnValue('pair');
  sockets.socketStillPaired.mockReturnValue(true);
  sockets.authorizerDeps.findPeer.mockImplementation(fingerprint => ({
    fingerprint, role: 'member', kind: 'desktop', tlsCertificateFingerprint: 'cert',
  }));
  env.load.mockResolvedValue(host);
  env.broker.mockImplementation((deps: AnnexVoiceHostDeps) => { callbacks = deps; return broker; });
  env.read.mockResolvedValue(Buffer.from('{"offerSdp":"private"}'));
  broker.start.mockResolvedValue({ status: 200, body: { sessionId } });
  broker.hangUp.mockResolvedValue({ status: 200, body: {} });
  broker.summary.mockResolvedValue({ status: 200, body: { text: 'private' } });
});
afterEach(() => {
  calls.setVoiceDeviceEndedProbe();
  calls.endAllVoiceCalls();
  sockets.wss.clients.clear();
});

function request(kind: 'start' | 'summary' = 'start', fingerprint = 'phone') {
  const req = Object.assign(new EventEmitter(), { resume: vi.fn() });
  const res = Object.assign(new EventEmitter(), {
    statusCode: 0, destroyed: false, headersSent: false, writableEnded: false, writableFinished: false,
    setHeader: vi.fn(), end: vi.fn(), writeHead(status: number) { this.statusCode = status; },
  });
  const abort = new AbortController();
  const reauthorize = vi.fn().mockReturnValue({ ok: true });
  const recovery = vi.fn();
  const url = '/api/v1/mobile/voice/session' + (kind === 'summary' ? '/' + sessionId + '/summary' : '');
  const ctx = {
    principal: { ...principal, fingerprint }, req, res, reauthorize, url, signal: abort.signal, assertRecoveryCurrent: recovery,
  } as unknown as AnnexRouteContext;
  const handler = calls.voiceRouteHandler(kind);
  const run = () => handler(ctx, url.match(VOICE_ROUTES[kind].pattern)!);
  const body = () => JSON.parse(res.end.mock.calls[0][0]);
  return { run, ctx, handler, req, res, abort, reauthorize, recovery, body };
}

function socket(name: string) {
  const ws = { name } as unknown as WebSocket;
  sockets.wss.clients.add(ws);
  sockets.wsAuthTypes.set(ws, 'mtls');
  sockets.wsPeerFingerprints.set(ws, 'phone');
  sockets.wsPeerPins.set(ws, 'cert');
  sockets.wsPeerIncarnations.set(ws, 'pair');
  return ws;
}

describe('voice request admission', () => {
  it.each(['unpaired', 'server off'])('refuses a start before reading or loading voice when %s', async reason => {
    if (reason === 'unpaired') sockets.pairingIncarnationNow.mockReturnValue('');
    else sockets.tlsServer = false;
    const r = request();
    await r.run();
    expect(r.req.resume).toHaveBeenCalledOnce();
    expect(r.res.statusCode).toBe(401);
    expect(r.body().code).toBe('not_paired');
    expect(env.read).not.toHaveBeenCalled();
    expect(env.load).not.toHaveBeenCalled();
  });

  it('caps the body and drains an oversized start without loading voice', async () => {
    const { MobileUploadError } = await import('./mobile-attachments');
    env.read.mockRejectedValue(new MobileUploadError('too_large', 413));
    const r = request();
    await r.run();
    expect(env.read).toHaveBeenCalledWith(r.req, VOICE_BODY_MAX_BYTES);
    expect(env.drain).toHaveBeenCalledWith(r.req, r.res, 413, { error: 'too_large', maxBytes: VOICE_BODY_MAX_BYTES });
    const sent = request();
    sent.res.headersSent = true;
    await sent.run();
    expect(env.drain).toHaveBeenCalledOnce();
    expect(env.load).not.toHaveBeenCalled();
  });

  it.each(['read failure', 'bad JSON'])('gives a fixed refusal for %s and never rewrites a closed response', async reason => {
    if (reason === 'read failure') env.read.mockRejectedValue(new Error('private'));
    else env.read.mockResolvedValue(Buffer.from('private'));
    const r = request();
    await r.run();
    expect(r.res.statusCode).toBe(400);
    expect(r.body().code).toBe('bad_request');
    expect(JSON.stringify([r.body(), env.log.mock.calls])).not.toContain('private');
    const closed = request();
    closed.res.destroyed = true;
    await closed.run();
    expect(closed.res.end).not.toHaveBeenCalled();
    expect(env.load).not.toHaveBeenCalled();
  });

  it('rechecks authorization before parsing a malformed body', async () => {
    env.read.mockResolvedValue(Buffer.from('private'));
    const r = request();
    r.reauthorize.mockReturnValue({ ok: false, status: 403, error: 'peer_role_not_allowed', message: 'denied' });
    await r.run();
    expect(r.res.statusCode).toBe(403);
    expect(r.body()).toEqual({ error: 'peer_role_not_allowed', message: 'denied' });
    expect(env.load).not.toHaveBeenCalled();
  });

  it('rejects an admission from a prior server generation after lazy load', async () => {
    env.load.mockImplementation(async () => { sockets.serverGeneration++; return host; });
    const r = request();
    await r.run();
    expect(broker.start).not.toHaveBeenCalled();
    expect(r.body().code).toBe('not_paired');
    expect(r.req.listenerCount('aborted')).toBe(0);
  });

  it('ends a new session when request authorization expires while the broker is starting it', async () => {
    const r = request();
    broker.start.mockImplementation(async () => {
      r.reauthorize.mockReturnValue({ ok: false, status: 401, error: 'peer_not_paired' });
      return { status: 200, body: { sessionId } };
    });
    await r.run();
    expect(r.body().code).toBe('not_paired');
    expect(broker.hangUp).toHaveBeenCalledExactlyOnceWith(caller, { sessionId });
    expect(callbacks.authorize(caller)).toBe('ok');
  });

  it('propagates broker errors to the route boundary and disconnects cancellation listeners', async () => {
    const r = request();
    broker.start.mockRejectedValue(new Error('broker failed'));
    await expect(r.run()).rejects.toThrow('broker failed');
    expect(r.req.listenerCount('aborted')).toBe(0);
    expect(r.res.listenerCount('close')).toBe(0);
    expect(r.res.end).not.toHaveBeenCalled();
    r.abort.abort();
    expect(broker.start.mock.calls[0][2].signal.aborted).toBe(false);
  });

  it('binds the start to the authenticated caller and propagates reverse cancellation', async () => {
    const r = request();
    broker.start.mockImplementationOnce(async (_caller, _body, { signal }) => {
      expect(signal.aborted).toBe(false);
      r.abort.abort();
      expect(signal.aborted).toBe(true);
      return { status: 429, body: { code: 'busy', retryAfter: 4, detail: 'private' } };
    });
    await r.run();
    expect(broker.start).toHaveBeenCalledWith(caller, { offerSdp: 'private' }, {
      signal: expect.any(AbortSignal), assertCurrent: r.ctx.assertRecoveryCurrent,
    });
    expect(r.res.setHeader).toHaveBeenCalledWith('Retry-After', '4');
    expect(env.log.mock.calls).toEqual([['core:annex', 'info', expect.any(String), { meta: { status: 429, code: 'busy' } }]]);
  });

  it('keeps a successfully delivered call alive when the response closes after finish', async () => {
    const r = request();
    await r.run();
    expect(r.res.statusCode).toBe(200);
    expect(r.body()).toEqual({ sessionId });
    r.res.emit('finish');
    r.res.emit('close');
    expect(broker.hangUp).not.toHaveBeenCalled();
    expect(r.res.listenerCount('close')).toBe(0);
    expect(env.log).not.toHaveBeenCalled();
  });

  it('withholds a start if the publication witness expires at write and releases the call slot', async () => {
    const r = request();
    r.res.setHeader.mockImplementation(() => {
      r.recovery.mockImplementation(() => { throw new Error('retired'); });
    });
    await r.run();
    expect(r.res.statusCode).toBe(403);
    expect(r.body()).toEqual({ error: 'authorization_revoked' });
    expect(broker.hangUp).toHaveBeenCalledExactlyOnceWith(caller, { sessionId });
    expect(env.log.mock.calls).toEqual([
      ['core:annex', 'info', expect.any(String), { meta: { status: 403, code: 'authorization_revoked' } }],
      ['core:annex', 'info', expect.any(String), { meta: { kind: 'start' } }],
    ]);
  });

  it('retires an in-flight private summary without exposing its words', async () => {
    const r = request('summary');
    broker.summary.mockImplementation(async () => {
      calls.voiceDeviceEnded('phone');
      return { status: 200, body: { text: 'private' } };
    });
    expect(r.handler.privateRead).toBe(true);
    await r.run();
    expect(r.req.resume).toHaveBeenCalledOnce();
    expect(env.read).not.toHaveBeenCalled();
    expect(broker.summary).toHaveBeenCalledWith(caller, { sessionId });
    expect(r.body().code).toBe('not_paired');
    expect(r.ctx.assertRecoveryCurrent).toThrow('pairing_request_retired');
    expect(env.log).not.toHaveBeenCalled();
  });
});

describe('event sockets and pairing lifetime', () => {
  it('delivers only to current sockets matching all five binding fields, then suppresses late events', async () => {
    await request('summary').run();
    const good = socket('good');
    sockets.wsAuthTypes.set(socket('legacy'), 'token');
    sockets.wsPeerFingerprints.set(socket('other'), 'other');
    sockets.wsPeerIncarnations.set(socket('stale'), 'old');
    sockets.wsPeerPins.set(socket('pin'), 'other');
    sockets.reverseSockets.add(socket('reverse'));
    const unpaired = socket('unpaired');
    sockets.socketStillPaired.mockImplementation(ws => ws !== unpaired);
    callbacks.emit(caller, event);
    expect(env.send).toHaveBeenCalledExactlyOnceWith(good, JSON.stringify({ type: event.type, payload: event }));
    sockets.authorizerDeps.findPeer.mockReturnValue(undefined);
    callbacks.emit(caller, event);
    expect(env.send).toHaveBeenCalledOnce();
  });

  it('forwards only valid mTLS heartbeats for the admitted pairing and direction to an existing broker', async () => {
    const ws = socket('reverse');
    sockets.reverseSockets.add(ws);
    calls.voiceHeartbeat(ws, beat);
    expect(env.load).not.toHaveBeenCalled();
    await request('summary').run();
    calls.voiceHeartbeat(ws, { ...beat, seq: 0 });
    sockets.wsAuthTypes.set(ws, 'token');
    calls.voiceHeartbeat(ws, beat);
    sockets.wsAuthTypes.set(ws, 'mtls');
    sockets.wsPeerIncarnations.set(ws, 'old');
    calls.voiceHeartbeat(ws, beat);
    sockets.wsPeerIncarnations.set(ws, 'pair');
    sockets.wsPeerPins.set(ws, 'wrong');
    calls.voiceHeartbeat(ws, beat);
    sockets.wsPeerPins.set(ws, 'cert');
    calls.voiceHeartbeat(ws, beat);
    expect(broker.heartbeat).toHaveBeenCalledExactlyOnceWith({ ...caller, pairingIncarnation: 'pair:reverse:cert' }, beat);
  });

  it('invalidates one device without disturbing others and revokes the rest on shutdown', async () => {
    const probe = vi.fn();
    calls.setVoiceDeviceEndedProbe(probe);
    await request('summary').run();
    await request('summary', 'tablet').run();
    const tablet = { ...caller, deviceId: 'tablet' };
    calls.voiceDeviceEnded('phone');
    expect(probe).toHaveBeenCalledWith('phone');
    expect(callbacks.authorize(caller)).toBe('not_paired');
    expect(callbacks.authorize(tablet)).toBe('ok');
    calls.endAllVoiceCalls();
    expect(callbacks.authorize(tablet)).toBe('not_paired');
    expect(env.revoke.mock.calls).toEqual([['phone'], ['tablet']]);
    expect(env.load).toHaveBeenCalledOnce();
  });
});
