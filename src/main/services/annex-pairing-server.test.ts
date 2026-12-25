import { generateKeyPairSync } from 'crypto';
import { EventEmitter } from 'events';
import type { IncomingMessage, ServerResponse } from 'http';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AnnexPeer } from '../../shared/types';
import { savedPairingIncarnation } from './annex-pairing-incarnation';
import * as pairing from './annex-pairing-server';

const state = vi.hoisted(() => ({
  randomInt: vi.fn(), broadcast: vi.fn(), served: vi.fn(), changed: vi.fn(),
  check: vi.fn(), failed: vi.fn(), forgive: vi.fn(), success: vi.fn(), unlock: vi.fn(),
  stored: new Map<string, AnnexPeer>(), sessions: new Map<string, AnnexPeer>(), waiting: new Map<string, number>(),
  refusals: new Set<string>(), add: vi.fn(), remove: vi.fn(), routes: vi.fn(),
  authenticate: vi.fn(), remember: vi.fn(), header: vi.fn(), renewed: vi.fn(), renew: vi.fn(),
  close: vi.fn(), channel: vi.fn(), leases: vi.fn(), voice: vi.fn(),
  cert: vi.fn(), der: vi.fn(), cn: vi.fn(), binding: vi.fn(), fingerprint: vi.fn(),
  identity: vi.fn(), enabled: vi.fn(), refused: vi.fn(), join: vi.fn(), removal: vi.fn(),
  sockets: { tlsServer: {} as object | null, wss: { clients: new Set([1, 2]) } },
}));
vi.mock('crypto', async importOriginal => ({ ...await importOriginal<typeof import('crypto')>(), randomInt: state.randomInt }));
vi.mock('../telemetry/facade', () => ({ tel: {} }));
vi.mock('../telemetry/annex-telemetry', () => ({ recordPairServed: state.served, pairResultFor: (error: string) => error }));
vi.mock('../util/ipc-broadcast', () => ({ broadcastToAllWindows: state.broadcast }));
vi.mock('./log-service', () => ({ appLog: vi.fn() }));
vi.mock('./log-failure', () => ({ logFailure: vi.fn() }));
vi.mock('./agent-runtime/chat-attachments', () => ({ STAGED_TTL_MS: 1000 }));
vi.mock('./mobile-control', () => ({}));
vi.mock('./annex-advertise', () => ({
  advertisedHosts: () => ['10.0.0.2'], bonjourService: {}, pairingPort: 2345, serverPort: 1234,
}));
vi.mock('./annex-cut-off', () => ({ closePeerSockets: state.close }));
vi.mock('./annex-device-signal', () => ({ devicesChanged: state.changed }));
vi.mock('./annex-identity', () => ({
  computeFingerprint: state.fingerprint, getPublicIdentity: state.identity, getOrCreateIdentity: state.identity,
}));
vi.mock('./annex-network-channel', () => ({ closeFor: state.channel }));
vi.mock('./annex-network-membership', () => ({
  noteLocalJoin: state.join, noteLocalRemoval: state.removal, refusesNewMember: state.refused,
  readPairing: (value: unknown) => value, pairingForJoiner: (_fp: string, pairing: unknown) => pairing,
  ensureOwnPairing: () => ({ id: 'server' }),
}));
vi.mock('./annex-pairing-renewal', () => ({ notePairingRenewed: state.renewed }));
vi.mock('./annex-parked-sockets', () => ({ endUnauthorizedBackgroundLeases: state.leases }));
vi.mock('./annex-peer-auth', () => ({
  awaitingFirstConnection: state.waiting, loggedRefusals: state.refusals, authenticatePeer: state.authenticate,
  rememberClientHeader: state.remember, serverClientHeader: state.header,
}));
vi.mock('./annex-peer-store', () => ({ peekPeerStoreProblem: () => undefined }));
vi.mock('./annex-peers', () => ({
  checkBruteForce: state.check, recordFailedAttempt: state.failed, forgiveFailedAttempt: state.forgive,
  recordSuccessfulAttempt: state.success, unlockPairing: state.unlock, withSavedRoutes: state.routes,
  getPeer: (fp: string) => state.stored.get(fp), addPeer: state.add, removePeer: state.remove,
  listPeersForDisplay: () => [...state.stored.values()],
}));
vi.mock('./annex-reverse-io', () => ({ PEER_REVOKED_CLOSE_CODE: 4001 }));
vi.mock('./annex-settings', () => ({
  getSettings: () => ({ alias: 'Host', deviceName: 'Desk', color: 'blue', icon: 'mac', private: true }),
  networkEnabled: state.enabled,
}));
vi.mock('./annex-sockets', () => ({
  get tlsServer() { return state.sockets.tlsServer; }, wss: state.sockets.wss,
  humanPairings: { renew: state.renew }, mobileSessionPeers: state.sessions, PHONE_ICON: /phone|pad|tablet|mobile/i,
  findPairedPeer: (fp: string) => state.sessions.get(fp) ?? state.stored.get(fp),
}));
vi.mock('./annex-tls', () => ({
  extractPeerCertificateFingerprint: state.cert, extractPeerCertificateDer: state.der, extractPeerFingerprint: state.cn,
  verifyCertBinding: state.binding, certificatePemFromDer: () => 'pem', getCertificateFingerprint: () => 'ab'.repeat(32),
}));
vi.mock('./annex-voice-calls', () => ({ voiceDeviceEnded: state.voice }));

const publicKey = generateKeyPairSync('ed25519').publicKey.export({ format: 'der', type: 'spki' }).toString('base64');
const otherKey = generateKeyPairSync('x25519').publicKey.export({ format: 'der', type: 'spki' }).toString('base64');
const host = { fingerprint: 'host', publicKey: 'host-key', alias: 'Host', icon: 'mac', color: 'blue' };
const now = Date.UTC(2026, 5, 1);
const pin = '000007';
const valid = { pin, publicKey };
const peer: AnnexPeer = {
  fingerprint: 'peer', publicKey, alias: 'Laptop', icon: 'computer', color: 'indigo', role: 'controller',
  pairedAt: new Date(now).toISOString(), lastSeen: new Date(now).toISOString(), tlsCertificateFingerprint: 'cert',
};

// Emit the body separately so admission, simultaneous reads and post-read checks can be observed independently.
function request(method = 'POST', url = '/pair', origin = '', remoteAddress = 'addr') {
  const stream = Object.assign(new EventEmitter(), {
    method, url, headers: { origin }, socket: { remoteAddress }, resume: vi.fn(), pause: vi.fn(), readableEnded: false,
  });
  const response = { writeHead: vi.fn(), setHeader: vi.fn(), write: vi.fn(), end: vi.fn() };
  const req = stream as unknown as IncomingMessage;
  const res = response as unknown as ServerResponse;
  function body(raw: string) {
    stream.emit('data', Buffer.from(raw));
    stream.readableEnded = true;
    stream.emit('end');
  }
  function reply() {
    expect(response.writeHead).toHaveBeenCalledTimes(1);
    expect(response.end).toHaveBeenCalledTimes(1);
    const json = response.write.mock.calls[0]?.[0] ?? response.end.mock.calls[0][0];
    return { status: response.writeHead.mock.calls[0][0], body: json ? JSON.parse(json) : undefined };
  }
  return { req, res, stream, response, body, reply };
}

async function pair(data: unknown = valid, address = 'addr') {
  const r = request('POST', '/pair', '', address);
  const done = pairing.handleTlsPair(r.req, r.res);
  r.body(typeof data === 'string' ? data : JSON.stringify(data));
  await done;
  return r.reply();
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  vi.setSystemTime(now);
  let next = 7;
  state.randomInt.mockImplementation(() => next++);
  state.sockets.tlsServer = {};
  state.identity.mockReturnValue({ ...host, privateKey: 'never disclose' });
  state.check.mockReturnValue({ allowed: true });
  state.cn.mockReturnValue('peer');
  state.fingerprint.mockReturnValue('peer');
  state.cert.mockReturnValue('cert');
  state.der.mockReturnValue(Buffer.from('der'));
  state.enabled.mockReturnValue(true);
  state.routes.mockImplementation((_stored, saved) => saved);
  state.add.mockImplementation(saved => state.stored.set(saved.fingerprint, saved));
  state.remove.mockImplementation(fp => state.stored.delete(fp));
  pairing.rotatePin('start', false);
});

afterEach(() => {
  pairing.stopPairing();
  pairing.setPinReusable(false);
  pairing.setListenerPortsMoved({});
  state.stored.clear();
  state.sessions.clear();
  state.waiting.clear();
  state.refusals.clear();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('public pairing listener', () => {
  it('exchanges client headers only for an authenticated preflight', async () => {
    const r = request('OPTIONS');
    state.authenticate.mockReturnValue({ ok: true, fingerprint: 'peer', principal: { pin: 'cert' } });
    await pairing.handlePairingRequest(r.req, r.res);
    expect(state.remember).toHaveBeenCalledWith(r.req, 'peer', 'cert');
    expect(state.header).toHaveBeenCalledWith(r.res);
    expect(r.reply().status).toBe(204);
  });

  it.each(['file://', 'http://localhost:3000', 'https://127.0.0.1:8000', 'http://localhost.example', 'null', ''])(
    'answers preflight and restricts reflection of %j', async origin => {
      const r = request('OPTIONS', '/pair', origin);
      state.authenticate.mockReturnValue({ ok: false });
      await pairing.handlePairingRequest(r.req, r.res);
      expect(r.reply().status).toBe(204);
      const headers = Object.fromEntries(r.response.setHeader.mock.calls);
      const local = ['file://', 'http://localhost:3000', 'https://127.0.0.1:8000'].includes(origin);
      expect(headers).toEqual({
        'Access-Control-Allow-Methods': 'GET, POST, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type',
        ...(local && { 'Access-Control-Allow-Origin': origin, Vary: 'Origin' }),
      });
      expect(state.header).not.toHaveBeenCalled();
      expect(state.remember).not.toHaveBeenCalled();
    },
  );

  it('returns only public identity fields on GET and refuses wrong paths and methods', async () => {
    for (const [method, url] of [['POST', '/api/v1/identity'], ['GET', '/pair'], ['GET', '/api/v1/identity?extra']]) {
      const r = request(method, url);
      await pairing.handlePairingRequest(r.req, r.res);
      expect(r.reply()).toEqual({ status: 404, body: { error: 'not_found' } });
    }
    const r = request('GET', '/api/v1/identity');
    await pairing.handlePairingRequest(r.req, r.res);
    expect(r.reply()).toEqual({ status: 200, body: host });
    state.identity.mockReturnValue(null);
    const missing = request('GET', '/api/v1/identity');
    await pairing.handlePairingRequest(missing.req, missing.res);
    expect(missing.reply()).toEqual({ status: 503, body: { error: 'identity_not_ready' } });
  });

  it('rejects plaintext uniformly and replaces only the exposed current PIN within the 16 KiB cap', async () => {
    for (const raw of ['{', '{"pin":7}', '{"pin":"000008"}', JSON.stringify(valid).padEnd(16385), JSON.stringify(valid).padEnd(16384)]) {
      const r = request();
      const done = pairing.handlePairingRequest(r.req, r.res);
      r.body(raw);
      await done;
      expect(r.reply()).toMatchObject({ status: 410, body: { error: 'update_required' } });
      expect(pairing.getStatus().pin).toBe(raw.length === 16384 ? '000008' : pin);
    }
    expect(state.add).not.toHaveBeenCalled();
    expect(await pair()).toMatchObject({ status: 409, body: { error: 'invalid_pin' } });
  });
});

describe('TLS admission and lockout', () => {
  it('treats a short PIN as a wrong guess and resets the install counter on success', async () => {
    for (let i = 0; i < 9; i++) {
      expect(await pair({ ...valid, pin: '7' })).toMatchObject({ status: 409, body: { error: 'invalid_pin' } });
    }
    expect((await pair()).status).toBe(200);
    expect((await pair({ ...valid, pin: '123' })).body.error).toBe('invalid_pin');
    expect(pairing.pairingPaused).toBe(false);
  });

  it.each([
    ['{', 'invalid_json'], [{ pin: 7 }, 'invalid_json'], [{ ...valid, pairingMode: null }, 'invalid_pairing_mode'],
    [{ pin }, 'client_certificate_required'], [{ pin, publicKey: 'bad' }, 'invalid_public_key'],
    [{ pin, publicKey: otherKey }, 'invalid_public_key'],
  ] as const)('rejects malformed credentials %j', async (body, error) => {
    expect(await pair(body)).toMatchObject({ status: 400, body: { error } });
    expect(state.failed).toHaveBeenCalledWith('addr');
    expect(state.success).not.toHaveBeenCalled();
    expect(state.add).not.toHaveBeenCalled();
  });

  it.each(['cert', 'der', 'cn'] as const)('requires the presented certificate and matching key identity (%s)', async key => {
    state[key].mockReturnValue(key === 'cn' ? 'someone-else' : null);
    expect(await pair()).toMatchObject({ status: 400, body: { error: 'client_certificate_required' } });
    expect(state.add).not.toHaveBeenCalled();
    expect(state.success).not.toHaveBeenCalled();
  });

  it('refuses oversized and aborted bodies without proceeding to authentication', async () => {
    expect(await pair(JSON.stringify(valid).padEnd(1024 * 1024 + 1))).toEqual({
      status: 413, body: { error: 'too_large', maxBytes: 1024 * 1024 },
    });
    const r = request();
    const done = pairing.handleTlsPair(r.req, r.res);
    r.stream.emit('aborted');
    await done;
    expect(r.reply()).toEqual({ status: 400, body: undefined });
    expect(state.cn).not.toHaveBeenCalled();
    expect(state.served).toHaveBeenCalledTimes(2);
  });

  it.each([true, false])('drains a throttled address without charging another guess (locked %s)', async locked => {
    state.check.mockReturnValue({ allowed: false, locked, delayMs: 123 });
    const r = request();
    await pairing.handleTlsPair(r.req, r.res);
    expect(r.stream.resume).toHaveBeenCalledOnce();
    expect(state.failed).not.toHaveBeenCalled();
    expect(r.reply()).toMatchObject({ status: 429, body: locked ? { error: 'pairing_locked' } : { error: 'rate_limited', retryAfterMs: 123 } });
  });

  it('charges before reading and stops even in-flight guesses at ten wrong PINs across addresses and rotations', async () => {
    const r = request();
    const pending = pairing.handleTlsPair(r.req, r.res);
    expect(state.failed).toHaveBeenCalledWith('addr');
    for (let i = 0; i < 10; i++) {
      if (i === 5) pairing.regeneratePin();
      expect(await pair({ ...valid, pin: '999999' }, String(i))).toMatchObject({ status: 409, body: { error: 'invalid_pin' } });
      expect(pairing.pairingPaused).toBe(i === 9);
    }
    r.body(JSON.stringify({ ...valid, pin: '000008' }));
    await pending;
    expect(r.reply()).toMatchObject({ status: 429, body: { error: 'pairing_locked' } });
    expect(state.forgive).toHaveBeenCalledExactlyOnceWith('addr');
    expect((await pair()).status).toBe(429);
    expect(state.check).toHaveBeenCalledTimes(11);
    expect(state.add).not.toHaveBeenCalled();
    pairing.allowPairingAgain();
    expect(state.unlock).toHaveBeenCalledOnce();
    expect(pairing.getStatus()).toMatchObject({ pairingPaused: false, pin: '000009' });
    expect((await pair({ ...valid, pin: '999999' })).status).toBe(409);
    expect(pairing.pairingPaused).toBe(false);
  });
});

describe('PIN lifetime, persistence and device cleanup', () => {
  it('advertises the fresh PIN only over TLS and rotates at exactly ten minutes', async () => {
    expect(state.randomInt).toHaveBeenCalledWith(0, 1_000_000);
    const moved = { pairing: { preferred: 2222, bound: 2345 } };
    pairing.setListenerPortsMoved(moved);
    expect(pairing.getStatus()).toMatchObject({
      pin, pairingPort: 2345, port: 1234, advertising: true, connectedCount: 2, tlsEnabled: true,
      pairingHosts: ['10.0.0.2'], listenerPortsMoved: moved,
    });
    vi.advanceTimersByTime(599_999);
    expect(pairing.getStatus().pin).toBe(pin);
    vi.advanceTimersByTime(1);
    const status = pairing.getStatus();
    expect(new URL(status.pairingUrl!).searchParams.get('pin')).toBe('000008');
    expect(state.broadcast).toHaveBeenCalledWith(expect.any(String), status);
    expect((await pair()).body.error).toBe('pin_expired');
    state.sockets.tlsServer = null;
    expect(pairing.getStatus()).not.toHaveProperty('pairingUrl');
    expect(pairing.getStatus()).not.toHaveProperty('tlsCertificateFingerprint');
    vi.advanceTimersByTime(600_000);
    expect(pairing.getStatus().pin).toBe('000008');
  });

  it('keeps the harness PIN usable without scheduled rotation or first-connection cleanup', async () => {
    pairing.setPinReusable(true);
    pairing.rotatePin('start', false);
    vi.advanceTimersByTime(600_001);
    const reusable = { ...valid, pin: '000008' };
    expect((await pair(reusable)).status).toBe(200);
    expect((await pair(reusable)).status).toBe(200);
    expect(state.add).toHaveBeenCalledTimes(2);
    expect(state.waiting.size).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('expires even before a delayed timer fires and forgets regenerated PINs at their deadline', async () => {
    vi.setSystemTime(now + 600_000);
    expect(await pair()).toMatchObject({ status: 410, body: { error: 'pin_expired' } });
    pairing.regeneratePin();
    vi.setSystemTime(now + 1_199_999);
    expect(await pair()).toMatchObject({ status: 410, body: { error: 'pin_expired' } });
    expect(state.forgive).toHaveBeenCalledTimes(2);
    vi.setSystemTime(now + 1_200_000);
    expect((await pair()).body.error).toBe('invalid_pin');
  });

  it('replays the original token only for the still-paired device until the original PIN deadline', async () => {
    state.refusals.add('peer');
    vi.setSystemTime(now + 590_000);
    const original = await pair({ ...valid, alias: ' Laptop ' });
    expect(original).toEqual({ status: 200, body: {
      ...host, token: expect.stringMatching(/^[\da-f-]{36}$/), tlsCertificateFingerprint: 'ab'.repeat(32),
      mobileProtocolVersion: 1, pairingMode: 'persistent',
    } });
    expect(state.stored.get('peer')).toEqual({
      ...peer, pairedAt: new Date(now + 590_000).toISOString(), lastSeen: new Date(now + 590_000).toISOString(),
    });
    expect(savedPairingIncarnation(state.stored.get('peer')!)).toBeDefined();
    expect(state.waiting.get('peer')).toBe(now + 1_190_000);
    expect(state.refusals.has('peer')).toBe(false);
    expect(state.renewed).toHaveBeenCalledWith('peer');
    expect(state.renew).toHaveBeenCalledWith('peer');
    expect(state.leases).toHaveBeenCalledWith('peer');
    expect(pairing.getStatus().pin).toBe('000008');
    expect(await pair({ ...valid, alias: 'renamed' })).toEqual(original);
    expect(state.success).toHaveBeenCalledTimes(2);
    expect(state.remember).toHaveBeenCalledTimes(2);
    expect(state.header).toHaveBeenCalledTimes(2);
    state.cert.mockReturnValueOnce('other-cert');
    expect((await pair()).body.error).toBe('pin_used');
    state.stored.clear();
    expect((await pair()).body.error).toBe('pin_used');
    expect(state.forgive).toHaveBeenCalledTimes(2);
    expect(state.add).toHaveBeenCalledOnce();
    vi.setSystemTime(now + 600_000);
    expect((await pair()).body.error).toBe('invalid_pin');
  });

  it('checks both spent identity fields independently of the current peer lookup', async () => {
    await pair();
    // Model a stale directory entry that independently matches the presented certificate.
    state.stored.set('other', { ...peer, fingerprint: 'other' });
    state.cn.mockReturnValueOnce('other');
    state.fingerprint.mockReturnValueOnce('other');
    expect(await pair()).toMatchObject({ status: 410, body: { error: 'pin_used' } });
    state.stored.set('peer', { ...peer, tlsCertificateFingerprint: 'replacement' });
    state.cert.mockReturnValue('replacement');
    expect(await pair()).toMatchObject({ status: 410, body: { error: 'pin_used' } });
    expect(state.success).toHaveBeenCalledOnce();
  });

  it('renews the grace period and retains saved routes on a same-pin re-pair', async () => {
    await pair();
    const stored = state.stored.get('peer');
    vi.setSystemTime(now + 3000);
    expect((await pair({ ...valid, pin: '000008' })).status).toBe(200);
    expect(state.waiting.get('peer')).toBe(now + 603_000);
    expect(state.routes).toHaveBeenLastCalledWith(stored, expect.any(Object), true);
    expect(state.voice).toHaveBeenCalledExactlyOnceWith('peer');
    expect(state.close).not.toHaveBeenCalled();
  });

  it('does not borrow saved routes when replacing a different session pairing', async () => {
    const stored = { ...peer, tlsCertificateFingerprint: 'saved' };
    state.stored.set('peer', stored);
    state.sessions.set('peer', { ...peer, tlsCertificateFingerprint: 'session' });
    state.binding.mockReturnValue(true);
    expect((await pair()).status).toBe(200);
    expect(state.sessions.has('peer')).toBe(false);
    expect(state.routes).toHaveBeenCalledWith(stored, expect.any(Object), false);
  });

  it('demands signed certificate continuity before replacing a pin or carrying routes forward', async () => {
    const old = { ...peer, tlsCertificateFingerprint: 'old' };
    state.stored.set('peer', old);
    const body = { ...valid, certBinding: 'proof' };
    expect(await pair(body)).toMatchObject({ status: 409, body: { error: 'peer_already_paired' } });
    expect(state.binding).toHaveBeenCalledWith(publicKey, Buffer.from('der'), 'proof');
    expect(state.forgive).toHaveBeenCalledWith('addr');
    expect(state.close).not.toHaveBeenCalled();
    expect(state.add).not.toHaveBeenCalled();
    state.binding.mockReturnValue(true);
    expect((await pair(body)).status).toBe(200);
    expect(state.close).toHaveBeenCalledWith('peer', 4001, 'peer_not_paired', true);
    expect(state.channel).toHaveBeenCalledWith('peer');
    expect(state.voice).toHaveBeenCalledWith('peer');
    expect(state.routes).toHaveBeenCalledWith(old, expect.objectContaining({ tlsCertificateFingerprint: 'cert' }), true);
    expect(state.waiting.size).toBe(0);
  });

  it('keeps session phones out of storage and membership even if they request a network join', async () => {
    const reply = await pair({ ...valid, pairingMode: 'session', network: 1, alias: ' desk ' });
    expect(reply.body.pairingMode).toBe('session');
    expect(reply.body).not.toHaveProperty('network');
    expect(state.sessions.get('peer')).toMatchObject({ role: 'controller', alias: 'Phone' });
    expect(state.changed).toHaveBeenCalledOnce();
    expect(state.add).not.toHaveBeenCalled();
    expect(state.join).not.toHaveBeenCalled();
  });

  it.each([
    [{ pairingMode: 'persistent' }, 'phone', 'Phone'], [{ icon: 'tablet' }, 'phone', 'Phone'], [{}, 'desktop', 'Computer'],
  ] as const)('joins a verified network member with %j', async (fields, kind, alias) => {
    const selfPairing = { id: 'client', joinedAt: 'earlier' };
    const result = await pair({ ...valid, ...fields, network: 1, selfPairing, alias: ' HOST ' });
    expect(result).toMatchObject({ status: 200, body: { network: 1, pairing: selfPairing, serverPairing: { id: 'server' } } });
    expect(state.stored.get('peer')).toMatchObject({
      alias, role: 'member', kind, addedBy: 'host', pairingId: 'client', pairedAt: 'earlier', tlsCertificatePem: 'pem',
    });
    expect(state.join).toHaveBeenCalledWith('peer');
  });

  it('refuses a removed member without consuming its PIN and permits ordinary pairing with network off', async () => {
    state.refused.mockReturnValue(true);
    expect(await pair({ ...valid, network: 1 })).toMatchObject({ status: 409, body: { error: 'removed_from_network' } });
    expect(state.add).not.toHaveBeenCalled();
    state.enabled.mockReturnValue(false);
    expect((await pair({ ...valid, network: 1 })).status).toBe(200);
    expect(state.stored.get('peer')?.role).toBe('controller');
    expect(state.join).not.toHaveBeenCalled();
  });

  it('drops unconnected sessions at the deadline, retaining a saved peer if network removal failed', () => {
    for (const fp of ['keep', 'drop', 'later']) {
      state.waiting.set(fp, fp === 'later' ? now + 1 : now);
      state.sessions.set(fp, peer);
      state.stored.set(fp, peer);
    }
    state.removal.mockImplementationOnce(() => { throw new Error('storage'); });
    pairing.dropUnconnectedPeers();
    expect([...state.sessions.keys()]).toEqual(['later']);
    expect([...state.waiting.keys()]).toEqual(['later']);
    expect([...state.stored.keys()]).toEqual(['keep', 'later']);
    expect(state.remove).toHaveBeenCalledExactlyOnceWith('drop');
    expect(state.changed).toHaveBeenCalledTimes(2);
    expect(state.broadcast).toHaveBeenCalledOnce();
  });

  it('stops timers and clears both spent and expired PIN history on shutdown', async () => {
    await pair();
    pairing.regeneratePin();
    pairing.stopPairing();
    expect(pairing.currentPinIssuedAt).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
    expect(pairing.getStatus().pin).toBe('');
    pairing.rotatePin('start', false);
    for (const old of [pin, '000008']) expect((await pair({ ...valid, pin: old })).body.error).toBe('invalid_pin');
  });
});
