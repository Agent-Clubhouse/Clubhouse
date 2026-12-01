/** Untrusted remote reports are projected again, never passed through to MCP. */
import { isMachineFingerprint } from '../../shared/agent-address';
import type { AnnexPeer } from '../../shared/types';
import { parseAnnexClientInfo } from '../../shared/annex-client-info';
import { annexLinkId, HEALTH_WINDOW_MS, HEALTH_MAX_EVENTS, type AnnexLiveLink, type AnnexLinkHealth } from './annex-link-status';
import { buildAnnexStatus, annexStatusName, annexStatusEndpoint } from './annex-status';
import { peekStatusPeers, trustOf } from './annex-peers';
import { requestAnnexPeerStatus } from './annex-client';

const object = (raw: unknown): Record<string, unknown> => raw && typeof raw === 'object' && !Array.isArray(raw) ? raw as Record<string, unknown> : {};
const text = (raw: unknown) => typeof raw === 'string' ? raw : '';
const array = (raw: unknown, max: number) => Array.isArray(raw) ? raw.slice(0, max).map(object) : [];
const count = (raw: unknown) => Number.isInteger(raw) ? Math.max(0, Math.min(HEALTH_MAX_EVENTS, Number(raw))) : 0;
const errorCodes = new Set(['refused', 'timeout', 'unreachable', 'not-found', 'dropped', 'stopped-answering', 'incompatible', 'wrong-role', 'tls-unavailable', 'http-refused', 'old-pairing', 'removed-there', 'cert-expired', 'cert-not-yet-valid', 'cert-mismatch', 'own-listener', 'not-found-yet', 'client-off', 'connection-failed', 'handshake-timeout']);

export function projectAnnexPeerReport(raw: unknown, sourceId: string, debug = false) {
  const input = object(raw), machine = object(input.machine), settings = object(input.settings);
  if (!Object.keys(machine).length || !['peers', 'links', 'health', 'discovered'].every((key) => Array.isArray(input[key]))) throw new Error('annex_report_invalid');
  const links: AnnexLiveLink[] = array(input.links, 512).flatMap((link): AnnexLiveLink[] => {
    if (!['control', 'events'].includes(text(link.channel)) || !['in', 'out'].includes(text(link.direction))) return [];
    return [{ id: text(link.id), healthId: '', peerId: text(link.peerId), channel: link.channel as 'control', direction: link.direction as 'in',
      transport: ['lan', 'tunnel', 'tailscale'].includes(text(link.transport)) ? link.transport as 'lan' : 'unknown',
      connectedAt: text(link.connectedAt), controlReady: link.controlReady === true,
      negotiatedFeatures: Array.isArray(link.negotiatedFeatures) ? link.negotiatedFeatures.slice(0, 64).filter((feature): feature is string => typeof feature === 'string') : [],
      reverseSubscriptionActive: link.reverseSubscriptionActive === true, duplex: false,
      ...(debug && { endpoint: annexStatusEndpoint(link.endpoint) }),
    }];
  });
  const health: AnnexLinkHealth[] = array(input.health, 256).flatMap((item): AnnexLinkHealth[] => {
    if (!['control', 'events'].includes(text(item.channel)) || !['in', 'out'].includes(text(item.direction))) return [];
    const error = object(item.lastError);
    return [{ id: annexLinkId(text(item.peerId), item.channel as 'control', item.direction as 'in'), peerId: text(item.peerId),
      channel: item.channel as 'control', direction: item.direction as 'in', windowMs: HEALTH_WINDOW_MS,
      reconnectCount: count(item.reconnectCount), handshakeTimeouts: count(item.handshakeTimeouts), sampleLimited: item.sampleLimited === true,
      lastError: errorCodes.has(text(error.code)) ? { code: text(error.code), at: text(error.at) } : null }];
  });
  return buildAnnexStatus({
    machine: { name: typeof machine.name === 'string' ? machine.name : null, fingerprint: sourceId, appVersion: text(machine.appVersion) },
    clientInfo: parseAnnexClientInfo(machine.client) ?? undefined,
    controlProtocolVersion: Number.isInteger(machine.controlProtocolVersion) && Number(machine.controlProtocolVersion) >= 1 && Number(machine.controlProtocolVersion) <= 1000 ? Number(machine.controlProtocolVersion) : null,
    offeredFeatures: Array.isArray(machine.offeredFeatures) ? machine.offeredFeatures.filter((value): value is string => typeof value === 'string').slice(0, 64) : [],
    settings: input.settings === null ? null : { server_enabled: settings.server_enabled === true, client_enabled: settings.client_enabled === true,
      network_enabled: settings.network_enabled === true, loopback_only: settings.loopback_only === true,
      effective_scope: ['loopback', 'network', 'selected_interface'].includes(text(settings.effective_scope)) ? settings.effective_scope as 'network' : 'loopback',
      discovery_enabled: settings.discovery_enabled === true, process_restricted: settings.process_restricted === true, expected_state: '' },
    peerStoreLoaded: object(input.summary).peerStoreLoaded === true,
    peers: array(input.peers, 256).map((peer): AnnexPeer => {
      const version = object(peer.version);
      return { fingerprint: text(peer.id), alias: text(peer.name), kind: peer.kind === 'phone' ? 'phone' : 'desktop', lastSeen: text(peer.lastSeen),
        publicKey: '', pairedAt: '', icon: '', color: '', client: parseAnnexClientInfo({ ...version, protocol: version.protocolVersion }) ?? undefined };
    }),
    links, health, discovered: array(input.discovered, 256).map((service) => ({ fingerprint: text(service.id), alias: text(service.name) })),
    debugRequested: debug, debugAllowed: debug && object(input.debug).allowed === true,
  });
}

export const ANNEX_REPORT_CACHE_MAX = 128;
interface CachedReport {
  source: { id: string; name: string };
  fetchedAt: string;
  label: string;
  report: ReturnType<typeof projectAnnexPeerReport>;
}
const reports = new Map<string, { trust: string; value: CachedReport }>();
let fetching = 0;
function peer(id: string): AnnexPeer | undefined { return isMachineFingerprint(id) ? peekStatusPeers()?.find((item) => item.fingerprint === id && item.kind === 'desktop' && item.role === 'member' && !item.networkPending) : undefined; }
function identity(peer: AnnexPeer): string { return JSON.stringify(trustOf(peer)); }
export function getAnnexPeerReportCached(id: string): CachedReport | null {
  const current = peer(id), saved = reports.get(id);
  if (!current || !saved || saved.trust !== identity(current)) { reports.delete(id); return null; }
  return { ...saved.value, source: { ...saved.value.source }, report: projectAnnexPeerReport(saved.value.report, id, false) };
}
export async function fetchAnnexPeerReport(id: string, debug = false): Promise<CachedReport> {
  const current = peer(id);
  if (!current?.tlsCertificateFingerprint) throw new Error('annex_peer_not_available');
  if (fetching >= 8) throw new Error('annex_report_busy');
  const trust = identity(current);
  fetching++;
  try {
    const raw = await requestAnnexPeerStatus(id, debug);
    const after = peer(id);
    if (!after || identity(after) !== trust) throw new Error('annex_pairing_changed');
    const report = projectAnnexPeerReport(raw, id, debug);
    const source = { id, name: annexStatusName(after.alias || '') };
    const fetchedAt = new Date().toISOString();
    const value = { source, fetchedAt, label: `reported by ${source.name} at ${fetchedAt}`, report };
    reports.delete(id);
    reports.set(id, { trust, value });
    while (reports.size > ANNEX_REPORT_CACHE_MAX) reports.delete(reports.keys().next().value!);
    return structuredClone(value);
  } finally { fetching--; }
}
export function resetAnnexPeerReportsForTests(): void { reports.clear(); }
