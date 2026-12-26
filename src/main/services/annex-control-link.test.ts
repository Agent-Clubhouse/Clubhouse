import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';
import { CONTROL_CLOSE_BACKLOG, CONTROL_CLOSE_PROTOCOL, CONTROL_CLOSE_REVOKED, CONTROL_FRAME_MAX_BYTES } from '../../shared/annex-control-protocol';
import { attach } from './annex-control-frames';
import { CANCELLED_REQUEST_MAX_PER_LINK, CANCELLED_REQUEST_TTL_MS, CONTROL_SEND_BUFFER_MAX_BYTES, HEARTBEAT_MS, HELLO_TIMEOUT_MS } from './annex-control-limits';
import {
  closeLink, inboundStillAllowed, jsonResponse, linkFor, links, pruneCancelledRequests, rawSend, rawSendText,
  rememberCancelledRequest, requestReady, stopServing, toWire, useInboundAuthority, useTarget, type Link,
} from './annex-control-link';
import type { ControlTarget } from './annex-control-types';
import { devicesChanged } from './annex-device-signal';
import { annexLinkHealth } from './annex-link-status';

vi.mock('./annex-control-request', () => ({}));
vi.mock('./annex-control-serve', () => ({}));
vi.mock('./annex-link-status', () => ({ annexLinkHealth: { accepted: vi.fn(), record: vi.fn() } }));
vi.mock('./annex-device-signal', () => ({ devicesChanged: vi.fn() }));
vi.mock('./annex-status-signal', () => ({ annexStatusChanged: vi.fn() }));
vi.mock('./log-service', () => ({ appLog: vi.fn() }));

const stillAllowed = vi.fn();
function open(direction: Link['direction'] = 'in', fingerprint = 'peer') {
  const ws = Object.assign(new EventEmitter(), {
    readyState: Number(WebSocket.OPEN), bufferedAmount: 0, send: vi.fn(), close: vi.fn(),
    terminate: vi.fn(), resume: vi.fn(), ping: vi.fn(),
  });
  const link = attach(ws as unknown as WebSocket, fingerprint, 'pin', direction, undefined);
  const hello = () => ws.emit('message', Buffer.from(JSON.stringify({ v: 1, type: 'hello', features: ['request'] })), false);
  return { link, ws, hello };
}

function pending(id: string, method: 'GET' | 'POST' = 'GET') {
  return { id, method, path: '/' + id, cleanup: vi.fn(), reject: vi.fn(), resolve: vi.fn(), progress: vi.fn() };
}

beforeEach(() => {
  vi.useFakeTimers();
  useInboundAuthority({ accept: vi.fn(), stillAllowed: stillAllowed.mockReturnValue(true) });
});
afterEach(() => {
  for (const link of links) closeLink(link, 1000, 'done');
  links.clear();
  useInboundAuthority(null);
  useTarget(null);
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('control connection lifetime', () => {
  it('requires the hello, checks the original pin again and retires a revoked link', () => {
    const { link, hello, ws } = open();
    expect(requestReady(link)).toBe(false);
    hello();
    expect(requestReady(link)).toBe(true);
    expect(stillAllowed).toHaveBeenCalledWith('peer', 'pin');
    const request = pending('update', 'POST');
    link.pending.set(request.id, request);
    stillAllowed.mockReturnValue(false);
    expect(requestReady(link)).toBe(false);
    expect(inboundStillAllowed(link)).toBe(false);
    expect(ws.close).toHaveBeenCalledWith(CONTROL_CLOSE_REVOKED, 'authorization_revoked');
    expect(links.has(link)).toBe(false);
    expect(request.reject).toHaveBeenCalledWith(expect.objectContaining({ code: 'authorization_revoked', indeterminate: true }));
    expect(devicesChanged).toHaveBeenCalledTimes(2);
  });

  it('records a silent handshake once and forces termination after the close grace period', () => {
    const { ws } = open();
    vi.advanceTimersByTime(HELLO_TIMEOUT_MS - 1);
    expect(ws.close).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(ws.close).toHaveBeenCalledWith(CONTROL_CLOSE_PROTOCOL, 'no_hello');
    expect(annexLinkHealth.record).toHaveBeenCalledExactlyOnceWith('peer', 'control', 'in', 'handshake-timeout');
    vi.advanceTimersByTime(249);
    expect(ws.terminate).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(ws.terminate).toHaveBeenCalledOnce();
  });

  it('keeps a responsive link and closes it on the first missed pong', () => {
    const { ws, hello } = open();
    hello();
    vi.advanceTimersByTime(HEARTBEAT_MS);
    expect(ws.ping).toHaveBeenCalledOnce();
    ws.emit('pong');
    vi.advanceTimersByTime(2 * HEARTBEAT_MS - 1);
    expect(ws.close).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(ws.close).toHaveBeenCalledWith(1001, 'heartbeat');
  });

  it('settles both sides once, distinguishing uncertain writes from safe reads', () => {
    const { link, ws } = open();
    const get = pending('read'), post = pending('write', 'POST');
    for (const request of [get, post]) link.pending.set(request.id, request);
    const reply = new AbortController();
    link.replying.set('reply', reply);
    rememberCancelledRequest(link, pending('gone'));
    const end = vi.fn();
    link.subscriptions.set('sub', { onEnd: end, onFrame: vi.fn() });
    const bulkClose = vi.spyOn(link.bulk, 'close');
    closeLink(link, 1000, 'shutdown');
    closeLink(link, 1001, 'again');
    expect(ws.close).toHaveBeenCalledExactlyOnceWith(1000, 'shutdown');
    expect(bulkClose).toHaveBeenCalledOnce();
    expect(reply.signal.reason).toBe('closed');
    expect(end).toHaveBeenCalledExactlyOnceWith('transport_unavailable');
    for (const request of [get, post]) {
      expect(request.cleanup).toHaveBeenCalledBefore(request.reject);
      expect(request.reject).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        requestId: request.id, code: 'transport_unavailable', indeterminate: request === post,
      }));
    }
    expect([link.pending.size, link.replying.size, link.cancelled.size, link.subscriptions.size]).toEqual([0, 0, 0, 0]);
    vi.advanceTimersByTime(HEARTBEAT_MS * 2);
    expect(ws.ping).not.toHaveBeenCalled();
    expect(annexLinkHealth.record).not.toHaveBeenCalled();
  });
});

describe('control frame writes', () => {
  it('counts UTF-8 bytes in the send backlog and completes each write once', () => {
    const { link, ws } = open();
    ws.bufferedAmount = CONTROL_SEND_BUFFER_MAX_BYTES - 2;
    const written = vi.fn();
    expect(rawSendText(link, 'é', written)).toBe(true);
    expect(written).not.toHaveBeenCalled();
    const callback = ws.send.mock.calls[0][1];
    callback();
    callback();
    expect(written).toHaveBeenCalledOnce();
    expect(rawSendText(link, 'é!', written)).toBe(false);
    expect(written).toHaveBeenCalledTimes(2);
    expect(ws.send).toHaveBeenCalledOnce();
    expect(ws.close).toHaveBeenCalledWith(CONTROL_CLOSE_BACKLOG, 'backlog');
  });

  it('vetoes a write without queueing or closing', () => {
    const { link, ws } = open();
    const done = vi.fn();
    expect(rawSend(link, { v: 1, type: 'cancel', id: 'id' }, done, () => false)).toBe(false);
    expect(ws.send).not.toHaveBeenCalled();
    expect(done).toHaveBeenCalledOnce();
    expect(link.closed).toBe(false);
  });

  it('carries UTF-8 JSON and arbitrary binary bytes losslessly', () => {
    expect(toWire(jsonResponse(202, { x: 'é' }))).toEqual({
      status: 202, headers: { 'content-type': 'application/json' }, body: '{"x":"é"}', encoding: 'utf8',
    });
    expect(toWire({ status: 200, headers: {}, body: Buffer.from([255]) })).toMatchObject({ body: '/w==', encoding: 'base64' });
  });
});

describe('link selection and readiness', () => {
  it('returns only the latest open connection matching both peer and direction', () => {
    open();
    const { link } = open();
    open('out');
    open('in', 'other');
    const closing = open().link;
    closing.closed = true;
    expect(linkFor('peer', 'in')).toBe(link);
    closing.closed = false;
  });

  it('requires an open socket and a live link for both readiness and writing', () => {
    const { link, ws } = open();
    link.features = new Set(['request']);
    const done = vi.fn();
    for (const closed of [true, false]) {
      link.closed = closed;
      ws.readyState = closed ? WebSocket.OPEN : WebSocket.CLOSED;
      expect(requestReady(link)).toBe(false);
      expect(rawSendText(link, 'frame', done)).toBe(false);
    }
    expect(done).toHaveBeenCalledTimes(2);
    expect(ws.send).not.toHaveBeenCalled();
  });

  it('uses reverse authorization on outbound connections even without an inbound server', () => {
    useInboundAuthority(null);
    const { link } = open('out');
    link.features = new Set(['request']);
    expect(inboundStillAllowed(link)).toBe(true);
    expect(requestReady(link)).toBe(false);
    const authorize = vi.fn().mockReturnValue({ ok: true });
    useTarget({ authorize } as unknown as ControlTarget);
    expect(requestReady(link)).toBe(true);
    expect(authorize).toHaveBeenCalledWith({ fingerprint: 'peer', pin: 'pin', via: 'reverse' });
  });

  it('refuses an oversized frame locally without closing a healthy link', () => {
    const { link, ws } = open();
    const frame = (text: string) => ({ v: 1, type: 'client', id: 'sub', frame: { text } } as const);
    const payload = 'é' + 'x'.repeat(CONTROL_FRAME_MAX_BYTES - Buffer.byteLength(JSON.stringify(frame('é'))));
    expect(rawSend(link, frame(payload))).toBe(true);
    const done = vi.fn();
    expect(rawSend(link, frame(payload + '!'), done)).toBe(false);
    expect(done).toHaveBeenCalledOnce();
    expect(ws.send).toHaveBeenCalledOnce();
    expect(ws.close).not.toHaveBeenCalled();
  });

  it('settles only once if send throws after synchronously invoking the callback', () => {
    const { link, ws } = open();
    const done = vi.fn();
    ws.send.mockImplementation((_text, callback) => { callback(); throw new Error('closing'); });
    expect(rawSendText(link, 'test', done)).toBe(false);
    expect(done).toHaveBeenCalledOnce();
  });
});

describe('late replies and subscriptions', () => {
  it('refreshes a repeated cancellation, evicts the oldest, and expires exactly at TTL', () => {
    const { link } = open();
    for (let i = 0; i < CANCELLED_REQUEST_MAX_PER_LINK; i++) rememberCancelledRequest(link, pending(String(i)));
    vi.advanceTimersByTime(1);
    rememberCancelledRequest(link, pending('1', 'POST'));
    expect(link.cancelled.has('0')).toBe(true);
    rememberCancelledRequest(link, pending('new'));
    expect(link.cancelled.size).toBe(CANCELLED_REQUEST_MAX_PER_LINK);
    expect(link.cancelled.has('0')).toBe(false);
    expect(link.cancelled.get('1')).toEqual({ method: 'POST', path: '/1', at: Date.now() });
    // Move wall time without triggering the separate hello deadline.
    vi.setSystemTime(Date.now() + CANCELLED_REQUEST_TTL_MS - 1);
    pruneCancelledRequests(link);
    expect([...link.cancelled.keys()]).toEqual(['1', 'new']);
    vi.setSystemTime(Date.now() + 1);
    pruneCancelledRequests(link);
    expect(link.cancelled.size).toBe(0);
  });

  it.each([
    { paused: true, closing: false }, { paused: false, closing: false }, { paused: true, closing: true },
  ])('stops input and bulk transfer when paused=$paused closing=$closing', ({ paused, closing }) => {
    const { link, ws } = open();
    const handle = { close: vi.fn() };
    const cancel = vi.spyOn(link.bulk, 'cancel');
    const served = {
      id: 'sub', handle, ended: false, readingPaused: paused, sink: { send: vi.fn(), end: vi.fn() },
      principal: { fingerprint: 'peer', pin: 'pin', via: 'reverse', role: 'member' } as const,
    };
    link.subscription = served;
    if (closing) closeLink(link, 1000, 'done');
    else stopServing(link);
    expect(link.subscription).toBeNull();
    expect(served).toMatchObject({ ended: true, readingPaused: false });
    stopServing(link);
    expect(handle.close).toHaveBeenCalledOnce();
    expect(cancel).toHaveBeenCalledExactlyOnceWith('sub');
    expect(ws.resume).toHaveBeenCalledTimes(paused && !closing ? 1 : 0);
  });
});
