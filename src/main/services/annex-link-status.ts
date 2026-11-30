/** Local observations only. No raw errors, endpoints, credentials or wire changes. */
import { isIP } from 'node:net';
import { classifyConnectionError, isAnnexLoopback } from '../../shared/annex-problems';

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
  }

  accepted(peerId: string, channel: AnnexLinkChannel): void {
    this.prune(this.now());
    const previous = this.entries.get(annexLinkId(peerId, channel, 'in'));
    if (previous?.events.some((event) => event.kind === 'accepted')) this.record(peerId, channel, 'in', 'reconnect');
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

  clear(): void { this.entries.clear(); }
  private prune(now: number): void {
    for (const [id, entry] of this.entries) {
      entry.events = entry.events.filter((event) => event.at > now - HEALTH_WINDOW_MS);
      if (!entry.events.length) this.entries.delete(id);
    }
  }
}

export const annexLinkHealth = new AnnexLinkHealthHistory();
