import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';
import { CLIPBOARD_IMAGE_MAX_BASE64 } from '../../shared/annex-binary-limits';
import { CONTROL_CLOSE_PROTOCOL, CONTROL_FRAME_MAX_BYTES, type ControlMessage } from '../../shared/annex-control-protocol';
import { APPROVAL_FEATURES_HEADER, DELETE_REVIEW_MODE } from '../../shared/approval-features';
import { BULK_CHUNK_BYTES } from './annex-control-bulk';
import { MAX_PENDING } from './annex-control-limits';
import { type Link, links, useInboundAuthority } from './annex-control-link';
import { onAnswer, onSubscriptionFrame, request, subscribe } from './annex-control-request';

vi.mock('./log-service', () => ({ appLog: vi.fn() }));
vi.mock('./annex-link-status', () => ({ annexLinkHealth: { record: vi.fn() } }));
vi.mock('./annex-full-events', () => ({ FULL_EVENT_MAX_BYTES: 1024 }));
vi.mock('./annex-device-signal', () => ({ devicesChanged: vi.fn() }));
vi.mock('./annex-status-signal', () => ({ annexStatusChanged: vi.fn() }));

const target = 'peer', id = 'request-1';
const post = { method: 'POST', path: '/api/v1/mobile/commands' } as const;
const response = { v: 1, type: 'response', id, status: 200, headers: {}, body: 'ok', encoding: 'utf8' } as const;
const handlers = { onFrame: vi.fn(), onEnd: vi.fn() };
const stillAllowed = vi.fn(() => true);
const bulk = {
  send: vi.fn<(kind: string, id: string, meta: unknown, bytes: Buffer) => boolean>(() => true),
  cancel: vi.fn(), close: vi.fn(),
};
const frames: ControlMessage[] = [];
const ws = {
  readyState: Number(WebSocket.OPEN), send: vi.fn((raw: string) => { frames.push(JSON.parse(raw)); }),
  close: vi.fn(), terminate: vi.fn(),
};
let link: Link;
beforeEach(() => {
  vi.useFakeTimers();
  ws.readyState = WebSocket.OPEN;
  link = {
    fingerprint: target, pin: 'pin', direction: 'in', ws, bulk, closed: false,
    features: new Set(['request', 'subscribe']), subscriptions: new Map(), pending: new Map(),
    cancelled: new Map(), replying: new Map(),
  } as unknown as Link;
  links.add(link);
  useInboundAuthority({ accept: vi.fn(), stillAllowed });
});
afterEach(() => {
  links.clear();
  useInboundAuthority(null);
  frames.length = 0;
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('control requests', () => {
  it.each([
    ['outbound', 'transport_unavailable'], ['closed', 'transport_unavailable'], ['negotiating', 'transport_unavailable'],
    ['unsupported', 'not_supported'], ['revoked', 'authorization_revoked'],
  ])('does not dispatch on a %s link', async (state, code) => {
    if (state === 'outbound') link.direction = 'out';
    if (state === 'closed') ws.readyState = WebSocket.CLOSED;
    if (state === 'negotiating') link.features = null;
    if (state === 'unsupported') link.features!.delete('request');
    if (state === 'revoked') stillAllowed.mockReturnValue(false);
    await expect(request(target, post, { requestId: id })).rejects.toMatchObject({ code, indeterminate: false, requestId: id });
    expect(frames).toEqual([]);
    expect(link.pending.size).toBe(0);
  });

  it('negotiates viewer headers without modifying the caller or sending local receive limits', async () => {
    const headers = { accept: 'application/json', [APPROVAL_FEATURES_HEADER]: DELETE_REVIEW_MODE };
    for (const offered of [false, true]) {
      if (offered) link.features!.add(DELETE_REVIEW_MODE);
      const result = request(target, { ...post, headers, body: 'é' }, { requestId: id, maxResponseBytes: 2 });
      expect(frames.pop()).toEqual({
        v: 1, id, type: 'request', ...post, headers: offered ? headers : { accept: 'application/json' },
        encoding: 'utf8', body: 'é',
      });
      expect(headers[APPROVAL_FEATURES_HEADER]).toBe(DELETE_REVIEW_MODE);
      onAnswer(link, response);
      await expect(result).resolves.toEqual({ status: 200, headers: {}, body: Buffer.from('ok') });
      expect(vi.getTimerCount()).toBe(0);
    }
  });

  it('rejects a duplicate without replacing the original pending write', async () => {
    const first = request(target, post, { requestId: id });
    await expect(request(target, post, { requestId: id })).rejects.toMatchObject({ code: 'duplicate_id', indeterminate: false });
    expect(frames).toHaveLength(1);
    onAnswer(link, response);
    await expect(first).resolves.toMatchObject({ status: 200 });
  });

  it('bounds pending requests per link and clears them after settlement', async () => {
    const pending = Array.from({ length: MAX_PENDING }, (_, index) => request(target, post, { requestId: String(index) }));
    const extra = request(target, post, { requestId: id });
    // Settle even an accidentally admitted overflow rather than waiting on its timer.
    onAnswer(link, response);
    await expect(extra).rejects.toMatchObject({ code: 'busy', indeterminate: false });
    expect(frames).toHaveLength(MAX_PENDING);
    for (let i = 0; i < MAX_PENDING; i++) onAnswer(link, { ...response, id: String(i) });
    await Promise.all(pending);
    expect(link.pending.size).toBe(0);
  });

  it('detaches an answered request from its signal before the id can be reused', async () => {
    const controller = new AbortController();
    const first = request(target, post, { requestId: id, signal: controller.signal });
    onAnswer(link, response);
    await first;
    const next = request(target, post, { requestId: id });
    controller.abort();
    expect(link.pending.has(id)).toBe(true);
    onAnswer(link, response);
    await expect(next).resolves.toMatchObject({ status: 200 });
    expect(frames.map(frame => frame.type)).toEqual(['request', 'request']);
  });

  it('extends the read timeout on bulk progress and keeps a lost read determinate', async () => {
    link.features!.add('bulk');
    const result = request(target, { method: 'GET', path: '/files/read' }, { requestId: id, timeoutMs: 100 });
    vi.advanceTimersByTime(90);
    link.pending.get(id)!.progress();
    vi.advanceTimersByTime(99);
    const stillPending = link.pending.has(id);
    vi.advanceTimersByTime(1);
    await expect(result).rejects.toMatchObject({ code: 'timeout', indeterminate: false });
    expect(stillPending).toBe(true);
    expect(link.pending.size).toBe(0);
  });

  it('keeps remote errors and over-budget answers determinate for reads, including a zero limit', async () => {
    const input = { method: 'GET', path: '/status' } as const;
    const options = { requestId: id, maxResponseBytes: 0 };
    const empty = request(target, input, options);
    onAnswer(link, { ...response, body: '' });
    await expect(empty).resolves.toMatchObject({ body: Buffer.alloc(0) });
    const overflow = request(target, input, options);
    onAnswer(link, response);
    await expect(overflow).rejects.toMatchObject({ code: 'response_too_large', indeterminate: false });
    const lost = request(target, input, options);
    onAnswer(link, { v: 1, type: 'error', id, code: 'timeout' });
    await expect(lost).rejects.toMatchObject({ code: 'timeout', indeterminate: false });
  });

  it('checks the serialized size even when the raw request fits', async () => {
    // A NUL uses six bytes once JSON-escaped.
    const body = '\0'.repeat(Math.ceil(CONTROL_FRAME_MAX_BYTES / 6));
    await expect(request(target, { ...post, body })).rejects.toMatchObject({ code: 'request_too_large', indeterminate: false });
    expect(frames).toEqual([]);
    expect(link.pending.size).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('keeps exactly one chunk inline and reports a busy lane for an oversized attachment upload', async () => {
    link.features!.add('bulk');
    const body = 'x'.repeat(BULK_CHUNK_BYTES);
    const inline = request(target, { ...post, body }, { requestId: id });
    onAnswer(link, response);
    await inline;
    expect(frames[0]).toMatchObject({ type: 'request', body });
    expect(bulk.send).not.toHaveBeenCalled();

    const path = '/api/v1/mobile/agents/a/file-attachments?name=notes';
    const bytes = Buffer.alloc(CONTROL_FRAME_MAX_BYTES + 1);
    bulk.send.mockReturnValue(false);
    const upload = request(target, { ...post, path, body: bytes }, { requestId: id });
    await expect(upload).rejects.toMatchObject({ code: 'busy', indeterminate: false });
    const [kind, sentId, meta, sentBytes] = bulk.send.mock.calls[0];
    expect([kind, sentId, meta]).toEqual(['request', id, { method: 'POST', path }]);
    expect(sentBytes).toBe(bytes);
    expect(link.pending.size).toBe(0);
    expect(link.cancelled.size).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('times out once, cancels bulk, ignores late answers and retries only on explicit id reuse', async () => {
    const first = request(target, post, { requestId: id, timeoutMs: 20 });
    vi.advanceTimersByTime(19);
    expect(frames).toHaveLength(1);
    vi.advanceTimersByTime(1);
    expect(link.pending.size).toBe(0);
    await expect(first).rejects.toMatchObject({ code: 'timeout', indeterminate: true, requestId: id });
    expect(frames).toEqual([{ v: 1, type: 'request', id, ...post }, { v: 1, type: 'cancel', id }]);
    expect(bulk.cancel).toHaveBeenCalledWith(id);
    expect(link.cancelled.get(id)).toMatchObject(post);
    onAnswer(link, response);
    expect(bulk.cancel).toHaveBeenCalledTimes(1);
    const retry = request(target, post, { requestId: id });
    expect(link.cancelled.has(id)).toBe(false);
    expect(frames[2]).toEqual(frames[0]);
    onAnswer(link, { ...response, status: 201 });
    await expect(retry).resolves.toMatchObject({ status: 201 });
  });

  it('distinguishes abort before send from cancellation of a dispatched write', async () => {
    const controller = new AbortController();
    const options = { signal: controller.signal, requestId: id };
    const result = request(target, post, options);
    controller.abort();
    await expect(result).rejects.toMatchObject({ code: 'cancelled', indeterminate: true });
    expect(vi.getTimerCount()).toBe(0);
    expect(link.cancelled.get(id)).toMatchObject(post);
    await expect(request(target, post, options)).rejects.toMatchObject({ code: 'cancelled', indeterminate: false });
    expect(frames.map(frame => frame.type)).toEqual(['request', 'cancel']);
  });

  it.each(['busy', 'duplicate_id', 'invalid_request', 'request_too_large', 'not_supported', 'unavailable', 'replay_unavailable'] as const)(
    'classifies a write answered with %s', async code => {
      const result = request(target, post, { requestId: id });
      onAnswer(link, { v: 1, type: 'error', id, code });
      await expect(result).rejects.toMatchObject({ code, requestId: id, indeterminate: code === 'replay_unavailable' });
      expect(link.pending.size).toBe(0);
      expect(bulk.cancel).toHaveBeenCalledWith(id);
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  it.each([-1, 1.5, Number.MAX_SAFE_INTEGER + 1])('refuses invalid receive budget %s before dispatch', async maxResponseBytes => {
    await expect(request(target, post, { maxResponseBytes })).rejects.toMatchObject({ code: 'invalid_request', indeterminate: false });
    expect(frames).toEqual([]);
  });

  it('measures decoded bytes, allowing equality and rejecting a multibyte overflow', async () => {
    const options = { requestId: id, maxResponseBytes: 1 };
    const first = request(target, post, options);
    onAnswer(link, { ...response, encoding: 'base64', body: '/w==' });
    await expect(first).resolves.toMatchObject({ body: Buffer.from([255]) });
    const second = request(target, post, options);
    onAnswer(link, { ...response, body: 'é' });
    await expect(second).rejects.toMatchObject({ code: 'response_too_large', indeterminate: true });
  });

  it('closes on inline binary success after bulk negotiation but allows HTTP errors', async () => {
    link.features!.add('bulk');
    const input = { method: 'GET', path: '/api/v1/projects/p/files/read' } as const;
    const error = request(target, input, { requestId: id });
    onAnswer(link, { ...response, status: 403 });
    await expect(error).resolves.toMatchObject({ status: 403 });
    const result = request(target, input, { requestId: id });
    onAnswer(link, response);
    await expect(result).rejects.toMatchObject({ code: 'transport_unavailable', indeterminate: false });
    expect(ws.close).toHaveBeenCalledWith(CONTROL_CLOSE_PROTOCOL, 'protocol');
  });

  it('uses bulk above a chunk and bounds non-attachment writes before sending', async () => {
    link.features!.add('bulk');
    const body = Buffer.alloc(BULK_CHUNK_BYTES + 1);
    const result = request(target, { ...post, body }, { requestId: id });
    expect(bulk.send).toHaveBeenCalledWith('request', id, post, body);
    expect(frames).toEqual([]);
    onAnswer(link, response);
    await result;
    const oversized = request(target, { ...post, body: Buffer.alloc(CONTROL_FRAME_MAX_BYTES + 1) });
    await expect(oversized).rejects.toMatchObject({ code: 'request_too_large', indeterminate: false });
    expect(bulk.send).toHaveBeenCalledTimes(1);
    expect(link.pending.size).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('control subscriptions', () => {
  it('refuses a revoked subscriber before registering it', () => {
    stillAllowed.mockReturnValue(false);
    expect(() => subscribe(target, handlers)).toThrow('authorization_revoked');
    expect(link.subscriptions.size).toBe(0);
    expect(frames).toEqual([]);
  });

  it('rolls back failed sends and offers snapshot versions only when negotiated', () => {
    ws.send.mockImplementationOnce(() => { throw new Error('closed'); });
    expect(() => subscribe(target, handlers)).toThrow('transport_unavailable');
    expect(link.subscriptions.size).toBe(0);
    const snapshotVersions = { min: 2, max: 2 };
    const legacy = subscribe(target, handlers, snapshotVersions);
    expect(frames[0]).not.toHaveProperty('snapshotVersions');
    legacy.close();
    link.features!.add('snapshot-versions');
    const sub = subscribe(target, handlers, snapshotVersions);
    expect(frames.at(-1)).toMatchObject({ type: 'subscribe', snapshotVersions });
    sub.close();
  });

  it('rechecks authority before forwarding even an allowed client frame', () => {
    link.features!.add('ws-control');
    const sub = subscribe(target, handlers);
    stillAllowed.mockReturnValue(false);
    expect(sub.send({ type: 'pty:input' })).toBe(false);
    expect(frames.map(frame => frame.type)).toEqual(['subscribe']);
    expect(handlers.onEnd).toHaveBeenCalledExactlyOnceWith('authorization_revoked');
  });

  it('bounds clipboard payloads and keeps image bytes out of bulk metadata', () => {
    link.features!.add('ws-control');
    link.features!.add('bulk');
    const sub = subscribe(target, handlers);
    const type = 'clipboard:image';
    expect(sub.send({ type, payload: {} })).toBe(false);
    expect(sub.send({ type, payload: { base64: 'x'.repeat(CLIPBOARD_IMAGE_MAX_BASE64 + 1) } })).toBe(true);
    expect(handlers.onFrame).toHaveBeenCalledWith({ type: 'error', payload: { message: expect.stringContaining('10MB') } });
    expect(bulk.send).not.toHaveBeenCalled();
    expect(sub.send({ type, payload: { base64: 'AQ==', mime: 'image/png' } })).toBe(true);
    expect(bulk.send).toHaveBeenCalledWith('client', sub.id, { frame: { type, payload: { mime: 'image/png' } } }, Buffer.from('AQ=='));
    sub.close();
  });

  it('limits subscriptions, checks each client frame and makes close idempotent', () => {
    const sub = subscribe(target, handlers);
    expect(() => subscribe(target, handlers)).toThrow('busy');
    const frame = { type: 'pty:input', payload: { data: 'x' } };
    expect(sub.send(frame)).toBe(false);
    link.features!.add('ws-control');
    expect(sub.send({ type: 'unrecognized' })).toBe(false);
    expect(sub.send(frame)).toBe(true);
    sub.close();
    sub.close();
    expect(sub.send(frame)).toBe(false);
    expect(frames).toEqual([
      { v: 1, type: 'subscribe', id: sub.id }, { v: 1, type: 'client', id: sub.id, frame }, { v: 1, type: 'unsubscribe', id: sub.id },
    ]);
    expect(bulk.cancel).toHaveBeenCalledExactlyOnceWith(sub.id);
    expect(handlers.onEnd).not.toHaveBeenCalled();
  });

  it('delivers events until the remote end and drops late frames', () => {
    const sub = subscribe(target, handlers);
    const event = { v: 1, type: 'event', id: sub.id, frame: { type: 'snapshot' } } as const;
    onSubscriptionFrame(link, event);
    onSubscriptionFrame(link, { v: 1, type: 'ended', id: sub.id, code: 'authorization_revoked' });
    onSubscriptionFrame(link, event);
    expect(handlers.onFrame).toHaveBeenCalledExactlyOnceWith(event.frame);
    expect(handlers.onEnd).toHaveBeenCalledExactlyOnceWith('authorization_revoked');
    expect(bulk.cancel).toHaveBeenCalledWith(sub.id);
  });
});
