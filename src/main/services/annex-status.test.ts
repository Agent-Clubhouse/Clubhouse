import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AnnexPeer } from '../../shared/types';
import { CONTROL_FEATURES } from '../../shared/annex-control-protocol';
import { annexLinkHealth, annexLinkId, annexTransport, AnnexLinkHealthHistory, HEALTH_MAX_EVENTS, HEALTH_MAX_LINKS, HEALTH_WINDOW_MS, type AnnexLiveLink } from './annex-link-status';

const sources = vi.hoisted(() => ({ peers: [] as AnnexPeer[], links: [] as AnnexLiveLink[], discovered: [] as unknown[], name: 'Studio', fingerprint: 'aa:bb:cc:dd:ee:ff' }));
vi.mock('electron', () => ({ app: { getVersion: () => '0.43.0-beta.8' } }));
vi.mock('./annex-peers', () => ({ listPeers: () => sources.peers }));
vi.mock('./annex-client', () => ({ getLiveStatusLinks: () => sources.links, getDiscoveredServices: () => sources.discovered }));
vi.mock('./annex-control', () => ({ getLiveStatusLinks: () => [] }));
vi.mock('./annex-server', () => ({ getLiveStatusLinks: () => [], sessionOnlyPeers: () => [] }));
vi.mock('./annex-identity', () => ({ peekStatusFingerprint: () => sources.fingerprint }));
vi.mock('./annex-settings', () => ({ getSettings: () => ({ alias: sources.name }) }));
vi.mock('./annex-settings-status', () => ({ readAnnexNetworkSettings: () => ({ server_enabled: true, client_enabled: true, network_enabled: true,
  loopback_only: false, effective_scope: 'network', discovery_enabled: true, process_restricted: false, expected_state: 'not-for-status' }) }));
import { getAnnexStatus } from './annex-status';

const peer = (fingerprint = 'bb:cc', kind: AnnexPeer['kind'] = 'desktop'): AnnexPeer => ({ fingerprint, kind, alias: kind === 'phone' ? 'Phone' : 'Mini',
  publicKey: 'SECRET_PUBLIC_KEY', tlsCertificateFingerprint: 'SECRET_CERT_PIN', pairedAt: '', lastSeen: '2026-11-30T23:00:00Z',
  icon: 'computer', color: 'indigo', role: 'member', knownHosts: ['192.168.2.10'], typedHost: 'wss://user:SECRET_PASSWORD@private.invalid:7432/?token=SECRET_TOKEN' });
const link = (overrides: Partial<AnnexLiveLink> = {}): AnnexLiveLink => ({ id: annexLinkId('bb:cc', 'control', 'out'), healthId: annexLinkId('bb:cc', 'control', 'out'), peerId: 'bb:cc',
  channel: 'control', direction: 'out', transport: 'tunnel', connectedAt: '2026-11-30T23:00:00.000Z', controlReady: true,
  negotiatedFeatures: ['request', 'subscribe'], reverseSubscriptionActive: true, duplex: true, ...overrides });
beforeEach(() => { sources.peers = [peer()]; sources.links = []; sources.discovered = []; sources.name = 'Studio'; annexLinkHealth.clear(); });

describe('local Annex status', () => {
  it('reports a connected duplex peer from negotiated features, not offered features', () => {
    sources.links = [link()];
    const status = getAnnexStatus();
    expect(status.machine).toEqual({ name: 'Studio', fingerprint: 'aa:bb:cc:dd', appVersion: '0.43.0-beta.8', controlProtocolVersion: 1, offeredFeatures: [...CONTROL_FEATURES] });
    expect(status.peers[0]).toMatchObject({ online: true, version: null, lastSeen: '2026-11-30T23:00:00.000Z' });
    expect(status.links[0]).toMatchObject({ duplex: true, reverseSubscriptionActive: true, negotiatedFeatures: ['request', 'subscribe'] });
    expect(status.summary.duplexLinks).toBe(1);
    sources.links = [link({ negotiatedFeatures: ['request'] })];
    expect(getAnnexStatus().links[0].duplex).toBe(false);
  });
  it('keeps a live event link without control distinct from duplex', () => {
    sources.links = [link({ channel: 'events', controlReady: false, negotiatedFeatures: [], duplex: false, reverseSubscriptionActive: false })];
    expect(getAnnexStatus().peers[0].online).toBe(true);
    expect(getAnnexStatus().links[0]).toMatchObject({ controlReady: false, duplex: false, negotiatedFeatures: [] });
  });
  it('retains an offline paired phone with unknown version and no invented live link', () => {
    sources.peers = [peer('cc:dd', 'phone')];
    expect(getAnnexStatus().peers).toEqual([{ id: 'cc:dd', name: 'Phone', kind: 'phone', online: false, lastSeen: '2026-11-30T23:00:00.000Z', version: null }]);
    expect(getAnnexStatus().links).toEqual([]);
  });
  it('projects away secrets, endpoints and paired discovery records', () => {
    sources.name = 'Studio wss://user:SECRET_PASSWORD@private.invalid:7432/?token=SECRET_TOKEN';
    sources.discovered = [peer(), { ...peer('ee:ff'), alias: 'Nearby', privateKey: 'SECRET_PRIVATE_KEY', certificate: 'SECRET_CERTIFICATE', pin: 'SECRET_PAIRING_PIN' }];
    sources.links = [link({ negotiatedFeatures: ['request', 'subscribe', 'SECRET_UNKNOWN_FEATURE'] })];
    annexLinkHealth.record('bb:cc', 'control', 'out', 'error', new Error('ENETUNREACH wss://user:SECRET_PASSWORD@private.invalid:7432/?token=SECRET_TOKEN SECRET_CERTIFICATE'));
    const status = getAnnexStatus();
    const serialized = JSON.stringify(status);
    for (const forbidden of ['SECRET_', '192.168', 'private.invalid', '7432', 'publicKey', 'privateKey', 'certificate', 'typedHost', 'expected_state']) expect(serialized).not.toContain(forbidden);
    expect(status.health[0].lastError?.code).toBe('unreachable');
    expect(status.discovered).toEqual([{ id: 'ee:ff', name: 'Nearby' }]);
    // A read must return detached arrays/records.
    status.links[0].negotiatedFeatures.push('bad');
    expect(getAnnexStatus().links[0].negotiatedFeatures).not.toContain('bad');
  });
});

describe('bounded recent link health', () => {
  it('counts flapping attempts and timeouts, expires history and caps hot links', () => {
    let now = 1_000_000;
    const history = new AnnexLinkHealthHistory(() => now);
    history.record('peer', 'control', 'out', 'reconnect');
    history.record('peer', 'control', 'out', 'handshake-timeout');
    history.record('peer', 'control', 'out', 'reconnect');
    expect(history.list()[0]).toMatchObject({ reconnectCount: 2, handshakeTimeouts: 1, lastError: { code: 'handshake-timeout' }, sampleLimited: false });
    for (let i = 0; i < HEALTH_MAX_EVENTS + 5; i++) history.record('peer', 'control', 'out', 'reconnect');
    expect(history.list()[0]).toMatchObject({ reconnectCount: HEALTH_MAX_EVENTS, sampleLimited: true });
    now += HEALTH_WINDOW_MS;
    expect(history.list()).toEqual([]);
    for (let i = 0; i < HEALTH_MAX_LINKS + 2; i++) history.record(String(i), 'events', 'in', 'error', 'token=SECRET');
    expect(history.list()).toHaveLength(HEALTH_MAX_LINKS);
    expect(JSON.stringify(history.list())).not.toContain('SECRET');
  });
  it.each([['127.0.0.1', 'tunnel'], ['::ffff:127.0.0.1', 'tunnel'], ['100.100.10.1', 'tailscale'], ['mini.ts.net', 'tailscale'],
    ['fd7a:115c:a1e0::1', 'tailscale'], ['192.168.1.2', 'lan'], ['mini.local', 'lan'], [undefined, 'unknown'], ['custom.example', 'unknown']])('classifies %s without disclosing it', (host, expected) => {
    expect(annexTransport(host)).toBe(expected);
  });
});
