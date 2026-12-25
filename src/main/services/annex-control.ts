/**
 * The Annex control connection (#3613 P3). See `annex-control-protocol.ts`.
 *
 * Two ends of one connection, opened by the computer that has the route:
 * - `out`: this machine opened it. It is the **target**: the other side may
 *   send it requests, and it authorizes each one with the P1 authorizer as a
 *   `reverse` principal (the identity and certificate this connection
 *   verified), then runs it through the same route handlers as a direct
 *   request. The connection's direction never grants anything.
 * - `in`: this machine accepted it. It is the **requester**: `request()` sends
 *   to the computer that opened it.
 *
 * The `annex-control-*.ts` files hold the parts: one link (`-link`), the hello
 * and each frame (`-frames`), the target running requests (`-serve`, with
 * `-seen` for ones sent again), the requester (`-request`), and the connections
 * this machine opens (`-dial`). The route table, the authorizer's lookups and
 * the acceptance check are injected by the server, so none of them imports it.
 *
 * P4 adds `subscribe`: the requester receives the target's /ws stream, served
 * by the server as a virtual /ws client and checked frame by frame. Later
 * slices add features to the hello (terminals, bulk transfers) and their own
 * lanes; P2's route abstraction calls `request()` for
 * a machine with no outbound route.
 */
import type { IncomingMessage } from 'http';
import type { Duplex } from 'stream';
import type * as tls from 'tls';
import { WebSocket, WebSocketServer } from 'ws';
import { serializeAnnexClientHeader } from '../../shared/annex-client-info';
import {
  CONTROL_CHANNEL_PATH, CONTROL_CLOSE_REVOKED, CONTROL_EVENT_FRAME_MAX_BYTES, CONTROL_FEATURES, type ControlFeature, type ControlHttpRequest,
} from '../../shared/annex-control-protocol';
import type { AnnexPrincipal } from './annex-authorizer';
import { refuseUpgrade, WS_DEFLATE_OPTIONS } from './annex-wire';
import { appLog } from './log-service';
import { annexLinkId, annexTransport, type AnnexLiveLink } from './annex-link-status';
import type { ControlConnectionSource, ControlTarget, InboundAuthority } from './annex-control-types';
import { requestDigest, seen, SeenCache } from './annex-control-seen';
import { closeLink, inboundAuthority, linkFor, links, requestReady, useInboundAuthority, useTarget } from './annex-control-link';
import { resetServingForTests } from './annex-control-serve';
import { attach, informationalClient, resetFramesForTests, sendOffer } from './annex-control-frames';
import { cancelKept, connectionSource, keptConnections, openOutgoing, outgoingSockets, recheckRefused, refreshConnections, setRefused, useConnectionSource } from './annex-control-dial';

export { _activeRunsForTesting, _setTargetTimeoutForTesting } from './annex-control-serve';
export { request, subscribe } from './annex-control-request';
export { _setAcceptedFeaturesForTesting, _setBulkTokenLimitForTesting, _setContractRangeForTesting } from './annex-control-frames';
export { refreshConnections, retryConnection } from './annex-control-dial';
export { CANCELLED_REQUEST_MAX_PER_LINK, CANCELLED_REQUEST_TTL_MS, CONTROL_SEND_BUFFER_MAX_BYTES, HEARTBEAT_MS, HELLO_TIMEOUT_MS, MAX_IN_FLIGHT, MAX_PENDING, REQUEST_TIMEOUT_MS, TARGET_TIMEOUT_MS, responseBodyLimit } from './annex-control-limits';
export { ControlRequestError } from './annex-control-types';
export type { ControlConnectionPlan, ControlConnectionSource, ControlRequestInput, ControlRequestOptions, ControlResult, ControlSubscription, ControlTarget, DispatchContext, DispatchResult, InboundAuthority, InboundDecision, SubscriptionHandle, SubscriptionHandlers, SubscriptionSink } from './annex-control-types';
export { SEEN_MAX_PER_PEER, SEEN_RETAIN_MAX_BYTES, SEEN_TTL_MS, SeenCache } from './annex-control-seen';

/** Reconnect backoff has a hard final cap, including jitter. */
export { RECONNECT_MAX_MS } from './backoff-constants';

let wss: WebSocketServer | null = null;

/** The server sets this while it runs; without it nothing is accepted. */
export function setInboundAuthority(authority: InboundAuthority | null): void {
  useInboundAuthority(authority);
  if (!authority) closeAll('in');
}

/**
 * The server sets this while it runs; without it this machine opens no control
 * connection and runs no request. Stopping also forgets every remembered
 * request: a retry after the server restarts is answered afresh.
 */
export function setControlTarget(next: ControlTarget | null): void {
  useTarget(next);
  if (!next) {
    closeAll('out');
    seen.clear();
  } else {
    refreshConnections();
  }
}

/** Fresh projection of live physical control sockets; never reconciles or dials. */
export function getLiveStatusLinks(includeAddresses = false): Array<AnnexLiveLink & { negotiatedContractVersion: number | null }> {
  return [...links].filter((link) => !link.closed && link.ws.readyState === WebSocket.OPEN).map((link) => {
    const controlReady = link.features !== null;
    const negotiatedFeatures = [...(link.features ?? [])];
    return {
      id: `${annexLinkId(link.fingerprint, 'control', link.direction)}:${link.requestEpoch}`,
      healthId: annexLinkId(link.fingerprint, 'control', link.direction), peerId: link.fingerprint,
      channel: 'control', direction: link.direction, transport: annexTransport(link.remoteAddress),
      ...(includeAddresses && link.remoteAddress && { endpoint: { host: link.remoteAddress, port: link.remotePort } }),
      connectedAt: link.connectedAt, controlReady, negotiatedFeatures, negotiatedContractVersion: link.negotiatedContractVersion,
      reverseSubscriptionActive: link.subscriptions.size > 0 || !!link.subscription?.handle,
      duplex: controlReady && negotiatedFeatures.includes('request') && negotiatedFeatures.includes('subscribe'),
    };
  });
}

/** Connection-local only. Legacy, disconnected and not-yet-ready peers have no negotiated version. */
export function getNegotiatedContractVersion(fingerprint: string): number | null {
  for (const direction of ['in', 'out'] as const) {
    const link = linkFor(fingerprint, direction);
    if (link && !link.closed && link.ws.readyState === WebSocket.OPEN && link.features !== null
      && link.negotiatedContractVersion !== null) return link.negotiatedContractVersion;
  }
  return null;
}

export interface ControlLinkReadiness {
  acceptedHere: boolean;
  openedHere: boolean;
  /**
   * The other computer's last answer to the connection this machine opens was no:
   * `for-now` is checked again, `unpaired` waits for pairing again or Retry.
   */
  refusedThere?: 'for-now' | 'unpaired';
}

/** Desktop observation only: never dials, sends a frame or closes a link. */
export function getLinkReadiness(fingerprint: string): ControlLinkReadiness {
  const kept = keptConnections.get(fingerprint);
  return {
    acceptedHere: requestReady(linkFor(fingerprint, 'in')),
    openedHere: requestReady(linkFor(fingerprint, 'out')),
    ...(kept?.refused && { refusedThere: kept.blocked ? 'unpaired' as const : 'for-now' as const }),
  };
}

export function getAcceptedLinkEpoch(fingerprint: string): number {
  const link = linkFor(fingerprint, 'in');
  return link && requestReady(link) ? link.requestEpoch : 0;
}

/**
 * Whether an open control connection with that computer, in either direction,
 * agreed to `feature` in its current hello. Read per call: a reconnect
 * renegotiates, and a closed or unagreed link answers false.
 */
export function peerAgreedFeature(fingerprint: string, feature: ControlFeature): boolean {
  return (['in', 'out'] as const).some((direction) => {
    const link = linkFor(fingerprint, direction);
    return !!link && !link.closed && !!link.features?.has(feature) && link.ws.readyState === WebSocket.OPEN;
  });
}

/** Whether `request()` can reach that computer now: it opened a control connection here that agreed to `feature`. */
export function hasReverseLink(fingerprint: string, feature: ControlFeature = 'request'): boolean {
  const link = linkFor(fingerprint, 'in');
  return !!link?.features?.has(feature) && link.ws.readyState === WebSocket.OPEN;
}

// ---------------------------------------------------------------------------
// Incoming (server: this machine requests)
// ---------------------------------------------------------------------------

export function isControlUpgrade(pathname: string): boolean {
  return pathname === CONTROL_CHANNEL_PATH;
}

/** Takes an upgrade to `/control` on the main TLS server. Only an active desktop member, pinned, is accepted. */
export function handleControlUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): void {
  const authority = inboundAuthority;
  if (!authority) { refuseUpgrade(socket, 503, { error: 'unavailable' }); return; }
  const decision = authority.accept(socket);
  if ('error' in decision) {
    appLog('core:annex', 'warn', 'Refused an Annex control connection', { meta: { error: decision.error, remoteAddress: req.socket.remoteAddress } });
    refuseUpgrade(socket, decision.status, { error: decision.error, message: decision.message });
    return;
  }
  if (!wss) {
    wss = new WebSocketServer({ noServer: true, maxPayload: CONTROL_EVENT_FRAME_MAX_BYTES, perMessageDeflate: WS_DEFLATE_OPTIONS });
    wss.on('headers', (headers) => {
      const client = informationalClient();
      if (client) headers.push(`X-Clubhouse-Server: ${serializeAnnexClientHeader(client)}`);
    });
  }
  wss.handleUpgrade(req, socket, head, (ws) => {
    // One incoming connection per computer: a new one replaces the old (it reconnected, or the old is dead).
    closeFor(decision.fingerprint, 'in');
    attach(ws, decision.fingerprint, decision.pin, 'in', req.socket.remoteAddress, req.socket.remotePort);
    // It opens this to a computer it accepts, so a refusal from it may be over.
    if (recheckRefused(decision.fingerprint)) refreshConnections();
  });
}

// ---------------------------------------------------------------------------
// Outgoing (client: this machine is the target)
// ---------------------------------------------------------------------------

/**
 * Opens the control connection to `fingerprint` at `host:port`, pinned to its
 * certificate (`pinned`), if this machine is serving and would take reverse
 * requests from that computer. With a connection source, refreshes the
 * independently maintained connection instead of replacing its socket.
 */
export function connectTo(fingerprint: string, host: string, port: number, tlsOptions: tls.ConnectionOptions, pinned: string | undefined): void {
  if (connectionSource) {
    const connection = keptConnections.get(fingerprint);
    if (connection?.blocked === 'stopped') { connection.blocked = undefined; connection.started = false; }
    recheckRefused(fingerprint);
    // A fresh authenticated /ws connection may be a peer that just restarted/upgraded.
    // Ordinary /ws pongs and membership/presence notifications never reset this.
    if (connection && connection.resetFailures > 0) {
      connection.resetFailures = 0;
      connection.attempt = 0;
      if (connection.timer) { clearTimeout(connection.timer); connection.timer = null; }
      if (!connection.socket) connection.started = false;
    }
    refreshConnections();
    return;
  }
  closeFor(fingerprint, 'out');
  openOutgoing(fingerprint, host, port, tlsOptions, pinned);
}

/** The client supplies only locally known routes; the server's authorizer remains authoritative. */
export function setConnectionSource(source: ControlConnectionSource | null): void {
  closeAll('out');
  useConnectionSource(source);
  refreshConnections();
}

/**
 * Closes control connections with a computer: `out` ones this machine opened,
 * `in` ones it accepted, or both. Waiting requests fail; with `revoked`, as
 * `authorization_revoked`, and what the target remembered for it is forgotten.
 */
export function closeFor(fingerprint: string, direction: 'in' | 'out' | 'both' = 'both', revoked = false): void {
  if (direction !== 'in') {
    const connection = keptConnections.get(fingerprint);
    if (connection) {
      connection.blocked = revoked ? 'revoked' : 'stopped';
      setRefused(connection, false);
      cancelKept(connection, revoked);
    }
    const ws = outgoingSockets.get(fingerprint);
    outgoingSockets.delete(fingerprint);
    if (ws && ![...links].some((link) => link.ws === ws)) {
      try { ws.terminate(); } catch { /* telemetry-exempt: already closed */ }
    }
  }
  for (const link of [...links]) {
    if (link.fingerprint !== fingerprint || (direction !== 'both' && link.direction !== direction)) continue;
    closeLink(link, revoked ? CONTROL_CLOSE_REVOKED : 1000, revoked ? 'authorization_revoked' : 'closed', revoked ? 'authorization_revoked' : 'transport_unavailable');
  }
  if (revoked) seen.forgetPeer(fingerprint);
}

/** Closes every control connection in one direction. */
export function closeAll(direction: 'in' | 'out' | 'both' = 'both'): void {
  if (direction !== 'in') {
    const outgoing = [...keptConnections.values()];
    keptConnections.clear();
    for (const connection of outgoing) cancelKept(connection);
    for (const ws of outgoingSockets.values()) {
      if (![...links].some((link) => link.ws === ws)) {
        try { ws.terminate(); } catch { /* telemetry-exempt: already closed */ }
      }
    }
    outgoingSockets.clear();
  }
  for (const link of [...links]) if (direction === 'both' || link.direction === direction) closeLink(link, 1001, 'stopping');
  if (direction !== 'out') {
    wss?.close();
    wss = null;
  }
}

/** Test helper. */
export function resetControlForTests(): void {
  useConnectionSource(null);
  closeAll();
  seen.clear();
  resetServingForTests();
  resetFramesForTests();
  useInboundAuthority(null);
  useTarget(null);
}

/** Test helper: wraps an already-open socket as a control connection, as an accepted upgrade (`in`) or an opened one (`out`) would. */
export function _attachForTesting(ws: WebSocket, fingerprint: string, pin: string, direction: 'in' | 'out', remoteAddress = '127.0.0.1'): void {
  attach(ws, fingerprint, pin, direction, remoteAddress);
}

/** Test helper: sends the opener's hello on a test connection. */
export function _sendHelloForTesting(fingerprint: string, features: string[] = [...CONTROL_FEATURES]): void {
  const link = linkFor(fingerprint, 'out');
  if (link) sendOffer(link, features);
}

/** Test helper: what the target remembers. */
export function _seenSizeForTesting(): number {
  return seen.size;
}

/** Test helper: inspect only the completed slot's shape, never its response bytes. */
export async function _seenShapeForTesting(principal: Pick<AnnexPrincipal, 'fingerprint' | 'pin'>, request: ControlHttpRequest, id: string): Promise<string[] | null> {
  const known = seen.peek(SeenCache.key(principal, id), requestDigest(request));
  return known.kind === 'same' ? Object.keys(await known.settled).sort() : null;
}

/** Test helper: the socket of the connection `fingerprint` opened to this machine, if any. */
export function _inboundSocketForTesting(fingerprint: string): WebSocket | undefined {
  return linkFor(fingerprint, 'in')?.ws;
}

