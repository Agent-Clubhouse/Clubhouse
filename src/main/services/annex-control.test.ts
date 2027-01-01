/**
 * The Annex control connection (#3613 P3): capability hello, reverse
 * request/response authorized by the P1 authorizer, the refusal matrix over
 * the connection, mid-session revocation, dedup and replay, cancellation,
 * indeterminate outcomes and mixed versions.
 *
 * One module instance plays both computers: an `in` connection (this machine
 * accepted it and requests) wired to an `out` one (this machine opened it and
 * is the target).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { EventEmitter } from 'events';
import { randomUUID } from 'crypto';

vi.mock('electron', () => ({ app: { getPath: () => '/tmp/annex-control-test' } }));
vi.mock('ws', () => ({ WebSocket: { OPEN: 1, CLOSED: 3 }, WebSocketServer: vi.fn() }));
vi.mock('./log-service', () => ({ appLog: vi.fn() }));
vi.mock('./annex-tls', () => ({ extractPeerFingerprint: vi.fn(), extractPeerCertificateFingerprint: vi.fn() }));
vi.mock('./annex-device-signal', () => ({ devicesChanged: vi.fn() }));

import * as control from './annex-control';
import { ANNEX_CONTRACT_RANGE } from '../../shared/annex-control-protocol';
import { annexLinkHealth } from './annex-link-status';
import { devicesChanged } from './annex-device-signal';
import { appLog } from './log-service';
import { authorize, stillAuthorized, type AnnexAuthorizerDeps, type AnnexPrincipal } from './annex-authorizer';
import type { ControlHttpRequest } from '../../shared/annex-control-protocol';
import { CONTROL_CLOSE_BACKLOG, CONTROL_CLOSE_PROTOCOL, CONTROL_CLOSE_REVOKED, CONTROL_CLOSE_VERSION, CONTROL_FRAME_MAX_BYTES } from '../../shared/annex-control-protocol';
import type { AnnexPeer } from '../../shared/types';
import { MOBILE_CONTENT_MAX_BASE64 } from '../../shared/annex-binary-limits';
import { RemoteFileWatchClient } from './remote-file-watch-client';
import { BULK_CHUNK_BYTES } from './annex-control-bulk';

/** B: the computer with no route back. It accepted the connection and sends requests. */
const REQUESTER = 'b0:b0:b0:b0';
const REQUESTER_PIN = 'BB:BB:BB:01';
/** A: the computer that opened the connection over its route. It is the target. */
const TARGET = 'a0:a0:a0:a0';
const TARGET_PIN = 'AA:AA:AA:01';

class FakeSocket extends EventEmitter {
  readyState = 1;
  sent: Array<Record<string, unknown>> = [];
  pings = 0;
  closed: { code: number; reason: string } | null = null;
  peer: FakeSocket | null = null;
  /** Bytes queued but not written, as ws reports it. */
  bufferedAmount = 0;
  /** While set, write callbacks wait for `drain()`: the frame is queued but not yet written. */
  holdWrites = false;
  private heldWrites: Array<() => void> = [];
  ping() { this.pings++; }
  /** Reading stopped and resumed, as ws's pause() and resume(). */
  pauses = 0;
  resumes = 0;
  pause() { this.pauses++; }
  resume() { this.resumes++; }
  drain() { const held = this.heldWrites; this.heldWrites = []; for (const cb of held) cb(); }
  send(data: string | Buffer, cb?: () => void) {
    const binary = Buffer.isBuffer(data);
    this.sent.push(binary ? { type: 'binary', bytes: data } : JSON.parse(data as string));
    if (cb) { if (this.holdWrites) this.heldWrites.push(cb); else queueMicrotask(cb); }
    const peer = this.peer;
    if (peer) queueMicrotask(() => { if (peer.readyState === 1) peer.emit('message', Buffer.from(data), binary); });
  }
  close(code: number, reason: string) {
    if (this.readyState === 3) return;
    this.closed = { code, reason };
    this.readyState = 3;
    const peer = this.peer;
    queueMicrotask(() => {
      this.emit('close', code);
      if (peer && peer.readyState !== 3) { peer.readyState = 3; peer.closed = { code, reason }; peer.emit('close', code); }
    });
  }
  terminate() { this.close(1006, ''); }
  deliver(value: unknown, binary = false) { this.emit('message', Buffer.from(typeof value === 'string' ? value : JSON.stringify(value)), binary); }
}

function peer(overrides: Partial<AnnexPeer> = {}): AnnexPeer {
  return {
    fingerprint: REQUESTER, publicKey: 'pk', alias: 'Studio', icon: 'computer', color: 'indigo',
    pairedAt: '2026-01-01T00:00:00.000Z', lastSeen: '2026-01-01T00:00:00.000Z',
    role: 'member', kind: 'desktop', tlsCertificateFingerprint: REQUESTER_PIN, ...overrides,
  };
}

/** What the target (A) knows about the requester (B). */
interface World { peer?: AnnexPeer; sessionOnly?: boolean; networkEnabled?: boolean }
let world: World;
/** Whether the requester (B) still allows the target (A) on the connection it accepted. */
let inboundAllowed: boolean;

const deps: AnnexAuthorizerDeps = {
  findPeer: (fp) => (world.peer?.fingerprint === fp ? world.peer : undefined),
  isSessionOnly: (fp) => !!world.sessionOnly && world.peer?.fingerprint === fp,
  networkEnabled: () => world.networkEnabled !== false,
};

type Handler = (principal: AnnexPrincipal, request: ControlHttpRequest, ctx: control.DispatchContext) => Promise<control.ControlResult & { complete?: boolean; assertRecoveryCurrent?: () => void }>;
let handler: Handler;
/** A handler's answer is complete unless it says otherwise (a response cut off before end()). */
const dispatch = vi.fn(async (principal: AnnexPrincipal, request: ControlHttpRequest, ctx: control.DispatchContext): Promise<control.DispatchResult> => ({ complete: true, ...(await handler(principal, request, ctx)) }));

function ok(body: unknown, status = 200): control.ControlResult {
  return { status, headers: { 'content-type': 'application/json' }, body: Buffer.from(JSON.stringify(body)) };
}

async function flush(): Promise<void> {
  for (let i = 0; i < 5; i++) {
    await new Promise((resolve) => setImmediate(resolve));
  }
}

/** The server's side of subscriptions: each one's sink, principal and close. */
interface Served { principal: AnnexPrincipal; sink: control.SubscriptionSink; close: ReturnType<typeof vi.fn>; receive: ReturnType<typeof vi.fn> }
let served: Served[] = [];
const subscribeOnServer = vi.fn((principal: AnnexPrincipal, sink: control.SubscriptionSink): control.SubscriptionHandle => {
  const close = vi.fn();
  const receive = vi.fn();
  served.push({ principal, sink, close, receive });
  return { close, receive };
});

function installServer(extra: Partial<control.ControlTarget> = {}): void {
  control.setControlTarget({
    // Passed through as sent: the module itself must ask as a reverse caller.
    authorize: (caller) => authorize(caller, deps),
    stillAuthorized: (principal) => stillAuthorized(principal, deps),
    dispatch,
    subscribe: subscribeOnServer,
    ...extra,
  });
  control.setInboundAuthority({ accept: () => ({ ok: false, status: 401, error: 'unauthorized', message: '' }), stillAllowed: () => inboundAllowed });
}

/** Both ends of one connection, hellos exchanged. */
async function connected(features?: string[]): Promise<{ requesterWs: FakeSocket; targetWs: FakeSocket }> {
  const requesterWs = new FakeSocket();
  const targetWs = new FakeSocket();
  requesterWs.peer = targetWs;
  targetWs.peer = requesterWs;
  control._attachForTesting(requesterWs as never, TARGET, TARGET_PIN, 'in');
  control._attachForTesting(targetWs as never, REQUESTER, REQUESTER_PIN, 'out');
  control._sendHelloForTesting(REQUESTER, features);
  await flush();
  return { requesterWs, targetWs };
}

function sentOfType(ws: FakeSocket, type: string) {
  return ws.sent.filter((m) => m.type === type);
}

function lateResponse(id: string) {
  return { v: 1, type: 'bulk', op: 'start', transfer: randomUUID(), id, kind: 'response', size: 1, meta: { status: 200, headers: {} } };
}

beforeEach(() => {
  annexLinkHealth.clear();
  world = { peer: peer() };
  inboundAllowed = true;
  handler = async () => ok({ hello: 'from A' });
  dispatch.mockClear();
  served = [];
  subscribeOnServer.mockClear();
  vi.mocked(devicesChanged).mockClear();
  installServer();
});

afterEach(() => {
  vi.useRealTimers();
  control.resetControlForTests();
});

describe('GET bulletin and transcript envelope boundary (#3613)', () => {
  const formerLimit = CONTROL_FRAME_MAX_BYTES + 64 * 1024;
  const paths = [
    '/api/v1/group-projects/g%20p/bulletin/messages?limit=100',
    '/api/v1/group-projects/g/bulletin/topics/general?limit=100',
    '/api/v1/agents/a/sessions/s/transcript?offset=0&limit=5',
  ];

  it.each(paths)('preserves a complete body above the former boundary for %s', async (path) => {
    const body = Buffer.alloc(formerLimit + 1, 0x61);
    handler = async () => ({ status: 200, headers: { 'content-type': 'application/json' }, body });
    const { requesterWs, targetWs } = await connected(['request', 'bulk']);
    const result = await control.request(TARGET, { method: 'GET', path });
    expect(result.body.equals(body)).toBe(true);
    expect(requesterWs.closed).toBeNull();
    expect(targetWs.closed).toBeNull();
  });

  it.each(paths)('refuses one byte over the finite 32 MiB envelope for %s without retiring the link', async (path) => {
    handler = async () => ({ status: 200, headers: {}, body: Buffer.alloc(32 * 1024 * 1024 + 1) });
    const { requesterWs } = await connected(['request', 'bulk']);
    await expect(control.request(TARGET, { method: 'GET', path })).rejects.toMatchObject({ code: 'response_too_large', indeterminate: false });
    expect(sentOfType(requesterWs, 'bulk').some((frame) => frame.op === 'credit')).toBe(false);
    expect(requesterWs.closed).toBeNull();
  });

  it.each([
    ['POST', '/api/v1/group-projects/g/bulletin/messages'],
    ['DELETE', '/api/v1/group-projects/g/bulletin/topics/general'],
    [undefined, '/api/v1/group-projects/g/bulletin/messages'],
    ['GET', '/api/v1/group-projects/g/bulletin/digest'],
    ['GET', '/api/v1/group-projects/g/bulletin/topics/general/messages/m'],
    ['GET', '/api/v1/group-projects//bulletin/messages'],
    ['GET', '/api/v1/agents/a/sessions/s/transcript/extra'],
    ['GET', '/other?x=/api/v1/agents/a/sessions/s/transcript'],
  ] as const)('keeps the ordinary envelope for %s %s', (method, path) => {
    expect(control.responseBodyLimit(path, method)).toBe(formerLimit);
  });
});

describe('locally cancelled late bulk response offers', () => {
  async function cancel(id: string, input: control.ControlRequestInput = { method: 'GET', path: '/api/v1/status' }, maxResponseBytes?: number) {
    const abort = new AbortController();
    const result = expect(control.request(TARGET, input, { requestId: id, signal: abort.signal, maxResponseBytes }))
      .rejects.toMatchObject({ code: 'cancelled', indeterminate: input.method !== 'GET' });
    abort.abort();
    await result;
  }

  it('cancels only the delayed offer and keeps subscriptions and the next request on the same link', async () => {
    const { requesterWs, targetWs } = await connected();
    const onEnd = vi.fn();
    const subscription = control.subscribe(TARGET, { onFrame: vi.fn(), onEnd });
    await flush();
    requesterWs.peer = null;
    await cancel('cancelled');
    const offer = lateResponse('cancelled');
    requesterWs.deliver(offer);
    expect(requesterWs.sent).toContainEqual({ ...offer, op: 'cancel' });
    expect(sentOfType(requesterWs, 'bulk').filter((frame) => frame.op === 'credit')).toHaveLength(0);
    expect(requesterWs.closed).toBeNull();
    expect(onEnd).not.toHaveBeenCalled();
    expect(served[0].close).not.toHaveBeenCalled();
    requesterWs.peer = targetWs;
    expect((await control.request(TARGET, { method: 'GET', path: '/api/v1/status' })).status).toBe(200);
    expect(requesterWs.closed).toBeNull();
    subscription.close();
  });

  it('still closes for a never-issued response id', async () => {
    const { requesterWs } = await connected();
    requesterWs.deliver(lateResponse('never-issued'));
    expect(requesterWs.closed?.code).toBe(CONTROL_CLOSE_PROTOCOL);
  });

  it.each([control.CANCELLED_REQUEST_TTL_MS - 1, control.CANCELLED_REQUEST_TTL_MS, control.CANCELLED_REQUEST_TTL_MS + 1])('enforces the exact cancellation TTL after %i ms', async (elapsed) => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const { requesterWs } = await connected();
    requesterWs.peer = null;
    await cancel('expired');
    vi.setSystemTime(Date.now() + elapsed);
    requesterWs.deliver(lateResponse('expired'));
    if (elapsed < control.CANCELLED_REQUEST_TTL_MS) expect(requesterWs.closed).toBeNull();
    else expect(requesterWs.closed?.code).toBe(CONTROL_CLOSE_PROTOCOL);
  });

  it('retains exactly the newest bounded set through a flood of legitimate cancels', async () => {
    const { requesterWs } = await connected();
    requesterWs.peer = null;
    const count = control.CANCELLED_REQUEST_MAX_PER_LINK * 3 + 1;
    for (let index = 0; index < count; index++) await cancel(`flood-${index}`);
    expect(sentOfType(requesterWs, 'request')).toHaveLength(count);
    for (let index = count - control.CANCELLED_REQUEST_MAX_PER_LINK; index < count; index++) {
      requesterWs.deliver(lateResponse(`flood-${index}`));
      expect(requesterWs.closed).toBeNull();
    }
    expect(sentOfType(requesterWs, 'bulk').filter((frame) => frame.op === 'cancel')).toHaveLength(control.CANCELLED_REQUEST_MAX_PER_LINK);
    requesterWs.deliver(lateResponse(`flood-${count - control.CANCELLED_REQUEST_MAX_PER_LINK - 1}`));
    expect(requesterWs.closed?.code).toBe(CONTROL_CLOSE_PROTOCOL);
  });

  it.each(['same token', 'new token'])('does not tolerate a second offer using the %s', async (replay) => {
    const { requesterWs } = await connected();
    requesterWs.peer = null;
    await cancel('once');
    const offer = lateResponse('once');
    requesterWs.deliver(offer);
    expect(requesterWs.closed).toBeNull();
    requesterWs.deliver(replay === 'same token' ? offer : lateResponse('once'));
    expect(requesterWs.closed?.code).toBe(CONTROL_CLOSE_PROTOCOL);
  });

  it.each(['metadata', 'request kind', 'client kind', 'route limit'])('does not exempt an offer with invalid %s', async (invalid) => {
    const { requesterWs } = await connected();
    requesterWs.peer = null;
    const path = '/api/v1/icons/agents/a';
    await cancel('invalid', { method: 'GET', path });
    const offer = lateResponse('invalid');
    if (invalid === 'metadata') requesterWs.deliver({ ...offer, meta: { status: '200', headers: {} } });
    if (invalid === 'request kind') requesterWs.deliver({ ...offer, kind: 'request', meta: { method: 'GET', path } });
    if (invalid === 'client kind') requesterWs.deliver({ ...offer, kind: 'client', meta: { frame: { type: 'clipboard:image', payload: {} } } });
    if (invalid === 'route limit') requesterWs.deliver({ ...offer, size: control.responseBodyLimit(path, 'GET') + 1 });
    expect(requesterWs.closed?.code).toBe(CONTROL_CLOSE_PROTOCOL);
  });

  it('refuses an offer above the caller limit but within the route envelope without retiring the link', async () => {
    const { requesterWs } = await connected();
    requesterWs.peer = null;
    const path = '/api/v1/network/replica';
    await cancel('local-limit', { method: 'POST', path, body: '{}' }, 1024 * 1024);
    const offer = { ...lateResponse('local-limit'), size: 1024 * 1024 + 1 };
    requesterWs.deliver(offer);
    expect(requesterWs.sent).toContainEqual({ ...offer, op: 'cancel' });
    expect(requesterWs.closed).toBeNull();
  });

  it.each([
    ['GET', '/api/v1/projects/p/git/diff', false],
    ['POST', '/api/v1/projects/p/git/diff', true],
    ['GET', '/api/v1/projects/p/git/diff-extra', true],
  ] as const)('uses the original %s %s bounds, without path/method exemptions', async (method, path, closes) => {
    const { requesterWs } = await connected();
    requesterWs.peer = null;
    await cancel('bound', { method, path });
    requesterWs.deliver({ ...lateResponse('bound'), size: CONTROL_FRAME_MAX_BYTES + 64 * 1024 + 1 });
    if (closes) expect(requesterWs.closed?.code).toBe(CONTROL_CLOSE_PROTOCOL);
    else expect(requesterWs.closed).toBeNull();
  });

  it('never applies one connection cancellation to a fresh authenticated connection', async () => {
    const old = await connected();
    old.requesterWs.peer = null;
    await cancel('old-link');
    control.closeFor(TARGET, 'in');
    await flush();
    const fresh = await connected();
    fresh.requesterWs.deliver(lateResponse('old-link'));
    expect(fresh.requesterWs.closed?.code).toBe(CONTROL_CLOSE_PROTOCOL);
  });

  it('invalidates the exception when the local caller reuses the request id', async () => {
    const { requesterWs, targetWs } = await connected();
    requesterWs.peer = null;
    await cancel('reused');
    requesterWs.peer = targetWs;
    expect((await control.request(TARGET, { method: 'GET', path: '/different' }, { requestId: 'reused' })).status).toBe(200);
    requesterWs.deliver(lateResponse('reused'));
    expect(requesterWs.closed?.code).toBe(CONTROL_CLOSE_PROTOCOL);
  });

  it('retains the authority-loss fence even for a recently cancelled id', async () => {
    const { requesterWs } = await connected();
    requesterWs.peer = null;
    await cancel('revoked');
    inboundAllowed = false;
    requesterWs.deliver(lateResponse('revoked'));
    expect(requesterWs.closed?.code).toBe(CONTROL_CLOSE_REVOKED);
  });

  it('never exempts a pre-aborted request that was not issued', async () => {
    const { requesterWs } = await connected();
    const abort = new AbortController();
    abort.abort();
    await expect(control.request(TARGET, { method: 'GET', path: '/api/v1/status' }, { requestId: 'pre-aborted', signal: abort.signal }))
      .rejects.toMatchObject({ code: 'cancelled' });
    expect(sentOfType(requesterWs, 'request')).toHaveLength(0);
    requesterWs.deliver(lateResponse('pre-aborted'));
    expect(requesterWs.closed?.code).toBe(CONTROL_CLOSE_PROTOCOL);
  });

  it('does not remember an abort after a request failed to issue', async () => {
    const { requesterWs } = await connected();
    const abort = new AbortController();
    await expect(control.request(TARGET, {
      method: 'POST', path: '/api/v1/status', body: Buffer.alloc(CONTROL_FRAME_MAX_BYTES + 1),
    }, { requestId: 'not-issued', signal: abort.signal })).rejects.toMatchObject({ code: 'request_too_large' });
    abort.abort();
    expect(sentOfType(requesterWs, 'request')).toHaveLength(0);
    expect(sentOfType(requesterWs, 'bulk')).toHaveLength(0);
    requesterWs.deliver(lateResponse('not-issued'));
    expect(requesterWs.closed?.code).toBe(CONTROL_CLOSE_PROTOCOL);
  });

  it('refuses a late offer for a timed-out request without retiring the link', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { requesterWs } = await connected();
    requesterWs.peer = null;
    const result = expect(control.request(TARGET, { method: 'GET', path: '/api/v1/status' }, { requestId: 'timeout', timeoutMs: 1 }))
      .rejects.toMatchObject({ code: 'timeout' });
    await vi.advanceTimersByTimeAsync(1);
    await result;
    const offer = lateResponse('timeout');
    requesterWs.deliver(offer);
    expect(requesterWs.sent).toContainEqual({ ...offer, op: 'cancel' });
    expect(sentOfType(requesterWs, 'bulk').filter((frame) => frame.op === 'credit')).toHaveLength(0);
    expect(requesterWs.closed).toBeNull();
    requesterWs.deliver(lateResponse('timeout'));
    expect(requesterWs.closed?.code).toBe(CONTROL_CLOSE_PROTOCOL);
  });
});

describe('GET Git diff envelope boundary', () => {
  const path = '/api/v1/projects/project%20name/git/diff';
  const formerLimit = CONTROL_FRAME_MAX_BYTES + 64 * 1024;
  const diffBody = (size: number) => {
    const prefix = '{"original":"","modified":"';
    return Buffer.from(prefix + 'x'.repeat(size - Buffer.byteLength(prefix) - 2) + '"}');
  };

  it('accepts the exact former envelope boundary', async () => {
    const body = diffBody(formerLimit);
    handler = async () => ({ status: 200, headers: { 'content-type': 'application/json' }, body });
    await connected(['request', 'bulk']);
    const result = await control.request(TARGET, { method: 'GET', path });
    expect(result.body.equals(body)).toBe(true);
  });

  it.each(['', '?file=large%20file.txt&staged=false', '?file=/icons/a', '?file=/content', '?file=/chat/events/1'])('preserves a complete diff above the former boundary with query %s', async (query) => {
    const size = query === '?file=/content' ? 32 * 1024 * 1024 : formerLimit + 1;
    const body = diffBody(size);
    handler = async (_principal, request) => ({
      status: 200, headers: { 'content-type': 'application/json' },
      body: request.path === path + query ? body : Buffer.from('alive'),
    });
    const { requesterWs, targetWs } = await connected(['request', 'bulk', 'subscribe']);
    const onFrame = vi.fn();
    const subscription = control.subscribe(TARGET, { onFrame, onEnd: () => {} });
    await flush();
    const outcome = await control.request(TARGET, { method: 'GET', path: path + query })
      .then((result) => ({ result }), (error: unknown) => ({ error }));
    const fresh = await control.request(TARGET, { method: 'GET', path: '/fresh' });
    expect(served[0].sink.send(JSON.stringify({ type: 'theme:changed', payload: { themeId: 'still-live' } }))).toBe(true);
    await flush();
    expect(fresh.body.toString()).toBe('alive');
    expect(onFrame).toHaveBeenCalledWith({ type: 'theme:changed', payload: { themeId: 'still-live' } });
    expect(requesterWs.closed).toBeNull();
    expect(targetWs.closed).toBeNull();
    expect(outcome).not.toHaveProperty('error');
    if ('result' in outcome) {
      expect(outcome.result.body.equals(body)).toBe(true);
      expect(JSON.parse(outcome.result.body.toString()).modified.length).toBe(size - 29);
    }
    subscription.close();
  });

  it.each([
    { method: 'POST' as const, path },
    { method: 'GET' as const, path: path + '-extra?file=f' },
    { method: 'DELETE' as const, path },
    { method: 'GET' as const, path: path + '/?file=f' },
    { method: 'GET' as const, path: path + '/extra?file=f' },
    { method: 'GET' as const, path: '/api/v1/projects//git/diff?file=f' },
    { method: 'GET' as const, path: '/other?file=' + path },
    { method: 'GET' as const, path: '/api/v1/projects/p?file=x/git/diff' },
  ])('retains the ordinary route budget for $method $path', async (input) => {
    handler = async () => ({ status: 200, headers: {}, body: diffBody(formerLimit + 1) });
    const { requesterWs } = await connected(['request', 'bulk']);
    await expect(control.request(TARGET, input)).rejects.toMatchObject({
      code: 'response_too_large', indeterminate: input.method !== 'GET',
    });
    expect(sentOfType(requesterWs, 'bulk').some((frame) => frame.op === 'credit')).toBe(false);
  });

  it.each([0, 65536])('retains caller limit %i before credit for an authorized diff', async (maxResponseBytes) => {
    handler = async () => ({ status: 200, headers: {}, body: diffBody(65537) });
    const { requesterWs } = await connected(['request', 'bulk']);
    await expect(control.request(TARGET, { method: 'GET', path }, { maxResponseBytes }))
      .rejects.toMatchObject({ code: 'response_too_large', indeterminate: false });
    expect(sentOfType(requesterWs, 'bulk').some((frame) => frame.op === 'credit')).toBe(false);
  });

  it.each([false, true])('enforces the exact finite32MiB envelope with excess=%s before credit', async (excess) => {
    const body = diffBody(32 * 1024 * 1024 + Number(excess));
    handler = async () => ({ status: 200, headers: {}, body });
    const { requesterWs, targetWs } = await connected(['request', 'bulk']);
    const pending = control.request(TARGET, { method: 'GET', path });
    if (excess) {
      await expect(pending).rejects.toMatchObject({ code: 'response_too_large', indeterminate: false });
      expect(sentOfType(requesterWs, 'bulk').some((frame) => frame.op === 'credit')).toBe(false);
    } else {
      const result = await pending;
      expect(result.body.equals(body)).toBe(true);
      expect(sentOfType(requesterWs, 'bulk').some((frame) => frame.op === 'credit')).toBe(true);
    }
    expect(requesterWs.closed).toBeNull();
    expect(targetWs.closed).toBeNull();
  });

  it('preserves an equal caller limit on the enlarged route', async () => {
    const body = diffBody(formerLimit + 1);
    handler = async () => ({ status: 200, headers: {}, body });
    await connected(['request', 'bulk']);
    const result = await control.request(TARGET, { method: 'GET', path }, { maxResponseBytes: body.length });
    expect(result.body.equals(body)).toBe(true);
  });

  it.each([undefined, 'PATCH' as const, 'POST' as const])('does not infer GET from a missing or different method %s', (method) => {
    expect(control.responseBodyLimit(path, method)).toBe(formerLimit);
    expect(control.responseBodyLimit(path + '#fragment', 'GET')).toBe(formerLimit);
  });

  it.each(['cancel', 'revoke', 'replace'] as const)('retires a held enlarged diff on %s without late credit or body delivery', async (reason) => {
    const body = diffBody(formerLimit + 1);
    handler = async (_principal, request) => ({
      status: 200, headers: {},
      body: request.path === path ? body : Buffer.from('fresh'),
    });
    const { requesterWs, targetWs } = await connected(['request', 'bulk']);
    targetWs.holdWrites = true;
    const abort = new AbortController();
    const pending = control.request(TARGET, { method: 'GET', path }, { signal: abort.signal });
    const observed = pending.catch((error: unknown) => error);
    await vi.waitFor(() => expect(sentOfType(targetWs, 'binary')).toHaveLength(1));
    const credits = sentOfType(requesterWs, 'bulk').filter((frame) => frame.op === 'credit').length;
    if (reason === 'cancel') abort.abort();
    else if (reason === 'revoke') world.peer = undefined;
    else {
      control.closeFor(TARGET, 'in');
      await flush();
      await connected(['request', 'bulk']);
    }
    await flush();
    targetWs.drain();
    await flush();
    expect(await observed).toBeInstanceOf(control.ControlRequestError);
    expect(sentOfType(targetWs, 'binary')).toHaveLength(1);
    expect(sentOfType(requesterWs, 'bulk').filter((frame) => frame.op === 'credit')).toHaveLength(credits);
    expect(sentOfType(targetWs, 'bulk').some((frame) => frame.op === 'finish')).toBe(false);
    expect(control._activeRunsForTesting(REQUESTER, REQUESTER_PIN)).toBe(0);
    if (reason === 'cancel') targetWs.holdWrites = false;
    if (reason === 'revoke') {
      world.peer = peer();
      await connected(['request', 'bulk']);
    }
    const fresh = await control.request(TARGET, { method: 'GET', path: '/fresh' });
    expect(fresh.body.toString()).toBe('fresh');
  });

  it('retains the frame bound for a peer without bulk capability', async () => {
    handler = async () => ({ status: 200, headers: {}, body: diffBody(CONTROL_FRAME_MAX_BYTES + 1) });
    const { targetWs } = await connected(['request']);
    await expect(control.request(TARGET, { method: 'GET', path }))
      .rejects.toMatchObject({ code: 'response_too_large', indeterminate: false });
    expect(sentOfType(targetWs, 'bulk')).toHaveLength(0);
  });
});

describe('controller caller receive bound', () => {
  it('accepts the complete exact 8 MiB controller body on negotiated bulk', async () => {
    const body = Buffer.alloc(CONTROL_FRAME_MAX_BYTES, 0x61);
    handler = async () => ({ status: 200, headers: {}, body });
    const { requesterWs } = await connected(['request', 'bulk']);
    const result = await control.request(TARGET, { method: 'GET', path: '/api/v1/network/dispatcher/controller/chat' },
      { maxResponseBytes: CONTROL_FRAME_MAX_BYTES });
    expect(result.body.equals(body)).toBe(true);
    expect(requesterWs.sent.some((frame) => frame.type === 'bulk' && frame.op === 'credit')).toBe(true);
  });

  it('rejects bound+1 at bulk start before credit or allocation without retiring the valid link', async () => {
    handler = async () => ({ status: 200, headers: {}, body: Buffer.alloc(CONTROL_FRAME_MAX_BYTES + 1) });
    const { requesterWs } = await connected(['request', 'bulk']);
    await expect(control.request(TARGET, { method: 'GET', path: '/api/v1/network/dispatcher/controller/chat' },
      { maxResponseBytes: CONTROL_FRAME_MAX_BYTES }).then((result) => ({ status: result.status, bytes: result.body.length })))
      .rejects.toMatchObject({ code: 'response_too_large', indeterminate: false });
    expect(requesterWs.sent.some((frame) => frame.type === 'bulk' && frame.op === 'credit')).toBe(false);
    expect(control.getLinkReadiness(TARGET).acceptedHere).toBe(true);
  });

  it.each(['utf8', 'base64'] as const)('checks decoded %s inline bytes before answering', async (encoding) => {
    const ws = new FakeSocket();
    control._attachForTesting(ws as never, TARGET, TARGET_PIN, 'in');
    ws.deliver({ v: 1, type: 'hello', features: ['request'] });
    const pending = control.request(TARGET, { method: 'GET', path: '/api/v1/network/dispatcher/controller/chat' },
      { maxResponseBytes: 1 });
    const request = sentOfType(ws, 'request')[0];
    ws.deliver({ v: 1, type: 'response', id: request.id, status: 200, headers: {},
      body: Buffer.from([0xc3, 0xa9]).toString(encoding), encoding });
    await expect(pending).rejects.toMatchObject({ code: 'response_too_large', indeterminate: false });
  });

  it('rejects an invalid local receive limit without dispatching a request', async () => {
    const { requesterWs } = await connected();
    await expect(control.request(TARGET, { method: 'GET', path: '/api/v1/status' }, { maxResponseBytes: -1 }))
      .rejects.toMatchObject({ code: 'invalid_request', indeterminate: false });
    expect(sentOfType(requesterWs, 'request')).toHaveLength(0);
    expect(dispatch).not.toHaveBeenCalled();
  });
});

describe('route-budget disposition (#3714)', () => {
  it.each(['GET', 'POST'] as const)('refuses only the known %s response above its route budget before credit', async (method) => {
    const path = method === 'GET' ? '/api/v1/icons/agents/a' : '/api/v1/network/agent-call';
    const gates = new Map<string, (result: control.ControlResult) => void>();
    handler = async (_principal, request) => new Promise((resolve) => { gates.set(request.path, resolve); });
    const { requesterWs, targetWs } = await connected(['request', 'subscribe', 'ws-control', 'bulk']);
    const linkEpoch = control.getAcceptedLinkEpoch(TARGET);
    const frames: Array<Record<string, unknown>> = [];
    const ends: string[] = [];
    const subscription = control.subscribe(TARGET, { onFrame: (frame) => frames.push(frame), onEnd: (code) => ends.push(code) });
    await flush();
    const unrelatedFailures: Array<{ code: string; indeterminate: boolean; requestId: string }> = [];
    const observe = (pending: Promise<control.ControlResult>) => pending.then(
      (result) => ({ status: result.status, body: result.body.toString() }),
      (error: unknown) => {
        if (!(error instanceof control.ControlRequestError)) throw error;
        if (error.requestId !== 'budget-owner') unrelatedFailures.push({
          code: error.code, indeterminate: error.indeterminate, requestId: error.requestId,
        });
        return { code: error.code, indeterminate: error.indeterminate, requestId: error.requestId };
      },
    );
    const rejected = observe(control.request(TARGET, { method, path }, { requestId: 'budget-owner' }));
    const read = observe(control.request(TARGET, { method: 'GET', path: '/budget-unrelated-read' }, { requestId: 'unrelated-read' }));
    const write = observe(control.request(TARGET, { method: 'POST', path: '/budget-unrelated-write', body: '{}' }, { requestId: 'unrelated-write' }));
    try {
      await flush();
      expect(gates.size).toBe(3);
      expect(served).toHaveLength(1);
      gates.get(path)!({ status: 200, headers: {}, body: Buffer.alloc(control.responseBodyLimit(path) + 1, 0x41) });
      await flush();
      const offered = sentOfType(targetWs, 'bulk').find((frame) => frame.op === 'start' && frame.id === 'budget-owner');
      expect(offered).toBeDefined();
      const observed = {
        refused: await rejected,
        requesterClosed: requesterWs.closed, targetClosed: targetWs.closed,
        ready: control.getLinkReadiness(TARGET).acceptedHere,
        credits: sentOfType(requesterWs, 'bulk').filter((frame) => frame.op === 'credit' && frame.transfer === offered!.transfer).length,
        cancels: sentOfType(requesterWs, 'bulk').filter((frame) => frame.op === 'cancel' && frame.transfer === offered!.transfer).length,
        rejectedBinary: sentOfType(targetWs, 'binary').length,
        subscriptionEnds: ends, servedClosed: served[0].close.mock.calls.length,
        unrelatedFailures,
      };
      expect(observed).toEqual({
        refused: { code: 'response_too_large', indeterminate: method === 'POST', requestId: 'budget-owner' },
        requesterClosed: null, targetClosed: null, ready: true, credits: 0, cancels: 1,
        rejectedBinary: 0, subscriptionEnds: [], servedClosed: 0,
        unrelatedFailures: [],
      } satisfies typeof observed);
      gates.get('/budget-unrelated-read')!(ok('read-live'));
      gates.get('/budget-unrelated-write')!(ok('write-live'));
      expect(await read).toEqual({ status: 200, body: JSON.stringify('read-live') });
      expect(await write).toEqual({ status: 200, body: JSON.stringify('write-live') });
      expect(served[0].sink.send(JSON.stringify({ type: 'chat:event', payload: { id: 'still-live' }, seq: 1 }))).toBe(true);
      expect(subscription.send({ type: 'pty:resize', payload: { cols: 80, rows: 24 } })).toBe(true);
      await flush();
      expect(frames).toEqual([{ type: 'chat:event', payload: { id: 'still-live' }, seq: 1 }]);
      expect(served[0].receive).toHaveBeenCalledOnce();
      expect(dispatch).toHaveBeenCalledTimes(3);
      expect(control.getAcceptedLinkEpoch(TARGET)).toBe(linkEpoch);
      expect(ends).toEqual([]);
      expect(served[0].close).not.toHaveBeenCalled();
    } finally {
      for (const release of gates.values()) release(ok('fixture-cleanup'));
      await flush();
      await Promise.all([rejected, read, write]);
      subscription.close();
    }
  });

  it.each(['unknown', 'expired', 'cancelled', 'metadata', 'size', 'pin', 'feature'] as const)('keeps a route-oversize %s offer link-fatal before credit or completion', async (guard) => {
    if (guard === 'expired') vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const ws = new FakeSocket();
    control._attachForTesting(ws as never, TARGET, TARGET_PIN, 'in');
    ws.deliver({ v: 1, type: 'hello', features: guard === 'feature' ? ['request'] : ['request', 'bulk'] });
    const abort = new AbortController();
    const pending = control.request(TARGET, { method: 'GET', path: '/api/v1/icons/agents/a' },
      { requestId: 'fatal-owner', timeoutMs: guard === 'expired' ? 1 : undefined, signal: abort.signal }).catch((error: unknown) => {
      if (!(error instanceof control.ControlRequestError)) throw error;
      return error;
    });
    if (guard === 'expired') await vi.advanceTimersByTimeAsync(5);
    if (guard === 'cancelled') abort.abort();
    if (guard === 'pin') inboundAllowed = false;
    ws.deliver({
      v: 1, type: 'bulk', op: 'start', transfer: '00000000-0000-4000-8000-000000003714',
      id: guard === 'unknown' ? 'unknown-owner' : 'fatal-owner', kind: 'response',
      size: guard === 'size' ? -1 : control.responseBodyLimit('/api/v1/icons/agents/a') + 1,
      meta: { status: guard === 'metadata' ? 700 : 200, headers: {} },
    });
    const error = await pending;
    expect(error).toBeInstanceOf(control.ControlRequestError);
    expect(ws.closed?.code).toBe(guard === 'pin' ? CONTROL_CLOSE_REVOKED : CONTROL_CLOSE_PROTOCOL);
    expect(control.getLinkReadiness(TARGET).acceptedHere).toBe(false);
    expect(sentOfType(ws, 'bulk').filter((frame) => frame.op === 'credit')).toHaveLength(0);
  });

  it.each([
    { excess: 0, largerLocalBound: false },
    { excess: 1, largerLocalBound: false },
    { excess: 0, largerLocalBound: true },
    { excess: 1, largerLocalBound: true },
  ])('keeps the route bound with excess=$excess, largerLocalBound=$largerLocalBound', async ({ excess, largerLocalBound }) => {
    const path = '/api/v1/icons/agents/a';
    const limit = control.responseBodyLimit(path);
    const body = Buffer.alloc(limit + excess, 0x41);
    handler = async () => ({ status: 200, headers: {}, body });
    const { requesterWs, targetWs } = await connected(['request', 'bulk']);
    const pending = control.request(TARGET, { method: 'GET', path },
      largerLocalBound ? { maxResponseBytes: limit + 1024 } : {});
    if (excess) await expect(pending).rejects.toMatchObject({ code: 'response_too_large', indeterminate: false });
    else expect((await pending).body.equals(body)).toBe(true);
    await flush();
    expect(requesterWs.closed).toBeNull();
    expect(targetWs.closed).toBeNull();
    expect(sentOfType(targetWs, 'binary').length > 0).toBe(excess === 0);
  });

  it.each([0, 1])('honors a zero caller bound for a response of %i bytes', async (size) => {
    handler = async () => ({ status: 200, headers: {}, body: Buffer.alloc(size) });
    const { requesterWs } = await connected(['request', 'bulk']);
    const pending = control.request(TARGET, { method: 'GET', path: '/api/v1/icons/agents/a' }, { maxResponseBytes: 0 });
    if (size) await expect(pending).rejects.toMatchObject({ code: 'response_too_large', indeterminate: false });
    else expect((await pending).body.length).toBe(0);
    expect(requesterWs.closed).toBeNull();
  });

  it.each(['uncapped', 'caller-bound'] as const)('preserves %s file-read response behavior', async (bound) => {
    const body = Buffer.alloc(bound === 'uncapped' ? control.responseBodyLimit('/default-budget') + 1 : 65537, 0x42);
    handler = async () => ({ status: 200, headers: {}, body });
    const { requesterWs, targetWs } = await connected(['request', 'bulk']);
    const pending = control.request(TARGET, { method: 'GET', path: '/api/v1/projects/p/files/read' },
      bound === 'caller-bound' ? { maxResponseBytes: 65536 } : {});
    if (bound === 'caller-bound') {
      await expect(pending).rejects.toMatchObject({ code: 'response_too_large', indeterminate: false });
      expect(sentOfType(targetWs, 'binary')).toHaveLength(0);
    } else expect((await pending).body.equals(body)).toBe(true);
    expect(requesterWs.closed).toBeNull();
  });

  it('drops a rejected token\'s late payload without effects and completes a fresh response on the same link', async () => {
    const path = '/api/v1/icons/agents/a';
    const freshBody = Buffer.from('fresh-body-not-old');
    handler = async (_principal, request) => ({
      status: 200, headers: {},
      body: request.path === path ? Buffer.alloc(control.responseBodyLimit(path) + 1) : freshBody,
    });
    const { requesterWs, targetWs } = await connected(['request', 'subscribe', 'bulk']);
    const linkEpoch = control.getAcceptedLinkEpoch(TARGET);
    const onFrame = vi.fn();
    const onEnd = vi.fn();
    control.subscribe(TARGET, { onFrame, onEnd });
    await flush();
    let delivered = false;
    const rejected = control.request(TARGET, { method: 'GET', path }, { requestId: 'rejected-response' })
      .then(() => { delivered = true; }, (error: unknown) => {
        if (!(error instanceof control.ControlRequestError)) throw error;
        expect(error).toMatchObject({ code: 'response_too_large', indeterminate: false });
      });
    await rejected;
    await flush();
    const offered = sentOfType(targetWs, 'bulk').find((frame) => frame.op === 'start' && frame.id === 'rejected-response');
    if (typeof offered?.transfer !== 'string') throw new Error('Missing original rejected transfer token');
    targetWs.bufferedAmount = 256 * 1024;
    const fresh = control.request(TARGET, { method: 'GET', path: '/api/v1/icons/agents/fresh' }, { requestId: 'fresh-response' });
    await flush();
    const bytes = Buffer.alloc(41);
    bytes.write(offered.transfer, 0, 36); bytes.writeUInt32BE(0, 36); bytes.write('x', 40);
    requesterWs.emit('message', bytes, true);
    requesterWs.deliver({ v: 1, type: 'bulk', op: 'finish', transfer: offered.transfer, id: 'rejected-response', digest: '0'.repeat(64) });
    requesterWs.deliver({ v: 1, type: 'bulk', op: 'cancel', transfer: offered.transfer, id: 'rejected-response' });
    expect(delivered).toBe(false);
    expect(requesterWs.closed).toBeNull();
    expect(onFrame).not.toHaveBeenCalled();
    expect(onEnd).not.toHaveBeenCalled();
    targetWs.bufferedAmount = 0;
    expect((await fresh).body.equals(freshBody)).toBe(true);
    expect(control.getAcceptedLinkEpoch(TARGET)).toBe(linkEpoch);
    expect(served[0].close).not.toHaveBeenCalled();
    expect(dispatch).toHaveBeenCalledTimes(2);
  });

  it('still closes on a rejected token replay into a currently-owned fresh request', async () => {
    const path = '/api/v1/icons/agents/a';
    let release!: (result: control.ControlResult) => void;
    handler = async (_principal, request) => request.path === path
      ? { status: 200, headers: {}, body: Buffer.alloc(control.responseBodyLimit(path) + 1) }
      : new Promise((resolve) => { release = resolve; });
    const { requesterWs, targetWs } = await connected(['request', 'bulk']);
    await expect(control.request(TARGET, { method: 'GET', path }, { requestId: 'rejected-token-owner' }))
      .rejects.toMatchObject({ code: 'response_too_large' });
    await flush();
    const offered = sentOfType(targetWs, 'bulk').find((frame) => frame.op === 'start' && frame.id === 'rejected-token-owner');
    expect(offered).toBeDefined();
    const fresh = control.request(TARGET, { method: 'GET', path: '/api/v1/icons/agents/fresh' }, { requestId: 'current-fresh-owner' });
    const refused = expect(fresh).rejects.toMatchObject({ code: 'transport_unavailable', indeterminate: false });
    try {
      await flush();
      expect(release).toBeDefined();
      requesterWs.deliver({ ...offered, id: 'current-fresh-owner' });
      await refused;
      expect(requesterWs.closed?.code).toBe(CONTROL_CLOSE_PROTOCOL);
      expect(control.getLinkReadiness(TARGET).acceptedHere).toBe(false);
    } finally {
      release(ok('fixture-cleanup'));
      await flush();
    }
  });

  it('retains write history after response refusal without automatic retry or reexecution', async () => {
    const path = '/api/v1/network/agent-call';
    handler = async (_principal, request) => request.path === path
      ? { status: 200, headers: {}, body: Buffer.alloc(control.responseBodyLimit(path) + 1) }
      : ok('fresh');
    const { requesterWs } = await connected(['request', 'bulk']);
    const input: ControlHttpRequest = { method: 'POST', path, body: '{}' };
    await expect(control.request(TARGET, input, { requestId: 'budget-write-history' }))
      .rejects.toMatchObject({ code: 'response_too_large', indeterminate: true, requestId: 'budget-write-history' });
    expect(dispatch).toHaveBeenCalledOnce();
    await expect(control.request(TARGET, input, { requestId: 'budget-write-history' }))
      .rejects.toMatchObject({ code: 'replay_unavailable', indeterminate: true, requestId: 'budget-write-history' });
    expect(dispatch).toHaveBeenCalledOnce();
    expect((await control.request(TARGET, { method: 'GET', path: '/budget-history-fresh' })).body.toString()).toBe(JSON.stringify('fresh'));
    expect(dispatch).toHaveBeenCalledTimes(2);
    expect(requesterWs.closed).toBeNull();
  });

  it('releases cancelled sender transfers and response slots across more than one full request window', async () => {
    const path = '/api/v1/icons/agents/a';
    const body = Buffer.alloc(control.responseBodyLimit(path) + 1);
    handler = async (_principal, request) => request.path === path ? { status: 200, headers: {}, body } : ok('fresh');
    const { requesterWs, targetWs } = await connected(['request', 'bulk']);
    for (let index = 0; index <= control.MAX_IN_FLIGHT; index++) {
      await expect(control.request(TARGET, { method: 'GET', path }, { requestId: `budget-slot-${index}` }))
        .rejects.toMatchObject({ code: 'response_too_large', indeterminate: false });
      await flush();
    }
    expect(sentOfType(targetWs, 'binary')).toHaveLength(0);
    expect(control._activeRunsForTesting(REQUESTER, REQUESTER_PIN)).toBe(0);
    expect((await control.request(TARGET, { method: 'GET', path: '/budget-slot-fresh' })).body.toString()).toBe(JSON.stringify('fresh'));
    expect(dispatch).toHaveBeenCalledTimes(control.MAX_IN_FLIGHT + 2);
    expect(requesterWs.closed).toBeNull();
    expect(targetWs.closed).toBeNull();
  });
});

describe('capability hello and mixed versions', () => {
  it.each(['old-offer', 'old-acceptor', 'both-current'] as const)('K stream scope negotiates against source-pinned N−1 set: %s', async mode => {
    const prior = ['request', 'subscribe', 'ws-control', 'bulk', 'capacity-providers', 'snapshot-versions', 'delete-review-mode'];
    if (mode === 'old-acceptor') control._setAcceptedFeaturesForTesting(prior);
    try {
      const { requesterWs, targetWs } = await connected(mode === 'old-offer' ? prior : [...prior, 'stream-scope']);
      const offer = sentOfType(targetWs, 'hello')[0], answer = sentOfType(requesterWs, 'hello')[0];
      expect(offer.features.includes('stream-scope')).toBe(mode !== 'old-offer');
      expect(answer.features).toEqual(mode === 'both-current' ? [...prior, 'stream-scope'] : prior);
      expect(control.hasReverseLink(TARGET, 'stream-scope')).toBe(mode === 'both-current');
      expect(requesterWs.closed).toBeNull(); expect(targetWs.closed).toBeNull();
    } finally { control._setAcceptedFeaturesForTesting(undefined); }
  });

  it('the accepting side sends nothing until the opener says hello, then only what both support', async () => {
    const ws = new FakeSocket();
    control._attachForTesting(ws as never, TARGET, TARGET_PIN, 'in');
    await flush();
    expect(ws.sent).toEqual([]);
    expect(control.getLinkReadiness(TARGET)).toEqual({ acceptedHere: false, openedHere: false });
    expect(control.hasReverseLink(TARGET)).toBe(false);
    await expect(control.request(TARGET, { method: 'GET', path: '/api/v1/status' })).rejects.toMatchObject({ code: 'transport_unavailable', indeterminate: false });
    expect(ws.sent).toEqual([]);
    ws.deliver({ v: 1, type: 'hello', features: ['request', 'subscribe-from-the-future'] });
    expect(ws.sent).toEqual([{ v: 1, type: 'hello', features: ['request'], contractRange: ANNEX_CONTRACT_RANGE }]);
    expect(control.hasReverseLink(TARGET)).toBe(true);
  });

  it('an opener that offers nothing this side knows gets nothing new: no request frame is ever sent', async () => {
    const ws = new FakeSocket();
    control._attachForTesting(ws as never, TARGET, TARGET_PIN, 'in');
    ws.deliver({ v: 1, type: 'hello', features: ['something-newer'] });
    expect(ws.sent).toEqual([{ v: 1, type: 'hello', features: [], contractRange: ANNEX_CONTRACT_RANGE }]);
    await expect(control.request(TARGET, { method: 'POST', path: '/api/v1/network/agent-call', body: '{}' })).rejects.toMatchObject({ code: 'not_supported', indeterminate: false });
    expect(control.hasReverseLink(TARGET)).toBe(false);
    expect(sentOfType(ws, 'request')).toEqual([]);
    expect(control.getLinkReadiness(TARGET)).toEqual({ acceptedHere: false, openedHere: false });
    expect(devicesChanged).not.toHaveBeenCalled();
  });

  it('a target that agreed to no features answers a request not_supported and never runs it', async () => {
    const { targetWs } = await connected([]);
    targetWs.deliver({ v: 1, type: 'request', id: 'r1', method: 'GET', path: '/api/v1/status' });
    await flush();
    expect(sentOfType(targetWs, 'error')).toEqual([{ v: 1, type: 'error', id: 'r1', code: 'not_supported' }]);
    expect(dispatch).not.toHaveBeenCalled();
  });

  it('the opener refuses an answer that claims more than it offered', async () => {
    const ws = new FakeSocket();
    control._attachForTesting(ws as never, REQUESTER, REQUESTER_PIN, 'out');
    control._sendHelloForTesting(REQUESTER, []);
    ws.deliver({ v: 1, type: 'hello', features: ['request'] });
    expect(ws.closed?.code).toBe(CONTROL_CLOSE_PROTOCOL);
  });

  it('closes a connection that never says hello', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
    const ws = new FakeSocket();
    control._attachForTesting(ws as never, TARGET, TARGET_PIN, 'in');
    vi.advanceTimersByTime(control.HELLO_TIMEOUT_MS + 1);
    expect(ws.closed?.code).toBe(CONTROL_CLOSE_PROTOCOL);
    expect(ws.sent).toEqual([]);
  });

  it('negotiates per connection: a new connection starts with nothing agreed', async () => {
    await connected();
    expect(control.hasReverseLink(TARGET)).toBe(true);
    const fresh = new FakeSocket();
    // A reconnect replaces the old one, and has agreed nothing until its own hello.
    control.closeFor(TARGET, 'in');
    control._attachForTesting(fresh as never, TARGET, TARGET_PIN, 'in');
    expect(control.hasReverseLink(TARGET)).toBe(false);
  });

  it('nothing is opened while this machine is not serving', () => {
    control.setControlTarget(null);
    control.connectTo(REQUESTER, '127.0.0.1', 9443, {}, REQUESTER_PIN);
    // No server, no target: connectTo returns before creating a socket (the ws mock has no constructor).
    expect(control.hasReverseLink(REQUESTER)).toBe(false);
  });
});

describe('read-only direction readiness (#3613 P7)', () => {
  it('distinguishes accepted-link ownership across replacement without adding any wire metadata', () => {
    const first = new FakeSocket();
    control._attachForTesting(first as never, TARGET, TARGET_PIN, 'in');
    first.deliver({ v: 1, type: 'hello', features: ['request'] });
    const epoch = control.getAcceptedLinkEpoch(TARGET);
    expect(epoch).toBeGreaterThan(0);
    const replacement = new FakeSocket();
    control._attachForTesting(replacement as never, TARGET, TARGET_PIN, 'in');
    replacement.deliver({ v: 1, type: 'hello', features: ['request'] });
    expect(control.getLinkReadiness(TARGET).acceptedHere).toBe(true);
    expect(control.getAcceptedLinkEpoch(TARGET)).toBeGreaterThan(epoch);
    expect(JSON.stringify([...first.sent, ...replacement.sent])).not.toContain('requestEpoch');
  });

  it('reports the negotiated physical direction without dialing, sending frames or dispatching requests', async () => {
    const { requesterWs, targetWs } = await connected();
    const sent = [requesterWs.sent.length, targetWs.sent.length];
    const changes = vi.mocked(devicesChanged).mock.calls.length;
    for (let i = 0; i < 10; i++) {
      expect(control.getLinkReadiness(TARGET)).toEqual({ acceptedHere: true, openedHere: false });
      expect(control.getLinkReadiness(REQUESTER)).toEqual({ acceptedHere: false, openedHere: true });
      expect(control.getLinkReadiness('unknown')).toEqual({ acceptedHere: false, openedHere: false });
    }
    expect([requesterWs.sent.length, targetWs.sent.length]).toEqual(sent);
    expect(devicesChanged).toHaveBeenCalledTimes(changes);
    expect(dispatch).not.toHaveBeenCalled();
    expect(requesterWs.closed).toBeNull();
    expect(targetWs.closed).toBeNull();
    requesterWs.readyState = 2;
    expect(control.getLinkReadiness(TARGET).acceptedHere).toBe(false);
    requesterWs.readyState = 1;
    control.closeFor(TARGET, 'in');
    await flush();
    expect(control.getLinkReadiness(TARGET)).toEqual({ acceptedHere: false, openedHere: false });
    expect(control.getLinkReadiness(REQUESTER)).toEqual({ acceptedHere: false, openedHere: false });
  });

  it.each(['revoked', 're-pinned', 'network-off', 'role-changed', 'session-only'] as const)('uses the request authority for a %s peer even while both sockets remain OPEN', async (change) => {
    const { requesterWs, targetWs } = await connected();
    expect(control.getLinkReadiness(TARGET).acceptedHere).toBe(true);
    expect(control.getLinkReadiness(REQUESTER).openedHere).toBe(true);
    inboundAllowed = false;
    switch (change) {
      case 'revoked': world.peer = undefined; break;
      case 're-pinned': world.peer = peer({ tlsCertificateFingerprint: 'NEW:PIN' }); break;
      case 'network-off': world.networkEnabled = false; break;
      case 'role-changed': world.peer = peer({ role: 'satellite' }); break;
      case 'session-only': world.sessionOnly = true; break;
    }
    expect(control.getLinkReadiness(TARGET).acceptedHere).toBe(false);
    expect(control.getLinkReadiness(REQUESTER).openedHere).toBe(false);
    expect(requesterWs.readyState).toBe(1);
    expect(targetWs.readyState).toBe(1);
    expect(requesterWs.closed).toBeNull();
    expect(targetWs.closed).toBeNull();
  });

  it('notifies once on negotiated readiness and once on close, never for heartbeats or ordinary frames', () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
    const ws = new FakeSocket();
    control._attachForTesting(ws as never, TARGET, TARGET_PIN, 'in');
    expect(devicesChanged).not.toHaveBeenCalled();
    ws.deliver({ v: 1, type: 'hello', features: ['request'] });
    expect(devicesChanged).toHaveBeenCalledTimes(1);
    for (let i = 0; i < 3; i++) {
      vi.advanceTimersByTime(control.HEARTBEAT_MS);
      ws.emit('pong');
      ws.deliver({ v: 1, type: 'response', id: `unclaimed-${i}`, status: 200, headers: {}, body: '{}', encoding: 'utf8' });
      expect(control.getLinkReadiness(TARGET).acceptedHere).toBe(true);
    }
    expect(ws.pings).toBe(3);
    expect(devicesChanged).toHaveBeenCalledTimes(1);
    control.closeFor(TARGET, 'in');
    control.closeFor(TARGET, 'in');
    ws.emit('close', 1000);
    expect(devicesChanged).toHaveBeenCalledTimes(2);
    const old = new FakeSocket();
    control._attachForTesting(old as never, TARGET, TARGET_PIN, 'in');
    old.deliver({ v: 1, type: 'hello', features: [] });
    control.closeFor(TARGET, 'in');
    expect(devicesChanged).toHaveBeenCalledTimes(2);
  });
});

describe('control socket liveness', () => {
  beforeEach(() => { vi.useFakeTimers(); });

  function openControl(): FakeSocket {
    const ws = new FakeSocket();
    control._attachForTesting(ws as never, TARGET, TARGET_PIN, 'in');
    ws.deliver({ v: 1, type: 'hello', features: ['request'] });
    return ws;
  }

  it('pins the protocol heartbeat interval', () => {
    expect(control.HEARTBEAT_MS).toBe(30_000);
  });

  it('pings at 30 seconds and closes once at 60 seconds without a pong', () => {
    const ws = openControl();
    vi.advanceTimersByTime(29_999);
    expect(ws.pings).toBe(0);
    vi.advanceTimersByTime(1);
    expect(ws.pings).toBe(1);
    vi.advanceTimersByTime(29_999);
    expect(ws.closed).toBeNull();
    vi.advanceTimersByTime(1);
    expect(ws.closed).toEqual({ code: 1001, reason: 'heartbeat' });
    expect(ws.pings).toBe(1);
    vi.advanceTimersByTime(60_000);
    expect(ws.pings).toBe(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(['pong', 'frame'] as const)('keeps %s activity alive over multiple cycles', (activity) => {
    const ws = openControl();
    for (let cycle = 0; cycle < 3; cycle++) {
      vi.advanceTimersByTime(30_000);
      if (activity === 'pong') ws.emit('pong');
      else ws.deliver({ v: 1, type: 'response', id: `unknown-${cycle}`, status: 200, headers: {}, body: '{}', encoding: 'utf8' });
      expect(ws.closed).toBeNull();
    }
    expect(ws.pings).toBe(3);
    control.closeFor(TARGET, 'in');
    vi.advanceTimersByTime(60_000);
    expect(ws.pings).toBe(3);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('clears an outstanding pong deadline on socket close', () => {
    const ws = openControl();
    vi.advanceTimersByTime(30_000);
    ws.emit('close', 1000);
    vi.advanceTimersByTime(60_000);
    expect(ws.closed?.reason).toBe('closed');
    expect(ws.pings).toBe(1);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('protocol: anything out of place closes the connection', () => {
  async function expectClosed(direction: 'in' | 'out', frame: unknown, code = CONTROL_CLOSE_PROTOCOL, binary = false) {
    const ws = new FakeSocket();
    control._attachForTesting(ws as never, direction === 'in' ? TARGET : REQUESTER, direction === 'in' ? TARGET_PIN : REQUESTER_PIN, direction);
    if (direction === 'in') ws.deliver({ v: 1, type: 'hello', features: ['request'] });
    else { control._sendHelloForTesting(REQUESTER); ws.deliver({ v: 1, type: 'hello', features: ['request'] }); }
    ws.deliver(frame, binary);
    expect(ws.closed?.code).toBe(code);
  }

  it('a request sent to the side that accepted (only the target takes requests)', () => expectClosed('in', { v: 1, type: 'request', id: 'x', method: 'GET', path: '/api/v1/status' }));
  it('a cancel sent to the side that accepted', () => expectClosed('in', { v: 1, type: 'cancel', id: 'x' }));
  it('a response sent to the target', () => expectClosed('out', { v: 1, type: 'response', id: 'x', status: 200, headers: {}, body: '', encoding: 'utf8' }));
  it('an error sent to the target', () => expectClosed('out', { v: 1, type: 'error', id: 'x', code: 'busy' }));
  it('a second hello', () => expectClosed('out', { v: 1, type: 'hello', features: [] }));
  it('a binary frame', () => expectClosed('out', '{}', CONTROL_CLOSE_PROTOCOL, true));
  it('not JSON', () => expectClosed('out', 'nope'));
  it('another version', () => expectClosed('out', { v: 2, type: 'cancel', id: 'x' }, CONTROL_CLOSE_VERSION));

  it('a first frame that is not hello', async () => {
    const ws = new FakeSocket();
    control._attachForTesting(ws as never, TARGET, TARGET_PIN, 'in');
    ws.deliver({ v: 1, type: 'response', id: 'x', status: 200, headers: {}, body: '', encoding: 'utf8' });
    expect(ws.closed?.code).toBe(CONTROL_CLOSE_PROTOCOL);
  });

  it('a malformed request on a negotiated connection is answered invalid_request, not run', async () => {
    const { targetWs } = await connected();
    targetWs.deliver({ v: 1, type: 'request', id: 'bad-header', method: 'GET', path: '/api/v1/status', headers: { cookie: 'x' } });
    targetWs.deliver({ v: 1, type: 'request', id: 'bad-path', method: 'GET', path: 'http://elsewhere/api' });
    targetWs.deliver({ v: 1, type: 'request', id: 'bad-method', method: 'CONNECT', path: '/api/v1/status' });
    await flush();
    expect(sentOfType(targetWs, 'error').map((e) => [e.id, e.code])).toEqual([
      ['bad-header', 'invalid_request'], ['bad-path', 'invalid_request'], ['bad-method', 'invalid_request'],
    ]);
    expect(targetWs.closed).toBeNull();
    expect(dispatch).not.toHaveBeenCalled();
  });
});

describe('reverse request and response', () => {
  it('carries a request to the target, which runs it as the requester via reverse, and the answer back', async () => {
    await connected();
    handler = async (principal, request) => ok({ principal, request });
    const result = await control.request(TARGET, { method: 'POST', path: '/api/v1/network/agent-call', headers: { 'content-type': 'application/json' }, body: '{"a":1}' });
    expect(result.status).toBe(200);
    const echoed = JSON.parse(result.body.toString());
    // The requester's identity and the certificate this connection verified; never the target's own.
    expect(echoed.principal).toEqual({ fingerprint: REQUESTER, pin: REQUESTER_PIN, role: 'member', via: 'reverse' });
    expect(echoed.request).toMatchObject({ method: 'POST', path: '/api/v1/network/agent-call', headers: { 'content-type': 'application/json' }, body: '{"a":1}' });
  });

  it('carries binary bodies byte for byte both ways', async () => {
    await connected();
    const bytes = Buffer.from([0x00, 0xff, 0xfe, 0x80, 0x41, 0xc3]);
    handler = async (_p, request) => ({ status: 200, headers: { 'content-type': 'application/octet-stream' }, body: Buffer.concat([Buffer.from(request.body ?? '', request.encoding === 'base64' ? 'base64' : 'utf8'), Buffer.from([0x99])]) });
    const result = await control.request(TARGET, { method: 'POST', path: '/x', body: bytes });
    expect(result.body.equals(Buffer.concat([bytes, Buffer.from([0x99])]))).toBe(true);
  });

  it('refuses locally a request that cannot fit in a frame, without sending it', async () => {
    const { requesterWs } = await connected(['request']);
    await expect(control.request(TARGET, { method: 'POST', path: '/x', body: Buffer.alloc(CONTROL_FRAME_MAX_BYTES) }))
      .rejects.toMatchObject({ code: 'request_too_large', indeterminate: false });
    expect(sentOfType(requesterWs, 'request')).toEqual([]);
  });

  it('answers response_too_large for an answer that cannot fit in a frame', async () => {
    await connected(['request']);
    handler = async () => ({ status: 200, headers: {}, body: Buffer.alloc(CONTROL_FRAME_MAX_BYTES, 0x61) });
    await expect(control.request(TARGET, { method: 'GET', path: '/big' })).rejects.toMatchObject({ code: 'response_too_large', indeterminate: false });
  });

  it('answers busy beyond the in-flight limit, and runs none of the extra', async () => {
    const { targetWs } = await connected();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    handler = async () => { await gate; return ok({}); };
    for (let i = 0; i <= control.MAX_IN_FLIGHT; i++) targetWs.deliver({ v: 1, type: 'request', id: `r${i}`, method: 'GET', path: '/slow' });
    await flush();
    expect(dispatch).toHaveBeenCalledTimes(control.MAX_IN_FLIGHT);
    expect(sentOfType(targetWs, 'error')).toEqual([{ v: 1, type: 'error', id: `r${control.MAX_IN_FLIGHT}`, code: 'busy' }]);
    release();
    await flush();
  });

  it('a handler that throws answers 500, not a hang', async () => {
    await connected();
    handler = async () => { throw new Error('boom'); };
    const result = await control.request(TARGET, { method: 'GET', path: '/x' });
    expect(result.status).toBe(500);
    expect(JSON.parse(result.body.toString())).toEqual({ error: 'internal_error' });
  });
});

describe('refusal matrix over the control connection', () => {
  // The same classes as the P1 matrix: only an active desktop member reaches a route handler.
  const ROWS: Array<{ name: string; world: World; expect: 'run' | [number, string] }> = [
    { name: 'active desktop member', world: { peer: peer() }, expect: 'run' },
    { name: 'unknown or removed peer', world: {}, expect: [401, 'peer_not_paired'] },
    { name: 'older pairing with no role', world: { peer: peer({ role: undefined }) }, expect: [401, 'needs_pairing'] },
    { name: 'older pairing with no pin', world: { peer: peer({ tlsCertificateFingerprint: undefined }) }, expect: [401, 'needs_pairing'] },
    { name: 'pin mismatch (re-pinned)', world: { peer: peer({ tlsCertificateFingerprint: 'BB:BB:BB:02' }) }, expect: [401, 'peer_not_paired'] },
    { name: 'pending member', world: { peer: peer({ networkPending: true }) }, expect: [403, 'peer_role_not_allowed'] },
    { name: 'one-to-one satellite (this machine controls it)', world: { peer: peer({ role: 'satellite', kind: undefined }) }, expect: [403, 'peer_role_not_allowed'] },
    { name: 'one-to-one controller (keeps its direction)', world: { peer: peer({ role: 'controller', kind: undefined }) }, expect: [403, 'peer_role_not_allowed'] },
    { name: 'phone network member', world: { peer: peer({ kind: 'phone' }) }, expect: [403, 'peer_role_not_allowed'] },
    { name: 'member with no kind', world: { peer: peer({ kind: undefined }) }, expect: [403, 'peer_role_not_allowed'] },
    { name: 'session-only entry', world: { peer: peer(), sessionOnly: true }, expect: [403, 'peer_role_not_allowed'] },
    { name: 'desktop member with Annex Network off', world: { peer: peer(), networkEnabled: false }, expect: [403, 'peer_role_not_allowed'] },
  ];

  for (const row of ROWS) {
    it(`${row.name}: ${row.expect === 'run' ? 'runs' : `${row.expect[0]} ${row.expect[1]}`}`, async () => {
      await connected();
      world = row.world;
      const result = await control.request(TARGET, { method: 'POST', path: '/api/v1/projects/p/git/push', body: '{}' });
      if (row.expect === 'run') {
        expect(result.status).toBe(200);
        expect(dispatch).toHaveBeenCalledTimes(1);
      } else {
        expect(result.status).toBe(row.expect[0]);
        expect(JSON.parse(result.body.toString())).toMatchObject({ error: row.expect[1], message: expect.any(String) });
        expect(dispatch).not.toHaveBeenCalled();
      }
    });
  }

  it('a refused request leaves nothing for a retry to replay once access returns', async () => {
    await connected();
    world = { peer: peer({ networkPending: true }) };
    const refused = await control.request(TARGET, { method: 'POST', path: '/p', body: '{}' }, { requestId: 'once' });
    expect(refused.status).toBe(403);
    world = { peer: peer() };
    const allowed = await control.request(TARGET, { method: 'POST', path: '/p', body: '{}' }, { requestId: 'once' });
    expect(allowed.status).toBe(200);
    expect(dispatch).toHaveBeenCalledTimes(1);
  });
});

describe('mid-session revocation', () => {
  for (const [name, change] of [
    ['removed', () => { world.peer = undefined; }],
    ['re-pinned', () => { world.peer = peer({ tlsCertificateFingerprint: 'BB:BB:BB:02' }); }],
    ['made pending', () => { world.peer = peer({ networkPending: true }); }],
    ['re-paired as a satellite', () => { world.peer = peer({ role: 'satellite' }); }],
    ['became a phone', () => { world.peer = peer({ kind: 'phone' }); }],
    ['network turned off', () => { world.networkEnabled = false; }],
  ] as const) {
    it(`target: a requester ${name} while its request runs gets no answer, and the connection closes`, async () => {
      const { targetWs } = await connected();
      handler = async () => { change(); return ok({ secret: 'not for a revoked peer' }); };
      const pending = control.request(TARGET, { method: 'GET', path: '/api/v1/projects/p/files/read?path=a' });
      await expect(pending).rejects.toMatchObject({ code: 'authorization_revoked' });
      expect(sentOfType(targetWs, 'response')).toEqual([]);
      expect(targetWs.closed?.code).toBe(CONTROL_CLOSE_REVOKED);
    });
  }

  it('target: a requester revoked between requests is refused on its next one', async () => {
    await connected();
    expect((await control.request(TARGET, { method: 'GET', path: '/a' })).status).toBe(200);
    world.peer = undefined;
    expect((await control.request(TARGET, { method: 'GET', path: '/a' })).status).toBe(401);
    expect(dispatch).toHaveBeenCalledTimes(1);
  });

  it('requester: a target no longer allowed here ends the connection on its next frame, and waiting requests fail as revoked', async () => {
    const { targetWs, requesterWs } = await connected();
    let release!: () => void;
    handler = async () => { await new Promise<void>((resolve) => { release = resolve; }); return ok({}); };
    const pending = control.request(TARGET, { method: 'POST', path: '/p', body: '{}' });
    await flush();
    inboundAllowed = false;
    release();
    await expect(pending).rejects.toMatchObject({ code: 'authorization_revoked', indeterminate: true });
    expect(requesterWs.closed?.code).toBe(CONTROL_CLOSE_REVOKED);
    expect(targetWs.readyState).toBe(3);
  });

  it('requester: no request goes to a target no longer allowed here', async () => {
    const { requesterWs } = await connected();
    inboundAllowed = false;
    await expect(control.request(TARGET, { method: 'GET', path: '/a' })).rejects.toMatchObject({ code: 'authorization_revoked', indeterminate: false });
    expect(sentOfType(requesterWs, 'request')).toEqual([]);
  });

  it('removal closes the connection both ways, failing what was waiting as revoked and aborting what was running', async () => {
    await connected();
    let seenSignal: AbortSignal | undefined;
    handler = async (_p, _r, ctx) => { seenSignal = ctx.signal; await new Promise(() => {}); return ok({}); };
    const pending = control.request(TARGET, { method: 'POST', path: '/p', body: '{}' });
    await flush();
    control.closeFor(TARGET, 'both', true);
    control.closeFor(REQUESTER, 'both', true);
    await expect(pending).rejects.toMatchObject({ code: 'authorization_revoked', indeterminate: true });
    expect(seenSignal?.aborted).toBe(true);
  });
});

describe('request ids, dedup and replay', () => {
  it('a retry with the same id after a lost answer gets the original answer without running again', async () => {
    const { targetWs } = await connected();
    let runs = 0;
    handler = async () => ok({ run: ++runs });
    targetWs.deliver({ v: 1, type: 'request', id: 'commit-1', method: 'POST', path: '/api/v1/projects/p/git/commit', body: '{"message":"m"}' });
    await flush();
    // The answer was lost (the connection dropped). The requester reconnects and retries with the same id.
    control.closeFor(TARGET, 'in');
    control.closeFor(REQUESTER, 'out');
    await flush();
    await connected();
    const retried = await control.request(TARGET, { method: 'POST', path: '/api/v1/projects/p/git/commit', body: '{"message":"m"}' }, { requestId: 'commit-1' });
    expect(JSON.parse(retried.body.toString())).toEqual({ run: 1 });
    expect(dispatch).toHaveBeenCalledTimes(1);
  });

  it('the same id with a different request is a conflict, and does not run', async () => {
    await connected();
    await control.request(TARGET, { method: 'POST', path: '/p', body: '{"a":1}' }, { requestId: 'same' });
    const conflict = await control.request(TARGET, { method: 'POST', path: '/p', body: '{"a":2}' }, { requestId: 'same' });
    expect(conflict.status).toBe(409);
    expect(JSON.parse(conflict.body.toString())).toMatchObject({ error: 'request_conflict' });
    expect(dispatch).toHaveBeenCalledTimes(1);
  });

  it('a retry while the original is still running waits for it, and it runs once', async () => {
    const { targetWs } = await connected();
    let release!: () => void;
    handler = async () => { await new Promise<void>((resolve) => { release = resolve; }); return ok({ done: true }); };
    targetWs.deliver({ v: 1, type: 'request', id: 'slow', method: 'POST', path: '/p', body: '{}' });
    await flush();
    // The old connection is gone; the original keeps running on the target.
    control.closeFor(REQUESTER, 'out');
    control.closeFor(TARGET, 'in');
    await flush();
    await connected();
    const retry = control.request(TARGET, { method: 'POST', path: '/p', body: '{}' }, { requestId: 'slow' });
    await flush();
    release();
    expect(JSON.parse((await retry).body.toString())).toEqual({ done: true });
    expect(dispatch).toHaveBeenCalledTimes(1);
  });

  it('reads are not remembered: the same id runs again', async () => {
    await connected();
    await control.request(TARGET, { method: 'GET', path: '/a' }, { requestId: 'g' });
    await control.request(TARGET, { method: 'GET', path: '/a' }, { requestId: 'g' });
    expect(dispatch).toHaveBeenCalledTimes(2);
    expect(control._seenSizeForTesting()).toBe(0);
  });

  it('an answer too large to keep goes out once; a retry is told it cannot be replayed, and nothing runs again', async () => {
    await connected();
    const big = Buffer.alloc(control.SEEN_RETAIN_MAX_BYTES + 10, 0x61);
    handler = async () => ({ status: 200, headers: {}, body: big });
    const first = await control.request(TARGET, { method: 'POST', path: '/p', body: '{}' }, { requestId: 'big' });
    expect(first.body.length).toBe(big.length);
    await expect(control.request(TARGET, { method: 'POST', path: '/p', body: '{}' }, { requestId: 'big' })).rejects.toMatchObject({ code: 'replay_unavailable', indeterminate: true });
    expect(dispatch).toHaveBeenCalledTimes(1);
  });

  it('remembers a finished request for a limited time', async () => {
    let now = 1_000_000;
    const cache = new control.SeenCache(() => now);
    const principal = { fingerprint: REQUESTER, pin: REQUESTER_PIN };
    const first = cache.begin(control.SeenCache.key(principal, 'x'), REQUESTER, 'd');
    expect(first.kind).toBe('new');
    if (first.kind === 'new') first.finish({ kind: 'error', code: 'cancelled' });
    expect(cache.begin(control.SeenCache.key(principal, 'x'), REQUESTER, 'd').kind).toBe('same');
    now += control.SEEN_TTL_MS + 1;
    expect(cache.begin(control.SeenCache.key(principal, 'x'), REQUESTER, 'd').kind).toBe('new');
  });

  it('keys by the requester and its certificate: another peer or a new pin never gets an earlier answer', () => {
    const cache = new control.SeenCache();
    const first = cache.begin(control.SeenCache.key({ fingerprint: REQUESTER, pin: REQUESTER_PIN }, 'x'), REQUESTER, 'd');
    if (first.kind === 'new') first.finish({ kind: 'error', code: 'cancelled' });
    expect(cache.begin(control.SeenCache.key({ fingerprint: REQUESTER, pin: 'BB:BB:BB:02' }, 'x'), REQUESTER, 'd').kind).toBe('new');
    expect(cache.begin(control.SeenCache.key({ fingerprint: 'c0:c0', pin: REQUESTER_PIN }, 'x'), 'c0:c0', 'd').kind).toBe('new');
  });

  it('keeps a bounded number per requester, dropping the oldest finished first', () => {
    const cache = new control.SeenCache();
    const key = (i: number) => control.SeenCache.key({ fingerprint: REQUESTER, pin: REQUESTER_PIN }, `k${i}`);
    for (let i = 0; i < control.SEEN_MAX_PER_PEER + 5; i++) {
      const slot = cache.begin(key(i), REQUESTER, 'd');
      if (slot.kind === 'new') slot.finish({ kind: 'error', code: 'cancelled' });
    }
    expect(cache.size).toBe(control.SEEN_MAX_PER_PEER);
    expect(cache.begin(key(0), REQUESTER, 'd').kind).toBe('new');
  });

  it('forgets a revoked requester', async () => {
    await connected();
    await control.request(TARGET, { method: 'POST', path: '/p', body: '{}' }, { requestId: 'r' });
    expect(control._seenSizeForTesting()).toBe(1);
    control.closeFor(REQUESTER, 'both', true);
    expect(control._seenSizeForTesting()).toBe(0);
  });

  it('forgets every remembered request when the server stops', async () => {
    await connected();
    await control.request(TARGET, { method: 'POST', path: '/p', body: '{}' }, { requestId: 'before-stop' });
    expect(control._seenSizeForTesting()).toBe(1);
    control.setControlTarget(null);
    expect(control._seenSizeForTesting()).toBe(0);
    installServer();
    await connected();
    await control.request(TARGET, { method: 'POST', path: '/p', body: '{}' }, { requestId: 'before-stop' });
    expect(dispatch).toHaveBeenCalledTimes(2);
  });

  it('refuses a second request with an id already in flight on the connection', async () => {
    await connected();
    handler = async () => { await new Promise(() => {}); return ok({}); };
    void control.request(TARGET, { method: 'GET', path: '/a' }, { requestId: 'dup' }).catch(() => {});
    await expect(control.request(TARGET, { method: 'GET', path: '/a' }, { requestId: 'dup' })).rejects.toMatchObject({ code: 'duplicate_id', indeterminate: false });
  });
});

describe('private watch disposal fresh dispatch', () => {
  const path = '/api/v1/file-watches/watch';
  beforeEach(() => installServer({ isWatchDisposal: request => request.method === 'DELETE' && request.path === path }));
  it('never retains a watch disposal result; repeated ids recheck the current private owner while other POST/DELETE keep their receipts', async () => {
    await connected(); let originalOwner = true;
    handler = async () => originalOwner ? ok({ version: 1 }) : ok({ error: 'watch_unavailable' }, 404);
    expect((await control.request(TARGET, { method: 'DELETE', path }, { requestId: 'watch-dispose' })).status).toBe(200);
    expect((await control.request(TARGET, { method: 'DELETE', path }, { requestId: 'watch-dispose' })).status).toBe(200);
    expect(control._seenSizeForTesting()).toBe(0);
    originalOwner = false;
    const retired = await control.request(TARGET, { method: 'DELETE', path }, { requestId: 'watch-dispose' });
    expect(retired.status).toBe(404); expect(retired.body.toString()).toBe('{"error":"watch_unavailable"}'); expect(dispatch).toHaveBeenCalledTimes(3);
    for (const request of [{ method: 'POST', path }, { method: 'DELETE', path: '/ordinary' }]) {
      await control.request(TARGET, request, { requestId: request.method }); await control.request(TARGET, request, { requestId: request.method });
    }
    expect(dispatch).toHaveBeenCalledTimes(5); expect(control._seenSizeForTesting()).toBe(2);
  });
  it('cancels an in-flight watch disposal as a fresh dispatch without retaining an answer or replaying work', async () => {
    await connected(); let cancelled!: Promise<void>;
    handler = async (_p, _r, ctx) => {
      cancelled = new Promise<void>(resolve => ctx.signal.addEventListener('abort', () => resolve(), { once: true }));
      await cancelled; return ok({ version: 1 });
    };
    const controller = new AbortController(), result = control.request(TARGET, { method: 'DELETE', path }, { requestId: 'cancel-dispose', signal: controller.signal });
    const refused = expect(result).rejects.toMatchObject({ code: 'cancelled' }); await flush(); controller.abort(); await refused; await cancelled; await flush();
    expect(control._seenSizeForTesting()).toBe(0); expect(dispatch).toHaveBeenCalledTimes(1);
  });
});

describe('reverse watch poll budget on the real control dispatcher', () => {
  it('admits unrelated GET and watch DELETE with sixteen open watches, and queued polls advance fairly', async () => {
    installServer({ isWatchDisposal: request => request.method === 'DELETE' && /^\/api\/v1\/file-watches\/[^/]+$/.test(request.path) });
    await connected();
    const tickets: Array<{ version: 1; watch: string; generation: string; token: string }> = [];
    const waiting: Array<{ watch: string; release(): void }> = [], polled: string[] = [], disposed: string[] = [];
    handler = async (_principal, request, ctx) => {
      if (request.method === 'POST') { const ticket = { version: 1 as const, watch: randomUUID(), generation: randomUUID(), token: 'a'.repeat(64) }; tickets.push(ticket); return ok(ticket); }
      if (request.path === '/unrelated') return ok({ admitted: true });
      const id = request.path.split('/')[4], ticket = tickets.find(ticket => ticket.watch === id)!;
      if (request.method === 'DELETE') { disposed.push(id); return ok({ version: 1 }); }
      polled.push(id);
      return new Promise(resolve => {
        const finish = () => resolve(ok({ version: 1, watch: id, generation: ticket.generation, sequence: 0, state: 'active', events: [] }));
        waiting.push({ watch: id, release: finish }); ctx.signal.addEventListener('abort', finish, { once: true });
      });
    };
    let live = true;
    const client = new RemoteFileWatchClient({
      capture: () => ({ token: 'private-test-scope', via: 'reverse', current: () => live, onRetired: () => () => {} }),
      request: async (_host, method, path, body, headers, signal) => {
        const result = await control.request(TARGET, { method, path, headers, ...(body !== undefined && { body: JSON.stringify(body) }) }, { signal });
        return JSON.parse(result.body.toString());
      },
    });
    try {
      for (let i = 0; i < 16; i++) await client.start(i < 8 ? 1 : 2, TARGET, 'watch-' + i, { version: 1, target: { projectId: 'project' }, glob: '**/*' }, () => {}, () => true);
      await flush(); expect(tickets).toHaveLength(16); expect(polled).toHaveLength(4);
      expect(JSON.parse((await control.request(TARGET, { method: 'GET', path: '/unrelated' })).body.toString())).toEqual({ admitted: true });
      expect((await control.request(TARGET, { method: 'DELETE', path: `/api/v1/file-watches/${tickets[15].watch}` })).status).toBe(200);
      expect(disposed).toEqual([tickets[15].watch]);
      for (let round = 0; round < 3; round++) {
        waiting.splice(0, 4).forEach(poll => poll.release()); await flush();
        expect(polled.slice(round * 4 + 4, round * 4 + 8)).toEqual(tickets.slice(round * 4 + 4, round * 4 + 8).map(ticket => ticket.watch));
      }
      expect(new Set(polled).size).toBe(16);
    } finally { live = false; client.retireWindow(1); client.retireWindow(2); await flush(); }
  });
});

describe('guarded group write response non-retention', () => {
  const write = { method: 'POST', path: '/api/v1/network/group-projects/write', body: '{"v":1,"writes":[]}' };
  let lifetime: number;
  beforeEach(() => {
    lifetime = 1;
    installServer({ isGuardedGroupWriteRequest: request => request.method === write.method && request.path === write.path });
    handler = async (_principal, request) => {
      if (request.path !== write.path) return ok({ receipt: 'ordinary-' + request.path });
      const original = lifetime;
      return { ...ok({ value: 'PRIVATE_GROUP_OUTCOME' }), assertRecoveryCurrent: () => { if (lifetime !== original) throw new Error('retired'); } };
    };
  });

  it('delivers only the original answer, stores no body or closure and preserves unrelated receipts', async () => {
    const { targetWs } = await connected(['request', 'bulk']);
    const result = await control.request(TARGET, write, { requestId: 'group-original' });
    expect(JSON.parse(result.body.toString())).toEqual({ value: 'PRIVATE_GROUP_OUTCOME' });
    expect(await control._seenShapeForTesting({ fingerprint: REQUESTER, pin: REQUESTER_PIN }, write, 'group-original')).toEqual(['kind']);
    await expect(control.request(TARGET, write, { requestId: 'group-original' })).rejects.toMatchObject({ code: 'replay_unavailable', indeterminate: true });
    const conflict = await control.request(TARGET, { ...write, body: '{}' }, { requestId: 'group-original' });
    expect(conflict.status).toBe(409);
    expect(sentOfType(targetWs, 'bulk')).toEqual([]);
    for (const kind of ['sync', 'changed', 'create']) {
      const ordinary = { ...write, path: `/api/v1/network/group-projects/${kind}` };
      const first = await control.request(TARGET, ordinary, { requestId: 'retained-' + kind });
      expect(JSON.parse(first.body.toString())).toEqual({ receipt: 'ordinary-' + ordinary.path });
      expect(await control.request(TARGET, ordinary, { requestId: 'retained-' + kind })).toEqual(first);
      expect(await control._seenShapeForTesting({ fingerprint: REQUESTER, pin: REQUESTER_PIN }, ordinary, 'retained-' + kind)).toEqual(['kind', 'response']);
    }
    expect(dispatch).toHaveBeenCalledTimes(4);
    expect(JSON.stringify(vi.mocked(appLog).mock.calls)).not.toContain('PRIVATE_GROUP_OUTCOME');
  });

  it('refuses a same-link duplicate immediately, waits on another link, and conflicts on a different body', async () => {
    const { targetWs } = await connected();
    let release!: () => void;
    handler = async () => { await new Promise<void>(resolve => { release = resolve; }); return { ...ok({ value: 'PRIVATE_GROUP_OUTCOME' }), assertRecoveryCurrent: () => {} }; };
    const frame = { v: 1, type: 'request', id: 'group-pending', ...write };
    targetWs.deliver(frame); await flush();
    targetWs.deliver(frame); await flush();
    expect(targetWs.sent.filter(message => message.id === frame.id)).toEqual([{ v: 1, type: 'error', id: frame.id, code: 'replay_unavailable' }]);
    targetWs.deliver({ ...frame, body: '{}' }); await flush();
    expect(targetWs.sent.filter(message => message.id === frame.id).at(-1)).toMatchObject({ type: 'response', status: 409 });
    control.closeFor(REQUESTER, 'out'); control.closeFor(TARGET, 'in'); await flush();
    const { targetWs: other } = await connected();
    const retry = control.request(TARGET, write, { requestId: frame.id });
    const denied = expect(retry).rejects.toMatchObject({ code: 'replay_unavailable' });
    await flush(); expect(other.sent.filter(message => message.id === frame.id)).toEqual([]);
    expect(dispatch).toHaveBeenCalledTimes(1);
    release(); await denied;
    expect(other.sent.filter(message => message.id === frame.id)).toEqual([{ v: 1, type: 'error', id: frame.id, code: 'replay_unavailable' }]);
    expect(JSON.stringify(other.sent)).not.toContain('PRIVATE_GROUP_OUTCOME');
    expect(dispatch).toHaveBeenCalledTimes(1);
  });

  it('withholds a completed answer if the original pairing retires at actual socket publication', async () => {
    const { targetWs } = await connected();
    let effects = 0;
    handler = async () => { const original = lifetime; effects++; return { ...ok({ value: 'PRIVATE_GROUP_OUTCOME' }), assertRecoveryCurrent: () => { if (lifetime !== original) throw new Error('retired'); } }; };
    let retire = true;
    Object.defineProperty(targetWs, 'bufferedAmount', { get: () => { if (retire) { retire = false; lifetime++; } return 0; } });
    await expect(control.request(TARGET, write, { requestId: 'group-retired' })).rejects.toMatchObject({ code: 'authorization_revoked' });
    expect(effects).toBe(1); // The prior modeled effect is not rewritten as a refusal.
    expect(JSON.stringify(targetWs.sent)).not.toContain('PRIVATE_GROUP_OUTCOME');
    await expect(control.request(TARGET, write, { requestId: 'group-retired' })).rejects.toMatchObject({ code: 'replay_unavailable' });
    expect(effects).toBe(1);
  });

  it('does not log a private native error or re-dispatch an unknown write', async () => {
    await connected();
    handler = async () => { throw new Error('PRIVATE_GROUP_NATIVE_ERROR'); };
    expect((await control.request(TARGET, write, { requestId: 'group-unknown' })).status).toBe(500);
    await expect(control.request(TARGET, write, { requestId: 'group-unknown' })).rejects.toMatchObject({ code: 'replay_unavailable' });
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(vi.mocked(appLog).mock.calls)).not.toContain('PRIVATE_GROUP_NATIVE_ERROR');
  });

  it('admits a fresh authorized dispatch after the existing TTL (native deduplication is separately required)', async () => {
    // SeenCache captures its clock at module creation. Install the fixture
    // clock before importing this independent real transport instance.
    const now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
    vi.resetModules();
    const fresh = await import('./annex-control');
    fresh.setControlTarget({ authorize: caller => authorize(caller, deps), stillAuthorized: principal => stillAuthorized(principal, deps),
      dispatch, isGuardedGroupWriteRequest: request => request.method === write.method && request.path === write.path });
    fresh.setInboundAuthority({ accept: () => ({ ok: false, status: 401, error: 'unauthorized', message: '' }), stillAllowed: () => true });
    const requesterWs = new FakeSocket(), targetWs = new FakeSocket(); requesterWs.peer = targetWs; targetWs.peer = requesterWs;
    fresh._attachForTesting(requesterWs as never, TARGET, TARGET_PIN, 'in'); fresh._attachForTesting(targetWs as never, REQUESTER, REQUESTER_PIN, 'out');
    fresh._sendHelloForTesting(REQUESTER); await flush();
    try {
      await fresh.request(TARGET, write, { requestId: 'group-expired' });
      await expect(fresh.request(TARGET, write, { requestId: 'group-expired' })).rejects.toMatchObject({ code: 'replay_unavailable' });
      clock.mockReturnValue(now + fresh.SEEN_TTL_MS + 1);
      expect((await fresh.request(TARGET, write, { requestId: 'group-expired' })).status).toBe(200);
    } finally { fresh.resetControlForTests(); clock.mockRestore(); }
    expect(dispatch).toHaveBeenCalledTimes(2);
  });
});

describe('opted-in private instruction view/review publication', () => {
  const view = { method: 'GET', path: '/api/v1/projects/p/agents/a/instructions' };
  const review = { method: 'POST', path: view.path + '/reviews', body: '{"revision":"original","content":"inert proposal"}' };
  const secret = 'INERT_PRIVATE_INSTRUCTION_TEXT';
  let lifetime: number;
  beforeEach(() => {
    lifetime = 1; vi.mocked(appLog).mockClear();
    // In production only the server's matched, typed route metadata supplies this predicate.
    installServer({ isGuardedPrivateReadRequest: request => request.method === view.method && request.path === view.path
      || request.method === review.method && request.path === review.path });
    handler = async () => {
      const original = lifetime;
      return { ...ok({ content: secret }), assertRecoveryCurrent: () => { if (lifetime !== original) throw new Error('retired private receipt'); } };
    };
  });
  it('dispatches the same GET id fresh, preserves the original assertion and never offers private bulk', async () => {
    const { targetWs } = await connected(['request', 'bulk']);
    const assertion = vi.fn();
    handler = async () => ({ ...ok({ content: secret + 'x'.repeat(BULK_CHUNK_BYTES) }), assertRecoveryCurrent: assertion });
    const first = await control.request(TARGET, view, { requestId: 'fresh-private-get' });
    expect(JSON.parse(first.body.toString()).content).toContain(secret);
    expect(await control._seenShapeForTesting({ fingerprint: REQUESTER, pin: REQUESTER_PIN }, view, 'fresh-private-get')).toBeNull();
    const next = await control.request(TARGET, view, { requestId: 'fresh-private-get' });
    expect(next).toEqual(first); expect(dispatch).toHaveBeenCalledTimes(2); expect(assertion).toHaveBeenCalledTimes(2);
    expect(sentOfType(targetWs, 'bulk')).toEqual([]);
  });
  it('delivers a review only once and retains neither private bytes nor its publication closure', async () => {
    const { targetWs } = await connected(['request', 'bulk']);
    expect(JSON.parse((await control.request(TARGET, review, { requestId: 'private-review' })).body.toString())).toEqual({ content: secret });
    expect(await control._seenShapeForTesting({ fingerprint: REQUESTER, pin: REQUESTER_PIN }, review, 'private-review')).toEqual(['kind']);
    lifetime++; // Equal PIN, retired effective lifetime: spent transport history still holds no body.
    await expect(control.request(TARGET, review, { requestId: 'private-review' })).rejects.toMatchObject({ code: 'replay_unavailable' });
    expect(dispatch).toHaveBeenCalledTimes(1); expect(sentOfType(targetWs, 'bulk')).toEqual([]);
  });
  it('withholds a same-link concurrent duplicate while the original authorized requester alone gets private text', async () => {
    const { targetWs } = await connected(); let release!: () => void;
    handler = async () => { await new Promise<void>(resolve => { release = resolve; }); return { ...ok({ content: secret }), assertRecoveryCurrent: () => {} }; };
    const frame = { v: 1, type: 'request', id: 'pending-private-review', ...review };
    targetWs.deliver(frame); await flush(); targetWs.deliver(frame); await flush();
    expect(targetWs.sent.filter(message => message.id === frame.id)).toEqual([{ v: 1, type: 'error', id: frame.id, code: 'replay_unavailable' }]);
    expect(JSON.stringify(targetWs.sent)).not.toContain(secret); expect(dispatch).toHaveBeenCalledTimes(1);
    release(); await flush();
    const replies = targetWs.sent.filter(message => message.id === frame.id);
    expect(replies.filter(message => message.type === 'response')).toHaveLength(1);
    expect(JSON.stringify(replies)).toContain(secret);
    await expect(control.request(TARGET, review, { requestId: frame.id })).rejects.toMatchObject({ code: 'replay_unavailable' });
    expect(dispatch).toHaveBeenCalledTimes(1);
  });
  it('waits for an in-flight review across links then returns replay_unavailable without its text', async () => {
    const { targetWs } = await connected(); let release!: () => void;
    handler = async () => { await new Promise<void>(resolve => { release = resolve; }); return { ...ok({ content: secret }), assertRecoveryCurrent: () => {} }; };
    const frame = { v: 1, type: 'request', id: 'cross-link-private-review', ...review };
    targetWs.deliver(frame); await flush();
    control.closeFor(REQUESTER, 'out'); control.closeFor(TARGET, 'in'); await flush();
    const { targetWs: other } = await connected();
    const duplicate = control.request(TARGET, review, { requestId: frame.id });
    const denied = expect(duplicate).rejects.toMatchObject({ code: 'replay_unavailable' });
    await flush(); expect(other.sent.filter(message => message.id === frame.id)).toEqual([]);
    release(); await denied;
    expect(other.sent.filter(message => message.id === frame.id)).toEqual([{ v: 1, type: 'error', id: frame.id, code: 'replay_unavailable' }]);
    expect(JSON.stringify(other.sent)).not.toContain(secret); expect(dispatch).toHaveBeenCalledTimes(1);
  });
  it.each(['pairing', 'file', 'ancestor'] as const)('withholds private GET bytes when its %s receipt retires at the actual final socket send', async kind => {
    const { targetWs } = await connected(); let retire = true;
    const receipts = { pairing: 1, file: 1, ancestor: 1 }, before = { ...receipts };
    handler = async () => ({ ...ok({ content: secret }), assertRecoveryCurrent: () => {
      if (Object.keys(receipts).some(key => receipts[key as keyof typeof receipts] !== before[key as keyof typeof before])) throw new Error('Retired original publication receipt');
    } });
    Object.defineProperty(targetWs, 'bufferedAmount', { get: () => { if (retire) { retire = false; receipts[kind]++; } return 0; } });
    await expect(control.request(TARGET, view, { requestId: 'retired-' + kind })).rejects.toMatchObject({ code: 'authorization_revoked' });
    expect(JSON.stringify(targetWs.sent)).not.toContain(secret);
    expect(control._activeRunsForTesting(REQUESTER, REQUESTER_PIN)).toBe(0);
    handler = async () => ({ ...ok({ fresh: true }), assertRecoveryCurrent: () => {} });
    expect(JSON.parse((await control.request(TARGET, view, { requestId: 'retired-' + kind })).body.toString())).toEqual({ fresh: true });
    expect(dispatch).toHaveBeenCalledTimes(2);
  });
  it.each([view, review])('withholds all private bytes when $method completes without its required publication assertion', async request => {
    const { targetWs } = await connected(); handler = async () => ok({ content: secret });
    await expect(control.request(TARGET, request, { requestId: 'missing-assertion' })).rejects.toMatchObject({ code: 'authorization_revoked' });
    expect(JSON.stringify(targetWs.sent)).not.toContain(secret);
  });
  it('records only a fixed safe private failure code while ordinary failure logging keeps its old behavior', async () => {
    const { targetWs } = await connected();
    handler = async () => { throw new Error('INERT_PRIVATE_NATIVE_ERROR_MESSAGE_AND_STACK'); };
    expect((await control.request(TARGET, view)).status).toBe(500);
    expect(JSON.stringify(targetWs.sent)).not.toContain('INERT_PRIVATE_NATIVE_ERROR_MESSAGE_AND_STACK');
    expect(JSON.stringify(vi.mocked(appLog).mock.calls)).not.toContain('INERT_PRIVATE_NATIVE_ERROR_MESSAGE_AND_STACK');
    expect(vi.mocked(appLog)).toHaveBeenCalledWith('core:annex', 'error', 'A reverse private read failed', { meta: { fingerprint: REQUESTER, method: 'GET', code: 'private_read_failed' } });
    handler = async () => { throw new Error('ordinary failure still diagnosed'); };
    expect((await control.request(TARGET, { method: 'GET', path: '/ordinary-failure' })).status).toBe(500);
    expect(JSON.stringify(vi.mocked(appLog).mock.calls)).toContain('ordinary failure still diagnosed');
  });
  it('keeps an unclassified duplicate_id and ordinary completed receipt unchanged', async () => {
    const { targetWs } = await connected(); let release!: () => void;
    const ordinary = { method: 'POST', path: '/ordinary-operation', body: '{}' };
    handler = async () => { await new Promise<void>(resolve => { release = resolve; }); return ok({ receipt: 'ordinary' }); };
    const frame = { v: 1, type: 'request', id: 'ordinary-pending', ...ordinary };
    targetWs.deliver(frame); await flush(); targetWs.deliver(frame); await flush();
    expect(targetWs.sent.filter(message => message.id === frame.id)).toEqual([{ v: 1, type: 'error', id: frame.id, code: 'duplicate_id' }]);
    release(); await flush();
    expect(JSON.parse((await control.request(TARGET, ordinary, { requestId: frame.id })).body.toString())).toEqual({ receipt: 'ordinary' });
    expect(await control._seenShapeForTesting({ fingerprint: REQUESTER, pin: REQUESTER_PIN }, ordinary, frame.id)).toEqual(['kind', 'response']);
    expect(dispatch).toHaveBeenCalledTimes(1);
  });
  it('never places an asserted handler result in a completed seen slot even without early route classification', async () => {
    await connected(); const ordinary = { method: 'POST', path: '/unclassified-asserted-result', body: '{}' };
    // The early predicate is required for private publication. This safe body isolates the
    // additional retention-helper invariant without assigning a new private route.
    handler = async () => ({ ...ok({ value: 'safe retention probe' }), assertRecoveryCurrent: () => {} });
    expect((await control.request(TARGET, ordinary, { requestId: 'asserted-retention' })).status).toBe(200);
    expect(await control._seenShapeForTesting({ fingerprint: REQUESTER, pin: REQUESTER_PIN }, ordinary, 'asserted-retention')).toEqual(['kind']);
    await expect(control.request(TARGET, ordinary, { requestId: 'asserted-retention' })).rejects.toMatchObject({ code: 'replay_unavailable' });
    expect(dispatch).toHaveBeenCalledTimes(1);
  });
  it('cancels a private GET, releases its run and withholds a late completed private body', async () => {
    const { targetWs } = await connected(); let release!: () => void;
    const assertion = vi.fn(); let originalContext: control.DispatchContext | undefined;
    handler = async (_principal, _request, ctx) => {
      originalContext = ctx; await new Promise<void>(resolve => { release = resolve; });
      return { ...ok({ content: secret }), assertRecoveryCurrent: assertion };
    };
    const cancellation = new AbortController();
    const result = control.request(TARGET, view, { requestId: 'cancel-private', signal: cancellation.signal });
    const refused = expect(result).rejects.toMatchObject({ code: 'cancelled' });
    await flush(); cancellation.abort(); await refused; await flush();
    expect(originalContext?.signal.aborted).toBe(true); expect(originalContext?.deadline.aborted).toBe(true);
    release(); await flush();
    expect(control._activeRunsForTesting(REQUESTER, REQUESTER_PIN)).toBe(0);
    expect(assertion).not.toHaveBeenCalled(); expect(JSON.stringify(targetWs.sent)).not.toContain(secret);
    expect(await control._seenShapeForTesting({ fingerprint: REQUESTER, pin: REQUESTER_PIN }, view, 'cancel-private')).toBeNull();
  });
});

describe('recovery response non-retention (#4007)', () => {
  const recovery = { method: 'POST', path: '/api/v1/annex/pairing/recovery', body: '{"version":1,"action":"allow-pairing"}' };
  const secret = 'INERT_RECOVERY_SECRET';
  let lifetime: number;
  beforeEach(() => {
    lifetime = 1;
    installServer({ isPairingRecoveryRequest: request => request.method === recovery.method && request.path === recovery.path });
    handler = async () => {
      const original = lifetime;
      return { ...ok({ code: secret }), assertRecoveryCurrent: () => { if (lifetime !== original) throw new Error('retired'); } };
    };
  });
  it('delivers only the original answer; completed slots contain neither response nor publication closure', async () => {
    await connected();
    const first = await control.request(TARGET, recovery, { requestId: 'recovery' });
    expect(JSON.parse(first.body.toString())).toEqual({ code: secret });
    expect(await control._seenShapeForTesting({ fingerprint: REQUESTER, pin: REQUESTER_PIN }, recovery, 'recovery')).toEqual(['kind']);
    await expect(control.request(TARGET, recovery, { requestId: 'recovery' })).rejects.toMatchObject({ code: 'replay_unavailable', indeterminate: true });
    lifetime++; // Same certificate/PIN, different effective pairing lifetime.
    await expect(control.request(TARGET, recovery, { requestId: 'recovery' })).rejects.toMatchObject({ code: 'replay_unavailable' });
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(vi.mocked(appLog).mock.calls)).not.toContain(secret);
    const conflict = await control.request(TARGET, { ...recovery, body: '{}' }, { requestId: 'recovery' });
    expect(conflict.status).toBe(409); expect(JSON.parse(conflict.body.toString()).error).toBe('request_conflict');
    expect((await control.request(TARGET, recovery, { requestId: 'explicit-reopen' })).status).toBe(200);
    expect(dispatch).toHaveBeenCalledTimes(2);
  });
  it('concurrent duplicates on the original link and after reconnect never receive the first secret or reissue', async () => {
    const { targetWs } = await connected();
    let release!: () => void;
    handler = async () => { await new Promise<void>(resolve => { release = resolve; }); return { ...ok({ code: secret }), assertRecoveryCurrent: () => {} }; };
    const frame = { v: 1, type: 'request', id: 'pending-recovery', ...recovery };
    targetWs.deliver(frame); await flush(); targetWs.deliver(frame); await flush();
    expect(targetWs.sent.filter(m => m.id === frame.id)).toEqual([{ v: 1, type: 'error', id: frame.id, code: 'replay_unavailable' }]);
    control.closeFor(REQUESTER, 'out'); control.closeFor(TARGET, 'in'); await flush(); await connected();
    const retry = control.request(TARGET, recovery, { requestId: frame.id });
    const denied = expect(retry).rejects.toMatchObject({ code: 'replay_unavailable' });
    await flush(); expect(dispatch).toHaveBeenCalledTimes(1); release(); await denied;
    expect(await control._seenShapeForTesting({ fingerprint: REQUESTER, pin: REQUESTER_PIN }, recovery, frame.id)).toEqual(['kind']);
  });
  it('rechecks original authority after serialization immediately before socket publication', async () => {
    const { targetWs } = await connected();
    let retire = true;
    Object.defineProperty(targetWs, 'bufferedAmount', { get: () => { if (retire) { retire = false; lifetime++; } return 0; } });
    await expect(control.request(TARGET, recovery, { requestId: 'retired' })).rejects.toMatchObject({ code: 'authorization_revoked' });
    expect(JSON.stringify(targetWs.sent)).not.toContain(secret);
    await expect(control.request(TARGET, recovery, { requestId: 'retired' })).rejects.toMatchObject({ code: 'replay_unavailable' });
    expect(dispatch).toHaveBeenCalledTimes(1);
  });
  it('unknown issuance never reissues, while unrelated mutation receipts retain their exact original response', async () => {
    await connected(); handler = async () => { throw new Error('inert failure'); };
    expect((await control.request(TARGET, recovery, { requestId: 'unknown' })).status).toBe(500);
    await expect(control.request(TARGET, recovery, { requestId: 'unknown' })).rejects.toMatchObject({ code: 'replay_unavailable' });
    expect(dispatch).toHaveBeenCalledTimes(1);
    handler = async () => ok({ receipt: 'unchanged' });
    const ordinary = { method: 'POST', path: '/api/v1/mobile/commands', body: '{}' };
    const first = await control.request(TARGET, ordinary, { requestId: 'ordinary' });
    const retry = await control.request(TARGET, ordinary, { requestId: 'ordinary' });
    expect(retry).toEqual(first); expect(dispatch).toHaveBeenCalledTimes(2);
    expect(await control._seenShapeForTesting({ fingerprint: REQUESTER, pin: REQUESTER_PIN }, ordinary, 'ordinary')).toEqual(['kind', 'response']);
  });
  it('expired IDs require fresh authorization before any new issuance', async () => {
    await connected(); await control.request(TARGET, recovery, { requestId: 'expired' });
    const now = Date.now(); const clock = vi.spyOn(Date, 'now').mockReturnValue(now + control.SEEN_TTL_MS + 1);
    try {
      world.peer = undefined;
      expect((await control.request(TARGET, recovery, { requestId: 'expired' })).status).toBe(401);
      expect(dispatch).toHaveBeenCalledTimes(1);
    } finally { clock.mockRestore(); }
  });
});

describe('cancellation, timeouts and indeterminate outcomes', () => {
  it('cancelling sends cancel, aborts the handler, and a non-read request is indeterminate', async () => {
    const { requesterWs, targetWs } = await connected();
    let signal: AbortSignal | undefined;
    handler = async (_p, _r, ctx) => { signal = ctx.signal; await new Promise(() => {}); return ok({}); };
    const abort = new AbortController();
    const pending = control.request(TARGET, { method: 'POST', path: '/api/v1/projects/p/git/push', body: '{}' }, { signal: abort.signal });
    await flush();
    abort.abort();
    await expect(pending).rejects.toMatchObject({ code: 'cancelled', indeterminate: true });
    expect(sentOfType(requesterWs, 'cancel')).toHaveLength(1);
    await flush();
    expect(signal?.aborted).toBe(true);
    // The target sends nothing for a cancelled request.
    expect(sentOfType(targetWs, 'response')).toEqual([]);
    expect(sentOfType(targetWs, 'error')).toEqual([]);
  });

  it('a cancelled read is not indeterminate', async () => {
    await connected();
    handler = async () => { await new Promise(() => {}); return ok({}); };
    const abort = new AbortController();
    const pending = control.request(TARGET, { method: 'GET', path: '/api/v1/projects/p/git/diff' }, { signal: abort.signal });
    await flush();
    abort.abort();
    await expect(pending).rejects.toMatchObject({ code: 'cancelled', indeterminate: false });
  });

  it('cancel after completion is a no-op, and cancel for an unknown id too', async () => {
    const { targetWs } = await connected();
    const result = await control.request(TARGET, { method: 'POST', path: '/p', body: '{}' }, { requestId: 'done' });
    expect(result.status).toBe(200);
    targetWs.deliver({ v: 1, type: 'cancel', id: 'done' });
    targetWs.deliver({ v: 1, type: 'cancel', id: 'never-sent' });
    await flush();
    expect(targetWs.closed).toBeNull();
    expect(control.hasReverseLink(TARGET)).toBe(true);
  });

  it('a request cancelled on the requester still runs to its end on the target, so a retry learns what happened', async () => {
    await connected();
    let release!: () => void;
    let runs = 0;
    handler = async () => { runs++; await new Promise<void>((resolve) => { release = resolve; }); return ok({ applied: true }); };
    const abort = new AbortController();
    const pending = control.request(TARGET, { method: 'POST', path: '/p', body: '{}' }, { signal: abort.signal, requestId: 'apply' });
    await flush();
    abort.abort();
    await expect(pending).rejects.toMatchObject({ code: 'cancelled', indeterminate: true });
    release();
    await flush();
    const retry = await control.request(TARGET, { method: 'POST', path: '/p', body: '{}' }, { requestId: 'apply' });
    expect(JSON.parse(retry.body.toString())).toEqual({ applied: true });
    expect(runs).toBe(1);
  });

  it('closing the connection fails everything waiting as transport_unavailable, indeterminate only for non-reads', async () => {
    await connected();
    handler = async () => { await new Promise(() => {}); return ok({}); };
    const write = control.request(TARGET, { method: 'POST', path: '/p', body: '{}' });
    const read = control.request(TARGET, { method: 'GET', path: '/a' });
    await flush();
    control.closeFor(TARGET, 'in');
    await expect(write).rejects.toMatchObject({ code: 'transport_unavailable', indeterminate: true });
    await expect(read).rejects.toMatchObject({ code: 'transport_unavailable', indeterminate: false });
  });

  it('times out on the requester, sending cancel; a non-read is indeterminate', async () => {
    const { requesterWs } = await connected();
    handler = async () => { await new Promise(() => {}); return ok({}); };
    const pending = control.request(TARGET, { method: 'DELETE', path: '/api/v1/group-projects/g/bulletin/topics/t' }, { timeoutMs: 20 });
    await expect(pending).rejects.toMatchObject({ code: 'timeout', indeterminate: true });
    expect(sentOfType(requesterWs, 'cancel')).toHaveLength(1);
  });

  it('the target bounds how long one request may run, and says so', async () => {
    const { targetWs } = await connected();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    handler = async () => { await new Promise(() => {}); return ok({}); };
    targetWs.deliver({ v: 1, type: 'request', id: 'stuck', method: 'GET', path: '/a' });
    await Promise.resolve();
    vi.advanceTimersByTime(control.TARGET_TIMEOUT_MS + 1);
    vi.useRealTimers();
    await flush();
    expect(sentOfType(targetWs, 'error')).toEqual([{ v: 1, type: 'error', id: 'stuck', code: 'timeout' }]);
  });

  it('an answer that arrives after the requester stopped waiting is dropped', async () => {
    const { requesterWs } = await connected();
    requesterWs.deliver({ v: 1, type: 'response', id: 'nobody-waits', status: 200, headers: {}, body: '', encoding: 'utf8' });
    expect(requesterWs.closed).toBeNull();
  });

  it('an error that says the request never ran is not indeterminate', async () => {
    const { targetWs } = await connected();
    handler = async () => { await new Promise(() => {}); return ok({}); };
    for (let i = 0; i < control.MAX_IN_FLIGHT; i++) targetWs.deliver({ v: 1, type: 'request', id: `fill${i}`, method: 'GET', path: '/a' });
    await flush();
    await expect(control.request(TARGET, { method: 'POST', path: '/p', body: '{}' })).rejects.toMatchObject({ code: 'busy', indeterminate: false });
  });
});

describe('bounds on lingering work, unfinished answers and unread output (#3613 P3 QA)', () => {
  /** A handler that ignores every signal and finishes only when released. */
  function stubborn() {
    const releases: Array<() => void> = [];
    handler = async () => { await new Promise<void>((resolve) => releases.push(resolve)); return ok({ finished: true }); };
    return { releaseAll: () => { for (const r of releases.splice(0)) r(); } };
  }

  it('a cancelled run that ignores its signal keeps its slot: unique POST and cancel cycles hit busy, then free once handlers finish', async () => {
    await connected();
    const { releaseAll } = stubborn();
    for (let i = 0; i < control.MAX_IN_FLIGHT; i++) {
      const abort = new AbortController();
      const pending = control.request(TARGET, { method: 'POST', path: `/p/${i}`, body: '{}' }, { signal: abort.signal });
      await flush();
      abort.abort();
      await expect(pending).rejects.toMatchObject({ code: 'cancelled' });
    }
    expect(control._activeRunsForTesting(REQUESTER, REQUESTER_PIN)).toBe(control.MAX_IN_FLIGHT);
    await expect(control.request(TARGET, { method: 'POST', path: '/p/next', body: '{}' })).rejects.toMatchObject({ code: 'busy', indeterminate: false });
    await expect(control.request(TARGET, { method: 'GET', path: '/read' })).rejects.toMatchObject({ code: 'busy' });
    expect(dispatch).toHaveBeenCalledTimes(control.MAX_IN_FLIGHT);
    releaseAll();
    await flush();
    expect(control._activeRunsForTesting(REQUESTER, REQUESTER_PIN)).toBe(0);
    handler = async () => ok({ ran: true });
    expect((await control.request(TARGET, { method: 'POST', path: '/p/after', body: '{}' })).status).toBe(200);
  });

  it('closing or replacing the connection frees no slot while the old work still runs', async () => {
    const first = await connected();
    const { releaseAll } = stubborn();
    for (let i = 0; i < control.MAX_IN_FLIGHT; i++) void control.request(TARGET, { method: 'POST', path: `/old/${i}`, body: '{}' }).catch(() => {});
    await flush();
    first.requesterWs.close(1000, 'gone');
    await flush();
    await connected();
    await expect(control.request(TARGET, { method: 'POST', path: '/new', body: '{}' })).rejects.toMatchObject({ code: 'busy' });
    releaseAll();
    await flush();
    handler = async () => ok({ ran: true });
    expect((await control.request(TARGET, { method: 'POST', path: '/new-again', body: '{}' })).status).toBe(200);
  });

  it('unfinished entries count toward the remembered bound and are never dropped: at the bound a new non-read is busy', () => {
    const cache = new control.SeenCache();
    const key = (i: number) => control.SeenCache.key({ fingerprint: REQUESTER, pin: REQUESTER_PIN }, `run${i}`);
    const slots = [];
    for (let i = 0; i < control.SEEN_MAX_PER_PEER; i++) slots.push(cache.begin(key(i), REQUESTER, 'd'));
    expect(cache.begin(key(-1), REQUESTER, 'd').kind).toBe('full');
    expect(cache.size).toBe(control.SEEN_MAX_PER_PEER);
    const one = slots[3];
    if (one.kind === 'new') one.finish({ kind: 'error', code: 'cancelled' });
    expect(cache.begin(key(-1), REQUESTER, 'd').kind).toBe('new');
    // The running ones are all still there.
    expect(cache.begin(key(0), REQUESTER, 'd').kind).toBe('same');
  });

  it('a response cut off before end() is never replayed: a retry gets replay_unavailable, indeterminate', async () => {
    await connected();
    handler = async (_p, _r, ctx) => {
      await new Promise<void>((resolve) => ctx.signal.addEventListener('abort', () => resolve(), { once: true }));
      return { status: 200, headers: {}, body: Buffer.alloc(0), complete: false };
    };
    const abort = new AbortController();
    const pending = control.request(TARGET, { method: 'POST', path: '/patch', body: '{}' }, { signal: abort.signal, requestId: 'cut-off' });
    await flush();
    abort.abort();
    await expect(pending).rejects.toMatchObject({ code: 'cancelled', indeterminate: true });
    await flush();
    await expect(control.request(TARGET, { method: 'POST', path: '/patch', body: '{}' }, { requestId: 'cut-off' }))
      .rejects.toMatchObject({ code: 'replay_unavailable', indeterminate: true });
    expect(dispatch).toHaveBeenCalledTimes(1);
  });

  it('a handler that never ends gets timeout at the deadline, and nothing is remembered as an answer', async () => {
    await connected();
    control._setTargetTimeoutForTesting(30);
    handler = async (_p, _r, ctx) => {
      await new Promise<void>((resolve) => ctx.deadline.addEventListener('abort', () => resolve(), { once: true }));
      return { status: 200, headers: {}, body: Buffer.alloc(0), complete: false };
    };
    await expect(control.request(TARGET, { method: 'POST', path: '/never', body: '{}' }, { requestId: 'never-ends' }))
      .rejects.toMatchObject({ code: 'timeout', indeterminate: true });
    await flush();
    await expect(control.request(TARGET, { method: 'POST', path: '/never', body: '{}' }, { requestId: 'never-ends' }))
      .rejects.toMatchObject({ code: 'replay_unavailable', indeterminate: true });
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(control._activeRunsForTesting(REQUESTER, REQUESTER_PIN)).toBe(0);
  });

  it('holds the slot until the route\'s own work settles, even after its answer went out', async () => {
    await connected();
    let finishWork!: () => void;
    const work = new Promise<void>((resolve) => { finishWork = resolve; });
    handler = async () => ({ ...ok({ answered: true }), operations: work });
    expect((await control.request(TARGET, { method: 'POST', path: '/p', body: '{}' })).status).toBe(200);
    expect(control._activeRunsForTesting(REQUESTER, REQUESTER_PIN)).toBe(1);
    finishWork();
    await flush();
    expect(control._activeRunsForTesting(REQUESTER, REQUESTER_PIN)).toBe(0);
  });

  it('closes the connection when the other side stops reading, failing what waits as transport_unavailable', async () => {
    const { targetWs, requesterWs } = await connected();
    targetWs.bufferedAmount = control.CONTROL_SEND_BUFFER_MAX_BYTES;
    await expect(control.request(TARGET, { method: 'POST', path: '/p', body: '{}' })).rejects.toMatchObject({ code: 'transport_unavailable', indeterminate: true });
    expect(targetWs.closed?.code).toBe(CONTROL_CLOSE_BACKLOG);
    expect(requesterWs.readyState).toBe(3);
    // Closed, not dropped: no answer frame was queued past the bound.
    expect(sentOfType(targetWs, 'response')).toEqual([]);
  });

  it('closes as soon as one answer would take the unwritten bytes past the bound', async () => {
    const { targetWs } = await connected();
    targetWs.bufferedAmount = control.CONTROL_SEND_BUFFER_MAX_BYTES - 100;
    handler = async () => ({ status: 200, headers: {}, body: Buffer.alloc(1000, 0x61) });
    await expect(control.request(TARGET, { method: 'GET', path: '/a' })).rejects.toMatchObject({ code: 'transport_unavailable' });
    expect(targetWs.closed?.code).toBe(CONTROL_CLOSE_BACKLOG);
  });

  it('holds a connection\'s answer slot until the answer is written, not just queued', async () => {
    const { targetWs } = await connected();
    targetWs.holdWrites = true;
    for (let i = 0; i < control.MAX_IN_FLIGHT; i++) targetWs.deliver({ v: 1, type: 'request', id: `w${i}`, method: 'GET', path: '/a' });
    await flush();
    expect(sentOfType(targetWs, 'response')).toHaveLength(control.MAX_IN_FLIGHT);
    expect(control._activeRunsForTesting(REQUESTER, REQUESTER_PIN)).toBe(0);
    targetWs.deliver({ v: 1, type: 'request', id: 'one-more', method: 'GET', path: '/a' });
    await flush();
    expect(sentOfType(targetWs, 'error')).toEqual([{ v: 1, type: 'error', id: 'one-more', code: 'busy' }]);
    targetWs.drain();
    targetWs.deliver({ v: 1, type: 'request', id: 'after-drain', method: 'GET', path: '/a' });
    await flush();
    expect(sentOfType(targetWs, 'response').map((m) => m.id)).toContain('after-drain');
  });
});

describe('reverse subscription (P4)', () => {
  function listen() {
    const frames: Array<Record<string, unknown>> = [];
    const ends: string[] = [];
    return { frames, ends, handlers: { onFrame: (f: Record<string, unknown>) => frames.push(f), onEnd: (c: string) => ends.push(c) } };
  }

  it('subscribes as the requester via reverse, and carries each /ws frame as it was serialized, in order', async () => {
    await connected();
    const heard = listen();
    control.subscribe(TARGET, heard.handlers);
    await flush();
    expect(subscribeOnServer).toHaveBeenCalledTimes(1);
    expect(served[0].principal).toEqual({ fingerprint: REQUESTER, pin: REQUESTER_PIN, role: 'member', via: 'reverse' });
    expect(served[0].sink.send('{"type":"snapshot","payload":{"lastSeq":7}}')).toBe(true);
    expect(served[0].sink.send('{"type":"chat:event","payload":{"agentId":"a"},"seq":8}')).toBe(true);
    await flush();
    expect(heard.frames).toEqual([{ type: 'snapshot', payload: { lastSeq: 7 } }, { type: 'chat:event', payload: { agentId: 'a' }, seq: 8 }]);
    expect(heard.ends).toEqual([]);
  });

  it.each([true, false])('offers the snapshot range only when negotiated (%s)', async (supported) => {
    const { requesterWs } = await connected(supported ? ['subscribe', 'snapshot-versions'] : ['subscribe']);
    const range = { min: 2, max: 3 };
    const sub = control.subscribe(TARGET, listen().handlers, range);
    await flush();
    expect(sentOfType(requesterWs, 'subscribe')).toEqual([
      { v: 1, type: 'subscribe', id: sub.id, ...(supported && { snapshotVersions: range }) },
    ]);
    expect(subscribeOnServer).toHaveBeenCalledWith(expect.anything(), expect.anything(), supported ? range : undefined);
  });

  it('sends nothing for a subscription the other side did not agree to', async () => {
    const { requesterWs } = await connected(['request']);
    expect(control.hasReverseLink(TARGET, 'subscribe')).toBe(false);
    expect(() => control.subscribe(TARGET, listen().handlers)).toThrow(expect.objectContaining({ code: 'not_supported' }));
    expect(sentOfType(requesterWs, 'subscribe')).toEqual([]);
  });

  it('a target that agreed to no subscribe answers not_supported and starts nothing', async () => {
    const { targetWs } = await connected(['request']);
    targetWs.deliver({ v: 1, type: 'subscribe', id: 's1' });
    await flush();
    expect(sentOfType(targetWs, 'error')).toEqual([{ v: 1, type: 'error', id: 's1', code: 'not_supported' }]);
    expect(subscribeOnServer).not.toHaveBeenCalled();
  });

  it('one subscription per connection', async () => {
    const { targetWs } = await connected();
    control.subscribe(TARGET, listen().handlers);
    expect(() => control.subscribe(TARGET, listen().handlers)).toThrow(expect.objectContaining({ code: 'busy' }));
    await flush();
    targetWs.deliver({ v: 1, type: 'subscribe', id: 'second' });
    await flush();
    expect(sentOfType(targetWs, 'error')).toEqual([{ v: 1, type: 'error', id: 'second', code: 'busy' }]);
    expect(subscribeOnServer).toHaveBeenCalledTimes(1);
  });

  for (const [name, world_] of [
    ['pending member', { peer: peer({ networkPending: true }) }],
    ['one-to-one controller', { peer: peer({ role: 'controller', kind: undefined }) }],
    ['phone member', { peer: peer({ kind: 'phone' }) }],
    ['removed', {}],
  ] as const) {
    it(`refuses a ${name}, and the server starts nothing`, async () => {
      await connected();
      world = world_ as World;
      const heard = listen();
      control.subscribe(TARGET, heard.handlers);
      await flush();
      expect(heard.ends).toEqual(['authorization_revoked']);
      expect(subscribeOnServer).not.toHaveBeenCalled();
    });
  }

  it('checks every frame: once the subscriber loses access, nothing more goes and the connection closes', async () => {
    const { targetWs } = await connected();
    const heard = listen();
    control.subscribe(TARGET, heard.handlers);
    await flush();
    expect(served[0].sink.send('{"type":"snapshot","payload":{}}')).toBe(true);
    world.peer = undefined;
    expect(served[0].sink.send('{"type":"chat:event","payload":{"secret":true}}')).toBe(false);
    await flush();
    expect(heard.frames).toEqual([{ type: 'snapshot', payload: {} }]);
    expect(heard.ends).toEqual(['authorization_revoked']);
    expect(targetWs.closed?.code).toBe(CONTROL_CLOSE_REVOKED);
    expect(JSON.stringify(targetWs.sent)).not.toContain('secret');
  });

  it('ends a subscription whose frame is too large for the connection, and the subscriber may subscribe again', async () => {
    await connected();
    const heard = listen();
    control.subscribe(TARGET, heard.handlers);
    await flush();
    const big = `{"type":"snapshot","payload":{"x":"${'a'.repeat(CONTROL_FRAME_MAX_BYTES + 128 * 1024)}"}}`;
    expect(served[0].sink.send(big)).toBe(false);
    await flush();
    expect(heard.ends).toEqual(['frame_too_large']);
    control.subscribe(TARGET, listen().handlers);
    await flush();
    expect(subscribeOnServer).toHaveBeenCalledTimes(2);
  });

  it('carries a frame up to the event cap, past the request/response cap', async () => {
    await connected();
    const heard = listen();
    control.subscribe(TARGET, heard.handlers);
    await flush();
    const near = `{"type":"snapshot","payload":{"x":"${'a'.repeat(CONTROL_FRAME_MAX_BYTES - 100)}"}}`;
    expect(served[0].sink.send(near)).toBe(true);
    await flush();
    expect(heard.frames).toHaveLength(1);
  });

  it('the server ending it tells the subscriber why', async () => {
    await connected();
    const heard = listen();
    control.subscribe(TARGET, heard.handlers);
    await flush();
    served[0].sink.end('closed');
    await flush();
    expect(heard.ends).toEqual(['closed']);
    expect(served[0].sink.send('{"type":"snapshot"}')).toBe(false);
  });

  it('unsubscribing stops the server side and is not reported back', async () => {
    await connected();
    const heard = listen();
    const sub = control.subscribe(TARGET, heard.handlers);
    await flush();
    sub.close();
    await flush();
    expect(served[0].close).toHaveBeenCalledTimes(1);
    expect(heard.ends).toEqual([]);
  });

  it('the connection closing ends both sides', async () => {
    await connected();
    const heard = listen();
    control.subscribe(TARGET, heard.handlers);
    await flush();
    control.closeFor(TARGET, 'in');
    await flush();
    expect(served[0].close).toHaveBeenCalledTimes(1);
    expect(heard.ends).toEqual(['transport_unavailable']);
  });

  it('a subscriber that stops reading has its connection closed (4429), not frames dropped', async () => {
    const { targetWs } = await connected();
    const heard = listen();
    control.subscribe(TARGET, heard.handlers);
    await flush();
    targetWs.bufferedAmount = control.CONTROL_SEND_BUFFER_MAX_BYTES;
    expect(served[0].sink.send('{"type":"chat:event","payload":{}}')).toBe(false);
    await flush();
    expect(targetWs.closed?.code).toBe(CONTROL_CLOSE_BACKLOG);
    expect(heard.ends).toEqual(['transport_unavailable']);
    expect(served[0].close).toHaveBeenCalledTimes(1);
  });

  it('a target that serves no stream answers unavailable', async () => {
    control.setControlTarget({ authorize: (caller) => authorize(caller, deps), stillAuthorized: (p) => stillAuthorized(p, deps), dispatch });
    await connected();
    const heard = listen();
    control.subscribe(TARGET, heard.handlers);
    await flush();
    expect(heard.ends).toEqual(['unavailable']);
  });

  it('frames in the wrong direction close the connection', async () => {
    const { requesterWs, targetWs } = await connected();
    requesterWs.deliver({ v: 1, type: 'subscribe', id: 'x' });
    expect(requesterWs.closed?.code).toBe(CONTROL_CLOSE_PROTOCOL);
    const again = await connected();
    again.targetWs.deliver({ v: 1, type: 'event', id: 'x', frame: { type: 'snapshot' } });
    expect(again.targetWs.closed?.code).toBe(CONTROL_CLOSE_PROTOCOL);
    expect(targetWs.readyState).toBe(3);
  });
});

describe('inbound frame caps by type (P4 QA)', () => {
  const pad = (bytes: number) => 'a'.repeat(bytes);

  it('the target refuses a request over 8 MiB and closes 1009, running nothing', async () => {
    const { targetWs } = await connected();
    targetWs.deliver({ v: 1, type: 'request', id: 'big', method: 'POST', path: '/p', body: pad(CONTROL_FRAME_MAX_BYTES + 1) });
    expect(targetWs.closed?.code).toBe(1009);
    await flush();
    expect(dispatch).not.toHaveBeenCalled();
  });

  it('the requester refuses a response over 8 MiB and closes 1009; what waited fails as transport_unavailable', async () => {
    const { requesterWs } = await connected();
    handler = async () => { await new Promise(() => {}); return ok({}); };
    const pending = control.request(TARGET, { method: 'GET', path: '/a' }, { requestId: 'r-big' });
    await flush();
    requesterWs.deliver({ v: 1, type: 'response', id: 'r-big', status: 200, headers: {}, body: pad(CONTROL_FRAME_MAX_BYTES + 1), encoding: 'utf8' });
    expect(requesterWs.closed?.code).toBe(1009);
    await expect(pending).rejects.toMatchObject({ code: 'transport_unavailable' });
  });

  it('the requester takes a subscription event up to the event cap', async () => {
    const { requesterWs } = await connected();
    const frames: unknown[] = [];
    const sub = control.subscribe(TARGET, { onFrame: (f) => frames.push(f), onEnd: () => {} });
    requesterWs.deliver({ v: 1, type: 'event', id: sub.id, frame: { type: 'snapshot', payload: { x: pad(CONTROL_FRAME_MAX_BYTES + 32 * 1024) } } });
    expect(requesterWs.closed).toBeNull();
    expect(frames).toHaveLength(1);
  });

  it('the target refuses even an event-shaped frame over 8 MiB: events only go the other way', async () => {
    const { targetWs } = await connected();
    targetWs.deliver({ v: 1, type: 'event', id: 'x', frame: { type: 'snapshot', payload: { x: pad(CONTROL_FRAME_MAX_BYTES + 32 * 1024) } } });
    expect(targetWs.closed?.code).toBe(1009);
  });
});

describe('reverse /ws control frames over a subscription (P5)', () => {
  const noop = { onFrame: () => {}, onEnd: () => {} };

  it('hands an allowed control frame to the server for the subscription, as /ws text', async () => {
    await connected();
    const sub = control.subscribe(TARGET, noop);
    await flush();
    expect(sub.send({ type: 'pty:input', payload: { agentId: 's1', data: 'ls\r' } })).toBe(true);
    await flush();
    expect(served[0].receive).toHaveBeenCalledWith(JSON.stringify({ type: 'pty:input', payload: { agentId: 's1', data: 'ls\r' } }));
  });

  it('lets the server stop and resume reading only this connection while its terminal input is paced (#3681)', async () => {
    const { targetWs, requesterWs } = await connected();
    const sub = control.subscribe(TARGET, noop);
    await flush();
    const sink = served[0].sink;
    sink.pauseReading!();
    sink.pauseReading!();
    expect(targetWs.pauses).toBe(1);
    expect(requesterWs.pauses).toBe(0);
    sink.resumeReading!();
    sink.resumeReading!();
    expect(targetWs.resumes).toBe(1);
    // Reading never stays stopped after the subscription: the subscriber leaving resumes it.
    sink.pauseReading!();
    sub.close();
    await flush();
    expect(targetWs.resumes).toBe(2);
    sink.pauseReading!();
    expect(targetWs.pauses).toBe(2);
  });

  it('resumes reading when the server ends a paused subscription', async () => {
    const { targetWs } = await connected();
    control.subscribe(TARGET, noop);
    await flush();
    served[0].sink.pauseReading!();
    served[0].sink.end('closed');
    expect(targetWs.resumes).toBe(1);
  });

  it('sends no control frame unless the other side agreed to ws-control, and a target that did not closes on one', async () => {
    const { requesterWs } = await connected(['request', 'subscribe']);
    const sub = control.subscribe(TARGET, noop);
    await flush();
    expect(sub.send({ type: 'pty:input', payload: {} })).toBe(false);
    expect(sentOfType(requesterWs, 'client')).toEqual([]);
    const other = await connected(['request', 'subscribe']);
    control.subscribe(TARGET, noop);
    await flush();
    other.targetWs.deliver({ v: 1, type: 'client', id: 'x', frame: { type: 'pty:input', payload: {} } });
    expect(other.targetWs.closed?.code).toBe(CONTROL_CLOSE_PROTOCOL);
  });

  it('only the /ws control set: anything else is not sent, and a target answers it on the subscription without running it', async () => {
    const { targetWs } = await connected();
    const frames: Array<Record<string, unknown>> = [];
    const sub = control.subscribe(TARGET, { onFrame: (f) => frames.push(f), onEnd: () => {} });
    await flush();
    for (const type of ['telemetry:hello', 'replay', 'mobile:replay', 'made:up']) expect(sub.send({ type })).toBe(false);
    targetWs.deliver({ v: 1, type: 'client', id: sub.id, frame: { type: 'telemetry:hello', payload: {} } });
    targetWs.deliver({ v: 1, type: 'client', id: sub.id, frame: { type: 'replay', since: 0 } });
    await flush();
    expect(served[0].receive).not.toHaveBeenCalled();
    expect(frames).toEqual([
      { type: 'error', payload: { message: 'not_allowed_over_reverse', frameType: 'telemetry:hello' } },
      { type: 'error', payload: { message: 'not_allowed_over_reverse', frameType: 'replay' } },
    ]);
    expect(targetWs.closed).toBeNull();
  });

  it('a subscriber that lost access: its control frame never reaches the server, the subscription ends and the connection closes', async () => {
    const { targetWs } = await connected();
    const ends: string[] = [];
    const sub = control.subscribe(TARGET, { onFrame: () => {}, onEnd: (c) => ends.push(c) });
    await flush();
    world.peer = undefined;
    targetWs.deliver({ v: 1, type: 'client', id: sub.id, frame: { type: 'agent:kill', payload: { agentId: 'a' } } });
    await flush();
    expect(served[0].receive).not.toHaveBeenCalled();
    expect(served[0].close).toHaveBeenCalledTimes(1);
    expect(ends).toEqual(['authorization_revoked']);
    expect(targetWs.closed?.code).toBe(CONTROL_CLOSE_REVOKED);
  });

  it('drops a control frame for a subscription that is not the live one', async () => {
    const { targetWs } = await connected();
    control.subscribe(TARGET, noop);
    await flush();
    targetWs.deliver({ v: 1, type: 'client', id: 'stale', frame: { type: 'pty:input', payload: {} } });
    await flush();
    expect(served[0].receive).not.toHaveBeenCalled();
    expect(targetWs.closed).toBeNull();
  });

  it('a control frame over 8 MiB closes the connection 1009 before it is parsed', async () => {
    const { targetWs } = await connected();
    const sub = control.subscribe(TARGET, noop);
    await flush();
    targetWs.deliver({ v: 1, type: 'client', id: sub.id, frame: { type: 'clipboard:image', payload: { base64: 'a'.repeat(CONTROL_FRAME_MAX_BYTES) } } });
    expect(targetWs.closed?.code).toBe(1009);
    expect(served[0].receive).not.toHaveBeenCalled();
  });
});



describe('binary bulk lane (P6)', () => {
  it.each([0, 1, 65535, 65536, 65537, 3932160])('attachment bytes round trip with digest at size %i', async (size) => {
    const { requesterWs, targetWs } = await connected();
    const bytes = Buffer.alloc(size, 0xff);
    handler = async (_principal, request) => ({ status: 200, headers: {}, body: Buffer.from(request.body ?? '', request.encoding === 'base64' ? 'base64' : 'utf8') });
    const result = await control.request(TARGET, { method: 'POST', path: '/api/v1/mobile/agents/a/attachments', body: bytes });
    expect(result.body.equals(bytes)).toBe(true);
    expect(sentOfType(requesterWs, 'bulk').some((f) => f.op === 'finish')).toBe(true);
    expect(sentOfType(targetWs, 'bulk').some((f) => f.op === 'finish')).toBe(true);
    for (const ws of [requesterWs, targetWs]) for (const f of sentOfType(ws, 'binary')) expect((f.bytes as Buffer).length).toBeLessThanOrEqual(65576);
  });

  it('clipboard at the existing 10 MiB base64 cap travels on bulk for its subscription', async () => {
    const { requesterWs } = await connected();
    const sub = control.subscribe(TARGET, { onFrame: () => {}, onEnd: () => {} });
    await flush();
    const base64 = 'a'.repeat(10 * 1024 * 1024);
    expect(sub.send({ type: 'clipboard:image', payload: { agentId: 'terminal', mimeType: 'image/png', base64 } })).toBe(true);
    await vi.waitFor(() => expect(served[0].receive).toHaveBeenCalledTimes(1));
    expect(JSON.parse(served[0].receive.mock.calls[0][0])).toEqual({ type: 'clipboard:image', payload: { agentId: 'terminal', mimeType: 'image/png', base64 } });
    expect(sentOfType(requesterWs, 'client')).toHaveLength(0);
  });

  it('clipboard over cap is refused before allocating or sending bulk, with the direct error', async () => {
    const { requesterWs } = await connected();
    const onFrame = vi.fn();
    const sub = control.subscribe(TARGET, { onFrame, onEnd: () => {} });
    await flush();
    expect(sub.send({ type: 'clipboard:image', payload: { base64: 'a'.repeat(10 * 1024 * 1024 + 1) } })).toBe(true);
    expect(onFrame).toHaveBeenCalledWith({ type: 'error', payload: { message: 'clipboard:image data exceeds 10MB limit' } });
    expect(sentOfType(requesterWs, 'bulk')).toHaveLength(0);
    expect(served[0].receive).not.toHaveBeenCalled();
  });

  it('full event at 32 MiB and an uncapped text file above it round trip without a JSON body envelope', async () => {
    await connected();
    for (const [path, size] of [['/api/v1/mobile/agents/a/chat/events/1?sessionId=s', 32 * 1024 * 1024], ['/api/v1/agents/a/permissions/r', 32 * 1024 * 1024], ['/api/v1/projects/p/files/read?path=big', 33 * 1024 * 1024]] as const) {
      const bytes = Buffer.alloc(size, 0x80);
      handler = async () => ({ status: 200, headers: {}, body: bytes });
      expect((await control.request(TARGET, { method: 'GET', path })).body.equals(bytes)).toBe(true);
    }
  }, 10_000); // streams three 32-33 MiB bodies through the control transport and compares them byte for byte

  it('bulk waits behind queued control traffic while small requests continue', async () => {
    const { targetWs } = await connected();
    targetWs.bufferedAmount = 256 * 1024;
    handler = async (_p, request) => ({ status: 200, headers: {}, body: request.path === '/large' ? Buffer.alloc(100000) : Buffer.from('ok') });
    const large = control.request(TARGET, { method: 'GET', path: '/large' });
    await flush();
    expect(sentOfType(targetWs, 'binary')).toHaveLength(0);
    expect((await control.request(TARGET, { method: 'GET', path: '/small' })).body.toString()).toBe('ok');
    targetWs.bufferedAmount = 0;
    expect((await large).body.length).toBe(100000);
  });

  it('revocation at a pending binary write stops that write and rejects its requester', async () => {
    const { targetWs } = await connected();
    targetWs.bufferedAmount = 256 * 1024;
    handler = async () => ({ status: 200, headers: {}, body: Buffer.alloc(100000) });
    const result = control.request(TARGET, { method: 'GET', path: '/large' }).catch((e) => e);
    await flush();
    world.peer = undefined;
    targetWs.bufferedAmount = 0;
    expect(await result).toMatchObject({ code: 'authorization_revoked' });
    expect(sentOfType(targetWs, 'binary')).toHaveLength(0);
  });

  it('cancelling a body in flight prevents dispatch and releases its transfer', async () => {
    const { requesterWs } = await connected();
    requesterWs.bufferedAmount = 256 * 1024;
    const abort = new AbortController();
    const result = control.request(TARGET, { method: 'POST', path: '/api/v1/mobile/agents/a/attachments', body: Buffer.alloc(100000) }, { signal: abort.signal }).catch((e) => e);
    await flush(); abort.abort();
    expect(await result).toMatchObject({ code: 'cancelled' });
    requesterWs.bufferedAmount = 0; await flush();
    expect(dispatch).not.toHaveBeenCalled();
  });
});


describe('P6 bulk negative controls', () => {
  it('attachment cap+1 returns the direct 413 without reading or dispatching bytes', async () => {
    const { requesterWs } = await connected();
    const answer = await control.request(TARGET, { method: 'POST', path: '/api/v1/mobile/agents/a/attachments', body: Buffer.alloc(26214401) });
    expect(answer.status).toBe(413); expect(JSON.parse(answer.body.toString())).toEqual({ version: 1, error: 'too_large' });
    expect(sentOfType(requesterWs, 'binary')).toHaveLength(0); expect(dispatch).not.toHaveBeenCalled();
  });
  it('non-image file attachment accepts > 3.75 MB up to 20 MB over bulk and refuses 20 MB+1 with direct 413 (#4668)', async () => {
    const { requesterWs } = await connected();
    const oversized = await control.request(TARGET, {
      method: 'POST',
      path: '/api/v1/mobile/agents/a/file-attachments',
      headers: { 'content-type': 'application/octet-stream', 'x-clubhouse-attachment-name': 'big.txt' },
      body: Buffer.alloc(20 * 1024 * 1024 + 1),
    });
    expect(oversized.status).toBe(413);
    expect(JSON.parse(oversized.body.toString())).toEqual({ version: 1, error: 'too_large' });
    expect(sentOfType(requesterWs, 'binary')).toHaveLength(0);
    expect(dispatch).not.toHaveBeenCalled();

    const fourMb = Buffer.alloc(4 * 1024 * 1024, 0x61);
    let receivedHeader: string | undefined;
    let receivedBytes = 0;
    handler = async (_p, req) => {
      receivedHeader = req.headers?.['x-clubhouse-attachment-name'];
      receivedBytes = Buffer.from(req.body ?? '', req.encoding === 'base64' ? 'base64' : 'utf8').byteLength;
      return { status: 200, headers: { 'content-type': 'application/json' }, body: Buffer.from(JSON.stringify({ version: 1, attachmentId: 'f1', kind: 'file', name: 'large.txt', mimeType: 'text/plain', bytes: receivedBytes })) };
    };
    const ok = await control.request(TARGET, {
      method: 'POST',
      path: '/api/v1/mobile/agents/a/file-attachments',
      headers: { 'content-type': 'application/octet-stream', 'x-clubhouse-attachment-name': 'large.txt' },
      body: fourMb,
    });
    expect(ok.status).toBe(200);
    expect(receivedHeader).toBe('large.txt');
    expect(receivedBytes).toBe(fourMb.byteLength);
    expect(JSON.parse(ok.body.toString())).toMatchObject({ attachmentId: 'f1', bytes: fourMb.byteLength });

    // Optional query string matches annex-server route pattern on the bulk lane too
    const oversizedWithQuery = await control.request(TARGET, {
      method: 'POST',
      path: '/api/v1/mobile/agents/a/file-attachments?extra=1',
      headers: { 'content-type': 'application/octet-stream' },
      body: Buffer.alloc(20 * 1024 * 1024 + 1),
    });
    expect(oversizedWithQuery.status).toBe(413);
    const queryOk = await control.request(TARGET, {
      method: 'POST',
      path: '/api/v1/mobile/agents/a/file-attachments?extra=1',
      headers: { 'content-type': 'application/octet-stream' },
      body: fourMb,
    });
    expect(queryOk.status).toBe(200);
  });
  it.each(['clipboard-owner', 'clipboard-size', 'request-size', 'direction', 'feature'])('refuses forged bulk %s before credit or dispatch', async (guard) => {
    const { requesterWs, targetWs } = await connected(guard === 'feature' ? ['request'] : undefined);
    const sub = guard.startsWith('clipboard') ? control.subscribe(TARGET, { onFrame: () => {}, onEnd: () => {} }) : null;
    await flush();
    const start = { v: 1, type: 'bulk', op: 'start', transfer: '00000000-0000-4000-8000-000000000001', id: sub?.id ?? 'r', kind: 'request', size: 1, meta: { method: 'POST', path: '/x' } };
    if (guard.startsWith('clipboard')) Object.assign(start, { kind: 'client', id: guard === 'clipboard-owner' ? 'foreign' : sub!.id, size: guard === 'clipboard-size' ? 10 * 1024 * 1024 + 1 : 1, meta: { frame: { type: 'clipboard:image', payload: { agentId: 'a' } } } });
    if (guard === 'request-size') start.size = CONTROL_FRAME_MAX_BYTES + 1;
    const receiver = guard === 'direction' ? requesterWs : targetWs;
    receiver.deliver(start);
    expect(receiver.closed?.code).toBe(CONTROL_CLOSE_PROTOCOL);
    expect(sentOfType(targetWs, 'bulk').filter((f) => f.op === 'credit')).toHaveLength(0);
    expect(dispatch).not.toHaveBeenCalled();
  });
  it('cancels a bulk response while a socket write is waiting and frees all in-flight work', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { targetWs } = await connected();
    targetWs.bufferedAmount = 256 * 1024;
    handler = async () => ({ status: 200, headers: {}, body: Buffer.alloc(100000) });
    const abort = new AbortController();
    const result = control.request(TARGET, { method: 'GET', path: '/large' }, { signal: abort.signal }).catch((e) => e);
    await flush(); abort.abort(); targetWs.bufferedAmount = 0;
    expect(await result).toMatchObject({ code: 'cancelled', indeterminate: false });
    await vi.advanceTimersByTimeAsync(20);
    expect(sentOfType(targetWs, 'binary')).toHaveLength(0);
  });
});

describe('P6 existing binary response families', () => {
  for (const path of ['/api/v1/network/handoffs/transfer', '/api/v1/mobile/agents/a/content?ref=r', '/api/v1/icons/agents/a']) {
    it.each([0, 1, 65535, 65536, 65537])(`${path}: exact bytes and digest at size %i`, async (size) => {
      const { targetWs } = await connected();
      const bytes = Buffer.alloc(size, 0xff);
      handler = async () => ({ status: 200, headers: { 'content-type': 'application/octet-stream' }, body: bytes });
      const result = await control.request(TARGET, { method: 'GET', path });
      expect(result.body.equals(bytes)).toBe(true);
      expect(sentOfType(targetWs, 'bulk').some((f) => f.op === 'finish')).toBe(true);
    });
  }
  it.each([
    ['/api/v1/network/handoffs/transfer', 3 * 1024 * 1024],
    ['/api/v1/mobile/agents/a/content?ref=r', 8 * 1024 * 1024],
    ['/api/v1/mobile/agents/a/attachments/att_reference?sessionId=s&preview=1', MOBILE_CONTENT_MAX_BASE64 + 64 * 1024],
    ['/api/v1/icons/agents/a', 72 * 1024],
  ] as const)('%s carries its existing cap without a tighter frame cap', async (path, size) => {
    await connected(); const bytes = Buffer.alloc(size, 0xff);
    handler = async () => ({ status: 200, headers: {}, body: bytes });
    expect((await control.request(TARGET, { method: 'GET', path })).body.equals(bytes)).toBe(true);
  });
  it('refuses an attachment preview response one byte above its encoded envelope', async () => {
    const path = '/api/v1/mobile/agents/a/attachments/att_reference?sessionId=s&preview=1';
    await connected();
    handler = async () => ({ status: 200, headers: {}, body: Buffer.alloc(MOBILE_CONTENT_MAX_BASE64 + 64 * 1024 + 1) });
    await expect(control.request(TARGET, { method: 'GET', path })).rejects.toMatchObject({ code: 'response_too_large', indeterminate: false });
  });
  it('negotiated binary flows cannot bypass the digest with a legacy JSON client frame', async () => {
    const { targetWs } = await connected();
    const sub = control.subscribe(TARGET, { onFrame: () => {}, onEnd: () => {} }); await flush();
    targetWs.deliver({ v: 1, type: 'client', id: sub.id, frame: { type: 'clipboard:image', payload: { base64: 'a' } } });
    expect(targetWs.closed?.code).toBe(CONTROL_CLOSE_PROTOCOL); expect(served[0].receive).not.toHaveBeenCalled();
  });
  it('negotiated binary flows cannot bypass the digest with a legacy JSON request body', async () => {
    const { targetWs } = await connected();
    targetWs.deliver({ v: 1, type: 'request', id: 'forged', method: 'POST', path: '/api/v1/mobile/agents/a/attachments', body: 'a' });
    expect(targetWs.closed?.code).toBe(CONTROL_CLOSE_PROTOCOL); expect(dispatch).not.toHaveBeenCalled();
  });
  it('negotiated binary flows cannot bypass the digest with a legacy successful JSON answer', async () => {
    const { requesterWs } = await connected(); handler = async () => new Promise(() => {});
    const result = control.request(TARGET, { method: 'GET', path: '/api/v1/icons/agents/a' }, { requestId: 'forged' }).catch((e) => e);
    requesterWs.deliver({ v: 1, type: 'response', id: 'forged', status: 200, headers: {}, body: 'a', encoding: 'utf8' });
    expect(requesterWs.closed?.code).toBe(CONTROL_CLOSE_PROTOCOL); expect(await result).toMatchObject({ code: 'transport_unavailable' });
  });
});


it('P6 concurrent clipboard images retain distinct transfer tokens on the same subscription', async () => {
  await connected();
  const sub = control.subscribe(TARGET, { onFrame: () => {}, onEnd: () => {} });
  await flush();
  expect(sub.send({ type: 'clipboard:image', payload: { agentId: 'a', mimeType: 'image/png', base64: 'YQ==' } })).toBe(true);
  expect(sub.send({ type: 'clipboard:image', payload: { agentId: 'a', mimeType: 'image/png', base64: 'Yg==' } })).toBe(true);
  await vi.waitFor(() => expect(served[0].receive).toHaveBeenCalledTimes(2));
  expect(served[0].receive.mock.calls.map((call) => JSON.parse(call[0]).payload.base64)).toEqual(['YQ==', 'Yg==']);
});


it('P6 rich content preserves the existing 8 MiB raw cap after base64 and JSON encoding', async () => {
  await connected();
  const raw = Buffer.alloc(8 * 1024 * 1024, 0xff);
  const response = Buffer.from(JSON.stringify({ kind: 'image', name: 'media', mimeType: 'image/png', base64: raw.toString('base64') }));
  handler = async () => ({ status: 200, headers: { 'content-type': 'application/json' }, body: response });
  const result = await control.request(TARGET, { method: 'GET', path: '/api/v1/mobile/agents/a/content?mediaRef=m' });
  expect(result.body.equals(response)).toBe(true);
});

for (const [path, cap] of [['/api/v1/icons/agents/a', 72 * 1024], ['/api/v1/network/handoffs/transfer', 3 * 1024 * 1024]] as const) {
  it(`P6 ${path}: existing cap is accepted, cap+1 is refused before any binary frame`, async () => {
    const { targetWs } = await connected();
    handler = async () => ({ status: 200, headers: {}, body: Buffer.alloc(cap, 0xff) });
    expect((await control.request(TARGET, { method: 'GET', path })).body.length).toBe(cap);
    const written = sentOfType(targetWs, 'binary').length;
    handler = async () => ({ status: 200, headers: {}, body: Buffer.alloc(cap + 1, 0xff) });
    await expect(control.request(TARGET, { method: 'GET', path })).rejects.toMatchObject({ code: 'response_too_large', indeterminate: false });
    expect(sentOfType(targetWs, 'binary')).toHaveLength(written);
    expect(targetWs.closed).toBeNull();
  });
}

it('P6 bulk progress refreshes request inactivity without extending unrelated request timers', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const { targetWs } = await connected();
  targetWs.bufferedAmount = 256 * 1024;
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  handler = async () => { await gate; return { status: 200, headers: {}, body: Buffer.alloc(100000) }; };
  let settled = false;
  const result = control.request(TARGET, { method: 'GET', path: '/large' }).then((r) => { settled = true; return r; }, (e) => { settled = true; return e; });
  await vi.advanceTimersByTimeAsync(25_000);
  release(); await flush();
  await vi.advanceTimersByTimeAsync(6_000);
  expect(settled).toBe(false);
  targetWs.bufferedAmount = 0;
  await vi.advanceTimersByTimeAsync(20); await flush();
  expect((await result).body.length).toBe(100000);
});

it('QA adversarial: a completed clipboard transfer UUID cannot be replayed', async () => {
  const { createHash } = await import('crypto');
  const { targetWs } = await connected();
  const sub = control.subscribe(TARGET, { onFrame: () => {}, onEnd: () => {} });
  await flush();
  const transfer = '00000000-0000-4000-8000-000000000001';
  const start = { v: 1, type: 'bulk', op: 'start', transfer, id: sub.id, kind: 'client', size: 4, meta: { frame: { type: 'clipboard:image', payload: { agentId: 'a', mimeType: 'image/png' } } } };
  const bytes = Buffer.alloc(44); bytes.write(transfer, 0, 36); bytes.writeUInt32BE(0, 36); bytes.write('YQ==', 40);
  const finish = { v: 1, type: 'bulk', op: 'finish', transfer, id: sub.id, digest: createHash('sha256').update('YQ==').digest('hex') };
  targetWs.deliver(start); targetWs.emit('message', bytes, true); targetWs.deliver(finish);
  expect(served[0].receive).toHaveBeenCalledTimes(1);
  targetWs.deliver(start); targetWs.emit('message', bytes, true); targetWs.deliver(finish);
  expect(served[0].receive).toHaveBeenCalledTimes(1);
});

it('QA adversarial: a cancelled UUID cannot rebind old bytes to a new operation', async () => {
  const { createHash } = await import('crypto');
  const { targetWs } = await connected();
  const transfer = '00000000-0000-4000-8000-000000000001';
  const start = { v: 1, type: 'bulk', op: 'start', transfer, id: 'old-op', kind: 'request', size: 1, meta: { method: 'GET', path: '/x' } };
  targetWs.deliver(start);
  targetWs.deliver({ ...start, op: 'cancel' });
  targetWs.deliver({ ...start, id: 'new-op' });
  const bytes = Buffer.alloc(41); bytes.write(transfer, 0, 36); bytes.writeUInt32BE(0, 36); bytes.write('a', 40);
  targetWs.emit('message', bytes, true);
  targetWs.deliver({ v: 1, type: 'bulk', op: 'finish', transfer, id: 'new-op', digest: createHash('sha256').update('a').digest('hex') });
  await flush();
  expect(dispatch).not.toHaveBeenCalled();
});

function clipboardTransfer(transfer: string, id: string, text = 'YQ==') {
  const start = { v: 1, type: 'bulk', op: 'start', transfer, id, kind: 'client', size: text.length, meta: { frame: { type: 'clipboard:image', payload: { agentId: 'a', mimeType: 'image/png' } } } };
  const bytes = Buffer.alloc(40 + text.length); bytes.write(transfer, 0, 36); bytes.writeUInt32BE(0, 36); bytes.write(text, 40);
  return { start, bytes };
}
it.each(['completed', 'cancelled'])('P6 late chunks and cancels for a %s UUID never dispatch or damage a fresh transfer', async (state) => {
  const { createHash, randomUUID } = await import('crypto');
  const { targetWs } = await connected();
  const sub = control.subscribe(TARGET, { onFrame: () => {}, onEnd: () => {} }); await flush();
  const old = clipboardTransfer(randomUUID(), sub.id);
  const finish = { v: 1, type: 'bulk', op: 'finish', transfer: old.start.transfer, id: sub.id, digest: createHash('sha256').update('YQ==').digest('hex') };
  targetWs.deliver(old.start);
  if (state === 'completed') { targetWs.emit('message', old.bytes, true); targetWs.deliver(finish); }
  else targetWs.deliver({ ...old.start, op: 'cancel' });
  targetWs.emit('message', old.bytes, true); targetWs.deliver(finish); targetWs.deliver({ ...old.start, op: 'cancel' });
  expect(served[0].receive).toHaveBeenCalledTimes(state === 'completed' ? 1 : 0);
  const fresh = clipboardTransfer(randomUUID(), sub.id);
  targetWs.deliver(fresh.start); targetWs.emit('message', fresh.bytes, true);
  targetWs.deliver({ ...finish, transfer: fresh.start.transfer });
  expect(targetWs.closed).toBeNull();
  expect(served[0].receive).toHaveBeenCalledTimes(state === 'completed' ? 2 : 1);
});
it('P6 used UUIDs from the opposite direction cannot become incoming transfers', async () => {
  const { targetWs } = await connected();
  handler = async () => ({ status: 200, headers: {}, body: Buffer.from('a') });
  await control.request(TARGET, { method: 'GET', path: '/api/v1/icons/agents/a' });
  const outbound = sentOfType(targetWs, 'bulk').find((f) => f.op === 'start')!;
  const sub = control.subscribe(TARGET, { onFrame: () => {}, onEnd: () => {} }); await flush();
  targetWs.deliver(clipboardTransfer(outbound.transfer as string, sub.id).start);
  expect(targetWs.closed?.code).toBe(CONTROL_CLOSE_PROTOCOL);
  expect(served[0].receive).not.toHaveBeenCalled();
});
it('P6 lifetime tombstone capacity closes without evicting history', async () => {
  const { createHash, randomUUID } = await import('crypto');
  control._setBulkTokenLimitForTesting(3);
  const { targetWs } = await connected();
  const sub = control.subscribe(TARGET, { onFrame: () => {}, onEnd: () => {} }); await flush();
  for (let i = 0; i < 3; i++) {
    const start = clipboardTransfer(randomUUID(), sub.id, '').start;
    targetWs.deliver(start);
    targetWs.deliver({ ...start, op: 'finish', digest: createHash('sha256').update('').digest('hex') });
  }
  expect(served[0].receive).toHaveBeenCalledTimes(3);
  targetWs.deliver(clipboardTransfer(randomUUID(), sub.id).start);
  expect(targetWs.closed?.code).toBe(CONTROL_CLOSE_PROTOCOL);
  expect(served[0].receive).toHaveBeenCalledTimes(3);
});
it('P6 a fresh connection has isolated UUID history and old socket bytes cannot reach it', async () => {
  const { createHash, randomUUID } = await import('crypto');
  const old = await connected();
  const sub = control.subscribe(TARGET, { onFrame: () => {}, onEnd: () => {} }); await flush();
  const transfer = clipboardTransfer(randomUUID(), sub.id);
  old.targetWs.deliver(transfer.start); old.targetWs.deliver({ ...transfer.start, op: 'cancel' });
  old.targetWs.close(1001, 'reconnect'); await flush();
  const next = await connected();
  const current = control.subscribe(TARGET, { onFrame: () => {}, onEnd: () => {} }); await flush();
  old.targetWs.emit('message', transfer.bytes, true);
  const fresh = clipboardTransfer(transfer.start.transfer, current.id);
  next.targetWs.deliver(fresh.start); next.targetWs.emit('message', fresh.bytes, true);
  next.targetWs.deliver({ ...fresh.start, op: 'finish', digest: createHash('sha256').update('YQ==').digest('hex') });
  expect(served[0].receive).not.toHaveBeenCalled(); expect(served[1].receive).toHaveBeenCalledOnce();
  expect(next.targetWs.closed).toBeNull();
});

it.each(['unknown', 'wrong-operation'])('P6 late cancel %s cannot alter UUID ownership', async (reason) => {
  const { createHash, randomUUID } = await import('crypto');
  const { targetWs } = await connected();
  const sub = control.subscribe(TARGET, { onFrame: () => {}, onEnd: () => {} }); await flush();
  const transfer = clipboardTransfer(randomUUID(), sub.id);
  if (reason === 'wrong-operation') {
    targetWs.deliver(transfer.start); targetWs.emit('message', transfer.bytes, true);
    targetWs.deliver({ ...transfer.start, op: 'finish', digest: createHash('sha256').update('YQ==').digest('hex') });
  }
  targetWs.deliver({ ...transfer.start, op: 'cancel', id: 'foreign' });
  expect(targetWs.closed?.code).toBe(CONTROL_CLOSE_PROTOCOL);
});

describe('capacity-providers feature (#3799)', () => {
  it('is agreed when both sides offer it, and read from the current link', async () => {
    const { requesterWs } = await connected(['request', 'capacity-providers']);
    expect(control.peerAgreedFeature(TARGET, 'capacity-providers')).toBe(true);
    expect(control.peerAgreedFeature(REQUESTER, 'capacity-providers')).toBe(true);
    requesterWs.close(1000, '');
    await flush();
    expect(control.peerAgreedFeature(TARGET, 'capacity-providers')).toBe(false);
  });

  it('is not agreed with an older peer that never offers it', async () => {
    await connected(['request', 'subscribe', 'ws-control', 'bulk']);
    expect(control.peerAgreedFeature(TARGET, 'capacity-providers')).toBe(false);
    expect(control.peerAgreedFeature(REQUESTER, 'capacity-providers')).toBe(false);
  });

  it('is not agreed with a machine that has no link at all', () => {
    expect(control.peerAgreedFeature(Array(32).fill('ef').join(':'), 'capacity-providers')).toBe(false);
  });
});

describe('quota-forecasts feature (#5935)', () => {
  it('is agreed when both sides offer it, and fails closed when closed or unnegotiated', async () => {
    const { requesterWs } = await connected(['request', 'quota-forecasts']);
    expect(control.peerAgreedFeature(TARGET, 'quota-forecasts')).toBe(true);
    expect(control.peerAgreedFeature(REQUESTER, 'quota-forecasts')).toBe(true);
    requesterWs.close(1000, '');
    await flush();
    expect(control.peerAgreedFeature(TARGET, 'quota-forecasts')).toBe(false);
  });

  it('is not agreed with an older peer that never offers quota-forecasts', async () => {
    await connected(['request', 'subscribe', 'ws-control', 'bulk', 'capacity-providers']);
    expect(control.peerAgreedFeature(TARGET, 'quota-forecasts')).toBe(false);
    expect(control.peerAgreedFeature(REQUESTER, 'quota-forecasts')).toBe(false);
  });
});

describe('read-only live control status (#3961)', () => {
  it('projects negotiated features and subscription lifetime, with no credentials or endpoints', async () => {
    const { requesterWs } = await connected(['request', 'subscribe']);
    const before = control.getLiveStatusLinks();
    expect(before).toHaveLength(2);
    expect(before.every((link) => link.controlReady && link.duplex && !link.reverseSubscriptionActive)).toBe(true);
    expect(before[0].negotiatedFeatures).toEqual(['request', 'subscribe']);
    const subscription = control.subscribe(TARGET, { onFrame: vi.fn(), onEnd: vi.fn() });
    await flush();
    expect(control.getLiveStatusLinks().every((link) => link.reverseSubscriptionActive)).toBe(true);
    const serialized = JSON.stringify(control.getLiveStatusLinks());
    expect(serialized).not.toContain(REQUESTER_PIN);
    expect(serialized).not.toContain('127.0.0.1');
    subscription.close();
    await flush();
    expect(control.getLiveStatusLinks().every((link) => !link.reverseSubscriptionActive)).toBe(true);
    requesterWs.close(1000, 'done');
    await flush();
    expect(control.getLiveStatusLinks()).toEqual([]);
  });
  it('records a hello timeout without retaining a raw error', () => {
    vi.useFakeTimers();
    const ws = new FakeSocket();
    control._attachForTesting(ws as never, TARGET, TARGET_PIN, 'in');
    vi.advanceTimersByTime(control.HELLO_TIMEOUT_MS);
    expect(annexLinkHealth.list()[0]).toMatchObject({ handshakeTimeouts: 1, lastError: { code: 'handshake-timeout' } });
    expect(control.getLiveStatusLinks()).toEqual([]);
  });
  it('shows an open socket waiting for hello without guessing negotiated features', () => {
    const ws = new FakeSocket();
    control._attachForTesting(ws as never, TARGET, TARGET_PIN, 'in');
    expect(control.getLiveStatusLinks()[0]).toMatchObject({ controlReady: false, negotiatedFeatures: [], duplex: false });
  });
});


describe('desktop client info exchange (#3961 M2)', () => {
  it('exchanges authenticated client blocks in both v1 hellos without using informational protocol as a gate', async () => {
    const client = { app: 'clubhouse-desktop', version: '0.43.0-beta.8', build: 'abc1234', platform: 'macos', protocol: 999 };
    const observed = vi.fn();
    installServer({ clientInfo: () => client, observeClientInfo: observed });
    const { requesterWs, targetWs } = await connected(['request', 'subscribe']);
    for (const ws of [requesterWs, targetWs]) expect(sentOfType(ws, 'hello')).toMatchObject([{ v: 1, client, features: ['request', 'subscribe'] }]);
    expect(observed).toHaveBeenCalledWith(TARGET, TARGET_PIN, client);
    expect(observed).toHaveBeenCalledWith(REQUESTER, REQUESTER_PIN, client);
    expect(control.getLinkReadiness(TARGET).acceptedHere).toBe(true);
    expect(await control.request(TARGET, { method: 'GET', path: '/api/v1/status' })).toMatchObject({ status: 200 });
  });
  it('keeps older peers without a client block ready and does not invent client info', async () => {
    const observed = vi.fn();
    installServer({ observeClientInfo: observed });
    await connected(['request']);
    expect(observed).not.toHaveBeenCalled();
    expect(control.getLinkReadiness(TARGET).acceptedHere).toBe(true);
  });
  it('does not fail a connection when informational persistence fails or optional fields are invalid', async () => {
    installServer({ clientInfo: () => ({ app: 'clubhouse-desktop', version: 'bad version', protocol: 1 }),
      observeClientInfo: () => { throw new Error('metadata persistence failed'); } });
    const { requesterWs } = await connected(['request']);
    expect(sentOfType(requesterWs, 'hello')[0].client).toEqual({ app: 'clubhouse-desktop', protocol: 1 });
    expect(control.getLinkReadiness(TARGET).acceptedHere).toBe(true);
    expect(requesterWs.closed).toBeNull();
  });
});

describe('review-mode viewer negotiation', () => {
  it.each([true, false])('passes the viewer feature to reverse snapshots only when negotiated (%s)', async (supported) => {
    await connected(supported ? ['subscribe', 'delete-review-mode'] : ['subscribe']);
    control.subscribe(TARGET, { onFrame: () => {}, onEnd: () => {} });
    await flush();
    if (supported) expect(subscribeOnServer).toHaveBeenCalledWith(expect.anything(), expect.anything(), undefined, ['delete-review-mode']);
    else expect(subscribeOnServer).toHaveBeenCalledWith(expect.anything(), expect.anything(), undefined);
  });
  it.each([true, false])('sends a viewer header only when the control parser supports it (%s)', async (supported) => {
    await connected(supported ? ['request', 'delete-review-mode'] : ['request']);
    await control.request(TARGET, { method: 'GET', path: '/api/v1/status', headers: { 'x-clubhouse-approval-features': 'delete-review-mode' } });
    const headers = dispatch.mock.calls.at(-1)![1].headers;
    expect(headers?.['x-clubhouse-approval-features']).toBe(supported ? 'delete-review-mode' : undefined);
  });
});

describe('guarded group call response non-retention', () => {
  const write = { method: 'POST', path: '/api/v1/network/agent-call', body: '{"v":1,"writes":[]}' };
  let lifetime: number;
  beforeEach(() => {
    lifetime = 1;
    installServer({ isGuardedGroupCallRequest: request => request.method === write.method && request.path === write.path });
    handler = async (_principal, request) => {
      if (request.path !== write.path) return ok({ receipt: 'ordinary-' + request.path });
      const original = lifetime;
      return { ...ok({ value: 'PRIVATE_GROUP_CALL_OUTCOME' }), assertRecoveryCurrent: () => { if (lifetime !== original) throw new Error('retired'); } };
    };
  });

  it('delivers only the original answer, stores no body or closure and preserves unrelated receipts', async () => {
    const { targetWs } = await connected(['request', 'bulk']);
    const result = await control.request(TARGET, write, { requestId: 'group-original' });
    expect(JSON.parse(result.body.toString())).toEqual({ value: 'PRIVATE_GROUP_CALL_OUTCOME' });
    expect(await control._seenShapeForTesting({ fingerprint: REQUESTER, pin: REQUESTER_PIN }, write, 'group-original')).toEqual(['kind']);
    await expect(control.request(TARGET, write, { requestId: 'group-original' })).rejects.toMatchObject({ code: 'replay_unavailable', indeterminate: true });
    const conflict = await control.request(TARGET, { ...write, body: '{}' }, { requestId: 'group-original' });
    expect(conflict.status).toBe(409);
    expect(sentOfType(targetWs, 'bulk')).toEqual([]);
    for (const kind of ['sync', 'changed', 'create']) {
      const ordinary = { ...write, path: `/api/v1/network/group-projects/${kind}` };
      const first = await control.request(TARGET, ordinary, { requestId: 'retained-' + kind });
      expect(JSON.parse(first.body.toString())).toEqual({ receipt: 'ordinary-' + ordinary.path });
      expect(await control.request(TARGET, ordinary, { requestId: 'retained-' + kind })).toEqual(first);
      expect(await control._seenShapeForTesting({ fingerprint: REQUESTER, pin: REQUESTER_PIN }, ordinary, 'retained-' + kind)).toEqual(['kind', 'response']);
    }
    expect(dispatch).toHaveBeenCalledTimes(4);
    expect(JSON.stringify(vi.mocked(appLog).mock.calls)).not.toContain('PRIVATE_GROUP_CALL_OUTCOME');
  });

  it('refuses a same-link duplicate immediately, waits on another link, and conflicts on a different body', async () => {
    const { targetWs } = await connected();
    let release!: () => void;
    handler = async () => { await new Promise<void>(resolve => { release = resolve; }); return { ...ok({ value: 'PRIVATE_GROUP_CALL_OUTCOME' }), assertRecoveryCurrent: () => {} }; };
    const frame = { v: 1, type: 'request', id: 'group-pending', ...write };
    targetWs.deliver(frame); await flush();
    targetWs.deliver(frame); await flush();
    expect(targetWs.sent.filter(message => message.id === frame.id)).toEqual([{ v: 1, type: 'error', id: frame.id, code: 'replay_unavailable' }]);
    targetWs.deliver({ ...frame, body: '{}' }); await flush();
    expect(targetWs.sent.filter(message => message.id === frame.id).at(-1)).toMatchObject({ type: 'response', status: 409 });
    control.closeFor(REQUESTER, 'out'); control.closeFor(TARGET, 'in'); await flush();
    const { targetWs: other } = await connected();
    const retry = control.request(TARGET, write, { requestId: frame.id });
    const denied = expect(retry).rejects.toMatchObject({ code: 'replay_unavailable' });
    await flush(); expect(other.sent.filter(message => message.id === frame.id)).toEqual([]);
    expect(dispatch).toHaveBeenCalledTimes(1);
    release(); await denied;
    expect(other.sent.filter(message => message.id === frame.id)).toEqual([{ v: 1, type: 'error', id: frame.id, code: 'replay_unavailable' }]);
    expect(JSON.stringify(other.sent)).not.toContain('PRIVATE_GROUP_CALL_OUTCOME');
    expect(dispatch).toHaveBeenCalledTimes(1);
  });

  it('withholds a completed answer if the original pairing retires at actual socket publication', async () => {
    const { targetWs } = await connected();
    let effects = 0;
    handler = async () => { const original = lifetime; effects++; return { ...ok({ value: 'PRIVATE_GROUP_CALL_OUTCOME' }), assertRecoveryCurrent: () => { if (lifetime !== original) throw new Error('retired'); } }; };
    let retire = true;
    Object.defineProperty(targetWs, 'bufferedAmount', { get: () => { if (retire) { retire = false; lifetime++; } return 0; } });
    await expect(control.request(TARGET, write, { requestId: 'group-retired' })).rejects.toMatchObject({ code: 'authorization_revoked' });
    expect(effects).toBe(1); // The prior modeled effect is not rewritten as a refusal.
    expect(JSON.stringify(targetWs.sent)).not.toContain('PRIVATE_GROUP_CALL_OUTCOME');
    await expect(control.request(TARGET, write, { requestId: 'group-retired' })).rejects.toMatchObject({ code: 'replay_unavailable' });
    expect(effects).toBe(1);
  });

  it('does not log a private native error or re-dispatch an unknown write', async () => {
    await connected();
    handler = async () => { throw new Error('PRIVATE_GROUP_CALL_NATIVE_ERROR'); };
    const failed = await control.request(TARGET, write, { requestId: 'group-unknown' });
    expect(failed.status).toBe(500); expect(failed.body.toString()).not.toContain('PRIVATE_GROUP_CALL_NATIVE_ERROR');
    expect(JSON.stringify(vi.mocked(appLog).mock.calls)).toContain('group_call_failed');
    await expect(control.request(TARGET, write, { requestId: 'group-unknown' })).rejects.toMatchObject({ code: 'replay_unavailable' });
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(vi.mocked(appLog).mock.calls)).not.toContain('PRIVATE_GROUP_CALL_NATIVE_ERROR');
  });

  it('preserves ordinary raw error diagnostics outside the guarded group-call route', async () => {
    await connected(); handler = async () => { throw new Error('ordinary-debug-fixture'); };
    expect((await control.request(TARGET, { ...write, path: '/ordinary' }, { requestId: 'ordinary-failure' })).status).toBe(500);
    expect(JSON.stringify(vi.mocked(appLog).mock.calls)).toContain('ordinary-debug-fixture');
  });

  it('admits a fresh authorized dispatch after the existing TTL (native deduplication is separately required)', async () => {
    // SeenCache captures its clock at module creation. Install the fixture
    // clock before importing this independent real transport instance.
    const now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
    vi.resetModules();
    const fresh = await import('./annex-control');
    fresh.setControlTarget({ authorize: caller => authorize(caller, deps), stillAuthorized: principal => stillAuthorized(principal, deps),
      dispatch, isGuardedGroupCallRequest: request => request.method === write.method && request.path === write.path });
    fresh.setInboundAuthority({ accept: () => ({ ok: false, status: 401, error: 'unauthorized', message: '' }), stillAllowed: () => true });
    const requesterWs = new FakeSocket(), targetWs = new FakeSocket(); requesterWs.peer = targetWs; targetWs.peer = requesterWs;
    fresh._attachForTesting(requesterWs as never, TARGET, TARGET_PIN, 'in'); fresh._attachForTesting(targetWs as never, REQUESTER, REQUESTER_PIN, 'out');
    fresh._sendHelloForTesting(REQUESTER); await flush();
    try {
      await fresh.request(TARGET, write, { requestId: 'group-expired' });
      await expect(fresh.request(TARGET, write, { requestId: 'group-expired' })).rejects.toMatchObject({ code: 'replay_unavailable' });
      clock.mockReturnValue(now + fresh.SEEN_TTL_MS + 1);
      expect((await fresh.request(TARGET, write, { requestId: 'group-expired' })).status).toBe(200);
    } finally { fresh.resetControlForTests(); clock.mockRestore(); }
    expect(dispatch).toHaveBeenCalledTimes(2);
  });
});

describe('#4111 pending cross-class request ID outcome boundary', () => {
  const recovery = { method: 'POST', path: '/api/v1/annex/pairing/recovery', body: '{"version":1,"action":"allow-pairing"}' };
  const write = { method: 'POST', path: '/api/v1/network/group-projects/write', body: '{"v":1,"writes":[]}' };
  const ordinary = { method: 'POST', path: '/ordinary-operation', body: '{}' };
  const requests = { recovery, write, ordinary };
  beforeEach(() => installServer({
    isPairingRecoveryRequest: request => request.method === recovery.method && request.path === recovery.path,
    isGuardedGroupWriteRequest: request => request.method === write.method && request.path === write.path,
  }));

  // The original observations remain in the immutable evidence receipts. Only
  // recovery/actual-group-write pairs change; same-class controls stay pinned.
  it.each([
    ['recovery', 'write', 'duplicate_id'],
    ['write', 'recovery', 'duplicate_id'],
    ['recovery', 'recovery', 'replay_unavailable'],
    ['write', 'write', 'replay_unavailable'],
    ['ordinary', 'recovery', 'duplicate_id'],
    ['ordinary', 'write', 'duplicate_id'],
    ['recovery', 'ordinary', 'duplicate_id'],
    ['write', 'ordinary', 'duplicate_id'],
    ['ordinary', 'ordinary', 'duplicate_id'],
  ] as const)('pins pending %s then %s without a second dispatch: %s', async (first, second, expected) => {
    const { targetWs } = await connected(); let release!: () => void, effects = 0;
    handler = async () => {
      await new Promise<void>(resolve => { release = resolve; }); effects++;
      return first === 'ordinary' ? ok({ receipt: 'ordinary' })
        : { ...ok({ value: 'INERT_PRIVATE_ORIGINAL_ONLY' }), assertRecoveryCurrent: () => {} };
    };
    const id = 'cross-class-pending';
    targetWs.deliver({ v: 1, type: 'request', id, ...requests[first] }); await flush();
    expect(dispatch).toHaveBeenCalledTimes(1); expect(effects).toBe(0);
    targetWs.deliver({ v: 1, type: 'request', id, ...requests[second] }); await flush();
    const replies = targetWs.sent.filter(message => message.id === id);
    expect(replies).toEqual([{ v: 1, type: 'error', id, code: expected }]);
    expect(JSON.stringify(replies)).not.toContain('INERT_PRIVATE_ORIGINAL_ONLY');
    expect(dispatch).toHaveBeenCalledTimes(1); expect(effects).toBe(0);
    release(); await flush();
    expect(effects).toBe(1); expect(dispatch).toHaveBeenCalledTimes(1);
    expect(targetWs.sent.filter(message => message.id === id && message.type === 'response' && message.status === 200)).toHaveLength(1);
    expect(JSON.stringify(vi.mocked(appLog).mock.calls)).not.toContain('INERT_PRIVATE_ORIGINAL_ONLY');
  });
});

describe('#4111 unrelated guarded cross-class baseline controls', () => {
  const requests = {
    recovery: { method: 'POST', path: '/api/v1/annex/pairing/recovery', body: '{"version":1,"action":"allow-pairing"}' },
    groupCall: { method: 'POST', path: '/api/v1/network/agent-call', body: '{"group":{"version":1}}' },
    privateRead: { method: 'GET', path: '/api/v1/network/agent-actions-catalog' },
  };
  beforeEach(() => installServer({
    isPairingRecoveryRequest: request => request.method === 'POST' && request.path === requests.recovery.path,
    isGuardedGroupCallRequest: request => request.method === 'POST' && request.path === requests.groupCall.path,
    isGuardedPrivateReadRequest: request => request.method === 'GET' && request.path === requests.privateRead.path,
  }));
  // This is a control fixture for request-class outcomes, not group body parsing.
  // Preserve these unrelated outcomes when fixing only actual group-write/P pairs.
  it.each([
    ['recovery', 'groupCall', 'request_conflict'],
    ['groupCall', 'recovery', 'replay_unavailable'],
    ['recovery', 'privateRead', 'replay_unavailable'],
    ['privateRead', 'recovery', 'replay_unavailable'],
  ] as const)('pins pending %s then %s without disclosure or a second effect: %s', async (first, second, expected) => {
    const { targetWs } = await connected(); let release!: () => void, effects = 0;
    handler = async () => {
      await new Promise<void>(resolve => { release = resolve; }); effects++;
      return { ...ok({ value: 'INERT_UNRELATED_GUARDED_ORIGINAL' }), assertRecoveryCurrent: () => {} };
    };
    const id = 'unrelated-pending';
    targetWs.deliver({ v: 1, type: 'request', id, ...requests[first] }); await flush();
    targetWs.deliver({ v: 1, type: 'request', id, ...requests[second] }); await flush();
    const replies = targetWs.sent.filter(message => message.id === id);
    if (expected === 'request_conflict') {
      expect(replies).toEqual([expect.objectContaining({ type: 'response', status: 409 })]);
      expect(JSON.parse(replies[0].body as string).error).toBe(expected);
    } else expect(replies).toEqual([{ v: 1, type: 'error', id, code: expected }]);
    expect(JSON.stringify(replies)).not.toContain('INERT_UNRELATED_GUARDED_ORIGINAL');
    expect(dispatch).toHaveBeenCalledTimes(1); expect(effects).toBe(0);
    release(); await flush(); expect(effects).toBe(1); expect(dispatch).toHaveBeenCalledTimes(1);
    expect(targetWs.sent.filter(message => message.id === id && message.type === 'response' && message.status === 200)).toHaveLength(1);
    expect(JSON.stringify(vi.mocked(appLog).mock.calls)).not.toContain('INERT_UNRELATED_GUARDED_ORIGINAL');
  });
});
