import { EventEmitter } from 'node:events';
import { TLSSocket } from 'node:tls';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CONTROL_CLOSE_PROTOCOL, CONTROL_CLOSE_REVOKED, CONTROL_CLOSE_VERSION, CONTROL_EVENT_FRAME_MAX_BYTES, CONTROL_FEATURES,
} from '../../shared/annex-control-protocol';
import { refuse } from './annex-authorizer';
import {
  keptConnections, openOutgoing, outgoingSockets, recheckRefused, refreshConnections, retryConnection, useConnectionSource,
} from './annex-control-dial';
import { closeLink, links, useTarget } from './annex-control-link';
import { annexLinkHealth } from './annex-link-status';
import type { ControlConnectionPlan, ControlTarget } from './annex-control-types';
import { extractPeerCertificateFingerprint, extractPeerFingerprint } from './annex-tls';
import { HEARTBEAT_MS } from './annex-control-limits';
import { UNKNOWN_PEER_PROBE_MS } from './backoff-constants';

vi.mock('./annex-tls', () => ({ extractPeerFingerprint: vi.fn(), extractPeerCertificateFingerprint: vi.fn() }));
vi.mock('./log-service', () => ({ appLog: vi.fn() }));
vi.mock('./annex-device-signal', () => ({ devicesChanged: vi.fn() }));
vi.mock('./annex-status-signal', () => ({ annexStatusChanged: vi.fn() }));
vi.mock('ws', () => ({
  WebSocket: class extends EventEmitter {
    static OPEN = 1;
    readyState = 1;
    close = vi.fn();
    terminate = vi.fn();
    send = vi.fn();
    constructor(readonly url: string, readonly options: object) { super(); }
  },
}));

const route = { fingerprint: 'remote', host: '::1', port: 7000, source: 'typed' } as const;
const alternate = { ...route, host: 'another', port: 7001 };
const authorize = vi.fn<ControlTarget['authorize']>();
let plan: ControlConnectionPlan;
let reconnect: boolean;
const kept = () => keptConnections.get('remote')!;
const socket = () => outgoingSockets.get('remote')!;
const upgrade = (ws = socket()) => ws.emit('upgrade', { socket: Object.create(TLSSocket.prototype) });

function ready(features = ['request']) {
  const ws = socket();
  upgrade(ws);
  ws.emit('open');
  ws.emit('message', Buffer.from(JSON.stringify({ v: 1, type: 'hello', features })), false);
  return ws;
}

function refused(statusCode: number, error = 'unauthorized') {
  const res = Object.assign(new EventEmitter(), { statusCode, resume: vi.fn() });
  socket().emit('unexpected-response', {}, res);
  res.emit('data', Buffer.from(JSON.stringify({ error })));
  res.emit('end');
  return res;
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(Math, 'random').mockReturnValue(0.5);
  vi.mocked(extractPeerFingerprint).mockReturnValue('remote');
  vi.mocked(extractPeerCertificateFingerprint).mockReturnValue('pin');
  authorize.mockReturnValue({ ok: true } as ReturnType<ControlTarget['authorize']>);
  useTarget({ authorize, stillAuthorized: () => true, dispatch: vi.fn() });
  reconnect = true;
  plan = {
    fingerprint: 'remote', localFingerprint: 'local', pin: 'pin', trust: 'first', routes: [route, alternate],
    tlsOptions: () => ({ servername: 'verified' }),
  };
  useConnectionSource({ plans: () => [plan], autoReconnect: () => reconnect });
});

afterEach(() => {
  useConnectionSource(null);
  refreshConnections();
  for (const link of links) closeLink(link, 1000, 'done');
  outgoingSockets.clear();
  useTarget(null);
  annexLinkHealth.clear();
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('outgoing control handshake', () => {
  it('requires a serving target, eligible pin and complete endpoint before constructing a socket', () => {
    expect(openOutgoing('remote', '', 7000, {}, 'pin')).toBeNull();
    expect(openOutgoing('remote', 'host', 0, {}, 'pin')).toBeNull();
    expect(openOutgoing('remote', 'host', 7000, {}, undefined)).toBeNull();
    authorize.mockReturnValue(refuse(403, 'unauthorized'));
    expect(openOutgoing('remote', 'host', 7000, {}, 'pin')).toBeNull();
    useTarget(null);
    expect(openOutgoing('remote', 'host', 7000, {}, 'pin')).toBeNull();
    expect(outgoingSockets.size).toBe(0);
  });

  it('offers features only on a verified TLS upgrade, then marks ready on the answering hello', () => {
    refreshConnections();
    const ws = socket();
    expect(ws).toMatchObject({
      url: 'wss://[::1]:7000/control',
      options: { servername: 'verified', handshakeTimeout: 10000, maxPayload: CONTROL_EVENT_FRAME_MAX_BYTES },
    });
    expect(authorize).toHaveBeenCalledWith({ fingerprint: 'remote', pin: 'pin', via: 'reverse' });
    ws.emit('open');
    expect(ws.send).not.toHaveBeenCalled();
    ready();
    expect(JSON.parse(vi.mocked(ws.send).mock.calls[0][0] as string)).toMatchObject({ type: 'hello', features: CONTROL_FEATURES });
    expect([...links]).toMatchObject([{ fingerprint: 'remote', pin: 'pin', direction: 'out', remoteAddress: '::1', remotePort: 7000 }]);
    expect(kept().readyAt).toBe(Date.now());
  });

  it.each(['identity', 'certificate', 'plaintext', 'membership'])('blocks a changed %s at upgrade', reason => {
    refreshConnections();
    const ws = socket();
    if (reason === 'identity') vi.mocked(extractPeerFingerprint).mockReturnValue('other');
    if (reason === 'certificate') vi.mocked(extractPeerCertificateFingerprint).mockReturnValue('other');
    if (reason === 'membership') {
      // The route is still current, but the final certificate eligibility check fails.
      authorize.mockReturnValueOnce({ ok: true } as ReturnType<ControlTarget['authorize']>).mockReturnValue(refuse(403, 'unauthorized'));
    }
    if (reason === 'plaintext') ws.emit('upgrade', { socket: {} });
    else upgrade();
    expect(ws.terminate).toHaveBeenCalledOnce();
    expect(links.size).toBe(0);
    ws.emit('close', 1006);
    expect(kept().blocked).toBe(reason === 'membership' ? 'revoked' : 'pin');
    expect(kept().timer).toBeNull();
  });

  it('rejects an upgrade whose original route is no longer in the live plan', () => {
    refreshConnections();
    const ws = socket();
    plan.routes = [alternate];
    upgrade(ws);
    expect(ws.terminate).toHaveBeenCalledOnce();
    expect(links.size).toBe(0);
  });

  it('terminates a superseded upgrade and ignores its late close', () => {
    const old = openOutgoing('remote', 'old', 1, {}, 'pin')!;
    refreshConnections();
    const fresh = socket();
    upgrade(old);
    old.emit('close', 1006);
    expect(old.terminate).toHaveBeenCalledOnce();
    expect(socket()).toBe(fresh);
    expect(links.size).toBe(0);
  });

  it('checks endpoint freshness again on hello and requires request negotiation', () => {
    refreshConnections();
    const ws = socket();
    upgrade();
    ws.emit('open');
    plan.routes = [alternate];
    ws.emit('message', Buffer.from('{"v":1,"type":"hello","features":["request"]}'), false);
    expect(ws.close).toHaveBeenCalledWith(1000, 'route_changed');
    expect(kept().everReady).toBe(false);
    refreshConnections();
    expect(ready(['subscribe']).close).toHaveBeenCalledWith(1000, 'not_supported');
    expect(kept().blocked).toBe('unsupported');
  });
});

describe('membership and retry policy', () => {
  it('ignores foreign or private routes and retires an endpoint when only its port changes', () => {
    plan.routes = [{ ...route, fingerprint: 'foreign' }, { ...route, privateTo: 'other' }];
    refreshConnections();
    expect(socket()).toBeUndefined();
    plan.routes = [{ ...route, privateTo: 'local' }];
    refreshConnections();
    const old = socket();
    refreshConnections();
    expect(socket()).toBe(old);
    plan.routes = [{ ...route, port: 7002 }];
    refreshConnections();
    expect(old.terminate).toHaveBeenCalledOnce();
    old.emit('error', Object.assign(new Error(), { code: 'CERT_HAS_EXPIRED' }));
    old.emit('close', CONTROL_CLOSE_VERSION);
    expect(kept().blocked).toBeUndefined();
    expect(kept().socket).toBe(socket());
    expect(socket()).toMatchObject({ url: 'wss://[::1]:7002/control' });
  });

  it.each(['pin', 'trust', 'authorization'])('revokes an attached link when %s changes', field => {
    refreshConnections();
    const ws = ready();
    if (field === 'authorization') authorize.mockReturnValue(refuse(403, 'unauthorized'));
    else plan = { ...plan, [field]: 'changed' };
    refreshConnections();
    expect(ws.close).toHaveBeenCalledWith(CONTROL_CLOSE_REVOKED, 'authorization_revoked');
    expect(links.size).toBe(0);
    if (field === 'authorization') expect(keptConnections.size).toBe(0);
    else expect(socket()).toBeDefined();
    expect(socket()).not.toBe(ws);
  });

  it('rotates routes with capped exponential backoff, then resets after one stable heartbeat', () => {
    refreshConnections();
    for (const [index, ms] of [1000, 2000, 4000, 8000, 16000, 30000, 30000].entries()) {
      socket().emit('close', 1006);
      refreshConnections();
      vi.advanceTimersByTime(ms - 1);
      expect(socket()).toBeUndefined();
      vi.advanceTimersByTime(1);
      expect(kept().route).toEqual(index % 2 === 0 ? alternate : route);
    }
    const ws = ready();
    vi.advanceTimersByTime(HEARTBEAT_MS);
    ws.emit('close', 1006);
    vi.advanceTimersByTime(1000);
    expect(kept().route).toEqual(alternate);
  });

  it('only slows down after six consecutive pre-upgrade resets', () => {
    refreshConnections();
    for (const ms of [1000, 2000, 4000, 8000, 16000, UNKNOWN_PEER_PROBE_MS]) {
      socket().emit('error', Object.assign(new Error(), { code: 'ECONNRESET' }));
      socket().emit('close', 1006);
      vi.advanceTimersByTime(ms - 1);
      expect(socket()).toBeUndefined();
      vi.advanceTimersByTime(1);
      expect(socket()).toBeDefined();
    }
  });

  it.each([401, 403, CONTROL_CLOSE_REVOKED])('allows an early recheck of a temporary refusal (%i)', async code => {
    refreshConnections();
    if (code < 500) {
      const res = refused(code);
      await Promise.resolve();
      expect(res.resume).toHaveBeenCalledOnce();
      expect(socket().terminate).toHaveBeenCalledOnce();
    }
    socket().emit('close', code < 500 ? 1006 : code);
    expect(kept().refused).toBe(true);
    vi.advanceTimersByTime(UNKNOWN_PEER_PROBE_MS - 1);
    expect(socket()).toBeUndefined();
    expect(recheckRefused('remote')).toBe(true);
    refreshConnections();
    expect(recheckRefused('remote')).toBe(false);
    ready();
    expect(kept().refused).toBe(false);
  });

  it.each(['peer_not_paired', 'needs_pairing'])('hard-stops a 401 with %s until explicit retry', async error => {
    refreshConnections();
    refused(401, error);
    await Promise.resolve();
    socket().emit('close', 1006);
    plan.routes = [alternate];
    refreshConnections();
    expect(recheckRefused('remote')).toBe(false);
    expect(kept().blocked).toBe('revoked');
    expect(socket()).toBeUndefined();
    retryConnection('remote');
    expect(kept().route).toBe(alternate);
    expect(kept().refused).toBe(false);
  });

  it.each([404, 405, 426, CONTROL_CLOSE_PROTOCOL, CONTROL_CLOSE_VERSION])('retries unsupported %i only on changed routes', code => {
    refreshConnections();
    if (code < 500) refused(code);
    socket().emit('close', code < 500 ? 1006 : code);
    refreshConnections();
    expect(kept().blocked).toBe('unsupported');
    expect(kept().timer).toBeNull();
    plan.routes = [alternate];
    refreshConnections();
    expect(kept().route).toBe(alternate);
  });

  it('honors disabled reconnect and revalidates pairing before a queued retry', () => {
    refreshConnections();
    socket().emit('close', 1006);
    reconnect = false;
    vi.advanceTimersByTime(1000);
    expect(socket()).toBeUndefined();
    reconnect = true;
    refreshConnections();
    plan = { ...plan, trust: 'renewed' };
    vi.advanceTimersByTime(2000);
    expect(socket()).toBeUndefined();
    refreshConnections();
    expect(socket()).toBeDefined();
  });

  it('stops automatic retries on a certificate failure until explicit retry', () => {
    refreshConnections();
    socket().emit('error', Object.assign(new Error(), { code: 'CERT_HAS_EXPIRED' }));
    socket().emit('close', 1006);
    expect(kept().blocked).toBe('pin');
    expect(kept().timer).toBeNull();
    retryConnection('remote');
    expect(kept().route).toBe(route);
  });

  it('retries transient setup errors but blocks a local pairing failure', () => {
    plan.tlsOptions = vi.fn().mockImplementationOnce(() => { throw new Error('offline'); })
      .mockImplementation(() => { throw Object.assign(new Error(), { code: 'ERR_ANNEX_NEEDS_PAIRING' }); });
    refreshConnections();
    vi.advanceTimersByTime(1000);
    expect(plan.tlsOptions).toHaveBeenCalledTimes(2);
    expect(kept().blocked).toBe('pin');
    expect(kept().timer).toBeNull();
  });
});
