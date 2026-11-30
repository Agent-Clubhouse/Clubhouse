/** Read-only local Annex view. Explicit projections keep credentials and endpoints out. */
import { app } from 'electron';
import { CONTROL_FEATURES, CONTROL_PROTOCOL_VERSION } from '../../shared/annex-control-protocol';
import type { AnnexPeer } from '../../shared/types';
import * as peers from './annex-peers';
import * as client from './annex-client';
import * as server from './annex-server';
import * as control from './annex-control';
import { peekStatusFingerprint } from './annex-identity';
import { getSettings } from './annex-settings';
import { readAnnexNetworkSettings } from './annex-settings-status';
import { annexLinkHealth, HEALTH_WINDOW_MS, type AnnexLiveLink, type AnnexLinkHealth } from './annex-link-status';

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
  machine: { name: string; fingerprint: string | null; appVersion: string };
  settings: ReturnType<typeof readAnnexNetworkSettings>;
  peers: AnnexPeer[];
  links: AnnexLiveLink[];
  health: AnnexLinkHealth[];
  discovered: Pick<client.DiscoveredService, 'fingerprint' | 'alias'>[];
}

/** Names are permitted; embedded credential/address material is never useful in this view. */
function displayName(value: string): string {
  return value.replace(/-----BEGIN[\s\S]*?-----END[^-]*-----/g, '[redacted]')
    .replace(/\b(?:https?|wss?):\/\/\S+/gi, '[redacted]')
    .replace(/\b(?:bearer\s+\S+|(?:token|secret|password|pin|key)\s*[:=]\s*\S+)/gi, '[redacted]')
    .slice(0, 200);
}
function timestamp(value: string | undefined): string | null {
  const at = value ? Date.parse(value) : NaN;
  return Number.isFinite(at) ? new Date(at).toISOString() : null;
}

export function buildAnnexStatus(sources: AnnexStatusSources) {
  const paired = new Map(sources.peers.map((peer) => [peer.fingerprint, peer]));
  const links = sources.links.filter((link) => paired.has(link.peerId)).map((link) => ({
    id: link.id, healthId: link.healthId, peerId: link.peerId, channel: link.channel, direction: link.direction,
    transport: link.transport, connectedAt: link.connectedAt, controlReady: link.controlReady,
    negotiatedFeatures: link.negotiatedFeatures.filter((feature) => (CONTROL_FEATURES as readonly string[]).includes(feature)),
    reverseSubscriptionActive: link.reverseSubscriptionActive,
    duplex: link.controlReady && link.negotiatedFeatures.includes('request') && link.negotiatedFeatures.includes('subscribe'),
  }));
  const peerList: AnnexStatusPeer[] = [...paired.values()].map((peer) => ({
    id: peer.fingerprint, name: displayName(peer.alias || ''), kind: peer.kind ?? 'unknown',
    online: links.some((link) => link.peerId === peer.fingerprint), lastSeen: timestamp(peer.lastSeen), version: null,
  }));
  const health = new Map(sources.health.filter((item) => paired.has(item.peerId)).map((item) => [item.id, item]));
  for (const link of links) if (!health.has(link.healthId)) health.set(link.healthId, {
    id: link.healthId, peerId: link.peerId, channel: link.channel, direction: link.direction, windowMs: HEALTH_WINDOW_MS,
    reconnectCount: 0, handshakeTimeouts: 0, lastError: null, sampleLimited: false,
  });
  const saved = sources.settings;
  return {
    machine: { name: displayName(sources.machine.name), fingerprint: sources.machine.fingerprint?.split(':').slice(0, 4).join(':') ?? null,
      appVersion: sources.machine.appVersion, controlProtocolVersion: CONTROL_PROTOCOL_VERSION, offeredFeatures: [...CONTROL_FEATURES] },
    settings: { server_enabled: saved.server_enabled, client_enabled: saved.client_enabled, network_enabled: saved.network_enabled,
      loopback_only: saved.loopback_only, effective_scope: saved.effective_scope, discovery_enabled: saved.discovery_enabled, process_restricted: saved.process_restricted },
    summary: { pairedPeers: peerList.length, onlinePeers: peerList.filter((peer) => peer.online).length,
      liveLinks: links.length, duplexLinks: links.filter((link) => link.duplex).length },
    peers: peerList, links,
    health: [...health.values()].map((item) => ({ id: item.id, peerId: item.peerId, channel: item.channel, direction: item.direction, windowMs: item.windowMs, reconnectCount: item.reconnectCount, handshakeTimeouts: item.handshakeTimeouts, sampleLimited: item.sampleLimited, lastError: item.lastError ? { code: item.lastError.code, at: item.lastError.at } : null })),
    discovered: sources.discovered.filter((item) => !paired.has(item.fingerprint)).map((item) => ({ id: item.fingerprint, name: displayName(item.alias) })),
  };
}

/** No probes, reconciliation, identity creation, or peer-reported detail. */
export function getAnnexStatus() {
  const settings = getSettings();
  return buildAnnexStatus({
    machine: { name: settings.alias || settings.deviceName, fingerprint: peekStatusFingerprint(), appVersion: app.getVersion() },
    settings: readAnnexNetworkSettings(), peers: [...peers.listPeers(), ...server.sessionOnlyPeers()],
    links: [...client.getLiveStatusLinks(), ...server.getLiveStatusLinks(), ...control.getLiveStatusLinks()],
    health: annexLinkHealth.list(), discovered: client.getDiscoveredServices(),
  });
}
