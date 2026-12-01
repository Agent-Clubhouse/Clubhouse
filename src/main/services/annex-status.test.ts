import clientContract from '../../../test/fixtures/annex-mobile/client-info-v1.json';
import { EventEmitter } from 'node:events';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AnnexPeer } from '../../shared/types';
import { CONTROL_FEATURES } from '../../shared/annex-control-protocol';
import { annexLinkHealth, annexLinkId, annexTransport, observeInboundEventSocket, AnnexLinkHealthHistory, HEALTH_MAX_EVENTS, HEALTH_MAX_LINKS, HEALTH_WINDOW_MS, type AnnexLiveLink } from './annex-link-status';

const PEER_ID = Array(16).fill('bb').join(':');
const PHONE_ID = Array(16).fill('cc').join(':');
const DISCOVERED_ID = Array(16).fill('ee').join(':');

const sources = vi.hoisted(() => ({ peers: [] as AnnexPeer[], links: [] as AnnexLiveLink[], discovered: [] as unknown[], name: 'Studio', debugAllowed: false, settingsLoaded: true, peersLoaded: true, fingerprint: 'aa:bb:cc:dd:' + Array(12).fill('ee').join(':') }));
vi.mock('electron', () => ({ app: { getVersion: () => '0.43.0-beta.8' } }));
vi.mock('./annex-peers', () => ({ peekStatusPeers: () => sources.peersLoaded ? sources.peers : null, readClientInfo: (peer: AnnexPeer) => peer.client ?? null }));
vi.mock('./annex-client', () => ({ getLiveStatusLinks: () => sources.links, getDiscoveredServices: () => sources.discovered }));
vi.mock('./annex-control', () => ({ getLiveStatusLinks: () => [] }));
vi.mock('./annex-server', () => ({ getLiveStatusLinks: () => [], sessionOnlyPeers: () => [] }));
vi.mock('./annex-identity', () => ({ peekStatusFingerprint: () => sources.fingerprint }));
vi.mock('./annex-settings', () => ({ peekStatusSettings: () => sources.settingsLoaded ? ({ alias: sources.name, statusDebug: sources.debugAllowed }) : null }));
vi.mock('./annex-settings-status', () => ({ summarizeAnnexNetworkSettings: () => ({ server_enabled: true, client_enabled: true, network_enabled: true,
  loopback_only: false, effective_scope: 'network', discovery_enabled: true, process_restricted: false, expected_state: 'not-for-status' }) }));
const mdns = vi.hoisted(() => ({ advertise: { state: 'unknown', possibleOsBlock: false } as Record<string, unknown>, discover: { state: 'unknown', possibleOsBlock: false } as Record<string, unknown> }));
vi.mock('./annex-mdns', () => ({ observeMdns: (role: 'advertise' | 'discover') => mdns[role] }));
import { buildAnnexStatus, getAnnexStatus } from './annex-status';

const peer = (fingerprint = PEER_ID, kind: AnnexPeer['kind'] = 'desktop'): AnnexPeer => ({ fingerprint, kind, alias: kind === 'phone' ? 'Phone' : 'Mini',
  publicKey: 'SECRET_PUBLIC_KEY', tlsCertificateFingerprint: 'SECRET_CERT_PIN', pairedAt: '', lastSeen: '2026-11-30T23:00:00Z',
  icon: 'computer', color: 'indigo', role: 'member', knownHosts: ['192.168.2.10'], typedHost: 'wss://user:SECRET_PASSWORD@private.invalid:7432/?token=SECRET_TOKEN' });
const link = (overrides: Partial<AnnexLiveLink> = {}): AnnexLiveLink => ({ id: annexLinkId(PEER_ID, 'control', 'out'), healthId: annexLinkId(PEER_ID, 'control', 'out'), peerId: PEER_ID,
  channel: 'control', direction: 'out', transport: 'tunnel', connectedAt: '2026-11-30T23:00:00.000Z', controlReady: true,
  negotiatedFeatures: ['request', 'subscribe'], reverseSubscriptionActive: true, duplex: true, ...overrides });
beforeEach(() => { sources.peers = [peer()]; sources.links = []; sources.discovered = []; sources.name = 'Studio'; sources.debugAllowed = false; sources.settingsLoaded = true; sources.peersLoaded = true; annexLinkHealth.clear(); });

describe('local Annex status', () => {
  it('reports unloaded stores as unknown, without cold-loading or creating defaults', () => {
    sources.settingsLoaded = false;
    sources.peersLoaded = false;
    expect(getAnnexStatus()).toMatchObject({ machine: { name: null }, settings: null, peers: [], summary: { peerStoreLoaded: false } });
  });
  it.each([
    'Basic dXNlcjpzZWNyZXQ=', 'ghp_0123456789ABCDEFGHIJKLMNOPQRSTUV',
    'clubhouse://pair?pin=812734&token=4GSt4eqcDKd2Xt4RCXhYbX6jCqKJM6',
    '-----BEGIN CERTIFICATE-----\nMIIBrDCCAVKgAwIBAgIUSXpl6C4p',
    '-----BEGIN PRIVATE KEY-----\nMC4CAQAwBQYDK2VwBCIEIJOl8R9zjM5p\n-----END PRIVATE KEY-----',
    '192.168.1.28:52124', '::ffff:100.110.113.90', 'fd7a:115c:a1e0::1', 'machine.local:52124',
    'https://work-52124.usw2.devtunnels.ms/?tkn=eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJhbm5leCJ9.q2TXbWl1JYwW8eqplzqNfmwJHYtLS0ws7t2Xp6yRHN4',
    'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJhbm5leCJ9.q2TXbWl1JYwW8eqplzqNfmwJHYtLS0ws7t2Xp6yRHN4',
    '5be27f16af2b1e45a7cb8eea2bbc3c14c020a649e6b4599cc30d84f28b2c4371',
    '-----BEGIN PRIVATE KEY-----\nMC4CAQAwBQYDK2VwBCIEIJOl8R9zjM5p',
  ])('omits embedded address or unlabelled credential-shaped name %s', (fixture) => {
    sources.name = `Studio ${fixture}`;
    sources.peers[0].alias = `Mini ${fixture}`;
    sources.discovered = [{ fingerprint: DISCOVERED_ID, alias: fixture }];
    const status = getAnnexStatus();
    expect(status.machine.name).toBe('[redacted]');
    expect(status.peers[0].name).toBe('[redacted]');
    expect(status.discovered[0].name).toBe('[redacted]');
    expect(JSON.stringify(status)).not.toContain(fixture);
  });
  it('shows versions/mismatches only as informational observations', () => {
    sources.peers[0].client = { app: 'clubhouse-desktop', version: '0.1.0', platform: 'linux', protocol: 2 };
    sources.links = [link()];
    const status = getAnnexStatus();
    expect(status.peers[0]).toMatchObject({ version: { version: '0.1.0', protocolVersion: 2 }, mismatch: { protocol: true, version: true } });
    expect(status.links[0].duplex).toBe(true);
  });
  it.each(clientContract.debugEndpoints)('scrubs local debug endpoint $case', ({ host, allowed }) => {
    sources.debugAllowed = true;
    sources.links = [link({ endpoint: { host, port: 443 } })];
    const output = getAnnexStatus({ debug: true });
    expect(output.links[0].endpoint).toEqual(allowed ? { host, port: 443 } : undefined);
    if (!allowed) expect(JSON.stringify(output)).not.toContain(host);
  });
  it('requires both requested debug and the answering setting before including a validated endpoint', () => {
    sources.links = [link({ endpoint: { host: '192.168.1.28', port: 52124 } })];
    expect(getAnnexStatus({ debug: true }).links[0]).not.toHaveProperty('endpoint');
    sources.debugAllowed = true;
    expect(getAnnexStatus().links[0]).not.toHaveProperty('endpoint');
    expect(getAnnexStatus({ debug: true }).links[0].endpoint).toEqual({ host: '192.168.1.28', port: 52124 });
    sources.links = [link({ endpoint: { host: 'https://user:password@private.invalid/?token=abcd' } })];
    expect(getAnnexStatus({ debug: true }).links[0]).not.toHaveProperty('endpoint');
  });
  it('reports a connected duplex peer from negotiated features, not offered features', () => {
    sources.links = [link()];
    const status = getAnnexStatus();
    expect(status.machine).toMatchObject({ name: 'Studio', fingerprint: 'aa:bb:cc:dd', appVersion: '0.43.0-beta.8', controlProtocolVersion: 1, offeredFeatures: [...CONTROL_FEATURES] });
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
  it('does not invent a last-seen time for a never-connected peer', () => {
    sources.peers[0].lastSeen = undefined;
    expect(getAnnexStatus().peers[0]).toMatchObject({ online: false, lastSeen: null, version: null });
  });
  it('retains an offline paired phone with unknown version and no invented live link', () => {
    sources.peers = [peer(PHONE_ID, 'phone')];
    expect(getAnnexStatus().peers).toEqual([{ id: PHONE_ID, name: 'Phone', kind: 'phone', online: false, lastSeen: '2026-11-30T23:00:00.000Z', version: null, mismatch: null }]);
    expect(getAnnexStatus().links).toEqual([]);
  });
  it('omits malicious fingerprints and regenerates ids from validated public identity', () => {
    const malicious = 'https://host.devtunnels.ms/?token=ghp_0123456789ABCDEFGHIJKLMNOPQRSTUV';
    sources.discovered = [{ fingerprint: malicious, alias: 'Nearby' }, { fingerprint: '192.168.1.28:52124', alias: 'Unknown' }];
    sources.links = [link({ id: malicious, healthId: malicious })];
    annexLinkHealth.record(PEER_ID, 'control', 'out', 'reconnect');
    expect(getAnnexStatus().discovered).toEqual([]);
    expect(getAnnexStatus().links[0].id).toBe(`${PEER_ID}:control:out:0`);
    expect(JSON.stringify(getAnnexStatus())).not.toContain(malicious);
  });
  it('projects away secrets, endpoints and paired discovery records', () => {
    sources.name = 'Studio wss://user:SECRET_PASSWORD@private.invalid:7432/?token=SECRET_TOKEN';
    sources.discovered = [peer(), { ...peer(DISCOVERED_ID), alias: 'Nearby', privateKey: 'SECRET_PRIVATE_KEY', certificate: 'SECRET_CERTIFICATE', pin: 'SECRET_PAIRING_PIN' }];
    sources.links = [link({ negotiatedFeatures: ['request', 'subscribe', 'SECRET_UNKNOWN_FEATURE'] })];
    annexLinkHealth.record(PEER_ID, 'control', 'out', 'error', new Error('ENETUNREACH wss://user:SECRET_PASSWORD@private.invalid:7432/?token=SECRET_TOKEN SECRET_CERTIFICATE'));
    const status = getAnnexStatus();
    const serialized = JSON.stringify(status);
    for (const forbidden of ['SECRET_', '192.168', 'private.invalid', '7432', 'publicKey', 'privateKey', 'certificate', 'typedHost', 'expected_state']) expect(serialized).not.toContain(forbidden);
    expect(status.health[0].lastError?.code).toBe('unreachable');
    expect(status.discovered).toEqual([{ id: DISCOVERED_ID, name: 'Nearby' }]);
    // A read must return detached arrays/records.
    status.links[0].negotiatedFeatures.push('bad');
    expect(getAnnexStatus().links[0].negotiatedFeatures).not.toContain('bad');
  });
});

describe('bounded recent link health', () => {
  it('counts inbound reconnect after a connection outlives the event window', () => {
    let now = 0;
    const history = new AnnexLinkHealthHistory(() => now);
    history.accepted('aa:bb', 'control');
    expect(history.list()[0].reconnectCount).toBe(0);
    history.accepted('aa:bb', 'control');
    expect(history.list()[0].reconnectCount).toBe(1);
    now = 16 * 60_000;
    expect(history.list()).toEqual([]);
    history.accepted('aa:bb', 'control');
    expect(history.list()[0]).toMatchObject({ reconnectCount: 1, handshakeTimeouts: 0 });
    now += HEALTH_WINDOW_MS;
    expect(history.list()).toEqual([]);
    history.clear();
    history.accepted('aa:bb', 'control');
    expect(history.list()[0].reconnectCount).toBe(0);
    // Lifecycle storage is independently bounded; an evicted baseline is unknown.
    for (let i = 0; i < HEALTH_MAX_LINKS; i++) history.accepted(String(i), 'events');
    now += HEALTH_WINDOW_MS;
    history.accepted('aa:bb', 'control');
    expect(history.list()[0].reconnectCount).toBe(0);
  });
  it('does not consume an accepted event socket error or change its existing handler', () => {
    const unhandled = new EventEmitter();
    const error = new Error('socket failed');
    observeInboundEventSocket(unhandled as never, 'aa:bb');
    expect(unhandled.listenerCount('error')).toBe(0);
    expect(() => unhandled.emit('error', error)).toThrow(error);
    const handled = new EventEmitter();
    const onError = vi.fn();
    handled.on('error', onError);
    observeInboundEventSocket(handled as never, PHONE_ID);
    expect(handled.listeners('error')).toEqual([onError]);
    handled.emit('error', error);
    expect(onError).toHaveBeenCalledExactlyOnceWith(error);
    unhandled.emit('close', 1006);
    expect(annexLinkHealth.list().find((item) => item.peerId === 'aa:bb')?.lastError?.code).toBe('dropped');
  });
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

describe('discovery health (HOST-07)', () => {
  beforeEach(() => { mdns.advertise = { state: 'unknown', possibleOsBlock: false }; mdns.discover = { state: 'unknown', possibleOsBlock: false }; });
  it('reports unknown, not advertising, when nothing was observed, and never claims OS permission', () => {
    expect(getAnnexStatus().discovery).toEqual({
      advertise: { state: 'unknown', errorCode: null, errorAt: null }, discover: { state: 'unknown', errorCode: null, errorAt: null },
      osPermission: 'unknown', possibleOsBlock: false,
    });
  });
  it('reports a socket error with its code and an OS-block hint, and a confirmed role as confirmed only', () => {
    mdns.advertise = { state: 'error', errorCode: 'EHOSTUNREACH', errorAt: Date.parse('2026-12-01T12:00:00Z'), possibleOsBlock: true };
    mdns.discover = { state: 'confirmed', possibleOsBlock: false };
    expect(getAnnexStatus().discovery).toEqual({
      advertise: { state: 'error', errorCode: 'EHOSTUNREACH', errorAt: '2026-12-01T12:00:00.000Z' }, discover: { state: 'confirmed', errorCode: null, errorAt: null },
      osPermission: 'unknown', possibleOsBlock: true,
    });
  });
  it('says off, not an error, when settings do not run the role', () => {
    mdns.advertise = { state: 'error', errorCode: 'EPERM', errorAt: 1, possibleOsBlock: true };
    const status = buildAnnexStatus({ machine: { name: 'Studio', fingerprint: null, appVersion: '1' },
      settings: { server_enabled: false, client_enabled: true, network_enabled: true, loopback_only: false, effective_scope: 'network', discovery_enabled: true, process_restricted: false } as never,
      peers: [], links: [], health: [], discovered: [], mdns: { advertise: mdns.advertise as never, discover: { state: 'unconfirmed', possibleOsBlock: false } } });
    expect(status.discovery.advertise).toEqual({ state: 'off', errorCode: null, errorAt: null });
    expect(status.discovery.discover.state).toBe('unconfirmed');
    expect(status.discovery.possibleOsBlock).toBe(false);
  });
});
