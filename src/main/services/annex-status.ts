/** Read-only local Annex view. Explicit projections keep credentials and endpoints out. */
import { app } from 'electron';
import { isIP } from 'node:net';
import { parseAnnexClientInfo, type AnnexClientInfo } from '../../shared/annex-client-info';
import { localAnnexClientInfo } from './annex-client-info';
import { redactSecretValues } from '../telemetry/diag-redaction';
import { CONTROL_FEATURES, CONTROL_PROTOCOL_VERSION } from '../../shared/annex-control-protocol';
import type { AnnexPeer } from '../../shared/types';
import * as peers from './annex-peers';
import * as client from './annex-client';
import type { DiscoveredService } from './annex-discovery';
import * as server from './annex-server';
import * as control from './annex-control';
import { peekStatusFingerprint } from './annex-identity';
import { peekStatusSettings } from './annex-settings';
import { summarizeAnnexNetworkSettings } from './annex-settings-status';
import { observeMdns, type MdnsObservation } from './annex-mdns';
import { annexLinkHealth, annexLinkId, HEALTH_WINDOW_MS, type AnnexLiveLink, type AnnexLinkHealth } from './annex-link-status';

/** Last authenticated self-report. Always informational; never inferred from features. */
export interface AnnexPeerVersion {
  app: string | null;
  version: string | null;
  build: string | null;
  protocolVersion: number | null;
  platform: string | null;
}
export interface AnnexStatusPeer {
  id: string;
  name: string;
  kind: 'desktop' | 'phone' | 'unknown';
  online: boolean;
  lastSeen: string | null;
  version: AnnexPeerVersion | null;
  mismatch: { protocol: boolean; version: boolean; missingFeatures: string[] } | null;
}
export interface AnnexStatusSources {
  machine: { name: string | null; fingerprint: string | null; appVersion: string };
  settings: ReturnType<typeof summarizeAnnexNetworkSettings> | null;
  peerStoreLoaded?: boolean;
  clientInfo?: AnnexClientInfo;
  debugRequested?: boolean;
  debugAllowed?: boolean;
  controlProtocolVersion?: number | null;
  offeredFeatures?: readonly string[];
  peers: AnnexPeer[];
  links: AnnexLiveLink[];
  health: AnnexLinkHealth[];
  /** What the mDNS sockets reported (HOST-07). Missing means nothing was observed. */
  mdns?: { advertise: MdnsObservation; discover: MdnsObservation };
  discovered: Pick<DiscoveredService, 'fingerprint' | 'alias'>[];
}

/** Names are permitted; embedded credential/address material is never useful in this view. */
export function annexStatusName(value: string): string {
  // Omit the entire label if it embeds endpoint or credential-shaped material.
  // This also covers truncated PEM/JWT/token fragments with no descriptive key.
  if (redactSecretValues(value) !== value || /-----BEGIN|-----END|\b[a-z][a-z0-9+.-]*:\/\//i.test(value)
    || /\b(?:\d{1,3}\.){3}\d{1,3}(?::\d+)?\b/.test(value)
    || /(?:[0-9a-f]{0,4}:){2,}[0-9a-f:.]*/i.test(value)
    || /\b(?:[a-z0-9-]+\.)*[a-z0-9-]+:\d+\b/i.test(value)
    || /\b[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/.test(value)
    || /[A-Za-z0-9_+/=-]{32,}/.test(value)
    || /\b(?:bearer\s+|(?:token|secret|password|pin|key)\s*[:=])/i.test(value)) return '[redacted]';
  return value.slice(0, 200);
}
function timestamp(value: string | undefined): string | null {
  const at = value ? Date.parse(value) : NaN;
  return Number.isFinite(at) ? new Date(at).toISOString() : null;
}

export function annexStatusEndpoint(raw: unknown): { host: string; port?: number } | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const { host, port } = raw as { host?: unknown; port?: unknown };
  if (typeof host !== 'string' || redactSecretValues(host) !== host || /(?:^|\.)[a-z0-9-]+\.devtunnels\.ms\.?$/i.test(host) || host.length > 253 || !(isIP(host) || /^(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*\.?(?![\s\S])/.test(host))) return undefined;
  return { host, ...(Number.isInteger(port) && Number(port) >= 1 && Number(port) <= 65535 && { port: Number(port) }) };
}
export function statusClientInfo(raw: unknown): AnnexClientInfo | null {
  const info = parseAnnexClientInfo(raw);
  if (!info) return null;
  // Versions are public metadata, but recognizable credentials still never belong in output.
  for (const key of ['app', 'version', 'build', 'platform'] as const) if (info[key] && (redactSecretValues(info[key]) !== info[key] || /\b(?:\d{1,3}\.){3}\d{1,3}\b/.test(info[key]))) delete info[key];
  return Object.keys(info).length ? info : null;
}

function publicLinkId(link: AnnexLiveLink, fallback: number): string {
  const base = annexLinkId(link.peerId, link.channel, link.direction);
  const epoch = link.id.startsWith(`${base}:`) ? link.id.slice(base.length + 1) : '';
  return `${base}:${/^\d{1,16}$/.test(epoch) ? epoch : fallback}`;
}

export type AnnexDiscoveryState = 'off' | 'unknown' | 'stopped' | 'error' | 'confirmed' | 'unconfirmed';
function discoveryRole(observation: MdnsObservation | undefined, enabled: boolean | null) {
  const seen = observation ?? { state: 'unknown' as const, possibleOsBlock: false };
  const state: AnnexDiscoveryState = enabled === false ? 'off' : seen.state;
  return { state, errorCode: state === 'error' ? seen.errorCode ?? null : null, errorAt: state === 'error' && seen.errorAt !== undefined ? new Date(seen.errorAt).toISOString() : null };
}

export function buildAnnexStatus(sources: AnnexStatusSources) {
  const validId = (id: string) => /^(?:(?:[0-9a-f]{2}:){15}|(?:[0-9a-f]{2}:){31})[0-9a-f]{2}$/i.test(id);
  const paired = new Map(sources.peers.filter((peer) => validId(peer.fingerprint)).map((peer) => [peer.fingerprint, peer]));
  const links = sources.links.filter((link) => paired.has(link.peerId) && ['control', 'events'].includes(link.channel) && ['in', 'out'].includes(link.direction)).map((link, index) => ({
    id: publicLinkId(link, index),
    healthId: annexLinkId(link.peerId, link.channel, link.direction), peerId: link.peerId, channel: link.channel, direction: link.direction,
    ...(sources.debugRequested && sources.debugAllowed && annexStatusEndpoint(link.endpoint) && { endpoint: annexStatusEndpoint(link.endpoint) }),
    transport: link.transport, connectedAt: timestamp(link.connectedAt), controlReady: link.controlReady,
    negotiatedFeatures: link.negotiatedFeatures.filter((feature) => (CONTROL_FEATURES as readonly string[]).includes(feature)),
    reverseSubscriptionActive: link.reverseSubscriptionActive,
    duplex: link.controlReady && link.negotiatedFeatures.includes('request') && link.negotiatedFeatures.includes('subscribe'),
  }));
  const localInfo = statusClientInfo(sources.clientInfo);
  const protocol = sources.controlProtocolVersion === undefined ? CONTROL_PROTOCOL_VERSION : sources.controlProtocolVersion;
  const offered = (sources.offeredFeatures ?? CONTROL_FEATURES).filter((feature) => (CONTROL_FEATURES as readonly string[]).includes(feature));
  const peerList: AnnexStatusPeer[] = [...paired.values()].map((peer): AnnexStatusPeer => {
    const info = statusClientInfo(peer.client);
    const ready = links.filter((link) => link.peerId === peer.fingerprint && link.channel === 'control' && link.controlReady);
    return {
      id: peer.fingerprint, name: annexStatusName(peer.alias || ''), kind: peer.kind === 'desktop' || peer.kind === 'phone' ? peer.kind : 'unknown',
      online: links.some((link) => link.peerId === peer.fingerprint), lastSeen: timestamp(peer.lastSeen),
      version: info ? { app: info.app ?? null, version: info.version ?? null, build: info.build ?? null, platform: info.platform ?? null, protocolVersion: info.protocol ?? null } : null,
      mismatch: info ? { protocol: info.protocol !== undefined && info.protocol !== protocol,
        version: !!info.version && !!localInfo?.version && info.version !== localInfo.version,
        missingFeatures: info.app === localInfo?.app && info.version === localInfo?.version && ready.length
          ? offered.filter((feature) => !ready.some((link) => link.negotiatedFeatures.includes(feature))) : [],
      } : null,
    };
  });
  const health = new Map(sources.health.filter((item) => paired.has(item.peerId) && ['control', 'events'].includes(item.channel) && ['in', 'out'].includes(item.direction)).map((item) => [annexLinkId(item.peerId, item.channel, item.direction), item]));
  for (const link of links) if (!health.has(link.healthId)) health.set(link.healthId, {
    id: link.healthId, peerId: link.peerId, channel: link.channel, direction: link.direction, windowMs: HEALTH_WINDOW_MS,
    reconnectCount: 0, handshakeTimeouts: 0, lastError: null, sampleLimited: false,
  });
  const saved = sources.settings;
  // The OS Local Network and firewall prompts are not visible to Clubhouse, so permission is never reported as granted.
  const advertise = discoveryRole(sources.mdns?.advertise, saved ? saved.discovery_enabled && saved.server_enabled : null);
  const discover = discoveryRole(sources.mdns?.discover, saved ? saved.discovery_enabled && saved.client_enabled : null);
  return {
    machine: { name: sources.machine.name === null ? null : annexStatusName(sources.machine.name), fingerprint: sources.machine.fingerprint && validId(sources.machine.fingerprint) ? sources.machine.fingerprint.split(':').slice(0, 4).join(':') : null,
      client: localInfo,
      appVersion: statusClientInfo({ version: sources.machine.appVersion })?.version ?? null, controlProtocolVersion: protocol, offeredFeatures: offered },
    settings: saved ? { server_enabled: saved.server_enabled, client_enabled: saved.client_enabled, network_enabled: saved.network_enabled,
      loopback_only: saved.loopback_only, effective_scope: saved.effective_scope, discovery_enabled: saved.discovery_enabled, process_restricted: saved.process_restricted } : null,
    discovery: { advertise, discover, osPermission: 'unknown' as const,
      possibleOsBlock: (advertise.state === 'error' && !!sources.mdns?.advertise.possibleOsBlock) || (discover.state === 'error' && !!sources.mdns?.discover.possibleOsBlock) },
    debug: { requested: !!sources.debugRequested, allowed: !!sources.debugRequested && !!sources.debugAllowed },
    summary: { peerStoreLoaded: sources.peerStoreLoaded ?? true, pairedPeers: peerList.length, onlinePeers: peerList.filter((peer) => peer.online).length,
      liveLinks: links.length, duplexLinks: links.filter((link) => link.duplex).length },
    peers: peerList, links,
    health: [...health.values()].map((item) => ({ id: annexLinkId(item.peerId, item.channel, item.direction), peerId: item.peerId, channel: item.channel, direction: item.direction, windowMs: item.windowMs, reconnectCount: item.reconnectCount, handshakeTimeouts: item.handshakeTimeouts, sampleLimited: item.sampleLimited, lastError: item.lastError ? { code: item.lastError.code, at: timestamp(item.lastError.at) } : null })),
    discovered: sources.discovered.filter((item) => validId(item.fingerprint) && !paired.has(item.fingerprint)).map((item) => ({ id: item.fingerprint, name: annexStatusName(item.alias) })),
  };
}

/** No probes, reconciliation, identity creation, or peer-reported detail. */
export function getAnnexStatus(options: { debug?: boolean } = {}) {
  const settings = peekStatusSettings();
  const cachedPeers = peers.peekStatusPeers();
  const includeAddresses = !!options.debug && settings?.statusDebug === true;
  return buildAnnexStatus({
    machine: { name: settings ? settings.alias || settings.deviceName : null, fingerprint: peekStatusFingerprint(), appVersion: app.getVersion() },
    clientInfo: localAnnexClientInfo(), debugRequested: !!options.debug, debugAllowed: includeAddresses,
    settings: settings ? summarizeAnnexNetworkSettings(settings) : null, peerStoreLoaded: cachedPeers !== null,
    peers: [...(cachedPeers ?? []).map((peer) => ({ ...peer, client: peers.readClientInfo(peer) ?? undefined })), ...server.sessionOnlyPeers()],
    links: [...client.getLiveStatusLinks(includeAddresses), ...server.getLiveStatusLinks(includeAddresses), ...control.getLiveStatusLinks(includeAddresses)],
    health: annexLinkHealth.list(), discovered: client.getDiscoveredServices(),
    mdns: { advertise: observeMdns('advertise', HEALTH_WINDOW_MS), discover: observeMdns('discover', HEALTH_WINDOW_MS) },
  });
}
