/** Read-only local Annex view. Explicit projections keep credentials and endpoints out. */
import { app } from 'electron';
import { redactSecretValues } from '../telemetry/diag-redaction';
import { CONTROL_FEATURES, CONTROL_PROTOCOL_VERSION } from '../../shared/annex-control-protocol';
import type { AnnexPeer } from '../../shared/types';
import * as peers from './annex-peers';
import * as client from './annex-client';
import * as server from './annex-server';
import * as control from './annex-control';
import { peekStatusFingerprint } from './annex-identity';
import { peekStatusSettings } from './annex-settings';
import { summarizeAnnexNetworkSettings } from './annex-settings-status';
import { annexLinkHealth, annexLinkId, HEALTH_WINDOW_MS, type AnnexLiveLink, type AnnexLinkHealth } from './annex-link-status';

/** Reserved for a later, maintainer-approved version exchange. Never inferred from features. */
export interface AnnexPeerVersion {
  app: string | null;
  version: string | null;
  build: string | null;
  protocolVersion: number | null;
}
export interface AnnexStatusPeer {
  id: string;
  name: string;
  kind: 'desktop' | 'phone' | 'unknown';
  online: boolean;
  lastSeen: string | null;
  version: AnnexPeerVersion | null;
}
export interface AnnexStatusSources {
  machine: { name: string | null; fingerprint: string | null; appVersion: string };
  settings: ReturnType<typeof summarizeAnnexNetworkSettings> | null;
  peerStoreLoaded?: boolean;
  peers: AnnexPeer[];
  links: AnnexLiveLink[];
  health: AnnexLinkHealth[];
  discovered: Pick<client.DiscoveredService, 'fingerprint' | 'alias'>[];
}

/** Names are permitted; embedded credential/address material is never useful in this view. */
function displayName(value: string): string {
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

function publicLinkId(link: AnnexLiveLink, fallback: number): string {
  const base = annexLinkId(link.peerId, link.channel, link.direction);
  const epoch = link.id.startsWith(`${base}:`) ? link.id.slice(base.length + 1) : '';
  return `${base}:${/^\d{1,16}$/.test(epoch) ? epoch : fallback}`;
}

export function buildAnnexStatus(sources: AnnexStatusSources) {
  const validId = (id: string) => /^(?:(?:[0-9a-f]{2}:){15}|(?:[0-9a-f]{2}:){31})[0-9a-f]{2}$/i.test(id);
  const paired = new Map(sources.peers.filter((peer) => validId(peer.fingerprint)).map((peer) => [peer.fingerprint, peer]));
  const links = sources.links.filter((link) => paired.has(link.peerId) && ['control', 'events'].includes(link.channel) && ['in', 'out'].includes(link.direction)).map((link, index) => ({
    id: publicLinkId(link, index),
    healthId: annexLinkId(link.peerId, link.channel, link.direction), peerId: link.peerId, channel: link.channel, direction: link.direction,
    transport: link.transport, connectedAt: timestamp(link.connectedAt), controlReady: link.controlReady,
    negotiatedFeatures: link.negotiatedFeatures.filter((feature) => (CONTROL_FEATURES as readonly string[]).includes(feature)),
    reverseSubscriptionActive: link.reverseSubscriptionActive,
    duplex: link.controlReady && link.negotiatedFeatures.includes('request') && link.negotiatedFeatures.includes('subscribe'),
  }));
  const peerList: AnnexStatusPeer[] = [...paired.values()].map((peer): AnnexStatusPeer => ({
    id: peer.fingerprint, name: displayName(peer.alias || ''), kind: peer.kind === 'desktop' || peer.kind === 'phone' ? peer.kind : 'unknown',
    online: links.some((link) => link.peerId === peer.fingerprint), lastSeen: timestamp(peer.lastSeen), version: null,
  }));
  const health = new Map(sources.health.filter((item) => paired.has(item.peerId) && ['control', 'events'].includes(item.channel) && ['in', 'out'].includes(item.direction)).map((item) => [annexLinkId(item.peerId, item.channel, item.direction), item]));
  for (const link of links) if (!health.has(link.healthId)) health.set(link.healthId, {
    id: link.healthId, peerId: link.peerId, channel: link.channel, direction: link.direction, windowMs: HEALTH_WINDOW_MS,
    reconnectCount: 0, handshakeTimeouts: 0, lastError: null, sampleLimited: false,
  });
  const saved = sources.settings;
  return {
    machine: { name: sources.machine.name === null ? null : displayName(sources.machine.name), fingerprint: sources.machine.fingerprint && validId(sources.machine.fingerprint) ? sources.machine.fingerprint.split(':').slice(0, 4).join(':') : null,
      appVersion: /^[0-9]+\.[0-9]+\.[0-9]+(?:[-+][A-Za-z0-9.-]+)?$/.test(sources.machine.appVersion) ? sources.machine.appVersion : null, controlProtocolVersion: CONTROL_PROTOCOL_VERSION, offeredFeatures: [...CONTROL_FEATURES] },
    settings: saved ? { server_enabled: saved.server_enabled, client_enabled: saved.client_enabled, network_enabled: saved.network_enabled,
      loopback_only: saved.loopback_only, effective_scope: saved.effective_scope, discovery_enabled: saved.discovery_enabled, process_restricted: saved.process_restricted } : null,
    summary: { peerStoreLoaded: sources.peerStoreLoaded ?? true, pairedPeers: peerList.length, onlinePeers: peerList.filter((peer) => peer.online).length,
      liveLinks: links.length, duplexLinks: links.filter((link) => link.duplex).length },
    peers: peerList, links,
    health: [...health.values()].map((item) => ({ id: annexLinkId(item.peerId, item.channel, item.direction), peerId: item.peerId, channel: item.channel, direction: item.direction, windowMs: item.windowMs, reconnectCount: item.reconnectCount, handshakeTimeouts: item.handshakeTimeouts, sampleLimited: item.sampleLimited, lastError: item.lastError ? { code: item.lastError.code, at: timestamp(item.lastError.at) } : null })),
    discovered: sources.discovered.filter((item) => validId(item.fingerprint) && !paired.has(item.fingerprint)).map((item) => ({ id: item.fingerprint, name: displayName(item.alias) })),
  };
}

/** No probes, reconciliation, identity creation, or peer-reported detail. */
export function getAnnexStatus() {
  const settings = peekStatusSettings();
  const cachedPeers = peers.peekStatusPeers();
  return buildAnnexStatus({
    machine: { name: settings ? settings.alias || settings.deviceName : null, fingerprint: peekStatusFingerprint(), appVersion: app.getVersion() },
    settings: settings ? summarizeAnnexNetworkSettings(settings) : null, peerStoreLoaded: cachedPeers !== null,
    peers: [...(cachedPeers ?? []), ...server.sessionOnlyPeers()],
    links: [...client.getLiveStatusLinks(), ...server.getLiveStatusLinks(), ...control.getLiveStatusLinks()],
    health: annexLinkHealth.list(), discovered: client.getDiscoveredServices(),
  });
}
