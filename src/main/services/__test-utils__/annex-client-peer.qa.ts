/** Import before annex-client. Each suite supplies its own HTTP and HTTPS transport. */
import { vi } from 'vitest';
import type * as tls from 'tls';
import type { AnnexPeer } from '../../../shared/types';

const { mockBrowser, mockBonjourInstance, BonjourConstructor, WebSocketMock } = vi.hoisted(() => {
  const browser = { stop: vi.fn() };
  const bonjour = { find: vi.fn(), destroy: vi.fn() };
  const ctor = vi.fn();
  const wsMock = Object.assign(vi.fn(), { OPEN: 1, CLOSED: 3 });
  return { mockBrowser: browser, mockBonjourInstance: bonjour, BonjourConstructor: ctor, WebSocketMock: wsMock };
});

vi.mock('bonjour-service', () => ({ default: BonjourConstructor }));
vi.mock('../annex-network-channel', () => ({ connectTo: vi.fn(), closeFor: vi.fn(), closeAll: vi.fn(), hasChannel: vi.fn(() => false) }));
vi.mock('../annex-network-membership', () => ({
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
vi.mock('../annex-identity', () => ({
  getOrCreateIdentity: vi.fn(),
  getIdentity: vi.fn(),
  getPublicIdentity: vi.fn(),
  computeFingerprint: vi.fn(),
}));
vi.mock('../annex-tls', () => ({
  PIN_MISMATCH_CODE: 'ERR_ANNEX_PIN_MISMATCH',
  extractPeerFingerprint: vi.fn(),
  extractPeerCertificateFingerprint: vi.fn(),
  createPinnedTlsClientOptions: vi.fn(),
  probePeerCertificate: vi.fn(),
  verifyPinnedEndpoint: vi.fn(),
  signCertBinding: vi.fn(),
  sameCertificateFingerprint: (a?: string, b?: string) => !!a && a.replace(/:/g, '').toLowerCase() === b?.replace(/:/g, '').toLowerCase(),
}));
vi.mock('../annex-peers', () => ({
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
vi.mock('../annex-settings', () => ({
  networkEnabled: (s?: { networkEnabled?: boolean }) => s?.networkEnabled !== false,
  getSettings: vi.fn(),
  getLastPorts: vi.fn(),
  saveSettings: vi.fn(),
}));
vi.mock('../annex-server', () => ({
  closeSocketsUnlessController: vi.fn(),
  liveListenerPorts: vi.fn(() => ({})),
}));
vi.mock('../clubhouse-mcp/tools/device-tools', () => ({ setDeviceToolHost: vi.fn() }));
vi.mock('../clubhouse-mcp/tools/annex-network-tools', () => ({ setAnnexNetworkToolHost: vi.fn() }));
vi.mock('../log-service', () => ({ appLog: vi.fn() }));
vi.mock('../../util/ipc-broadcast', () => ({
  onWindowBroadcast: () => () => {},
  broadcastToAllWindows: vi.fn(),
}));

import * as annexPeers from '../annex-peers';
import * as annexIdentity from '../annex-identity';
import * as annexTls from '../annex-tls';
import * as annexSettings from '../annex-settings';

const LOCAL_IDENTITY = {
  publicKey: 'local-pub-key',
  privateKey: 'local-priv-key',
  fingerprint: 'aa:bb:cc:dd',
  createdAt: '2026-01-01T00:00:00.000Z',
};

export const SAT_FP = 'dd:04:dd:04';

const SAT_PEER: AnnexPeer = {
  fingerprint: SAT_FP,
  publicKey: 'sat-pub-key',
  alias: 'Remote Studio',
  icon: 'computer',
  color: 'indigo',
  pairedAt: '2026-01-01T00:00:00.000Z',
  lastSeen: '2026-01-01T00:00:00.000Z',
  role: 'satellite',
  kind: 'desktop',
  tlsCertificateFingerprint: '11:22:33:44',
  tlsCertificatePem: '-----BEGIN CERTIFICATE-----\nFAKE\n-----END CERTIFICATE-----\n',
};

export function mockAnnexClientPeer() {
  BonjourConstructor.mockImplementation(function () { return mockBonjourInstance; });
  mockBonjourInstance.find.mockReturnValue(mockBrowser);

  vi.mocked(annexIdentity.getOrCreateIdentity).mockReturnValue(LOCAL_IDENTITY);
  vi.mocked(annexIdentity.getIdentity).mockReturnValue(LOCAL_IDENTITY);
  vi.mocked(annexPeers.getPeer).mockImplementation((fp: string) => (fp === SAT_FP ? { ...SAT_PEER } : undefined));
  vi.mocked(annexPeers.peerNeedsPairing).mockReturnValue(false);
  vi.mocked(annexPeers.listPeers).mockReturnValue([{ ...SAT_PEER }]);
  vi.mocked(annexPeers.listPeersForDisplay).mockReturnValue([]);
  vi.mocked(annexPeers.trustOf, { partial: true }).mockImplementation((p: AnnexPeer) => ({
    fingerprint: p.fingerprint,
    tlsCertificateFingerprint: p.tlsCertificateFingerprint,
    pairingId: p.pairingId,
  }));
  vi.mocked(annexSettings.getSettings).mockReturnValue({
    enableServer: true,
    enableClient: true,
    deviceName: 'Test Mac',
    alias: 'Test Mac',
    icon: 'computer',
    color: 'indigo',
    autoReconnect: true,
  });
  vi.mocked(annexSettings.getLastPorts).mockReturnValue({ mainPort: 0, pairingPort: 0 });
  vi.mocked(annexTls.createPinnedTlsClientOptions).mockReturnValue({ pinned: true } as unknown as tls.ConnectionOptions);
}
