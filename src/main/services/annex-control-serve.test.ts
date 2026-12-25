import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { WebSocket } from 'ws';
import {
  CONTROL_CLOSE_PROTOCOL, CONTROL_CLOSE_REVOKED, CONTROL_EVENT_FRAME_MAX_BYTES, CONTROL_FRAME_MAX_BYTES, type ControlMessage,
} from '../../shared/annex-control-protocol';
import { SNAPSHOT_VERSIONS } from '../../shared/annex-snapshot-protocol';
import { ANNEX_STREAM_SCOPE_FEATURE } from '../../shared/annex-stream-scope';
import { DELETE_REVIEW_MODE } from '../../shared/approval-features';
import type { AnnexPeer } from '../../shared/types';
import { refuse } from './annex-authorizer';
import { BULK_CHUNK_BYTES } from './annex-control-bulk';
import { attach } from './annex-control-frames';
import { MAX_IN_FLIGHT } from './annex-control-limits';
import { closeLink, links, useTarget } from './annex-control-link';
import { annexLinkHealth } from './annex-link-status';
import { seen, SEEN_RETAIN_MAX_BYTES } from './annex-control-seen';
import {
  _setTargetTimeoutForTesting, onClientFrame, onRequest, onSubscribe, resetServingForTests,
} from './annex-control-serve';
import type { ControlTarget, DispatchResult } from './annex-control-types';
import { appLog } from './log-service';

vi.mock('./log-service', () => ({ appLog: vi.fn() }));
vi.mock('./annex-device-signal', () => ({ devicesChanged: vi.fn() }));
vi.mock('./annex-status-signal', () => ({ annexStatusChanged: vi.fn() }));

const principal = { fingerprint: 'remote', pin: 'pin', via: 'reverse', role: 'member' } as const;
const read = { v: 1, type: 'request', id: 'r', method: 'GET', path: '/api/v1/data' } as const;
const write = { ...read, method: 'POST', body: '/wA=', encoding: 'base64', headers: { 'content-type': 'application/json' } } as const;
const result = { complete: true, status: 201, headers: {}, body: Buffer.from('done') };
const dispatch = vi.fn<ControlTarget['dispatch']>();
const authorize = vi.fn<ControlTarget['authorize']>();
const stillAuthorized = vi.fn<ControlTarget['stillAuthorized']>();
const subscribe = vi.fn<NonNullable<ControlTarget['subscribe']>>();
const handle = { close: vi.fn(), receive: vi.fn() };
let server: ControlTarget;

// Real serialization and teardown. Tests can hold the socket callback to model backpressure.
function connection(pin = 'pin') {
  const frames: ControlMessage[] = [];
  const ws = Object.assign(new EventEmitter(), {
    readyState: 1, pause: vi.fn(), resume: vi.fn(), close: vi.fn(), terminate: vi.fn(), ping: vi.fn(),
    send: vi.fn((text: string, written: () => void) => { frames.push(JSON.parse(text)); written(); }),
  });
  const link = attach(ws as unknown as WebSocket, 'remote', pin, 'out', 'host');
  link.features = new Set(['request', 'subscribe', 'ws-control']);
  return { ws, link, frames };
}

function pending<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

beforeEach(() => {
  vi.useFakeTimers();
  authorize.mockImplementation(({ pin }) => ({
    ok: true, fingerprint: 'remote', peer: {} as AnnexPeer, principal: { ...principal, pin: pin! },
  }));
  dispatch.mockResolvedValue(result);
  stillAuthorized.mockReturnValue(true);
  subscribe.mockReturnValue(handle);
  server = { authorize, dispatch, stillAuthorized, subscribe };
  useTarget(server);
});

afterEach(() => {
  for (const link of links) closeLink(link, 1000, 'done');
  useTarget(null);
  annexLinkHealth.clear();
  seen.clear();
  resetServingForTests();
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('reverse dispatch and replay', () => {
  it('requires negotiation, a serving target and reverse authorization', async () => {
    const { link, frames } = connection();
    link.features!.delete('request');
    await onRequest(link, read);
    link.features!.add('request');
    useTarget(null);
    await onRequest(link, read);
    useTarget(server);
    authorize.mockReturnValue(refuse(401, 'peer_not_paired'));
    await onRequest(link, read);
    expect(authorize).toHaveBeenCalledExactlyOnceWith({ fingerprint: 'remote', pin: 'pin', via: 'reverse' });
    expect(frames).toMatchObject([{ code: 'not_supported' }, { code: 'unavailable' }, { status: 401 }]);
    expect(frames[2]).toMatchObject({ body: expect.stringContaining('peer_not_paired') });
    expect(dispatch).not.toHaveBeenCalled();
  });

  it('forwards only request fields and binds a retry to the body, id and certificate across links', async () => {
    const { link, frames } = connection();
    await onRequest(link, write);
    const [who, request, ctx] = dispatch.mock.calls[0];
    expect(who).toEqual(principal);
    expect(request).toEqual({ method: 'POST', path: read.path, headers: write.headers, body: '/wA=', encoding: 'base64' });
    expect(ctx).toMatchObject({ remoteAddress: 'host', responseLimit: CONTROL_FRAME_MAX_BYTES });
    expect(ctx.linkOpen()).toBe(true);
    closeLink(link, 1000, 'lost');
    expect(ctx.linkOpen()).toBe(false);
    const retry = connection();
    await onRequest(retry.link, write);
    await onRequest(retry.link, { ...write, body: 'YQ==' });
    expect(retry.frames).toMatchObject([frames[0], { status: 409, body: expect.stringContaining('request_conflict') }]);
    expect(dispatch).toHaveBeenCalledOnce();
    await onRequest(connection('new').link, write);
    expect(dispatch).toHaveBeenCalledTimes(2);
  });

  it('rechecks reads and watch disposal on repeated ids', async () => {
    const { link } = connection();
    server.isWatchDisposal = r => r.method === 'DELETE';
    for (const method of ['GET', 'DELETE'] as const) {
      await onRequest(link, { ...read, method });
      await onRequest(link, { ...read, method });
    }
    expect(dispatch).toHaveBeenCalledTimes(4);
  });

  it('holds a reply slot through the socket write and rejects duplicate ids and overflow', async () => {
    const { link, ws, frames } = connection();
    const flush: Array<() => void> = [];
    ws.send.mockImplementation((text, written) => { frames.push(JSON.parse(text)); flush.push(written); });
    for (let i = 0; i < MAX_IN_FLIGHT; i++) await onRequest(link, { ...read, id: String(i) });
    await onRequest(link, { ...read, id: '0' });
    await onRequest(link, read);
    expect(frames.slice(-2)).toMatchObject([{ code: 'duplicate_id' }, { code: 'busy' }]);
    expect(dispatch).toHaveBeenCalledTimes(MAX_IN_FLIGHT);
    flush[0]();
    await onRequest(link, read);
    expect(frames.at(-1)).toMatchObject({ status: 201 });
  });

  it('counts unsettled route work against the same peer across links, separately per certificate', async () => {
    const work = pending<void>();
    dispatch.mockResolvedValue({ ...result, operations: work.promise });
    const first = connection();
    for (let i = 0; i < MAX_IN_FLIGHT; i++) await onRequest(first.link, read);
    closeLink(first.link, 1000, 'closed');
    const next = connection();
    await onRequest(next.link, read);
    await onRequest(next.link, write);
    expect(next.frames).toMatchObject([{ code: 'busy' }, { code: 'busy' }]);
    const other = connection('fresh');
    await onRequest(other.link, read);
    expect(other.frames[0]).toMatchObject({ status: 201 });
    work.resolve();
    await vi.advanceTimersByTimeAsync(0);
    await onRequest(next.link, write);
    expect(next.frames.at(-1)).toMatchObject({ status: 201 });
  });

  it.each([read, write])('cancels $method without replying and only cuts off a read', async request => {
    const { link, frames } = connection();
    const work = pending<DispatchResult>();
    dispatch.mockReturnValue(work.promise);
    const response = onRequest(link, request);
    const ctx = dispatch.mock.calls[0][2];
    link.replying.get(request.id)!.abort();
    await response;
    expect(ctx.signal.aborted).toBe(true);
    expect(ctx.deadline.aborted).toBe(request.method === 'GET');
    expect(frames).toEqual([]);
    expect(link.replying.size).toBe(0);
    const retry = connection();
    const waiting = onRequest(retry.link, request);
    work.resolve(result);
    await waiting;
    expect(retry.frames[0]).toMatchObject({ body: 'done' });
    expect(dispatch).toHaveBeenCalledTimes(request.method === 'GET' ? 2 : 1);
  });

  it('cuts off at the deadline and never replays a partial write', async () => {
    _setTargetTimeoutForTesting(100);
    const { link, frames } = connection();
    const work = pending<DispatchResult>();
    dispatch.mockReturnValue(work.promise);
    const response = onRequest(link, write);
    const { deadline } = dispatch.mock.calls[0][2];
    vi.advanceTimersByTime(99);
    expect(deadline.aborted).toBe(false);
    vi.advanceTimersByTime(1);
    expect(deadline.reason).toBe('timeout');
    work.resolve({ ...result, complete: false });
    await response;
    await onRequest(link, write);
    expect(frames).toMatchObject([{ code: 'timeout' }, { code: 'replay_unavailable' }]);
    expect(dispatch).toHaveBeenCalledOnce();
  });

  it.each([0, 1])('enforces the replay byte limit plus %i', async extra => {
    const { link, frames } = connection();
    dispatch.mockResolvedValue({ ...result, body: Buffer.alloc(SEEN_RETAIN_MAX_BYTES + extra, 97) });
    await onRequest(link, write);
    await onRequest(link, write);
    expect(frames[0]).toMatchObject({ status: 201 });
    expect(frames[1]).toMatchObject(extra ? { code: 'replay_unavailable' } : { status: 201 });
    expect(dispatch).toHaveBeenCalledOnce();
  });

  it('rejects an oversized serialized response and releases the slot', async () => {
    const { link, frames } = connection();
    dispatch.mockResolvedValue({ ...result, body: Buffer.alloc(CONTROL_FRAME_MAX_BYTES, 97) });
    await onRequest(link, read);
    expect(frames).toMatchObject([{ code: 'response_too_large' }]);
    expect(link.replying.size).toBe(0);
  });

  it('revokes before publication and closes the link without exposing the result', async () => {
    const { link, frames, ws } = connection();
    stillAuthorized.mockReturnValue(false);
    await onRequest(link, read);
    expect(stillAuthorized).toHaveBeenCalledWith(principal);
    expect(frames).toMatchObject([{ code: 'authorization_revoked' }]);
    expect(ws.close).toHaveBeenCalledWith(CONTROL_CLOSE_REVOKED, 'authorization_revoked');
  });
});

describe('private replies and bulk', () => {
  it('keeps private failure details off the wire and out of diagnostics', async () => {
    const { link, frames } = connection();
    server.isGuardedPrivateReadRequest = () => true;
    dispatch.mockImplementation(() => { throw new Error('private content'); });
    await onRequest(link, read);
    expect(frames).toMatchObject([{ status: 500, body: '{"error":"internal_error"}' }]);
    expect(JSON.stringify(vi.mocked(appLog).mock.calls)).not.toContain('private content');
  });

  it('requires a publication witness, checks it at send, and spends a guarded id even on refusal', async () => {
    const { link, frames } = connection();
    server.isPairingRecoveryRequest = () => true;
    await onRequest(link, write);
    await onRequest(link, write);
    dispatch.mockResolvedValue({ ...result, assertRecoveryCurrent: () => { throw new Error('secret'); } });
    await onRequest(link, { ...write, id: 'next' });
    expect(frames).toMatchObject([{ code: 'authorization_revoked' }, { code: 'replay_unavailable' }, { code: 'authorization_revoked' }]);
    expect(link.replying.size).toBe(0);
  });

  it('distinguishes conflicting group writes from in-flight recovery and identical retries', async () => {
    const { link, frames } = connection();
    server.isGuardedGroupWriteRequest = r => r.path === write.path;
    server.isPairingRecoveryRequest = r => r.path === '/recover';
    const work = pending<DispatchResult>();
    dispatch.mockReturnValue(work.promise);
    const response = onRequest(link, write);
    await onRequest(link, write);
    await onRequest(link, { ...write, body: 'YQ==' });
    await onRequest(link, { ...write, path: '/recover' });
    work.resolve({ ...result, assertRecoveryCurrent: vi.fn() });
    await response;
    await onRequest(link, write);
    expect(frames).toMatchObject([
      { code: 'replay_unavailable' }, { status: 409 }, { code: 'duplicate_id' }, { body: 'done' }, { code: 'replay_unavailable' },
    ]);
    expect(dispatch).toHaveBeenCalledOnce();
  });

  it('requires the bulk lane for binary uploads when negotiated', async () => {
    const { link, ws } = connection();
    link.features!.add('bulk');
    const upload = { ...write, path: '/api/v1/mobile/agents/a/attachments' };
    await onRequest(link, upload);
    expect(ws.close).toHaveBeenCalledWith(CONTROL_CLOSE_PROTOCOL, 'protocol');
    expect(dispatch).not.toHaveBeenCalled();
    const next = connection();
    next.link.features!.add('bulk');
    await onRequest(next.link, upload, true);
    expect(dispatch).toHaveBeenCalledOnce();
  });

  it('switches to bulk above one chunk and releases a refused transfer', async () => {
    const { link, frames } = connection();
    link.features!.add('bulk');
    const bulk = vi.spyOn(link.bulk, 'send').mockReturnValue(false);
    dispatch.mockResolvedValueOnce({ ...result, body: Buffer.alloc(BULK_CHUNK_BYTES, 97) })
      .mockResolvedValueOnce({ ...result, body: Buffer.alloc(BULK_CHUNK_BYTES + 1, 97) });
    await onRequest(link, read);
    await onRequest(link, read);
    expect(bulk).toHaveBeenCalledOnce();
    expect(frames).toMatchObject([{ status: 201 }, { code: 'busy' }]);
    expect(link.replying.size).toBe(0);
  });

  it('refuses stale private content before offering even its size on the bulk lane', async () => {
    const { link, frames } = connection();
    link.features!.add('bulk');
    const bulk = vi.spyOn(link.bulk, 'send').mockReturnValue(true);
    server.isGuardedPrivateReadRequest = () => true;
    dispatch.mockResolvedValue({ ...result, assertRecoveryCurrent: () => { throw new Error('retired'); } });
    await onRequest(link, { ...read, path: '/api/v1/mobile/agents/a/content' });
    expect(bulk).not.toHaveBeenCalled();
    expect(frames).toMatchObject([{ code: 'authorization_revoked' }]);
    expect(link.replying.size).toBe(0);
  });

  it('fences each private content transfer and retires it once, keeping other private reads inline', async () => {
    const { link, frames } = connection();
    link.features!.add('bulk');
    const bulk = vi.spyOn(link.bulk, 'send').mockReturnValue(true);
    server.isGuardedPrivateReadRequest = () => true;
    const witness = vi.fn();
    dispatch.mockResolvedValue({ ...result, assertRecoveryCurrent: witness });
    await onRequest(link, { ...read, path: '/other/content' });
    await onRequest(link, { ...read, path: '/api/v1/mobile/artifacts/a/content?v=1' });
    expect(bulk).toHaveBeenCalledOnce();
    const current = bulk.mock.calls[0][5]!;
    expect(current()).toBe(true);
    witness.mockImplementation(() => { throw new Error('revoked'); });
    expect(current()).toBe(false);
    expect(current()).toBe(false);
    expect(frames).toMatchObject([{ body: 'done' }, { code: 'authorization_revoked' }]);
    expect(link.replying.size).toBe(0);
  });
});

describe('reverse subscriptions', () => {
  const client = { v: 1, type: 'client', id: 's', frame: { type: 'pty:input' } } as const;

  it('gates snapshots, reauthorizes and passes only negotiated subscription features', () => {
    const { link, frames } = connection();
    onSubscribe(link, 's', SNAPSHOT_VERSIONS);
    link.features!.add('snapshot-versions').add(DELETE_REVIEW_MODE).add(ANNEX_STREAM_SCOPE_FEATURE);
    authorize.mockReturnValueOnce(refuse(403, 'unauthorized'));
    onSubscribe(link, 's');
    onSubscribe(link, 's', SNAPSHOT_VERSIONS);
    onSubscribe(link, 'again');
    expect(frames).toMatchObject([{ code: 'not_supported' }, { code: 'authorization_revoked' }, { code: 'busy' }]);
    expect(subscribe).toHaveBeenCalledExactlyOnceWith(principal, expect.anything(), SNAPSHOT_VERSIONS, [DELETE_REVIEW_MODE, ANNEX_STREAM_SCOPE_FEATURE]);
  });

  it('measures UTF-8 bytes including the event envelope and resumes paused input once on overflow', () => {
    const { link, frames, ws } = connection();
    onSubscribe(link, 's');
    const { sink } = link.subscription!;
    sink.pauseReading!();
    sink.pauseReading!();
    const remaining = CONTROL_EVENT_FRAME_MAX_BYTES - Buffer.byteLength('{"v":1,"type":"event","id":"s","frame":"é"}');
    const value = 'é' + 'x'.repeat(remaining);
    expect(sink.send(JSON.stringify(value))).toBe(true);
    expect(sink.send(JSON.stringify(value + 'x'))).toBe(false);
    sink.end('closed');
    expect(ws.pause).toHaveBeenCalledOnce();
    expect(ws.resume).toHaveBeenCalledOnce();
    expect(link.subscription).toBeNull();
    expect(frames).toHaveLength(2);
    expect(frames[1]).toMatchObject({ type: 'ended', code: 'frame_too_large' });
  });

  it('closes the returned handle when the first event loses authorization synchronously', () => {
    const { link, frames, ws } = connection();
    stillAuthorized.mockReturnValue(false);
    subscribe.mockImplementation((_who, sink) => { expect(sink.send('{}')).toBe(false); return handle; });
    onSubscribe(link, 's');
    expect(frames).toMatchObject([{ type: 'ended', code: 'authorization_revoked' }]);
    expect(handle.close).toHaveBeenCalledOnce();
    expect(ws.close).toHaveBeenCalledWith(CONTROL_CLOSE_REVOKED, 'authorization_revoked');
  });

  it('drops stale ids, bounds unknown frame types and stops the virtual client on revocation', () => {
    const { link, frames, ws } = connection();
    onSubscribe(link, 's');
    onClientFrame(link, { ...client, id: 'old' });
    onClientFrame(link, { ...client, frame: { type: 'x'.repeat(80) } });
    onClientFrame(link, client);
    stillAuthorized.mockReturnValue(false);
    onClientFrame(link, client);
    expect(handle.receive).toHaveBeenCalledExactlyOnceWith(JSON.stringify(client.frame));
    expect(frames).toMatchObject([
      { frame: { type: 'error', payload: { message: 'not_allowed_over_reverse', frameType: 'x'.repeat(64) } } },
      { type: 'ended', code: 'authorization_revoked' },
    ]);
    expect(handle.close).toHaveBeenCalledOnce();
    expect(ws.close).toHaveBeenCalledWith(CONTROL_CLOSE_REVOKED, 'authorization_revoked');
  });

  it.each(['unnegotiated', 'inline clipboard'])('closes for %s client input', kind => {
    const { link, ws } = connection();
    onSubscribe(link, 's');
    if (kind === 'unnegotiated') link.features!.delete('ws-control');
    else link.features!.add('bulk');
    onClientFrame(link, { ...client, frame: { type: 'clipboard:image' } });
    expect(handle.receive).not.toHaveBeenCalled();
    expect(ws.close).toHaveBeenCalledWith(CONTROL_CLOSE_PROTOCOL, 'protocol');
  });
});
