import clientContract from '../../../test/fixtures/annex-mobile/client-info-v1.json';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AnnexPeer } from '../../shared/types';
const state = vi.hoisted(() => ({ peers: [] as AnnexPeer[], request: vi.fn() }));
vi.mock('./annex-peers', () => ({ peekStatusPeers: () => state.peers, trustOf: (peer: AnnexPeer) => ({ fingerprint: peer.fingerprint, pin: peer.tlsCertificateFingerprint, pairing: peer.pairingId }) }));
vi.mock('./annex-client', () => ({ requestAnnexPeerStatus: state.request, getLiveStatusLinks: () => [], getDiscoveredServices: () => [] }));
vi.mock('./annex-server', () => ({ getLiveStatusLinks: () => [], sessionOnlyPeers: () => [] }));
vi.mock('./annex-control', () => ({ getLiveStatusLinks: () => [] }));
vi.mock('./annex-settings', () => ({ peekStatusSettings: () => null }));
vi.mock('./annex-identity', () => ({ peekStatusFingerprint: () => null }));
import { fetchAnnexPeerReport, getAnnexPeerReportCached, projectAnnexPeerReport, resetAnnexPeerReportsForTests } from './annex-peer-reports';
const ID = Array(16).fill('aa').join(':');
const OTHER = Array(16).fill('bb').join(':');
const peer = (): AnnexPeer => ({ fingerprint: ID, alias: 'Mini', kind: 'desktop', role: 'member', publicKey: '', icon: '', color: '', pairedAt: '', lastSeen: '', tlsCertificateFingerprint: 'pin' });
const report = () => ({ machine: { name: 'Mini', appVersion: '1.0.0', controlProtocolVersion: 2, offeredFeatures: ['request'], client: { app: 'clubhouse-desktop', version: '1.0.0', protocol: 2 } }, settings: null,
  summary: { peerStoreLoaded: true }, peers: [{ id: OTHER, name: 'Other', kind: 'desktop', version: null }], links: [{ peerId: OTHER, id: 'credential-bearing-id', channel: 'events', direction: 'out',
    transport: 'lan', connectedAt: '2026-12-01T00:00:00.000Z', endpoint: { host: '192.168.1.28', port: 52124 }, controlReady: false, negotiatedFeatures: [] }], health: [], discovered: [], debug: { allowed: true } });
beforeEach(() => { vi.clearAllMocks(); resetAnnexPeerReportsForTests(); state.peers = [peer()]; state.request.mockResolvedValue(report()); });

describe('separate peer-reported Annex facts', () => {
  it('keeps provenance and fetchedAt and serves the cache without traffic or addresses', async () => {
    expect(getAnnexPeerReportCached(ID)).toBeNull();
    const fetched = await fetchAnnexPeerReport(ID, true);
    expect(fetched.source).toEqual({ id: ID, name: 'Mini' });
    expect(fetched.label).toBe(`reported by Mini at ${fetched.fetchedAt}`);
    expect(fetched.report.machine.controlProtocolVersion).toBe(2);
    expect(fetched.report.machine.offeredFeatures).toEqual(['request']);
    expect(fetched.report.links[0].endpoint).toEqual({ host: '192.168.1.28', port: 52124 });
    fetched.report.machine.name = 'mutated';
    const cached = getAnnexPeerReportCached(ID)!;
    expect(cached.report.machine.name).toBe('Mini');
    expect(cached.report.links[0]).not.toHaveProperty('endpoint');
    expect(state.request).toHaveBeenCalledExactlyOnceWith(ID, true);
  });
  it('redacts untrusted reported text/ids and projects away credentials and unknown fields', () => {
    const input = report();
    input.machine.name = 'https://user:password@host.devtunnels.ms/?token=abcd';
    input.peers[0].name = 'Basic dXNlcjpzZWNyZXQ=';
    Object.assign(input, { privateKey: 'must never pass through' });
    const projected = projectAnnexPeerReport(input, ID);
    expect(projected.machine.name).toBe('[redacted]');
    expect(projected.peers[0].name).toBe('[redacted]');
    expect(JSON.stringify(projected)).not.toMatch(/password|must never|credential-bearing-id|192\.168/);
  });
  it('drops cached reports after removal or re-pairing, and refuses a phone without traffic', async () => {
    await fetchAnnexPeerReport(ID);
    state.peers[0].tlsCertificateFingerprint = 'new-pin';
    expect(getAnnexPeerReportCached(ID)).toBeNull();
    state.peers[0].kind = 'phone';
    state.request.mockClear();
    await expect(fetchAnnexPeerReport(ID)).rejects.toThrow('annex_peer_not_available');
    expect(state.request).not.toHaveBeenCalled();
  });
  it('rejects an in-flight report after trust changes and never caches malformed responses', async () => {
    state.request.mockImplementation(async () => { state.peers[0].pairingId = 'new-pairing'; return report(); });
    await expect(fetchAnnexPeerReport(ID)).rejects.toThrow('annex_pairing_changed');
    expect(getAnnexPeerReportCached(ID)).toBeNull();
    state.request.mockResolvedValue({ machine: 'not a report' });
    await expect(fetchAnnexPeerReport(ID)).rejects.toThrow('annex_report_invalid');
    expect(getAnnexPeerReportCached(ID)).toBeNull();
  });
  it.each(clientContract.debugEndpoints)('scrubs peer debug endpoint $case', async ({ host, allowed }) => {
    const input = report();
    input.links[0].endpoint = { host, port: 443 };
    state.request.mockResolvedValue(input);
    const output = await fetchAnnexPeerReport(ID, true);
    expect(output.report.links[0].endpoint).toEqual(allowed ? { host, port: 443 } : undefined);
    if (!allowed) expect(JSON.stringify(output)).not.toContain(host);
    expect(getAnnexPeerReportCached(ID)!.report.links[0]).not.toHaveProperty('endpoint');
  });
  it('requires both opt-in and reported permission before retaining endpoint detail', () => {
    const input = report();
    expect(projectAnnexPeerReport(input, ID, false).links[0]).not.toHaveProperty('endpoint');
    input.debug.allowed = false;
    expect(projectAnnexPeerReport(input, ID, true).links[0]).not.toHaveProperty('endpoint');
  });
});
