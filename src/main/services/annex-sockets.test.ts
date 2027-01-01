import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WebSocket, WebSocketServer } from 'ws';
import type { AnnexPeer } from '../../shared/types';
import { ControlRevokedError } from './annex-control-revoked';
import { freshSavedPairing, savedPairingIncarnation } from './annex-pairing-incarnation';
import * as peers from './annex-peers';
import * as settings from './annex-settings';
import * as sockets from './annex-sockets';

vi.mock('./mobile-control', () => ({ MobileCommandService: class {} }));
vi.mock('./annex-settings', () => ({ networkEnabled: vi.fn() }));
vi.mock('./annex-peers', () => ({
  getPeer: vi.fn(),
  controlsThisMachine: (peer: AnnexPeer) => peer.role === 'member' || peer.role === 'controller',
  trustOf: (peer: AnnexPeer) => [peer.role, peer.tlsCertificateFingerprint],
}));

const status = { epoch: 7, connectedAt: '2026-06-12T12:00:00Z', transport: 'lan' as const, host: 'peer.local', port: 9876 };
let server: WebSocketServer;
let peer: AnnexPeer;

function connect() {
  const ws = new WebSocket(null);
  server.clients.add(ws);
  sockets.wsAuthTypes.set(ws, 'mtls');
  sockets.wsPeerFingerprints.set(ws, peer.fingerprint);
  sockets.wsPeerPins.set(ws, 'pin');
  sockets.wsPeerIncarnations.set(ws, sockets.pairingIncarnationNow(peer.fingerprint));
  sockets.statusConnections.set(ws, status);
  return ws;
}

beforeEach(() => {
  peer = freshSavedPairing<AnnexPeer>({
    fingerprint: 'alice', publicKey: 'key', tlsCertificateFingerprint: 'pin', role: 'member', kind: 'desktop',
    icon: 'computer', alias: 'Alice', color: 'blue', pairedAt: status.connectedAt, lastSeen: status.connectedAt,
  });
  vi.mocked(peers.getPeer).mockImplementation(id => id === peer.fingerprint ? peer : undefined);
  vi.mocked(settings.networkEnabled).mockReturnValue(true);
  server = new WebSocketServer({ noServer: true });
  sockets.setWebSocketServer(server);
});

afterEach(() => {
  sockets.setWebSocketServer(null);
  sockets.mobileSessionPeers.clear();
  sockets.humanPairings.renew(peer.fingerprint);
  vi.restoreAllMocks();
});

describe('authority across control awaits', () => {
  it('allows a disconnected direct command to finish only under its original pairing', () => {
    const ws = connect();
    const device = sockets.deviceOf(ws)!;
    const fence = sockets.controlFence(ws);
    expect(device).toEqual({ fingerprint: 'alice', pin: 'pin', via: 'direct', incarnation: savedPairingIncarnation(peer) });
    expect(sockets.socketStillPaired(ws)).toBe(true);
    ws.close();
    expect(sockets.socketStillPaired(ws)).toBe(false);
    expect(fence).not.toThrow();
    expect(sockets.deviceStillAllowed(device)).toBe(true);
    peer = freshSavedPairing(peer);
    expect(fence).toThrow('authorization_revoked');
    expect(fence).toThrow(ControlRevokedError);
    expect(sockets.deviceStillAllowed(device)).toBe(false);
  });

  it('requires both network permission and a live socket for reverse control', () => {
    const ws = connect();
    sockets.reverseSockets.add(ws);
    const device = sockets.deviceOf(ws)!;
    expect(device.via).toBe('reverse');
    expect(sockets.controlStillAllowed(ws)).toBe(true);
    vi.mocked(settings.networkEnabled).mockReturnValue(false);
    expect(sockets.controlStillAllowed(ws)).toBe(false);
    expect(sockets.deviceStillAllowed(device)).toBe(false);
    vi.mocked(settings.networkEnabled).mockReturnValue(true);
    ws.close();
    expect(sockets.controlStillAllowed(ws)).toBe(false);
    expect(sockets.deviceStillAllowed(device)).toBe(true);
  });

  it('keeps an open bearer transport usable without granting control or a shell identity', () => {
    const ws = connect();
    sockets.wsAuthTypes.set(ws, 'bearer');
    expect(sockets.controlStillAllowed(ws)).toBe(false);
    sockets.wsPeerPins.delete(ws);
    expect(sockets.socketStillPaired(ws)).toBe(true);
    expect(sockets.deviceOf(ws)).toBeNull();
  });

  it('shadows saved trust with a stable token per session pairing, even on the same pin', () => {
    const saved = connect();
    const phone = { ...peer, kind: 'phone' as const };
    sockets.mobileSessionPeers.set('alice', phone);
    const session = connect();
    const token = sockets.pairingIncarnationNow('alice');
    expect(token).toMatch(/^session:/);
    expect(sockets.findPairedPeer('alice')).toBe(phone);
    expect(sockets.socketStillPaired(saved)).toBe(false);
    expect(sockets.socketStillPaired(session)).toBe(true);
    sockets.mobileSessionPeers.set('alice', { ...phone });
    expect(sockets.pairingIncarnationNow('alice')).not.toBe(token);
    expect(sockets.controlStillAllowed(session)).toBe(false);
  });
});

it.each([
  ['server removal', (ws: WebSocket) => server.clients.delete(ws)],
  ['disconnect', (ws: WebSocket) => ws.close()],
  ['identical replacement status', (ws: WebSocket) => sockets.statusConnections.set(ws, { ...status })],
  ['changed peer', (ws: WebSocket) => sockets.wsPeerFingerprints.set(ws, 'bob')],
  ['changed admission', (ws: WebSocket) => sockets.wsPeerIncarnations.set(ws, 'new')],
  ['same-pin re-pairing', () => { peer = freshSavedPairing(peer); }],
] as const)('invalidates an in-flight capture on %s', (_reason, change) => {
  const ws = connect();
  const captured = sockets.captureSocket(server, ws)!;
  expect(captured.fingerprint).toBe('alice');
  expect(captured.same()).toBe(true);
  change(ws);
  expect(captured.same()).toBe(false);
});

it('publishes only direct open mTLS status and withholds addresses by default', () => {
  connect();
  connect().close();
  sockets.reverseSockets.add(connect());
  sockets.wsAuthTypes.set(connect(), 'bearer');
  sockets.statusConnections.delete(connect());
  sockets.wsPeerFingerprints.delete(connect());
  expect(sockets.getLiveStatusLinks()).toEqual([{
    id: 'alice:events:in:7', healthId: 'alice:events:in', peerId: 'alice', channel: 'events', direction: 'in',
    transport: 'lan', connectedAt: status.connectedAt, controlReady: false, negotiatedFeatures: [],
    reverseSubscriptionActive: false, duplex: false,
  }]);
  expect(sockets.getLiveStatusLinks(true)[0].endpoint).toEqual({ host: status.host, port: status.port });
});

it('prefers an explicit desktop over a mobile hello but never upgrades a saved phone', () => {
  const ws = connect();
  sockets.wsTelemetryPeerServices.set(ws, 'clubhouse-go');
  expect(sockets.isPhoneSocket(ws)).toBe(true);
  sockets.wsClientKinds.set(ws, 'desktop');
  expect(sockets.isPhoneSocket(ws)).toBe(false);
  peer.kind = 'phone';
  expect(sockets.isPhoneSocket(ws)).toBe(true);
});

it('drops still-open clients on pin rotation and on removal, including from the connected roster', () => {
  const ws = connect();
  connect();
  expect(sockets.connectedPeerFingerprints()).toEqual(new Set(['alice']));
  peer.tlsCertificateFingerprint = 'rotated';
  expect(sockets.socketStillPaired(ws)).toBe(false);
  expect(sockets.controlStillAllowed(ws)).toBe(false);
  expect(sockets.connectedPeerFingerprints().size).toBe(0);
  vi.mocked(peers.getPeer).mockReturnValue(undefined);
  expect(sockets.pairingIncarnationNow('alice')).toBe('');
  expect(sockets.controlFence(ws)).toThrow('authorization_revoked');
});

it('does not capture incomplete admission, but independently checks the pin on a legacy connection', () => {
  const ws = connect();
  sockets.wsPeerIncarnations.delete(ws);
  expect(sockets.captureSocket(server, ws)).toBeUndefined();
  expect(sockets.controlStillAllowed(ws)).toBe(true);
  sockets.wsPeerPins.delete(ws);
  expect(sockets.controlStillAllowed(ws)).toBe(false);
  const anonymous = connect();
  sockets.wsPeerFingerprints.delete(anonymous);
  expect(sockets.captureSocket(server, anonymous)).toBeUndefined();
  expect(sockets.deviceOf(anonymous)).toBeNull();
});

it('uses legacy mobile hints only when no desktop has identified itself', () => {
  delete peer.kind;
  peer.icon = 'iPad';
  const ws = connect();
  expect(sockets.clientKindOf(ws)).toBe('unknown');
  expect(sockets.isPhoneSocket(ws)).toBe(true);
  sockets.wsTelemetryPeerServices.set(ws, 'clubhouse');
  expect(sockets.clientKindOf(ws)).toBe('desktop');
  expect(sockets.isPhoneSocket(ws)).toBe(false);
  const phone = { ...peer, icon: 'computer' };
  sockets.mobileSessionPeers.set('alice', phone);
  expect(sockets.controllerSurface(phone)).toBe('mobile');
  expect(sockets.sessionOnlyPeers()).toEqual([phone]);
});
