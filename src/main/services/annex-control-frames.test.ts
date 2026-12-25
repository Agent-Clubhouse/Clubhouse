import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';
import {
  ANNEX_CONTRACT_RANGE, CONTROL_CLOSE_PROTOCOL, CONTROL_CLOSE_REVOKED, CONTROL_CLOSE_VERSION, CONTROL_FRAME_MAX_BYTES,
} from '../../shared/annex-control-protocol';
import { CLIPBOARD_IMAGE_MAX_BASE64 } from '../../shared/annex-binary-limits';
import { BULK_CHUNK_BYTES } from './annex-control-bulk';
import { attach, resetFramesForTests, sendOffer, _setAcceptedFeaturesForTesting, _setContractRangeForTesting } from './annex-control-frames';
import { CANCELLED_REQUEST_TTL_MS, HEARTBEAT_MS, HELLO_TIMEOUT_MS, requestBodyLimit, responseBodyLimit } from './annex-control-limits';
import { closeLink, links, useInboundAuthority, useTarget, type Link } from './annex-control-link';

const handlers = vi.hoisted(() => ({
  onRequest: vi.fn(), onClientFrame: vi.fn(), onSubscribe: vi.fn(), onAnswer: vi.fn(), onSubscriptionFrame: vi.fn(),
}));
const health = vi.hoisted(() => ({ accepted: vi.fn(), record: vi.fn() }));
const devices = vi.hoisted(() => vi.fn());
vi.mock('./annex-control-serve', () => handlers);
vi.mock('./annex-control-request', () => handlers);
vi.mock('./annex-link-status', () => ({ annexLinkHealth: health }));
vi.mock('./annex-status-signal', () => ({ annexStatusChanged: vi.fn() }));
vi.mock('./annex-device-signal', () => ({ devicesChanged: devices }));
vi.mock('./log-service', () => ({ appLog: vi.fn() }));

class Socket extends EventEmitter {
  readyState: number = WebSocket.OPEN;
  bufferedAmount = 0;
  send = vi.fn((_data: string | Buffer, written?: () => void) => { written?.(); });
  ping = vi.fn();
  close = vi.fn();
  terminate = vi.fn();
  messages() { return this.send.mock.calls.map(([frame]) => JSON.parse(String(frame))); }
  receive(frame: object) { this.emit('message', Buffer.from(JSON.stringify({ v: 1, ...frame })), false); }
}

const client = { app: 'Desktop', protocol: 1 };
const principal = { fingerprint: 'peer', pin: 'cert', via: 'reverse', role: 'member' } as const;
const authorize = vi.fn();
const allowed = vi.fn();
const observe = vi.fn();
const clientInfo = vi.fn();
beforeEach(() => {
  vi.useFakeTimers();
  allowed.mockReturnValue(true);
  authorize.mockReturnValue({ ok: true, principal });
  clientInfo.mockReturnValue(client);
  useInboundAuthority({ accept: vi.fn(), stillAllowed: allowed });
  useTarget({ authorize, clientInfo, observeClientInfo: observe, dispatch: vi.fn(), stillAuthorized: vi.fn() });
});
afterEach(() => {
  for (const link of links) closeLink(link, 1000, 'test');
  useInboundAuthority(null);
  useTarget(null);
  resetFramesForTests();
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function open(direction: Link['direction']) {
  const socket = new Socket();
  const link = attach(socket as unknown as WebSocket, 'peer', 'cert', direction, '192.0.2.1', 7443);
  const ready = vi.fn();
  link.onReady = ready;
  return { socket, link, ready };
}
function connected(direction: Link['direction'], features = ['request', 'bulk', 'ws-control', 'subscribe']) {
  const connection = open(direction);
  if (direction === 'out') sendOffer(connection.link, features);
  connection.socket.receive({ type: 'hello', features });
  connection.socket.send.mockClear();
  return connection;
}
function pending(link: Link, method: 'GET' | 'POST' = 'GET', maxResponseBytes?: number) {
  const request = { id: 'r', method, path: '/data', maxResponseBytes, cleanup: vi.fn(), progress: vi.fn(), resolve: vi.fn(), reject: vi.fn() };
  link.pending.set(request.id, request);
  return request;
}
const request = { type: 'request', id: 'r', method: 'GET', path: '/data' };
const response = { type: 'response', id: 'r', status: 200, headers: {}, body: 'ok', encoding: 'utf8' };

describe('control connection', () => {
  it('negotiates the highest common contract and only known, locally supported features', () => {
    _setContractRangeForTesting({ min: 2, max: 4 });
    _setAcceptedFeaturesForTesting(['request', 'future']);
    const { socket, link, ready } = open('in');
    _setContractRangeForTesting(undefined);
    expect(health.accepted).toHaveBeenCalledWith('peer', 'control');
    socket.receive({ type: 'hello', features: ['bulk', 'request', 'future', 'request'], contractRange: { min: 1, max: 3 }, client });
    expect(socket.messages()).toEqual([{ v: 1, type: 'hello', features: ['request'], contractRange: { min: 2, max: 4 }, client }]);
    expect(link.negotiatedContractVersion).toBe(3);
    expect(link.features).toEqual(new Set(['request']));
    expect(observe).toHaveBeenCalledWith('peer', 'cert', client);
    expect(devices).toHaveBeenCalledOnce();
    expect(ready).toHaveBeenCalledOnce();
    vi.advanceTimersByTime(HELLO_TIMEOUT_MS);
    expect(socket.close).not.toHaveBeenCalled();
    expect(link.helloTimer).toBeNull();
  });

  it('offers local metadata, permits a legacy answer to narrow features and withholds unauthorized observations', () => {
    const { socket, link, ready } = open('out');
    authorize.mockReturnValue({ ok: false });
    sendOffer(link, ['request', 'bulk']);
    expect(socket.messages()).toEqual([{ v: 1, type: 'hello', features: ['request', 'bulk'], contractRange: ANNEX_CONTRACT_RANGE, client }]);
    socket.receive({ type: 'hello', features: ['request'], client });
    expect(link.negotiatedContractVersion).toBeNull();
    expect(link.features).toEqual(new Set(['request']));
    expect(authorize).toHaveBeenCalledWith({ fingerprint: 'peer', pin: 'cert', via: 'reverse' });
    expect(observe).not.toHaveBeenCalled();
    expect(devices).not.toHaveBeenCalled();
    expect(ready).toHaveBeenCalledOnce();
  });

  it.each([
    [[], { type: 'hello', features: ['bulk'] }, CONTROL_CLOSE_PROTOCOL],
    [['future'], { type: 'hello', features: ['future'] }, CONTROL_CLOSE_PROTOCOL],
    [['request'], { type: 'hello', features: [], contractRange: { min: 99, max: 100 } }, CONTROL_CLOSE_VERSION],
    [['request'], { type: 'hello', features: [], v: 2 }, CONTROL_CLOSE_VERSION],
    [['request'], request, CONTROL_CLOSE_PROTOCOL],
  ] as const)('refuses an invalid handshake (case %#)', (offer, frame, code) => {
    const { socket, link, ready } = open('out');
    sendOffer(link, [...offer]);
    socket.receive(frame);
    expect(socket.close).toHaveBeenCalledWith(code, expect.any(String));
    expect(links.has(link)).toBe(false);
    expect(ready).not.toHaveBeenCalled();
    expect(handlers.onRequest).not.toHaveBeenCalled();
  });

  it('treats metadata provider and observer errors as nonfatal', () => {
    clientInfo.mockImplementation(() => { throw new Error('unavailable'); });
    observe.mockImplementation(() => { throw new Error('write failed'); });
    const { socket, ready } = open('in');
    socket.receive({ type: 'hello', features: [], client });
    expect(socket.messages()[0]).not.toHaveProperty('client');
    expect(observe).toHaveBeenCalledWith('peer', 'cert', client);
    expect(ready).toHaveBeenCalledOnce();
    expect(devices).not.toHaveBeenCalled();
  });

  it.each([1000, 1001, 1006, CONTROL_CLOSE_VERSION])('records a socket error once but always reports incompatibility (%i)', (code) => {
    const { socket } = connected('out');
    const error = new Error('lost');
    socket.emit('error', error);
    socket.emit('close', code);
    expect(health.record.mock.calls.map(call => call[4])).toEqual(code === CONTROL_CLOSE_VERSION ? [error, 'incompatible'] : [error]);
    socket.receive(request);
    expect(handlers.onRequest).not.toHaveBeenCalled();
  });

  it('fails pending work as revoked on a peer revocation close', () => {
    const { socket, link } = connected('in');
    const active = pending(link);
    socket.emit('close', CONTROL_CLOSE_REVOKED);
    expect(active.reject).toHaveBeenCalledWith(expect.objectContaining({ code: 'authorization_revoked' }));
  });

  it('times out a missing hello once', () => {
    const { socket } = open('in');
    vi.advanceTimersByTime(HELLO_TIMEOUT_MS - 1);
    expect(socket.close).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(health.record).toHaveBeenCalledExactlyOnceWith('peer', 'control', 'in', 'handshake-timeout');
    expect(socket.close).toHaveBeenCalledWith(CONTROL_CLOSE_PROTOCOL, 'no_hello');
  });

  it('counts both pongs and data as liveness and disconnects a silent peer', () => {
    const { socket } = connected('in');
    vi.advanceTimersByTime(HEARTBEAT_MS);
    expect(socket.ping).toHaveBeenCalledOnce();
    socket.emit('pong');
    vi.advanceTimersByTime(HEARTBEAT_MS);
    socket.receive(response);
    vi.advanceTimersByTime(HEARTBEAT_MS);
    expect(socket.close).not.toHaveBeenCalled();
    vi.advanceTimersByTime(HEARTBEAT_MS);
    expect(socket.close).toHaveBeenCalledWith(1001, 'heartbeat');
  });

  it('revokes outstanding requests before dispatching the next frame', () => {
    const { socket, link } = connected('in');
    const active = pending(link, 'POST');
    allowed.mockReturnValue(false);
    socket.receive(response);
    expect(socket.close).toHaveBeenCalledWith(CONTROL_CLOSE_REVOKED, 'authorization_revoked');
    expect(active.reject).toHaveBeenCalledWith(expect.objectContaining({ code: 'authorization_revoked', indeterminate: true }));
    expect(handlers.onAnswer).not.toHaveBeenCalled();
  });
});

describe('frame routing', () => {
  it('answers malformed requests locally and routes a valid request, subscription and cancellation', () => {
    const { socket, link } = connected('out');
    socket.receive({ ...request, path: '//invalid' });
    expect(socket.messages()).toEqual([{ v: 1, type: 'error', id: 'r', code: 'invalid_request' }]);
    socket.receive(request);
    expect(handlers.onRequest).toHaveBeenCalledExactlyOnceWith(link, { v: 1, ...request });
    socket.receive({ type: 'subscribe', id: 's' });
    expect(handlers.onSubscribe).toHaveBeenCalledWith(link, 's', undefined);
    const active = new AbortController();
    link.replying.set('r', active);
    socket.receive({ type: 'cancel', id: 'r' });
    expect(active.signal.reason).toBe('cancelled');
    expect(socket.close).not.toHaveBeenCalled();
    socket.receive(response);
    expect(socket.close).toHaveBeenCalledWith(CONTROL_CLOSE_PROTOCOL, 'protocol');
  });

  it('distinguishes subscription errors from request errors and refuses incoming requests', () => {
    const { socket, link } = connected('in');
    link.subscriptions.set('s', { onFrame: vi.fn(), onEnd: vi.fn() });
    const error = { type: 'error', code: 'busy' };
    socket.receive({ ...error, id: 's' });
    socket.receive({ ...error, id: 'r' });
    socket.receive(response);
    socket.receive({ type: 'ended', id: 's', code: 'closed' });
    expect(handlers.onSubscriptionFrame.mock.calls.map(([, frame]) => frame.type)).toEqual(['error', 'ended']);
    expect(handlers.onAnswer.mock.calls.map(([, frame]) => frame.type)).toEqual(['error', 'response']);
    socket.receive(request);
    expect(socket.close).toHaveBeenCalledWith(CONTROL_CLOSE_PROTOCOL, 'protocol');
  });

  it('refuses malformed requests on a connection without the request capability', () => {
    const { socket } = connected('out', ['subscribe']);
    socket.receive({ ...request, method: 'INVALID' });
    expect(socket.send).not.toHaveBeenCalled();
    expect(socket.close).toHaveBeenCalledWith(CONTROL_CLOSE_PROTOCOL, 'protocol');
  });

  it('dispatches text frames exactly at the byte cap on either side', () => {
    for (const direction of ['in', 'out'] as const) {
      const { socket } = connected(direction);
      const message = direction === 'in' ? response : request;
      socket.emit('message', Buffer.from(JSON.stringify({ v: 1, ...message }).padEnd(CONTROL_FRAME_MAX_BYTES)), false);
      expect(socket.close).not.toHaveBeenCalled();
    }
    expect(handlers.onAnswer).toHaveBeenCalledOnce();
    expect(handlers.onRequest).toHaveBeenCalledOnce();
  });

  it('allows only incoming events beyond the text frame cap', () => {
    const { socket } = connected('in');
    const frame = JSON.stringify({ v: 1, type: 'event', id: 's', frame: { type: 'update' } }).padEnd(CONTROL_FRAME_MAX_BYTES + 1);
    socket.emit('message', Buffer.from(frame), false);
    expect(handlers.onSubscriptionFrame).toHaveBeenCalledOnce();
    socket.emit('message', Buffer.from(JSON.stringify({ v: 1, ...response }).padEnd(CONTROL_FRAME_MAX_BYTES + 1)), false);
    expect(socket.close).toHaveBeenCalledWith(1009, 'too_large');
    const outgoing = connected('out');
    outgoing.socket.emit('message', Buffer.from(frame), false);
    expect(outgoing.socket.close).toHaveBeenCalledWith(1009, 'too_large');
  });
});

const transfer = '12345678-1234-4000-8000-123456789abc';
const bulk = { type: 'bulk', id: 'r', transfer };
const meta = { status: 201, headers: { etag: 'tag' } };
const start = { ...bulk, op: 'start', kind: 'response', meta };
function finish(socket: Socket, bytes: Buffer) {
  socket.emit('message', [Buffer.from(transfer), Buffer.alloc(4), bytes], true);
  socket.receive({ ...bulk, op: 'finish', digest: createHash('sha256').update(bytes).digest('hex') });
}

describe('bulk transfers', () => {
  it('reassembles a fragmented binary response at the caller limit and settles it once', () => {
    const { socket, link } = connected('in');
    const bytes = Buffer.from([0, 255, 128]);
    const active = pending(link, 'GET', bytes.length);
    socket.receive({ ...start, size: bytes.length });
    expect(socket.messages()).toEqual([{ v: 1, ...bulk, op: 'credit' }]);
    finish(socket, bytes);
    expect(active.progress).toHaveBeenCalledTimes(3);
    expect(active.cleanup).toHaveBeenCalledOnce();
    expect(active.resolve).toHaveBeenCalledExactlyOnceWith({ ...meta, body: bytes });
    expect(link.pending.size).toBe(0);
  });

  it.each(['GET', 'POST'] as const)('cancels an oversized %s response without losing the link', (method) => {
    const { socket, link } = connected('in');
    const active = pending(link, method, 10);
    socket.receive({ ...start, size: 11 });
    expect(active.reject).toHaveBeenCalledWith(expect.objectContaining({
      code: 'response_too_large', indeterminate: method === 'POST', requestId: 'r',
    }));
    expect(active.cleanup).toHaveBeenCalledOnce();
    expect(link.pending.size).toBe(0);
    expect(socket.messages()[0].op).toBe('cancel');
    expect(link.closed).toBe(false);
  });

  it('refuses a late response once within its route budget', () => {
    const { socket, link } = connected('in');
    link.cancelled.set('r', { path: '/data', method: 'GET', at: Date.now() });
    socket.receive({ ...start, size: responseBodyLimit('/data', 'GET') });
    expect(socket.messages()[0].op).toBe('cancel');
    expect(link.closed).toBe(false);
    socket.receive({ ...start, transfer: 'a'.repeat(36), size: 1 });
    expect(socket.close).toHaveBeenCalledWith(CONTROL_CLOSE_PROTOCOL, 'protocol');
  });

  it('answers oversized attachment uploads with 413, then cancels the transfer', () => {
    const { socket, link } = connected('out');
    const path = '/api/v1/mobile/agents/a/attachments';
    socket.receive({ ...start, kind: 'request', meta: { path, method: 'POST' }, size: requestBodyLimit(path) + 1 });
    const [answer, cancel] = socket.messages();
    expect(answer).toMatchObject({ id: 'r', type: 'response', status: 413 });
    expect(JSON.parse(answer.body)).toEqual({ version: 1, error: 'too_large' });
    expect(cancel.op).toBe('cancel');
    expect(link.closed).toBe(false);
  });

  it('delivers non-UTF8 requests as bulk base64 without trusting metadata body or ID', () => {
    const { socket, link } = connected('out');
    const bytes = Buffer.from([255]);
    socket.receive({ ...start, kind: 'request', size: 1, meta: { ...request, id: 'wrong', body: 'wrong' } });
    finish(socket, bytes);
    expect(handlers.onRequest).toHaveBeenCalledExactlyOnceWith(link, { v: 1, ...request, body: '/w==', encoding: 'base64' }, true);
  });

  it('requires negotiated bulk for control and binary frames', () => {
    for (const binary of [true, false]) {
      const { socket } = connected('in', ['request']);
      if (binary) socket.emit('message', Buffer.alloc(BULK_CHUNK_BYTES), true);
      else socket.receive({ ...start, size: 1 });
      expect(socket.close).toHaveBeenCalledWith(CONTROL_CLOSE_PROTOCOL, 'protocol');
    }
  });
});

function subscribed() {
  const { socket, link } = connected('out');
  const close = vi.fn();
  link.subscription = {
    id: 'r', principal, ended: false, handle: { close },
    sink: { send: vi.fn(), end: vi.fn(), pauseReading: vi.fn(), resumeReading: vi.fn() },
  };
  return { socket, link, close };
}

describe('subscription ownership', () => {
  const frame = { type: 'clipboard:image', payload: { mime: 'image/png' } };
  const clipboard = { ...start, kind: 'client', meta: { frame }, size: 4 };
  it('delivers ordinary and bulk clipboard frames and stops only the named subscription', () => {
    const { socket, link, close } = subscribed();
    const message = { v: 1, type: 'client', id: 'r', frame };
    socket.receive(message);
    expect(handlers.onClientFrame).toHaveBeenCalledWith(link, message);
    socket.receive({ type: 'unsubscribe', id: 'different' });
    expect(close).not.toHaveBeenCalled();
    socket.receive(clipboard);
    finish(socket, Buffer.from('/w=='));
    expect(handlers.onClientFrame).toHaveBeenLastCalledWith(link, {
      ...message, frame: { ...frame, payload: { ...frame.payload, base64: '/w==' } },
    }, true);
    socket.receive({ type: 'unsubscribe', id: 'r' });
    expect(close).toHaveBeenCalledOnce();
  });

  it.each([
    { size: CLIPBOARD_IMAGE_MAX_BASE64 + 1 }, { id: 'other' },
    { meta: { frame: { ...frame, type: 'pty:input' } } }, { meta: { frame: { ...frame, payload: null } } },
  ])('denies credit for invalid clipboard metadata %j', (patch) => {
    const { socket } = subscribed();
    socket.receive({ ...clipboard, ...patch });
    expect(socket.send).not.toHaveBeenCalled();
    expect(socket.close).toHaveBeenCalledWith(CONTROL_CLOSE_PROTOCOL, 'protocol');
  });

  it('rechecks the subscription after granting credit', () => {
    const { socket, link } = subscribed();
    socket.receive(clipboard);
    expect(socket.messages()[0].op).toBe('credit');
    link.subscription!.ended = true;
    finish(socket, Buffer.from('AAAA'));
    expect(handlers.onClientFrame).not.toHaveBeenCalled();
    expect(socket.close).toHaveBeenCalledWith(CONTROL_CLOSE_PROTOCOL, 'protocol');
  });
});

describe('bulk boundaries and cancellation', () => {
  it('accepts a full chunk plus its header as a single ArrayBuffer', () => {
    const { link, socket } = connected('in');
    const active = pending(link);
    socket.receive({ ...start, size: BULK_CHUNK_BYTES });
    const bytes = new ArrayBuffer(BULK_CHUNK_BYTES + 40);
    Buffer.from(bytes).write(transfer);
    socket.emit('message', bytes, true);
    expect(active.progress).toHaveBeenCalledTimes(2);
    expect(link.closed).toBe(false);
  });

  it('enforces the route cap without a caller cap', () => {
    const { socket, link } = connected('in');
    const active = pending(link);
    socket.receive({ ...start, size: responseBodyLimit(active.path, active.method) + 1 });
    expect(active.reject).toHaveBeenCalledWith(expect.objectContaining({ code: 'response_too_large' }));
    expect(socket.messages()[0].op).toBe('cancel');
  });

  it('does not excuse a response at the cancelled-request expiry boundary', () => {
    const { socket, link } = connected('in');
    link.cancelled.set('r', { path: '/data', method: 'GET', at: Date.now() - CANCELLED_REQUEST_TTL_MS });
    socket.receive({ ...start, size: 1 });
    expect(socket.close).toHaveBeenCalledWith(CONTROL_CLOSE_PROTOCOL, 'protocol');
  });

  it('grants credit at the request cap and cancels the same transfer when the requester gives up', () => {
    const { socket } = connected('out');
    socket.receive({ ...start, kind: 'request', meta: request, size: requestBodyLimit(request.path) });
    socket.receive({ type: 'cancel', id: 'r' });
    expect(socket.messages().map(m => m.op)).toEqual(['credit', 'cancel']);
  });

  it.each(['duplicate', 'oversized'])('refuses a %s non-upload request without allocating a transfer', (kind) => {
    const { socket, link } = connected('out');
    if (kind === 'duplicate') link.replying.set('r', new AbortController());
    const size = kind === 'duplicate' ? 1 : requestBodyLimit(request.path) + 1;
    socket.receive({ ...start, kind: 'request', meta: request, size });
    expect(socket.send).not.toHaveBeenCalled();
    expect(socket.close).toHaveBeenCalledWith(CONTROL_CLOSE_PROTOCOL, 'protocol');
  });

  it('retires an unavailable socket before starting a transfer', () => {
    const { socket, link } = connected('out');
    socket.readyState = WebSocket.CLOSED;
    expect(link.bulk.send('response', 'r', meta, Buffer.of(1))).toBe(false);
    expect(link.closed).toBe(true);
  });

  it.each(['drain', 'revoked', 'cancelled'] as const)('rechecks ownership and authority at the buffered write (%s)', (outcome) => {
    const { socket, link } = connected('out');
    const done = vi.fn();
    expect(link.bulk.send('response', 'r', meta, Buffer.of(255), done)).toBe(true);
    const token = socket.messages()[0].transfer;
    socket.send.mockClear();
    // One byte over the two-chunk budget with a 40-byte header and a one-byte body.
    socket.bufferedAmount = 2 * BULK_CHUNK_BYTES - 40;
    socket.receive({ ...bulk, transfer: token, op: 'credit' });
    vi.advanceTimersByTime(1);
    expect(socket.send).not.toHaveBeenCalled();
    socket.bufferedAmount--;
    if (outcome === 'revoked') authorize.mockReturnValue({ ok: false });
    if (outcome === 'cancelled') {
      // Authorization can synchronously retire the operation before the write.
      authorize.mockImplementationOnce(() => { link.bulk.cancel('r'); return { ok: true, principal }; });
    }
    vi.advanceTimersByTime(10);
    const binary = socket.send.mock.calls.filter(([data]) => Buffer.isBuffer(data));
    if (outcome === 'drain') {
      expect(binary).toHaveLength(1);
      expect(binary[0][0]).toEqual(Buffer.concat([Buffer.from(token), Buffer.alloc(4), Buffer.of(255)]));
    } else {
      expect(binary).toHaveLength(0);
      expect(done).toHaveBeenCalledOnce();
      if (outcome === 'revoked') expect(socket.close).toHaveBeenCalledWith(CONTROL_CLOSE_REVOKED, 'authorization_revoked');
    }
  });
});
