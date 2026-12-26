import { once } from 'node:events';
import { X509Certificate } from 'node:crypto';
import type { Server } from 'node:https';
import type { ServerResponse } from 'node:http';
import { rootCertificates, TLSSocket } from 'node:tls';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AnnexPeer } from '../../shared/types';
import { ANNEX_CLIENT_HEADER } from '../../shared/annex-client-info';
import { isRefusal, refuse } from './annex-authorizer';
import {
  authenticatePeer, awaitingFirstConnection, directCaller, loggedRefusals, logRefusedPeer,
  pairingRequestFence, readCallerOf, readJsonBody, reauthorizeDirect, rememberAuthenticatedClient, rememberClientHeader,
} from './annex-peer-auth';
import { getPeer, recordClientInfo } from './annex-peers';
import { reverseIncomingMessage, ReverseResponse } from './annex-reverse-io';
import type { AnnexRouteContext } from './annex-route';
import { humanPairings, mobileCommands, mobileSessionPeers, nextServerGeneration, setTlsServer } from './annex-sockets';
import { appLog } from './log-service';

vi.mock('./annex-peers', async importOriginal => ({
  ...await importOriginal<typeof import('./annex-peers')>(), getPeer: vi.fn(), recordClientInfo: vi.fn(),
}));
vi.mock('./annex-network-membership', () => ({ unknownPeerReason: () => 'unknown' }));
vi.mock('./annex-identity', () => ({}));
vi.mock('./annex-settings', () => ({}));
vi.mock('./mobile-control', () => ({ MobileCommandService: class { epoch = 'initial'; } }));
vi.mock('./agent-runtime/chat-attachments', () => ({ STAGED_TTL_MS: 1 }));
vi.mock('./log-service', () => ({ appLog: vi.fn() }));
vi.mock('./log-failure', () => ({ logFailure: vi.fn() }));

// Supply real DER to the certificate-pin extractor without a listener or a private key.
const cert = new X509Certificate(rootCertificates[0]);
const principal = { fingerprint: 'phone', pin: cert.fingerprint256, role: 'controller', via: 'direct' } as const;
function socket(cn = 'phone', raw = cert.raw, encrypted = true) {
  return Object.assign(Object.create(TLSSocket.prototype), {
    encrypted, getPeerCertificate: () => ({ subject: { CN: cn }, raw }),
  });
}
let peer: AnnexPeer;
beforeEach(() => {
  peer = {
    fingerprint: 'phone', role: 'controller', kind: 'phone', tlsCertificateFingerprint: principal.pin,
    publicKey: 'key', alias: 'Phone', icon: '', color: '', pairedAt: '', lastSeen: '',
  };
  vi.mocked(getPeer).mockImplementation(id => id === peer.fingerprint ? peer : undefined);
  setTlsServer({} as Server);
});
afterEach(() => {
  setTlsServer(null);
  mobileSessionPeers.clear();
  humanPairings.renew('phone');
  awaitingFirstConnection.clear();
  loggedRefusals.clear();
  vi.restoreAllMocks();
});

function context(body = '{}') {
  const deadline = new AbortController();
  const req = reverseIncomingMessage({ method: 'POST', path: '/read' }, Buffer.from(body), {
    remoteAddress: '127.0.0.1', signal: new AbortController().signal, deadline: deadline.signal, linkOpen: () => true,
  });
  const res = new ReverseResponse();
  const track = vi.fn<(operation: Promise<unknown>) => void>();
  const ctx: AnnexRouteContext = {
    req, res: res as unknown as ServerResponse, url: '/read', method: 'POST', principal,
    requireMtls: () => false, reauthorize: () => reauthorizeDirect(socket(), principal), trackOperation: track,
  };
  return { ctx, res, deadline, tracked: () => track.mock.calls[0][0] };
}

describe('direct peer authentication', () => {
  it('requires the running server, a TLS socket, encryption and a certificate identity', () => {
    const impostor = { encrypted: true, getPeerCertificate: socket().getPeerCertificate };
    for (const candidate of [impostor, socket('phone', cert.raw, false), socket('')]) {
      expect(directCaller(candidate)).toBeNull();
      expect(authenticatePeer(candidate)).toEqual(refuse(401, 'unauthorized'));
    }
    setTlsServer(null);
    expect(reauthorizeDirect(socket(), principal)).toEqual(refuse(401, 'unauthorized'));
    expect(getPeer).not.toHaveBeenCalled();
  });

  it('clears first-connection state only for the exact paired certificate', () => {
    awaitingFirstConnection.set('phone', 10);
    awaitingFirstConnection.set('other', 20);
    expect(authenticatePeer(socket('phone', Buffer.alloc(0)))).toEqual(refuse(401, 'peer_not_paired', 'phone'));
    expect(awaitingFirstConnection.get('phone')).toBe(10);
    expect(authenticatePeer(socket())).toEqual({ ok: true, fingerprint: 'phone', principal, peer });
    expect([...awaitingFirstConnection]).toEqual([['other', 20]]);
  });

  it('honors a session pin over a saved pairing and rechecks effective trust', () => {
    mobileSessionPeers.set('phone', { ...peer, tlsCertificateFingerprint: 'replacement' });
    expect(authenticatePeer(socket())).toEqual(refuse(401, 'peer_not_paired', 'phone'));
    mobileSessionPeers.clear();
    expect(reauthorizeDirect(socket(), principal).ok).toBe(true);
    peer.networkPending = true;
    expect(reauthorizeDirect(socket(), principal)).toEqual(refuse(403, 'peer_role_not_allowed', 'phone'));
    delete peer.networkPending;
    peer.role = 'satellite';
    expect(reauthorizeDirect(socket(), principal)).toEqual(refuse(403, 'peer_role_not_allowed', 'phone'));
    vi.mocked(getPeer).mockReturnValue(undefined);
    expect(reauthorizeDirect(socket(), principal)).toEqual(refuse(401, 'peer_not_paired', 'phone'));
  });

  it('never switches identities or certificates mid-request even while original trust is valid', () => {
    for (const changed of [socket('other'), socket('phone', new X509Certificate(rootCertificates[1]).raw), socket('phone', Buffer.alloc(0))]) {
      expect(reauthorizeDirect(changed, principal)).toEqual(refuse(401, 'peer_not_paired', 'phone'));
    }
  });

  it('deduplicates only legacy pairing warnings across transports', () => {
    delete peer.tlsCertificateFingerprint;
    const result = authenticatePeer(socket());
    expect(result).toEqual(refuse(401, 'needs_pairing', 'phone'));
    if (!isRefusal(result)) throw new Error('unexpected authorization');
    logRefusedPeer('rest', result, 'host');
    logRefusedPeer('ws', result, 'host');
    logRefusedPeer('ws', refuse(401, 'peer_not_paired', 'phone'), 'host');
    expect(appLog).toHaveBeenCalledTimes(2);
    expect(appLog).toHaveBeenLastCalledWith('core:annex', 'warn', expect.any(String), {
      meta: { surface: 'ws', error: 'peer_not_paired', fingerprint: 'phone', remoteAddress: 'host', reason: 'certificate-mismatch' },
    });
  });
});

it('sanitizes session metadata in memory and scopes saved observations to the presented pin', () => {
  const session = { ...peer, tlsCertificateFingerprint: 'session' };
  mobileSessionPeers.set('phone', session);
  rememberAuthenticatedClient('phone', 'session', { app: 'go', version: 'bad\nvalue' });
  const { ctx } = context();
  rememberAuthenticatedClient('phone', 'session', undefined);
  rememberClientHeader(ctx.req, 'phone', 'session');
  expect(session.client).toEqual({ app: 'go' });
  expect(recordClientInfo).not.toHaveBeenCalled();
  ctx.req.headers[ANNEX_CLIENT_HEADER] = 'app=desktop; protocol=2';
  rememberClientHeader(ctx.req, 'phone', principal.pin);
  expect(recordClientInfo).toHaveBeenCalledWith('phone', principal.pin, { app: 'desktop', protocol: 2 });
  expect(session.client).toEqual({ app: 'go' });
  rememberAuthenticatedClient('phone', 'session', null);
  expect(session.client).toBeUndefined();
});

describe('delayed requests', () => {
  it('refuses a peer removed during the read before parsing even malformed JSON', async () => {
    const { ctx, res, tracked } = context('{');
    const handler = vi.fn();
    readJsonBody(ctx, handler);
    vi.mocked(getPeer).mockReturnValue(undefined);
    await tracked();
    expect(handler).not.toHaveBeenCalled();
    expect(res.statusCode).toBe(401);
    expect(JSON.parse(res.result().body.toString())).toEqual({
      error: 'peer_not_paired', message: refuse(401, 'peer_not_paired').message,
    });
  });

  it('tracks handler completion and bounds failures after valid JSON', async () => {
    const { ctx, res, tracked } = context('{"id":3}');
    const handler = vi.fn(async () => { throw new Error('private'); });
    readJsonBody(ctx, handler);
    await tracked();
    expect(handler).toHaveBeenCalledWith({ id: 3 });
    expect(res.statusCode).toBe(500);
    expect(JSON.parse(res.result().body.toString())).toEqual({ error: 'internal_error' });
  });

  it('drains above the route-specific byte limit', async () => {
    const { ctx, res, tracked } = context('"é"');
    const handler = vi.fn();
    readJsonBody(ctx, handler, 3);
    await tracked();
    expect(res.statusCode).toBe(413);
    expect(res.getHeader('connection')).toBe('close');
    if (!res.writableEnded) await once(res, 'finish');
    expect(JSON.parse(res.result().body.toString())).toEqual({ error: 'too_large', maxBytes: 3 });
    expect(handler).not.toHaveBeenCalled();
  });

  it('rejects malformed JSON from a still-authorized caller', async () => {
    const { ctx, res, tracked } = context('{');
    const handler = vi.fn();
    readJsonBody(ctx, handler);
    await tracked();
    expect(res.statusCode).toBe(400);
    expect(JSON.parse(res.result().body.toString())).toEqual({ error: 'invalid_json' });
    expect(handler).not.toHaveBeenCalled();
  });

  it.each([false, true])('settles a failed upload safely with headers sent = %s', async committed => {
    const { ctx, res, tracked } = context();
    if (committed) res.writeHead(202);
    const handler = vi.fn();
    readJsonBody(ctx, handler);
    ctx.req.emit('aborted');
    await tracked();
    expect(handler).not.toHaveBeenCalled();
    if (committed) {
      expect(res.statusCode).toBe(202);
      expect(res.destroyed).toBe(true);
      expect(res.result().complete).toBe(false);
    } else {
      expect(res.statusCode).toBe(400);
      expect(JSON.parse(res.result().body.toString())).toEqual({ error: 'invalid_body' });
    }
  });

  it('requires the original reverse recovery scope and a live request even while paired', () => {
    const { ctx, deadline } = context();
    ctx.assertRecoveryCurrent = vi.fn().mockImplementationOnce(() => { throw new Error('retired scope'); });
    const current = pairingRequestFence(ctx);
    expect(current).toThrow('retired scope');
    current();
    deadline.abort();
    expect(current).toThrow('pairing_request_retired');
  });

  it('refuses a new session with identical trust scalars while waiting', () => {
    mobileSessionPeers.set('phone', peer);
    const { ctx } = context();
    const current = pairingRequestFence(ctx);
    current();
    mobileSessionPeers.set('phone', { ...peer });
    expect(ctx.reauthorize().ok).toBe(true);
    expect(current).toThrow('pairing_request_retired');
  });

  it('retires reads with their epoch and pairing requests with their server run', () => {
    const { ctx } = context();
    const caller = readCallerOf(ctx), current = pairingRequestFence(ctx);
    expect(caller.waiting()).toBe(true);
    const epoch = mobileCommands.epoch;
    try {
      Object.assign(mobileCommands, { epoch: 'next' });
      expect(caller.waiting()).toBe(false);
      current();
      nextServerGeneration();
      expect(current).toThrow('pairing_request_retired');
    } finally { Object.assign(mobileCommands, { epoch }); }
  });
});
