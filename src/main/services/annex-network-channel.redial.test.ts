/**
 * #4477: an outgoing membership channel kept while `/ws` is up is dialed again
 * when it closes by itself, with a bounded backoff, and never after a refusal,
 * `closeFor`, `closeAll`, or the peer's removal.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const FP = Array.from({ length: 16 }, () => 'ab').join(':');
const CERT = Array.from({ length: 32 }, () => 'cd').join(':');
const SELF_FP = Array.from({ length: 16 }, () => '01').join(':');

const ws = vi.hoisted(() => {
  const { EventEmitter } = require('events') as typeof import('events');
  class FakeWebSocket extends EventEmitter {
    static OPEN = 1;
    static CLOSED = 3;
    static made: FakeWebSocket[] = [];
    readyState = 0;
    sent: Array<{ type: string }> = [];
    closed: { code: number; reason: string } | null = null;
    constructor(readonly url: string) { super(); FakeWebSocket.made.push(this); }
    ping() {}
    send(data: string) { this.sent.push(JSON.parse(data)); }
    close(code: number, reason: string) { this.closed = { code, reason }; this.readyState = 3; }
    terminate() { this.readyState = 3; this.emit('close', 1006, Buffer.from('')); }
    accept() { this.readyState = 1; this.emit('open'); }
    deliver(value: unknown) { this.emit('message', Buffer.from(JSON.stringify(value)), false); }
  }
  return { FakeWebSocket };
});
vi.mock('ws', () => ({ WebSocket: ws.FakeWebSocket, WebSocketServer: vi.fn() }));
vi.mock('./log-service', () => ({ appLog: vi.fn() }));
vi.mock('./annex-identity', () => ({
  getIdentity: vi.fn(() => ({ fingerprint: SELF_FP, publicKey: 'self-pk', createdAt: '2026-11-01T00:00:00.000Z' })),
  computeFingerprint: vi.fn((key: string) => (key === 'peer-pk' ? FP : key === 'self-pk' ? SELF_FP : 'ff:ff')),
}));
vi.mock('./annex-settings', () => ({ networkEnabled: () => true, getSettings: vi.fn(() => ({ alias: 'This Mac', icon: 'computer', color: 'indigo' })) }));
vi.mock('./annex-tls', () => ({
  getOrCreateCert: vi.fn(() => ({ certPem: 'SELF' })),
  certificateFingerprint: vi.fn(() => '02'),
  sameCertificateFingerprint: (a?: string, b?: string) => !!a && !!b && a.toLowerCase() === b.toLowerCase(),
  extractPeerFingerprint: vi.fn(),
  extractPeerCertificateFingerprint: vi.fn(),
}));
const peers = new Map<string, Record<string, unknown>>();
vi.mock('./annex-peers', () => ({
  getPeer: vi.fn((fp: string) => peers.get(fp)),
  peerNeedsPairing: vi.fn((p: { role?: string; tlsCertificateFingerprint?: string }) => !p.role || !p.tlsCertificateFingerprint),
}));

import * as channel from './annex-network-channel';
import { NETWORK_CLOSE_NOT_MEMBERSHIP, NETWORK_CLOSE_VERSION } from '../../shared/annex-network-protocol';

const hello = { v: 1, type: 'hello', member: {
  fingerprint: FP, publicKey: 'peer-pk', certFingerprint: CERT, name: 'Studio', icon: 'computer', color: 'teal',
  kind: 'desktop', hosts: ['192.168.1.9'], port: 9443, joinedAt: '2026-11-02T00:00:00.000Z',
} };
const made = () => ws.FakeWebSocket.made;
const last = () => made()[made().length - 1];
const keep = () => channel.connectTo(FP, '10.0.0.4', 9443, {}, { keep: true });
/** The peer goes quiet: one heartbeat pings, the next finds no pong and closes it, then the socket ends. */
async function missPong() {
  await vi.advanceTimersByTimeAsync(60_000);
  await vi.advanceTimersByTimeAsync(250);
}

describe('the kept outgoing membership channel (#4477)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(Math, 'random').mockReturnValue(0.5);
    made().length = 0;
    peers.clear();
    peers.set(FP, { fingerprint: FP, role: 'member', tlsCertificateFingerprint: CERT });
  });
  afterEach(() => { channel.resetNetworkChannelForTests(); vi.useRealTimers(); });

  it('is dialed again after a missed pong, and says hello again', async () => {
    keep();
    last().accept();
    last().deliver(hello);
    await missPong();
    expect(made()[0].closed).toEqual({ code: NETWORK_CLOSE_NOT_MEMBERSHIP, reason: 'timeout' });
    expect(made()).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(made()).toHaveLength(2);
    expect(last().url).toBe('wss://10.0.0.4:9443/network');
    last().accept();
    expect(last().sent[0]).toMatchObject({ type: 'hello' });
  });

  it('backs off, doubling to a 30 second cap, and starts again once the peer answers', async () => {
    keep();
    const waits: number[] = [];
    for (let i = 0; i < 7; i++) {
      last().terminate();
      const before = made().length;
      let waited = 0;
      while (made().length === before) { await vi.advanceTimersByTimeAsync(500); waited += 500; }
      waits.push(waited);
    }
    expect(waits).toEqual([1_000, 2_000, 4_000, 8_000, 16_000, 30_000, 30_000]);
    // Up a whole heartbeat after its hello: it has proved itself, so the next drop waits 1 s.
    last().accept();
    last().deliver(hello);
    await vi.advanceTimersByTimeAsync(30_000);
    last().terminate();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(made()).toHaveLength(9);
  });

  it('keeps backing off when each dial says hello and is then refused (the server says hello first)', async () => {
    keep();
    const waits: number[] = [];
    for (let i = 0; i < 7; i++) {
      const s = last();
      s.accept();
      s.deliver(hello);
      s.readyState = 3;
      s.emit('close', NETWORK_CLOSE_NOT_MEMBERSHIP, Buffer.from('membership_only'));
      const before = made().length;
      let waited = 0;
      while (made().length === before) { await vi.advanceTimersByTimeAsync(500); waited += 500; }
      waits.push(waited);
    }
    expect(waits).toEqual([1_000, 2_000, 4_000, 8_000, 16_000, 30_000, 30_000]);
  });

  it('a dial that closes while still connecting is dialed again', async () => {
    keep();
    expect(last().readyState).toBe(0);
    last().terminate();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(made()).toHaveLength(2);
  });

  it('is not dialed again after closeFor, including when a dial was waiting', async () => {
    keep();
    last().terminate();
    channel.closeFor(FP, 'out');
    await vi.advanceTimersByTimeAsync(120_000);
    expect(made()).toHaveLength(1);

    keep();
    last().accept();
    channel.closeFor(FP, 'out');
    await vi.advanceTimersByTimeAsync(120_000);
    expect(made()).toHaveLength(2);
  });

  it('is not dialed again after closeAll for outgoing channels', async () => {
    keep();
    last().terminate();
    channel.closeAll('out');
    await vi.advanceTimersByTimeAsync(120_000);
    expect(made()).toHaveLength(1);
  });

  it('closing incoming channels leaves it kept', async () => {
    keep();
    last().terminate();
    channel.closeFor(FP, 'in');
    await vi.advanceTimersByTimeAsync(1_000);
    expect(made()).toHaveLength(2);
  });

  it.each([
    ['the peer says it is not paired', (s: InstanceType<typeof ws.FakeWebSocket>) => { s.readyState = 3; s.emit('close', NETWORK_CLOSE_NOT_MEMBERSHIP, Buffer.from('peer_not_paired')); }],
    ['the peer refuses its version', (s: InstanceType<typeof ws.FakeWebSocket>) => { s.readyState = 3; s.emit('close', NETWORK_CLOSE_VERSION, Buffer.from('unsupported_version')); }],
    ['the upgrade is answered 401', (s: InstanceType<typeof ws.FakeWebSocket>) => { s.emit('unexpected-response', {}, { statusCode: 401 }); }],
    ['this side finds it unpaired', (s: InstanceType<typeof ws.FakeWebSocket>) => {
      peers.set(FP, { fingerprint: FP, role: 'member', tlsCertificateFingerprint: 'ee' });
      s.deliver({ v: 1, type: 'members', members: [], removals: [] });
      s.terminate();
    }],
  ])('is not dialed again when %s', async (_name, refuse) => {
    keep();
    last().accept();
    refuse(last());
    await vi.advanceTimersByTimeAsync(120_000);
    expect(made()).toHaveLength(1);
  });

  it('is dialed again after a server error on the upgrade', async () => {
    keep();
    last().emit('unexpected-response', {}, { statusCode: 503 });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(made()).toHaveLength(2);
  });

  it('is not dialed once the peer is removed while a dial waits', async () => {
    keep();
    last().terminate();
    peers.delete(FP);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(made()).toHaveLength(1);
  });

  it('a channel opened without keep (the pending-member probe) is not dialed again', async () => {
    channel.connectTo(FP, '10.0.0.4', 9443, {});
    last().terminate();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(made()).toHaveLength(1);
  });
});
