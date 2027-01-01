/**
 * The connections other computers and phones have open here: who each one is, the pairing and
 * certificate it was let in with, and whether it may still act. Also this run of the server, which
 * annex-server.ts starts and stops.
 */
import { randomUUID } from 'crypto';
import * as https from 'https';
import { WebSocket, WebSocketServer } from 'ws';
import type { AnnexPeer } from '../../shared/types';
import { type AnnexAuthorizerDeps, authorize } from './annex-authorizer';
import { ControlRevokedError } from './annex-control-revoked';
import type { ShellDevice } from './annex-controller-shells';
import { HumanPairingLifetimes } from './annex-human-pairing';
import { annexLinkId, type AnnexLiveLink } from './annex-link-status';
import { savedPairingIncarnation } from './annex-pairing-incarnation';
import * as annexPeers from './annex-peers';
import * as annexSettings from './annex-settings';
import { AnnexStreamScopes } from './annex-stream-scope';
import { MobileCommandService } from './mobile-control';

/** Explicit session-only mobile pairing never writes the peer store. */
export const mobileSessionPeers = new Map<string, AnnexPeer>();
export function findPairedPeer(fingerprint: string): AnnexPeer | undefined {
  return mobileSessionPeers.get(fingerprint) ?? annexPeers.getPeer(fingerprint);
}
export const privateStreamScopes = new AnnexStreamScopes<WebSocket>();
export const streamScopeRequested = new WeakSet<WebSocket>();
export const humanPairings = new HumanPairingLifetimes((fingerprint) => {
  const peer = findPairedPeer(fingerprint);
  return peer ? { peer, session: mobileSessionPeers.has(fingerprint) } : undefined;
}, annexPeers.trustOf);

// Main port (TLS with mTLS): all authenticated endpoints + WSS
export let tlsServer: https.Server | null = null;
export let wss: WebSocketServer | null = null;
export let serverGeneration = 0;
/** Phones' commands to this run: its epoch names the run to them. */
export const mobileCommands = new MobileCommandService();
export function setTlsServer(server: https.Server | null): void { tlsServer = server; }
export function setWebSocketServer(server: WebSocketServer | null): void { wss = server; }
export function nextServerGeneration(): void { serverGeneration++; }

// Tag WebSocket connections with auth type for security gating
export type WsAuthType = 'bearer' | 'mtls';
export const wsAuthTypes = new WeakMap<WebSocket, WsAuthType>();
export const statusConnections = new WeakMap<WebSocket, { epoch: number; connectedAt: string; transport: AnnexLiveLink['transport']; host?: string; port?: number }>();
/** The peer behind each mTLS connection. */
export const wsPeerFingerprints = new WeakMap<WebSocket, string>();
/** The certificate each WebSocket authenticated with; its messages count only while the peer still pins it. */
export const wsPeerPins = new WeakMap<WebSocket, string>();
/**
 * The effective pairing a socket was admitted under, as {@link pairingIncarnationNow} named it then
 * ('' when its device had no pairing then).
 */
export const wsPeerIncarnations = new WeakMap<WebSocket, string>();
/** A session-only pairing's own token: it never shares a saved row's incarnation. */
const sessionPairingTokens = new WeakMap<AnnexPeer, string>();
/**
 * The pairing that admits `fingerprint` now, as {@link findPairedPeer} picks it: a session-only
 * pairing first (its own token), else the saved row's incarnation; '' when there is neither.
 */
export function pairingIncarnationNow(fingerprint: string): string {
  const session = mobileSessionPeers.get(fingerprint);
  if (session) {
    let token = sessionPairingTokens.get(session);
    if (!token) { token = `session:${randomUUID()}`; sessionPairingTokens.set(session, token); }
    return token;
  }
  const row = annexPeers.getPeer(fingerprint);
  return row ? savedPairingIncarnation(row) ?? '' : '';
}
/** The socket's admitting pairing is still the one in effect (a socket admitted with none is governed by its own checks). */
function admittedPairingCurrent(ws: WebSocket): boolean {
  const fingerprint = wsPeerFingerprints.get(ws);
  const admittedUnder = wsPeerIncarnations.get(ws);
  return !fingerprint || !admittedUnder || admittedUnder === pairingIncarnationNow(fingerprint);
}

/**
 * Virtual /ws clients serving a reverse subscription (#3613 P4): a member this
 * machine opened a control connection to, receiving this machine's stream over
 * it. Authorized as reverse wherever a socket is checked.
 */
export const reverseSockets = new WeakSet<WebSocket>();
export const streamScopeOwner = (fingerprint: string, pin: string | undefined, via: 'direct' | 'reverse') => JSON.stringify([fingerprint, pin, via]);

/** What the authorizer reads: this machine's paired peers, persistent or session-only, and whether its network is on. */
export const authorizerDeps: AnnexAuthorizerDeps = {
  findPeer: findPairedPeer,
  isSessionOnly: (fingerprint) => mobileSessionPeers.has(fingerprint),
  networkEnabled: () => annexSettings.networkEnabled(),
};

/** What a socket said it was at connect. It's unverified, so it may never grant anything. */
export const wsClientKinds = new WeakMap<WebSocket, 'desktop' | 'mobile'>();

/**
 * Its `client` param, or else its telemetry hello. Auth can't say, because a phone and a desktop
 * controller both use pinned mTLS, so anything else is unknown.
 */
export function clientKindOf(ws: WebSocket): 'desktop' | 'mobile' | 'unknown' {
  const said = wsClientKinds.get(ws);
  if (said) return said;
  const service = wsTelemetryPeerServices.get(ws);
  if (service === 'clubhouse-go') return 'mobile';
  return service === 'clubhouse' ? 'desktop' : 'unknown';
}

/**
 * Whether to send this socket a phone's frames, by what it said or, for a Clubhouse Go that says
 * nothing, by how it was paired. A desktop that says so is one, unless it was saved as a phone.
 * It grants nothing: a phone's frames only ever carry less.
 */
export function isPhoneSocket(ws: WebSocket): boolean {
  const said = clientKindOf(ws);
  if (said === 'mobile') return true;
  const fingerprint = wsPeerFingerprints.get(ws), peer = fingerprint ? findPairedPeer(fingerprint) : undefined;
  return !!peer && (peer.kind === 'phone' || (said === 'unknown' && controllerSurface(peer) === 'mobile'));
}

/**
 * A check that this socket is still open with the connection, peer and pairing it has now; undefined without a known peer.
 * Each reverse subscription owns a distinct virtual socket, just like a direct connection.
 */
export function captureSocket(server: WebSocketServer, ws: WebSocket): { fingerprint: string; same: () => boolean } | undefined {
  const fingerprint = wsPeerFingerprints.get(ws), incarnation = wsPeerIncarnations.get(ws);
  if (!fingerprint || !incarnation) return undefined;
  const pairing = humanPairings.capture(fingerprint), connection = statusConnections.get(ws);
  return { fingerprint, same: () => server.clients.has(ws) && ws.readyState === WebSocket.OPEN && statusConnections.get(ws) === connection
    && wsPeerFingerprints.get(ws) === fingerprint && wsPeerIncarnations.get(ws) === incarnation && pairing.current() };
}

/**
 * Whether a socket may still act, after an await in one of its control
 * frames: its peer is still paired as it was (#3613). A reverse subscription
 * must also still be open; a direct socket that only disconnected keeps the
 * behaviour it always had (its spawn or wake still completes).
 */
export function controlStillAllowed(ws: WebSocket): boolean {
  if (reverseSockets.has(ws)) return socketStillPaired(ws);
  if (wsAuthTypes.get(ws) !== 'mtls') return false;
  const fingerprint = wsPeerFingerprints.get(ws);
  // Also after an await: a same-certificate re-pair replaces the pairing this socket was admitted under.
  return !!fingerprint && admittedPairingCurrent(ws) && authorize({ fingerprint, pin: wsPeerPins.get(ws), via: 'direct' }, authorizerDeps).ok;
}

/**
 * The same check as a fence for the services' own awaits: `killAgent`'s
 * `beforeStop` and `spawnAgent`'s `beforeCreate` run it after theirs (an
 * orchestrator lookup, a provider check), just before they act, and throwing
 * stops them there.
 */
export function controlFence(ws: WebSocket): () => void {
  return () => { if (!controlStillAllowed(ws)) throw new ControlRevokedError(); };
}

export function deviceOf(ws: WebSocket): ShellDevice | null {
  if (wsAuthTypes.get(ws) !== 'mtls') return null;
  const fingerprint = wsPeerFingerprints.get(ws);
  return fingerprint ? { fingerprint, pin: wsPeerPins.get(ws), via: reverseSockets.has(ws) ? 'reverse' : 'direct', ...(wsPeerIncarnations.get(ws) && { incarnation: wsPeerIncarnations.get(ws) }) } : null;
}

/** Whether `device` is still allowed here, as it came: a closed socket's own state plays no part. */
export function deviceStillAllowed(device: ShellDevice): boolean {
  // Admitted under a saved pairing that has since ended or been replaced: never again, even by the same certificate.
  if (device.incarnation && device.incarnation !== pairingIncarnationNow(device.fingerprint)) return false;
  return authorize({ fingerprint: device.fingerprint, pin: device.pin, via: device.via ?? 'direct' }, authorizerDeps).ok;
}

/** A phone or tablet's icon, as phones send at pairing. */
export const PHONE_ICON = /phone|pad|tablet|mobile/i;

/**
 * The kind of device a controller is, as the audit names its commands (#3205):
 * a network member said when it joined; a session pairing is a phone's; a
 * one-to-one pairing goes by the icon it paired with, as pairing does.
 */
export function controllerSurface(peer: AnnexPeer): 'mobile' | 'annex_desktop' {
  if (peer.kind) return peer.kind === 'phone' ? 'mobile' : 'annex_desktop';
  if (mobileSessionPeers.has(peer.fingerprint)) return 'mobile';
  return PHONE_ICON.test(peer.icon) ? 'mobile' : 'annex_desktop';
}
export const wsTelemetryPeerServices = new WeakMap<WebSocket, string>();

/**
 * Whether a WebSocket's messages still count: it is open, and its peer is still
 * paired as a controller with the certificate the socket authenticated with. A
 * socket closing after Remove (or a pin change) is never acted on, even if the
 * other end ignores the close.
 */
export function socketStillPaired(ws: WebSocket): boolean {
  if (ws.readyState !== WebSocket.OPEN) return false;
  if (wsAuthTypes.get(ws) !== 'mtls') return true; // Never mTLS, so control is refused below anyway.
  const fingerprint = wsPeerFingerprints.get(ws);
  // Admitted under a pairing that has since ended or been replaced: its frames are not taken.
  if (!admittedPairingCurrent(ws)) return false;
  // `/ws` is only ever opened by the caller, so its frames are direct (#3613). A reverse subscription's
  // virtual client came over a connection this machine opened, so it is checked as reverse (P4).
  return !!fingerprint && authorize({ fingerprint, pin: wsPeerPins.get(ws), via: reverseSockets.has(ws) ? 'reverse' : 'direct' }, authorizerDeps).ok;
}

/** Identities with an open, still-paired WebSocket to this server: the devices connected to this machine. */
export function getLiveStatusLinks(includeAddresses = false): AnnexLiveLink[] {
  return [...(wss?.clients ?? [])].flatMap((ws): AnnexLiveLink[] => {
    const status = statusConnections.get(ws);
    const peerId = wsPeerFingerprints.get(ws);
    if (!status || !peerId || reverseSockets.has(ws) || ws.readyState !== WebSocket.OPEN || wsAuthTypes.get(ws) !== 'mtls') return [];
    return [{ id: `${annexLinkId(peerId, 'events', 'in')}:${status.epoch}`, healthId: annexLinkId(peerId, 'events', 'in'), peerId, channel: 'events' as const,
      ...(includeAddresses && status.host && { endpoint: { host: status.host, port: status.port } }),
      direction: 'in' as const, connectedAt: status.connectedAt, transport: status.transport, controlReady: false, negotiatedFeatures: [], reverseSubscriptionActive: false, duplex: false }];
  });
}

export function connectedPeerFingerprints(): Set<string> {
  const connected = new Set<string>();
  for (const client of wss?.clients ?? []) {
    if (client.readyState !== WebSocket.OPEN || !socketStillPaired(client)) continue;
    const fingerprint = wsPeerFingerprints.get(client);
    if (fingerprint) connected.add(fingerprint);
  }
  return connected;
}

/** Phones paired for this session only: listed with the other devices, and gone when Annex stops. */
export function sessionOnlyPeers(): AnnexPeer[] {
  return [...mobileSessionPeers.values()];
}
