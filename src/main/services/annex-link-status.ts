/** Local observations only. No raw errors, endpoints, credentials or wire changes. */
import type { WebSocket } from 'ws';
import { isIP } from 'node:net';
import { classifyConnectionError, isAnnexLoopback } from '../../shared/annex-problems';
import { annexStatusChanged } from './annex-status-signal';

export type AnnexTransport = 'lan' | 'tunnel' | 'tailscale' | 'unknown';
export type AnnexLinkChannel = 'control' | 'events';
export type AnnexLinkDirection = 'in' | 'out';
export interface AnnexLiveLink {
  id: string;
  /** Stable peer/channel/direction history across socket replacements. */
  healthId: string;
  peerId: string;
  channel: AnnexLinkChannel;
  direction: AnnexLinkDirection;
  transport: AnnexTransport;
  /** Included only for an explicitly authorized debug projection. */
  endpoint?: { host: string; port?: number };
  connectedAt: string;
  controlReady: boolean;
  negotiatedFeatures: string[];
  reverseSubscriptionActive: boolean;
  duplex: boolean;
}

/** Route inference, never an endpoint disclosure. Unknown stays unknown. */
export function annexTransport(host: string | undefined): AnnexTransport {
  const value = host?.toLowerCase().replace(/^::ffff:/, '') ?? '';
  if (isAnnexLoopback(value)) return 'tunnel';
  if (value.endsWith('.ts.net') || /^100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(value) || value.startsWith('fd7a:115c:a1e0:')) return 'tailscale';
  if (isIP(value) || value.endsWith('.local')) return 'lan';
  return 'unknown';
}

export function annexLinkId(peerId: string, channel: AnnexLinkChannel, direction: AnnexLinkDirection): string {
  return `${peerId}:${channel}:${direction}`;
}

export const HEALTH_WINDOW_MS = 15 * 60_000;
export const HEALTH_MAX_EVENTS = 512;
export const HEALTH_MAX_LINKS = 256;
type HealthEvent = { at: number; kind: 'reconnect' | 'error' | 'handshake-timeout' | 'accepted'; code?: string };
export interface AnnexLinkHealth {
  id: string;
  peerId: string;
  channel: AnnexLinkChannel;
  direction: AnnexLinkDirection;
  windowMs: number;
  reconnectCount: number;
  handshakeTimeouts: number;
  lastError: { code: string; at: string } | null;
  /** At capacity, counters describe the retained sample, not all events in the window. */
  sampleLimited: boolean;
}

type HealthEntry = { peerId: string; channel: AnnexLinkChannel; direction: AnnexLinkDirection; events: HealthEvent[]; limitedAt?: number };

export class AnnexLinkHealthHistory {
  private entries = new Map<string, HealthEntry>();
  // LRU lifecycle baselines outlive the rolling event window. At most one
  // timestamp per retained peer/channel/direction; no sockets or credentials.
  private lastAccepted = new Map<string, number>();
  constructor(private readonly now: () => number = () => Date.now()) {}

  record(peerId: string, channel: AnnexLinkChannel, direction: AnnexLinkDirection, kind: HealthEvent['kind'], error?: unknown): void {
    const at = this.now();
    this.prune(at);
    const id = annexLinkId(peerId, channel, direction);
    const entry: HealthEntry = this.entries.get(id) ?? { peerId, channel, direction, events: [] };
    // Touch order bounds the number of inactive peers retained as well as event count.
    this.entries.delete(id);
    this.entries.set(id, entry);
    entry.events.push({ at, kind, ...((kind === 'error' || kind === 'handshake-timeout') && { code: kind === 'handshake-timeout' ? 'handshake-timeout' : classifyConnectionError(error) }) });
    if (entry.events.length > HEALTH_MAX_EVENTS) {
      entry.events.splice(0, entry.events.length - HEALTH_MAX_EVENTS);
      entry.limitedAt = at;
    }
    while (this.entries.size > HEALTH_MAX_LINKS) this.entries.delete(this.entries.keys().next().value!);
    annexStatusChanged();
  }

  accepted(peerId: string, channel: AnnexLinkChannel): void {
    const id = annexLinkId(peerId, channel, 'in');
    const wasConnected = this.lastAccepted.has(id);
    this.lastAccepted.delete(id);
    this.lastAccepted.set(id, this.now());
    while (this.lastAccepted.size > HEALTH_MAX_LINKS) this.lastAccepted.delete(this.lastAccepted.keys().next().value!);
    if (wasConnected) this.record(peerId, channel, 'in', 'reconnect');
    this.record(peerId, channel, 'in', 'accepted');
  }

  list(): AnnexLinkHealth[] {
    const now = this.now();
    this.prune(now);
    return [...this.entries].map(([id, entry]) => {
      const last = [...entry.events].reverse().find((event) => event.code);
      return {
        id, peerId: entry.peerId, channel: entry.channel, direction: entry.direction, windowMs: HEALTH_WINDOW_MS,
        reconnectCount: entry.events.filter((event) => event.kind === 'reconnect').length,
        handshakeTimeouts: entry.events.filter((event) => event.kind === 'handshake-timeout').length,
        lastError: last ? { code: last.code!, at: new Date(last.at).toISOString() } : null,
        sampleLimited: entry.limitedAt !== undefined && entry.limitedAt > now - HEALTH_WINDOW_MS,
      };
    });
  }

  clear(): void { this.entries.clear(); this.lastAccepted.clear(); }
  private prune(now: number): void {
    for (const [id, entry] of this.entries) {
      entry.events = entry.events.filter((event) => event.at > now - HEALTH_WINDOW_MS);
      if (!entry.events.length) this.entries.delete(id);
    }
  }
}

export const annexLinkHealth = new AnnexLinkHealthHistory();

/** Observes the close only. It adds no error listener: the socket's owner
 * decides how a socket error is handled. */
export function observeInboundEventSocket(ws: Pick<WebSocket, 'once'>, peerId: string): void {
  annexLinkHealth.accepted(peerId, 'events');
  ws.once('close', (code: number) => {
    if (code !== 1000 && code !== 1001) annexLinkHealth.record(peerId, 'events', 'in', 'error', 'connection closed');
  });
}
