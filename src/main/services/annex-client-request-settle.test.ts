/**
 * #4406: every Annex client request settles. A direct request fails with the
 * control route's typed errors, says whether it may have run, and has a
 * deadline; the bulletin reads use it; pre-pairing requests settle on a reset.
 * The client's https calls go to a plain local server, so resets are real.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import type { IncomingMessage } from 'http';
import type * as tls from 'tls';
import type { AnnexPeer } from '../../shared/types';

const { mockBrowser, mockBonjourInstance, BonjourConstructor, WebSocketMock } = vi.hoisted(() => {
  const browser = { stop: vi.fn() };
  const bonjour = { find: vi.fn(), destroy: vi.fn() };
  const ctor = vi.fn();
  const wsMock = Object.assign(vi.fn(), { OPEN: 1, CLOSED: 3 });
  return { mockBrowser: browser, mockBonjourInstance: bonjour, BonjourConstructor: ctor, WebSocketMock: wsMock };
});

vi.mock('bonjour-service', () => ({ default: BonjourConstructor }));
vi.mock('./annex-network-channel', () => ({ connectTo: vi.fn(), closeFor: vi.fn(), closeAll: vi.fn(), hasChannel: vi.fn(() => false) }));
vi.mock('./annex-network-membership', () => ({
  initNetworkMembership: vi.fn(),
  noteLocalJoin: vi.fn(),
  noteLocalRemoval: vi.fn(),
  ownPairing: vi.fn(() => undefined),
  readPairing: (v: { id?: unknown; joinedAt?: unknown } | null | undefined) => (v && typeof v.id === 'string' && typeof v.joinedAt === 'string' ? { id: v.id, joinedAt: v.joinedAt } : undefined),
  pairingForJoiner: vi.fn((_fp: string, offered?: { id: string; joinedAt: string }) => offered ?? { id: '6f1c2a3e-0000-4000-8000-00000000a001', joinedAt: '2026-11-08T10:00:00.000Z' }),
  ensureOwnPairing: vi.fn(() => ({ id: '6f1c2a3e-0000-4000-8000-00000000aaaa', joinedAt: '2026-11-01T09:00:00.000Z' })),
  adoptOwnPairing: vi.fn(),
  refusesNewMember: vi.fn(() => false),
}));
vi.mock('ws', () => ({ WebSocket: WebSocketMock }));
vi.mock('./annex-identity', () => ({
  getOrCreateIdentity: vi.fn(),
  getIdentity: vi.fn(),
  getPublicIdentity: vi.fn(),
  computeFingerprint: vi.fn(),
}));
vi.mock('./annex-tls', () => ({
  PIN_MISMATCH_CODE: 'ERR_ANNEX_PIN_MISMATCH',
  extractPeerFingerprint: vi.fn(),
  extractPeerCertificateFingerprint: vi.fn(),
  createPinnedTlsClientOptions: vi.fn(),
  probePeerCertificate: vi.fn(),
  verifyPinnedEndpoint: vi.fn(),
  signCertBinding: vi.fn(),
  sameCertificateFingerprint: (a?: string, b?: string) => !!a && a.replace(/:/g, '').toLowerCase() === b?.replace(/:/g, '').toLowerCase(),
}));
vi.mock('./annex-peers', () => ({
  controlsThisMachine: (p?: { role?: string } | null) => p?.role === 'controller' || p?.role === 'member',
  controlledFromHere: (p?: { role?: string; kind?: string } | null) => p?.role === 'satellite' || (p?.role === 'member' && p.kind !== 'phone'),
  noteReached: vi.fn(),
  setTypedHost: vi.fn(() => true),
  getPeer: vi.fn(),
  peekPeerAlias: vi.fn(),
  addPeer: vi.fn(),
  updateLastSeen: vi.fn(),
  recordClientInfo: vi.fn(),
  recordLastSeen: vi.fn(),
  removePeer: vi.fn(),
  listPeers: vi.fn(),
  listPeersForDisplay: vi.fn(),
  peerNeedsPairing: vi.fn(),
  trustOf: vi.fn(),
  commitVerifiedRoute: vi.fn(),
  withSavedRoutes: vi.fn(),
}));
vi.mock('./annex-settings', () => ({
  networkEnabled: (s?: { networkEnabled?: boolean }) => s?.networkEnabled !== false,
  getSettings: vi.fn(),
  getLastPorts: vi.fn(),
  saveSettings: vi.fn(),
}));
vi.mock('./annex-server', () => ({
  closeSocketsUnlessController: vi.fn(),
  liveListenerPorts: vi.fn(() => ({})),
}));
vi.mock('./clubhouse-mcp/tools/device-tools', () => ({ setDeviceToolHost: vi.fn() }));
vi.mock('./clubhouse-mcp/tools/annex-network-tools', () => ({ setAnnexNetworkToolHost: vi.fn() }));
vi.mock('./log-service', () => ({ appLog: vi.fn() }));
vi.mock('../util/ipc-broadcast', () => ({
  onWindowBroadcast: () => () => {},
  broadcastToAllWindows: vi.fn(),
}));
const real = vi.hoisted(() => ({ port: 0 }));
vi.mock('http', async (importOriginal) => {
  const actual = await importOriginal<typeof import('http')>();
  return { ...actual, get: vi.fn(actual.get), request: vi.fn(actual.request) };
});
/** The client's pinned https calls go to a plain local server, so real sockets reset and trickle. */
vi.mock('https', async (importOriginal) => {
  const actual = await importOriginal<typeof import('https')>();
  const http = await import('http');
  const toLocal = (url: string, options: Record<string, unknown>) => {
    const { pathname, search } = new URL(url);
    return [`http://127.0.0.1:${real.port}${pathname}${search}`, { method: options.method, headers: options.headers, signal: options.signal, timeout: options.timeout } as import('http').RequestOptions] as const;
  };
  return {
    ...actual,
    request: vi.fn((url: string, options: Record<string, unknown>, cb: (res: IncomingMessage) => void) => http.request(...toLocal(url, options), cb)),
    get: vi.fn((url: string, options: Record<string, unknown>, cb: (res: IncomingMessage) => void) => http.get(...toLocal(url, options), cb)),
  };
});

import * as http from 'http';
import type { AddressInfo } from 'net';
import * as annexClient from './annex-client';
import * as annexPeers from './annex-peers';
import * as annexIdentity from './annex-identity';
import * as annexTls from './annex-tls';
import * as annexSettings from './annex-settings';
import { ControlRequestError } from './annex-control';
import { GROUP_PROJECT_WRITE_PATH } from '../../shared/group-project-network';
import { ANNEX_FILE_LIMITS } from '../../shared/annex-files';
import { ANNEX_CLIENT_HEADER } from '../../shared/annex-client-info';
import { ANNEX_FRAME_MAX_BYTES } from '../../shared/icon-limits';

const LOCAL_IDENTITY = { publicKey: 'local-pub-key', privateKey: 'local-priv-key', fingerprint: 'aa:bb:cc:dd', createdAt: '2026-01-01T00:00:00.000Z' };
const SAT_FP = 'dd:04:dd:04';
const SAT_PEER: AnnexPeer = {
  fingerprint: SAT_FP, publicKey: 'sat-pub-key', alias: 'Remote Studio', icon: 'computer', color: 'indigo',
  pairedAt: '2026-01-01T00:00:00.000Z', lastSeen: '2026-01-01T00:00:00.000Z', role: 'satellite', kind: 'desktop',
  tlsCertificateFingerprint: '11:22:33:44', tlsCertificatePem: '-----BEGIN CERTIFICATE-----\nFAKE\n-----END CERTIFICATE-----\n',
};

type Handler = (req: http.IncomingMessage, res: http.ServerResponse) => void;
let server: http.Server;
let handle: Handler;
let arrived: Promise<void>;

/** Resolves with 'pending' if `promise` hasn't settled within `ms` of real time. */
function within<T>(promise: Promise<T>, ms = 1_500): Promise<T | 'pending'> {
  return Promise.race([promise, new Promise<'pending'>((resolve) => setTimeout(() => resolve('pending'), ms))]);
}
const failure = (promise: Promise<unknown>) => within(promise.then(() => 'resolved', (error: unknown) => error));

beforeEach(async () => {
  BonjourConstructor.mockImplementation(function () { return mockBonjourInstance; });
  mockBonjourInstance.find.mockReturnValue(mockBrowser);
  vi.mocked(annexIdentity.getOrCreateIdentity).mockReturnValue(LOCAL_IDENTITY);
  vi.mocked(annexIdentity.getIdentity).mockReturnValue(LOCAL_IDENTITY);
  vi.mocked(annexPeers.getPeer).mockImplementation((fp: string) => (fp === SAT_FP ? { ...SAT_PEER } : undefined));
  vi.mocked(annexPeers.peerNeedsPairing).mockReturnValue(false);
  vi.mocked(annexPeers.listPeers).mockReturnValue([{ ...SAT_PEER }]);
  vi.mocked(annexPeers.listPeersForDisplay).mockReturnValue([]);
  vi.mocked(annexPeers.trustOf).mockImplementation((p: AnnexPeer) => ({ fingerprint: p.fingerprint, tlsCertificateFingerprint: p.tlsCertificateFingerprint, pairingId: p.pairingId }) as never);
  vi.mocked(annexSettings.getSettings).mockReturnValue({ enableServer: true, enableClient: true, deviceName: 'Test Mac', alias: 'Test Mac', icon: 'computer', color: 'indigo', autoReconnect: true });
  vi.mocked(annexSettings.getLastPorts).mockReturnValue({ mainPort: 0, pairingPort: 0 });
  vi.mocked(annexTls.createPinnedTlsClientOptions).mockReturnValue({ pinned: true } as unknown as tls.ConnectionOptions);

  let markArrived!: () => void;
  arrived = new Promise((resolve) => { markArrived = resolve; });
  handle = (_req, res) => { res.end('[]'); };
  server = http.createServer((req, res) => { markArrived(); handle(req, res); });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  real.port = (server.address() as AddressInfo).port;
  annexClient._addConnectedSatelliteForTesting(SAT_FP);
});

afterEach(async () => {
  vi.useRealTimers();
  annexClient.stopClient();
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

/** Sends the headers and part of the body, then resets the connection. */
const resetMidBody: Handler = (_req, res) => {
  res.writeHead(200, { 'content-type': 'application/json' });
  res.write('[{"id":');
  setTimeout(() => res.socket?.destroy(), 20);
};
/** Sends only the headers, then resets the connection. */
const resetAfterHeaders: Handler = (_req, res) => {
  res.writeHead(200, { 'content-type': 'application/json' });
  res.flushHeaders();
  setTimeout(() => res.socket?.destroy(), 20);
};

describe('a direct request settles with the control route\'s typed errors (#4406)', () => {
  it.each([['after the headers', resetAfterHeaders], ['mid-body', resetMidBody]])('a GET reset %s rejects as transport_unavailable, not indeterminate', async (_when, reset) => {
    handle = reset;
    const error = await failure(annexClient.requestGroupProjectGet(SAT_FP, 'gp-1'));
    expect(error).toBeInstanceOf(ControlRequestError);
    expect(error).toMatchObject({ code: 'transport_unavailable', indeterminate: false });
  });

  it('a PATCH that was sent and then lost may have run: indeterminate', async () => {
    handle = resetMidBody;
    const error = await failure(annexClient.requestGroupProjectUpdate(SAT_FP, 'gp-1', { name: 'x' }));
    expect(error).toBeInstanceOf(ControlRequestError);
    expect(error).toMatchObject({ code: 'transport_unavailable', indeterminate: true });
  });

  it('a PATCH whose connection is refused was not sent: not indeterminate', async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    const error = await failure(annexClient.requestGroupProjectUpdate(SAT_FP, 'gp-1', { name: 'x' }));
    expect(error).toBeInstanceOf(ControlRequestError);
    expect(error).toMatchObject({ code: 'transport_unavailable', indeterminate: false });
    server = http.createServer(() => {});
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  });

  it('a response that trickles in is cut at its timeout', async () => {
    let trickle: ReturnType<typeof setInterval> | undefined;
    handle = (_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      trickle = setInterval(() => res.write(' '), 10);
      res.on('close', () => clearInterval(trickle));
    };
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const pending = annexClient.requestGroupProjectGet(SAT_FP, 'gp-1');
    const outcome = pending.then(() => 'resolved', (error: unknown) => error);
    await arrived;
    await new Promise((resolve) => setImmediate(resolve));
    await vi.advanceTimersByTimeAsync(30_000);
    vi.useRealTimers();
    const error = await within(outcome, 500);
    clearInterval(trickle);
    expect(error).toBeInstanceOf(ControlRequestError);
    expect(error).toMatchObject({ code: 'timeout', indeterminate: false, message: 'Timeout' });
  });
});

describe('a direct group write tells "not sent" from "may have run" (#4406)', () => {
  // postToMachine is what the group project network's sendWrites posts through; group-project-host
  // queues a write again only for `error instanceof ControlRequestError && !error.indeterminate`.
  const post = () => annexClient.postToMachine(SAT_FP, GROUP_PROJECT_WRITE_PATH, { v: 1, writes: [] });

  it('a refused connection was not sent', async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    const error = await failure(post());
    expect(error instanceof ControlRequestError && !error.indeterminate).toBe(true);
    server = http.createServer(() => {});
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  });

  it.each([['after the headers', resetAfterHeaders], ['mid-body', resetMidBody]])('a write sent and then lost %s may have run', async (_when, reset) => {
    handle = reset;
    const error = await failure(post());
    expect(error).toBeInstanceOf(ControlRequestError);
    expect(error instanceof ControlRequestError && !error.indeterminate).toBe(false);
  });
});

/**
 * Starts a direct request whose large body keeps trickling, steps fake time in `stepMs` with real
 * time between for bytes to arrive and refresh the deadline, and returns how it ended and when.
 * A head under DIRECT_BULK_BYTES leaves the deadline unrefreshed.
 */
async function trickleUntilCut(start: () => Promise<unknown>, stepMs: number, limitMs: number, headBytes = 70 * 1024) {
  let trickle: ReturnType<typeof setInterval> | undefined;
  let sent = 0;
  handle = (_req, res) => {
    res.writeHead(200, { 'content-type': 'application/octet-stream' });
    res.write(Buffer.alloc(headBytes));
    trickle = setInterval(() => { res.write('.'); sent += 1; }, 2);
    res.on('close', () => clearInterval(trickle));
  };
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const outcome = start().then((value: unknown) => ({ resolved: value }), (error: unknown) => error);
  await arrived;
  let settled: unknown = 'pending';
  void outcome.then((value) => { settled = value; });
  // setInterval isn't faked here, so this waits real time until the trickle has sent a few more
  // bytes, however slow the machine, plus a moment for them to arrive.
  const realWait = (ms: number) => new Promise<void>((resolve) => { const t = setInterval(() => { clearInterval(t); resolve(); }, ms); });
  const awaitBytes = async () => {
    const from = sent;
    for (let tries = 0; sent < from + 3 && tries < 500; tries += 1) await realWait(2);
    await realWait(5);
  };
  let elapsed = 0;
  while (elapsed < limitMs && settled === 'pending') {
    await awaitBytes();
    await vi.advanceTimersByTimeAsync(stepMs);
    elapsed += stepMs;
  }
  vi.useRealTimers();
  clearInterval(trickle);
  return { error: await within(outcome, 500), elapsed };
}

describe('a direct response has an absolute cap (#4406)', () => {
  it('a large body that keeps trickling is cut at its cap, though each piece extends the deadline', async () => {
    // 30 s timeout, small byte limit: steps of 10 s keep the deadline fed; the cap is 20 × 30 s.
    const cap = 30_000 * annexClient.DIRECT_RESPONSE_CAP_FACTOR;
    const { error, elapsed } = await trickleUntilCut(() => annexClient.requestGroupProjectGet(SAT_FP, 'gp-1'), 10_000, cap * 2);
    expect(error).toMatchObject({ code: 'timeout', message: 'Timeout' });
    expect(elapsed).toBeGreaterThan(30_000); // past the deadline: progress kept it alive
    expect(elapsed).toBeGreaterThanOrEqual(cap); // cut at the cap, within a step
    expect(elapsed).toBeLessThanOrEqual(cap + 10_000);
  });

  it('a file read with a large byte limit is not cut at 20 × its timeout on a slow link', async () => {
    // 10 s timeout, 64 MiB limit: the cap is the limit at the floor rate, well past 200 s.
    const cap = annexClient.directResponseCapMs(10_000, ANNEX_FILE_LIMITS.reviewBytes);
    expect(cap).toBeGreaterThan(10_000 * annexClient.DIRECT_RESPONSE_CAP_FACTOR);
    const step = 5_000; // under the 10 s deadline, so the trickle keeps feeding it
    const { error, elapsed } = await trickleUntilCut(() => annexClient.requestFileRead(SAT_FP, 'p1', 'big.bin'), step, cap * 2);
    expect(error).toMatchObject({ code: 'timeout', message: 'Timeout' });
    expect(elapsed).toBeGreaterThan(10_000 * annexClient.DIRECT_RESPONSE_CAP_FACTOR);
    expect(elapsed).toBeGreaterThanOrEqual(cap);
    expect(elapsed).toBeLessThanOrEqual(cap + step);
  }, 30_000); // ~200 steps, each waiting real time for trickled bytes; slow on a loaded machine
});

describe('the icon and buffer reads go through the shared request (#4406)', () => {
  it('a buffer read that trickles forever ends at its deadline and seeds nothing', async () => {
    // Before, the socket's idle timeout restarted on every byte, so this never ended.
    const { error, elapsed } = await trickleUntilCut(() => annexClient.requestPtyBufferSnapshot(SAT_FP, 'agent-trickle'), 1_000, 60_000, 16);
    expect(error).toMatchObject({ resolved: { data: '' } });
    expect(elapsed).toBeGreaterThanOrEqual(5_000); // the buffer read's 5 s deadline, within a step
    expect(elapsed).toBeLessThanOrEqual(6_000);
  });

  it('a buffer larger than a frame is refused and seeds nothing', async () => {
    handle = (_req, res) => { res.writeHead(200); res.end(Buffer.alloc(ANNEX_FRAME_MAX_BYTES + 1, 'a')); };
    expect((await annexClient.requestPtyBufferSnapshot(SAT_FP, 'agent-oversize')).data).toBe('');
  });

  it('a large buffer on a slow link gets its byte limit\'s cap, not 20 × its timeout', async () => {
    const cap = annexClient.directResponseCapMs(5_000, ANNEX_FRAME_MAX_BYTES);
    expect(cap).toBe(128_000); // 8 MiB at 64 KiB/s
    const step = 4_000; // under the 5 s deadline, so the trickle past 64 KiB keeps feeding it
    const { error, elapsed } = await trickleUntilCut(() => annexClient.requestPtyBufferSnapshot(SAT_FP, 'agent-slow'), step, cap * 2);
    expect(error).toMatchObject({ resolved: { data: '' } });
    expect(elapsed).toBeGreaterThan(5_000 * annexClient.DIRECT_RESPONSE_CAP_FACTOR);
    expect(elapsed).toBeGreaterThanOrEqual(cap);
    expect(elapsed).toBeLessThanOrEqual(cap + step);
  });

  it('a buffer read sends the client header, as every request does', async () => {
    let header: string | string[] | undefined;
    handle = (req, res) => { header = req.headers[ANNEX_CLIENT_HEADER]; res.writeHead(200); res.end('screen'); };
    expect((await annexClient.requestPtyBufferSnapshot(SAT_FP, 'agent-header')).data).toContain('screen');
    expect(header).toBeDefined();
  });
});

describe('a direct response cap leaves room for its byte limit on a slow link (#4406)', () => {
  it('a small limit keeps the timeout-based cap', () => {
    expect(annexClient.directResponseCapMs(10_000, 4096)).toBe(10_000 * annexClient.DIRECT_RESPONSE_CAP_FACTOR);
    expect(annexClient.directResponseCapMs(10_000)).toBe(10_000 * annexClient.DIRECT_RESPONSE_CAP_FACTOR);
  });

  it('a limit that is not a finite positive number keeps the timeout-based cap', () => {
    for (const limit of [Number.POSITIVE_INFINITY, Number.NaN, 0, -1]) {
      expect(annexClient.directResponseCapMs(10_000, limit)).toBe(10_000 * annexClient.DIRECT_RESPONSE_CAP_FACTOR);
    }
  });

  it('a large limit gets the time to arrive at the floor rate', () => {
    const limit = 64 * 1024 * 1024; // a full-size file read, with a 10 s timeout
    const cap = annexClient.directResponseCapMs(10_000, limit);
    expect(cap).toBe(1024 * 1000); // 64 MiB at 64 KiB/s
    expect(cap).toBeGreaterThan(10_000 * annexClient.DIRECT_RESPONSE_CAP_FACTOR);
    expect(limit / (cap / 1000)).toBe(annexClient.DIRECT_RESPONSE_FLOOR_BYTES_PER_SECOND);
  });
});

describe('bulletin reads go through the shared request (#4406)', () => {
  it.each([
    ['digest', () => annexClient.requestBulletinDigest(SAT_FP, 'g')],
    ['topic', () => annexClient.requestBulletinTopicMessages(SAT_FP, 'g', 't')],
    ['messages', () => annexClient.requestBulletinAllMessages(SAT_FP, 'g')],
  ])('the %s read settles empty when the response is cut off', async (_name, read) => {
    handle = resetMidBody;
    expect(await within(read())).toEqual([]);
  });

  it('a read in flight ends with the connection', async () => {
    handle = (_req, res) => { res.writeHead(200); res.flushHeaders(); };
    const read = annexClient.requestBulletinDigest(SAT_FP, 'g');
    await arrived;
    annexClient.disconnect(SAT_FP);
    expect(await within(read)).toEqual([]);
  });

  it('a read finds a satellite whatever the case of its fingerprint', async () => {
    handle = (_req, res) => { res.end('[{"id":"m1"}]'); };
    expect(await within(annexClient.requestBulletinDigest(SAT_FP.toUpperCase(), 'g'))).toEqual([{ id: 'm1' }]);
  });
});

describe('requests made before a pairing settle (#4406)', () => {
  const get = (signal = new AbortController().signal) => annexClient._requestOnceForTesting((onResponse) => http.get(`http://127.0.0.1:${real.port}/x`, { signal }, onResponse), 10_000, 'timeout');

  it('a response cut off mid-body rejects', async () => {
    handle = resetMidBody;
    expect(await failure(get())).toBeInstanceOf(Error);
  });

  it('a response that never ends is cut at the deadline', async () => {
    handle = (_req, res) => { res.writeHead(200); res.write('{'); };
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const outcome = get().then(() => 'resolved', (error: unknown) => error);
    await arrived;
    await vi.advanceTimersByTimeAsync(10_000);
    vi.useRealTimers();
    expect(await within(outcome, 500)).toMatchObject({ message: 'timeout' });
  });

  it('a request that throws before it starts rejects, and leaves no deadline to fire later', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const uncaught = vi.fn();
    process.on('uncaughtException', uncaught);
    try {
      const outcome = annexClient._requestOnceForTesting(() => { throw new RangeError('Port should be >= 0 and < 65536'); }, 10_000, 'timeout');
      await expect(outcome).rejects.toThrow('Port should be');
      expect(vi.getTimerCount()).toBe(0);
      await vi.advanceTimersByTimeAsync(20_000);
      expect(uncaught).not.toHaveBeenCalled();
    } finally { process.off('uncaughtException', uncaught); }
  });

  it('writes the body only after its listeners are attached, and a write that throws rejects with no deadline left', async () => {
    let listening = -1;
    const posted = annexClient._requestOnceForTesting(
      (onResponse) => http.request(`http://127.0.0.1:${real.port}/x`, { method: 'POST' }, onResponse), 10_000, 'timeout',
      (req) => { listening = req.listenerCount('error'); req.end('{}'); },
    );
    expect(await within(posted)).toEqual({ status: 200, body: '[]' });
    expect(listening).toBeGreaterThan(0);

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const thrown = annexClient._requestOnceForTesting(
      (onResponse) => http.request(`http://127.0.0.1:${real.port}/x`, { method: 'POST' }, onResponse), 10_000, 'timeout',
      () => { throw new TypeError('bad body'); },
    );
    await expect(thrown).rejects.toThrow('bad body');
    expect(vi.getTimerCount()).toBe(0);
  });

  it('a whole response resolves with its status and body', async () => {
    handle = (_req, res) => { res.writeHead(201); res.end('ok'); };
    expect(await within(get())).toEqual({ status: 201, body: 'ok' });
  });
});
