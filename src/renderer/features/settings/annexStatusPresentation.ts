/** A display-only projection. Unknown peer payload fields never become UI or authority. */
export interface AnnexStatusReadPort {
  local(debug: boolean): Promise<unknown>;
  peer(fingerprint: string, debug: boolean): Promise<unknown>;
}
export interface StatusVersion { app: string | null; version: string | null; build: string | null; platform: string | null; protocol: number | null }
export interface StatusPeer {
  id: string; name: string; kind: 'desktop' | 'phone' | 'unknown'; online: boolean | null; lastSeen: string | null;
  version: StatusVersion; mismatch: { protocol: boolean; version: boolean; missingFeatures: string[] } | null;
}
export interface StatusLink {
  id: string; healthId: string; peerId: string; channel: 'control' | 'events'; direction: 'in' | 'out';
  transport: 'lan' | 'tunnel' | 'tailscale' | 'unknown'; connectedAt: string | null; controlReady: boolean | null;
  negotiatedFeatures: string[]; reverseSubscriptionActive: boolean | null; duplex: boolean | null;
  endpoint?: { host: string; port: number | null };
}
export interface StatusHealth {
  peerId: string; channel: string; direction: string; windowMs: number | null; reconnectCount: number | null;
  handshakeTimeouts: number | null; sampleLimited: boolean; lastError: { code: string; at: string | null } | null;
}
export type StatusDiscoveryState = 'off' | 'unknown' | 'stopped' | 'error' | 'confirmed' | 'unconfirmed';
export interface StatusDiscoveryRole { state: StatusDiscoveryState; errorCode: string | null; errorAt: string | null }
/** Peers on older builds send none of this, which stays null (unknown). Permission is never reported as granted. */
export interface StatusDiscovery { advertise: StatusDiscoveryRole; discover: StatusDiscoveryRole; possibleOsBlock: boolean }
export interface StatusSnapshot {
  machine: { name: string; fingerprint: string | null; version: StatusVersion; offeredFeatures: string[] };
  settings: { server: boolean | null; client: boolean | null; network: boolean | null; discovery: boolean | null; restricted: boolean | null; scope: string } | null;
  discovery: StatusDiscovery | null;
  peerStoreLoaded: boolean; debugAllowed: boolean; peers: StatusPeer[]; links: StatusLink[]; health: StatusHealth[];
  discovered: Array<{ id: string; name: string }>;
}
export interface StatusObservation { snapshot: StatusSnapshot; checkedAt: number; stale: boolean }

const object = (value: unknown): Record<string, unknown> | null => value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
const bool = (value: unknown) => typeof value === 'boolean' ? value : null;
const count = (value: unknown) => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;
const secretOrAddress = /-----BEGIN|-----END|\b[a-z][a-z0-9+.-]*:\/\/|\b(?:bearer\s+|(?:token|secret|password|pin|key)\s*[:=])|\b\d{1,3}(?:\.\d{1,3}){3}\b|(?:[0-9a-f]{0,4}:){2,}[0-9a-f:.]*|\b(?:[a-z0-9-]+\.)*[a-z0-9-]+:\d+\b|[A-Za-z0-9_+/=-]{32,}|\b[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/i;
export function statusName(value: unknown): string {
  return typeof value !== 'string' || !value.trim() ? 'Unknown' : secretOrAddress.test(value) ? '[redacted]' : value.slice(0, 200);
}
const token = (value: unknown): string | null => typeof value === 'string' && /^[A-Za-z0-9._+-]{1,64}$/.test(value)
  && !secretOrAddress.test(value) ? value : null;
const id = (value: unknown): string | null => typeof value === 'string' && /^[A-Za-z0-9:._-]{1,256}$/.test(value) ? value : null;
const timestamp = (value: unknown): string | null => typeof value === 'string' && Number.isFinite(Date.parse(value)) ? new Date(value).toISOString() : null;
const features = (value: unknown): string[] => Array.isArray(value) ? [...new Set(value.map(token).filter((v): v is string => v !== null))].slice(0, 64) : [];
function version(value: unknown, local?: Record<string, unknown>): StatusVersion {
  const v = object(value);
  return { app: token(v?.app), version: token(v?.version) ?? token(local?.appVersion),
    build: typeof v?.build === 'string' && /^[0-9a-f]{7,64}$/i.test(v.build) ? v.build.slice(0, 12) : token(v?.build), platform: token(v?.platform),
    protocol: count(v?.protocol ?? v?.protocolVersion ?? local?.controlProtocolVersion) };
}
function list(value: unknown): unknown[] {
  if (!Array.isArray(value) || value.length > 4096) throw new Error('annex_status_invalid');
  return value;
}
function endpoint(value: unknown): StatusLink['endpoint'] {
  const v = object(value), host = v?.host;
  if (typeof host !== 'string' || !/^[A-Za-z0-9.:[\]%-]{1,253}$/.test(host)
    || /devtunnels\.ms\.?$/i.test(host) || /[A-Za-z0-9_+/=-]{32,}/.test(host)) return;
  const port = count(v?.port);
  return { host, port: port && port <= 65535 ? port : null };
}

const DISCOVERY_STATES: readonly string[] = ['off', 'unknown', 'stopped', 'error', 'confirmed', 'unconfirmed'];
function discoveryRole(value: unknown): StatusDiscoveryRole {
  const v = object(value), state = DISCOVERY_STATES.includes(String(v?.state)) ? v!.state as StatusDiscoveryState : 'unknown';
  return { state, errorCode: state === 'error' && typeof v?.errorCode === 'string' && /^[A-Z0-9_]{1,32}$/.test(v.errorCode) ? v.errorCode : null,
    errorAt: state === 'error' ? timestamp(v?.errorAt) : null };
}

export function presentAnnexStatus(raw: unknown): StatusSnapshot {
  const root = object(raw), machine = object(root?.machine), summary = object(root?.summary);
  if (!root || !machine || !summary) throw new Error('annex_status_invalid');
  const settings = object(root.settings), debug = object(root.debug);
  const debugAllowed = debug?.requested === true && debug.allowed === true;
  const peers = list(root.peers).flatMap(value => {
    const v = object(value), peerId = id(v?.id); if (!v || !peerId) return [];
    const mismatch = object(v.mismatch);
    return [{ id: peerId, name: statusName(v.name), kind: v.kind === 'desktop' || v.kind === 'phone' ? v.kind : 'unknown', online: bool(v.online),
      lastSeen: timestamp(v.lastSeen), version: version(v.version), mismatch: mismatch ? { protocol: mismatch.protocol === true,
        version: mismatch.version === true, missingFeatures: features(mismatch.missingFeatures) } : null } satisfies StatusPeer];
  });
  const links = list(root.links).flatMap(value => {
    const v = object(value), peerId = id(v?.peerId), linkId = id(v?.id), healthId = id(v?.healthId);
    if (!v || !peerId || !linkId || !healthId || !['control', 'events'].includes(String(v.channel)) || !['in', 'out'].includes(String(v.direction))) return [];
    const address = debugAllowed ? endpoint(v.endpoint) : undefined;
    return [{ id: linkId, healthId, peerId, channel: v.channel as StatusLink['channel'], direction: v.direction as StatusLink['direction'],
      transport: ['lan', 'tunnel', 'tailscale'].includes(String(v.transport)) ? v.transport as StatusLink['transport'] : 'unknown',
      connectedAt: timestamp(v.connectedAt), controlReady: bool(v.controlReady), negotiatedFeatures: features(v.negotiatedFeatures),
      reverseSubscriptionActive: bool(v.reverseSubscriptionActive),
      duplex: bool(v.controlReady) === null ? null : v.controlReady === true && features(v.negotiatedFeatures).includes('request') && features(v.negotiatedFeatures).includes('subscribe'),
      ...(address && { endpoint: address }) } satisfies StatusLink];
  });
  const health = list(root.health).flatMap(value => {
    const v = object(value), peerId = id(v?.peerId); if (!v || !peerId) return [];
    const error = object(v.lastError), code = token(error?.code);
    return [{ peerId, channel: token(v.channel) ?? 'unknown', direction: token(v.direction) ?? 'unknown', windowMs: count(v.windowMs),
      reconnectCount: count(v.reconnectCount), handshakeTimeouts: count(v.handshakeTimeouts), sampleLimited: v.sampleLimited === true,
      lastError: code ? { code, at: timestamp(error?.at) } : null }];
  });
  return {
    machine: { name: statusName(machine.name), fingerprint: typeof machine.fingerprint === 'string' && /^[0-9a-f:]{1,24}$/i.test(machine.fingerprint) ? machine.fingerprint : null,
      version: version(machine.client, machine), offeredFeatures: features(machine.offeredFeatures) },
    settings: settings ? { server: bool(settings.server_enabled), client: bool(settings.client_enabled), network: bool(settings.network_enabled),
      discovery: bool(settings.discovery_enabled), restricted: bool(settings.process_restricted), scope: ['loopback', 'network', 'selected_interface'].includes(String(settings.effective_scope)) ? String(settings.effective_scope) : 'unknown' } : null,
    discovery: object(root.discovery) ? { advertise: discoveryRole(object(root.discovery)!.advertise), discover: discoveryRole(object(root.discovery)!.discover),
      possibleOsBlock: object(root.discovery)!.possibleOsBlock === true } : null,
    peerStoreLoaded: summary.peerStoreLoaded === true, debugAllowed, peers, links, health,
    discovered: list(root.discovered).flatMap(value => { const v = object(value), peerId = id(v?.id); return v && peerId ? [{ id: peerId, name: statusName(v.name) }] : []; }),
  };
}

export const statusYesNo = (value: boolean | null | undefined) => value === true ? 'Yes' : value === false ? 'No' : 'Unknown';
export const statusOnOff = (value: boolean | null | undefined) => value === true ? 'On' : value === false ? 'Off' : 'Unknown';
export function duplexStatus(snapshot: StatusSnapshot, peerId: string): string {
  const peer = snapshot.peers.find(p => p.id === peerId), links = snapshot.links.filter(link => link.peerId === peerId && link.channel === 'control');
  if (!peer) return 'Unknown — no current status observation';
  if (links.some(link => link.duplex === true)) return 'Negotiated';
  if (!peer.online) return peer.online === false ? 'Not negotiated — no live link observed' : 'Unknown — online state unavailable';
  if (!links.length) return 'Not negotiated — no control link observed';
  if (!links.some(link => link.controlReady)) return links.some(link => link.controlReady === null) ? 'Unknown — control readiness unavailable' : 'Not negotiated — control not ready';
  const missing = ['request', 'subscribe'].filter(feature => !links.some(link => link.controlReady && link.negotiatedFeatures.includes(feature)));
  return missing.length ? `Not negotiated — missing ${missing.join(', ')}` : 'Not negotiated on a single control link';
}

/** One honest line per mDNS role. Never says permission is granted: the OS prompt is not visible to Clubhouse. */
export function discoveryRoleText(role: StatusDiscoveryRole | undefined, noun: 'Advertising' | 'Browsing'): string {
  switch (role?.state) {
    case 'off': return `${noun}: off`;
    case 'stopped': return `${noun}: stopped`;
    case 'error': return `${noun}: error${role.errorCode ? ` (${role.errorCode})` : ''}`;
    case 'confirmed': return `${noun}: reported up by the network stack (not verified from other computers)`;
    case 'unconfirmed': return `${noun}: started, no confirmation or errors yet`;
    default: return `${noun}: unknown`;
  }
}
