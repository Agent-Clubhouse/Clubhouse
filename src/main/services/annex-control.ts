import { RECONNECT_BASE_MS, RECONNECT_MAX_MS, RECONNECT_JITTER, UNKNOWN_PEER_PROBE_MS } from './backoff-constants';
import { DELETE_REVIEW_MODE, APPROVAL_FEATURES_HEADER } from '../../shared/approval-features';
import type { SnapshotVersions } from '../../shared/annex-snapshot-protocol';
import { serializeAnnexClientHeader, parseAnnexClientInfo, type AnnexClientInfo } from '../../shared/annex-client-info';
import { ANNEX_STREAM_SCOPE_FEATURE } from '../../shared/annex-stream-scope';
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
 * Request ids, a seen-cache on the target, cancellation and indeterminate
 * outcomes are here. The route table, the authorizer's lookups and the
 * acceptance check are injected by the server, so this module imports none of
 * them.
 *
 * P4 adds `subscribe`: the requester receives the target's /ws stream, served
 * by the server as a virtual /ws client and checked frame by frame. Later
 * slices add features to the hello (terminals, bulk transfers) and their own
 * lanes; P2's route abstraction calls `request()` for
 * a machine with no outbound route.
 */
import type { IncomingMessage } from 'http';
import type { Duplex } from 'stream';
import { randomUUID } from 'crypto';
import * as net from 'net';
import * as tls from 'tls';
import { WebSocket, WebSocketServer, type RawData } from 'ws';
import {
  ANNEX_CONTRACT_RANGE, CONTROL_CHANNEL_PATH, CONTROL_CLOSE_PROTOCOL, CONTROL_CLOSE_REVOKED, CONTROL_CLOSE_VERSION, CONTROL_EVENT_FRAME_MAX_BYTES,
  CONTROL_FEATURES, CONTROL_FRAME_MAX_BYTES, CONTROL_PROTOCOL_VERSION, CONTROL_WS_CLIENT_TYPES, decodeControlBody, encodeControlBody,
  isReadOnlyMethod, negotiateAnnexContractVersion, parseControlMessage, type AnnexContractRange, type ControlEndCode, type ControlErrorCode,
  type ControlFeature, type ControlHttpRequest, type ControlMessage,
} from '../../shared/annex-control-protocol';
import { isRefusal, type AnnexPrincipal } from './annex-authorizer';
import * as annexTls from './annex-tls';
import { refusedUpgradeCode, refuseUpgrade, WS_DEFLATE_OPTIONS } from './annex-wire';
import { appLog } from './log-service';
import { backoff, socketLiveness } from './timing';
import { CLIPBOARD_IMAGE_MAX_BASE64 } from '../../shared/annex-binary-limits';
import { ControlBulkLane, BULK_CHUNK_BYTES, type BulkKind } from './annex-control-bulk';
import { routeAllowed, type AnnexRoute } from './annex-routes';
import { classifyConnectionError } from '../../shared/annex-problems';
import { devicesChanged } from './annex-device-signal';
import { annexStatusChanged } from './annex-status-signal';
import { annexLinkHealth, annexLinkId, annexTransport, type AnnexLiveLink } from './annex-link-status';
import {
  binaryPath, HEARTBEAT_MS, HELLO_TIMEOUT_MS, isAttachmentUploadPath, MAX_IN_FLIGHT, MAX_PENDING, REQUEST_TIMEOUT_MS, requestBodyLimit,
  responseBodyLimit, TARGET_TIMEOUT_MS,
} from './annex-control-limits';
import {
  type ControlConnectionPlan, type ControlConnectionSource, ControlRequestError, type ControlRequestInput, type ControlRequestOptions,
  type ControlResult, type ControlSubscription, type ControlTarget, type DispatchContext, type DispatchResult, type InboundAuthority,
  type SubscriptionHandlers, type SubscriptionSink,
} from './annex-control-types';
import { requestDigest, seen, SEEN_RETAIN_MAX_BYTES, SeenCache, type Stored } from './annex-control-seen';
import {
  closeLink, frameFits, inboundAuthority, inboundStillAllowed, jsonResponse, type Link, linkFor, links, notify, pruneCancelledRequests, rawSend,
  rawSendText, refuseLink, rememberCancelledRequest, requestReady, resumeServedReading, sendError, type ServedSubscription, stopServing, target,
  toWire, useInboundAuthority, useTarget,
} from './annex-control-link';

export { CANCELLED_REQUEST_MAX_PER_LINK, CANCELLED_REQUEST_TTL_MS, CONTROL_SEND_BUFFER_MAX_BYTES, HEARTBEAT_MS, HELLO_TIMEOUT_MS, MAX_IN_FLIGHT, MAX_PENDING, REQUEST_TIMEOUT_MS, TARGET_TIMEOUT_MS, responseBodyLimit } from './annex-control-limits';
export { ControlRequestError } from './annex-control-types';
export type { ControlConnectionPlan, ControlConnectionSource, ControlRequestInput, ControlRequestOptions, ControlResult, ControlSubscription, ControlTarget, DispatchContext, DispatchResult, InboundAuthority, InboundDecision, SubscriptionHandle, SubscriptionHandlers, SubscriptionSink } from './annex-control-types';
export { SEEN_MAX_PER_PEER, SEEN_RETAIN_MAX_BYTES, SEEN_TTL_MS, SeenCache } from './annex-control-seen';

/** Reconnect backoff has a hard final cap, including jitter. */
export { RECONNECT_MAX_MS } from './backoff-constants';

const reconnectBackoff = backoff(RECONNECT_BASE_MS, RECONNECT_MAX_MS, RECONNECT_JITTER);
/** An old server may reset an unknown upgrade path without an HTTP refusal. */
const UNKNOWN_PEER_RESET_LIMIT = 6;

interface KeptConnection {
  plan: ControlConnectionPlan;
  routeKey: string;
  attempt: number;
  nextRoute: number;
  started: boolean;
  /** A hard stop: nothing dials while it's set. */
  blocked?: 'stopped' | 'revoked' | 'pin' | 'unsupported';
  /** The other computer's last answer was no. Dials go on, on the slow probe schedule, unless also blocked. */
  refused: boolean;
  timer: ReturnType<typeof setTimeout> | null;
  socket: WebSocket | null;
  route: AnnexRoute | null;
  readyAt: number | null;
  resetFailures: number;
  everReady: boolean;
}

let nextLinkEpoch = 0;
let wss: WebSocketServer | null = null;
let connectionSource: ControlConnectionSource | null = null;
const keptConnections = new Map<string, KeptConnection>();
const outgoingSockets = new Map<string, WebSocket>();
/**
 * Target: runs not yet settled, by requester (identity and certificate). Kept
 * apart from any connection, so closing or replacing one never frees a slot
 * whose handler is still running.
 */
const activeRuns = new Map<string, number>();

function runKey(principal: { fingerprint: string; pin: string }): string {
  return `${principal.fingerprint}\n${principal.pin}`;
}
let targetTimeoutMs = TARGET_TIMEOUT_MS;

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

function bulkAllowed(link: Link): boolean {
  if (link.closed || !link.features?.has('bulk')) return false;
  if (link.ws.readyState !== WebSocket.OPEN) { closeLink(link, 1000, 'closed'); return false; }
  if (link.direction === 'in') return inboundStillAllowed(link);
  if (target?.authorize({ fingerprint: link.fingerprint, pin: link.pin, via: 'reverse' }).ok) return true;
  refuseLink(link, CONTROL_CLOSE_REVOKED, 'authorization_revoked', 'revoked during bulk'); return false;
}
function bulkMeta(kind: BulkKind, id: string, meta: Record<string, unknown>): ControlMessage | null {
  const parsed = parseControlMessage(JSON.stringify({ ...meta, v: 1, type: kind, id,
    ...(kind === 'response' && { body: '', encoding: 'utf8' }),
  }));
  return parsed.ok ? parsed.message : null;
}
let bulkTokenLimitForTests: number | undefined;
/** Test-only: what the accepting side supports, to stand in for an older desktop. */
let acceptedFeaturesForTests: readonly string[] | undefined;
let contractRangeForTests: AnnexContractRange | undefined;
function makeBulkLane(link: Link): ControlBulkLane {
  return new ControlBulkLane({
    allowed: () => bulkAllowed(link),
    accept: (kind, id, meta, size) => {
      const message = bulkMeta(kind, id, meta);
      if (!message || message.type !== kind) return false;
      if (kind === 'request' && message.type === 'request') return link.direction === 'out' && !!link.features?.has('request')
        && !link.replying.has(id) && size <= requestBodyLimit(message.path);
      if (kind === 'response') {
        const pending = link.pending.get(id);
        return link.direction === 'in' && !!pending && link.features!.has('request') && size <= responseBodyLimit(pending.path, pending.method)
          && (pending.maxResponseBytes === undefined || size <= pending.maxResponseBytes);
      }
      if (kind === 'client' && message.type === 'client') return link.direction === 'out' && !!link.features?.has('ws-control')
        && link.subscription?.id === id && !link.subscription.ended && message.frame.type === 'clipboard:image'
        && size <= CLIPBOARD_IMAGE_MAX_BASE64 && typeof message.frame.payload === 'object' && message.frame.payload !== null;
      return false;
    },
    rejectStart: (kind, id, meta, size) => {
      const message = bulkMeta(kind, id, meta);
      const pending = link.pending.get(id);
      // A response to a request given up on locally may already be on its way: refuse it once, within its route's envelope.
      if (kind === 'response' && message?.type === 'response' && link.direction === 'in' && link.features?.has('request') && !pending) {
        pruneCancelledRequests(link);
        const cancelled = link.cancelled.get(id);
        // Refusing allocates nothing, so only the route envelope bounds it, not the caller's own limit.
        if (cancelled && size <= responseBodyLimit(cancelled.path, cancelled.method)) {
          link.cancelled.delete(id);
          return true;
        }
      }
      if (kind === 'response' && message?.type === 'response' && link.direction === 'in' && link.features?.has('request')
        && pending && (size > responseBodyLimit(pending.path, pending.method)
          || (pending.maxResponseBytes !== undefined && size > pending.maxResponseBytes))) {
        link.pending.delete(id);
        pending.cleanup();
        pending.reject(new ControlRequestError('response_too_large', !isReadOnlyMethod(pending.method), id));
        return true;
      }
      if (link.direction !== 'out' || !link.features?.has('request') || link.replying.has(id) || message?.type !== 'request' || size <= requestBodyLimit(message.path) || !isAttachmentUploadPath(message.path)) return false;
      return rawSend(link, { v: 1, type: 'response', id, ...toWire(jsonResponse(413, { version: 1, error: 'too_large' })) });
    },
    complete: (kind, id, meta, body) => {
      const message = bulkMeta(kind, id, meta);
      if (!message) return;
      if (message.type === 'request') { void onRequest(link, { ...message, ...encodeControlBody(body) }, true); return; }
      if (message.type === 'response') {
        const pending = link.pending.get(id);
        if (!pending) return;
        link.pending.delete(id); pending.cleanup(); pending.resolve({ status: message.status, headers: message.headers, body }); return;
      }
      if (message.type === 'client') {
        const payload = message.frame.payload as Record<string, unknown>;
        onClientFrame(link, { ...message, frame: { ...message.frame, payload: { ...payload, base64: body.toString('utf8') } } }, true);
      }
    },
    send: (frame, written, beforeSend) => rawSend(link, frame, written, beforeSend),
    binary: (bytes, written, stillOwned) => {
      if (!bulkAllowed(link) || link.ws.readyState !== WebSocket.OPEN) return false;
      // Hold at most one chunk per transfer while control/events drain; keep
      // their socket budget available and reauthorize at the actual send.
      const send = () => {
        if (!stillOwned() || !bulkAllowed(link) || link.ws.readyState !== WebSocket.OPEN) { written(); return; }
        if (link.ws.bufferedAmount + bytes.length > 2 * BULK_CHUNK_BYTES) {
          const timer = setTimeout(send, 10); timer.unref?.(); return;
        }
        if (!stillOwned()) { written(); return; }
        try { link.ws.send(bytes, written); } catch { closeLink(link, 1001, 'write_failed'); }
      };
      send(); return true;
    },
    progress: (id) => link.pending.get(id)?.progress(),
    fail: () => refuseLink(link, CONTROL_CLOSE_PROTOCOL, 'protocol', 'invalid bulk transfer'),
  }, bulkTokenLimitForTests);
}

function attach(ws: WebSocket, fingerprint: string, pin: string, direction: 'in' | 'out', remoteAddress: string | undefined, remotePort?: number): Link {
  const link = {
    ws, fingerprint, pin, direction, remoteAddress, remotePort, connectedAt: new Date().toISOString(), features: null, localContractRange: { ...(contractRangeForTests ?? ANNEX_CONTRACT_RANGE) }, negotiatedContractVersion: null, announcedReady: false, requestEpoch: ++nextLinkEpoch, offered: null, closed: false,
    helloTimer: null, heartbeat: null, pending: new Map(), cancelled: new Map(), replying: new Map(), subscriptions: new Map(), subscription: null,
  } as Link;
  link.bulk = makeBulkLane(link);
  links.add(link);
  if (direction === 'in') annexLinkHealth.accepted(fingerprint, 'control');
  link.helloTimer = setTimeout(() => {
    link.helloTimer = null;
    if (!link.features) {
      annexLinkHealth.record(fingerprint, 'control', direction, 'handshake-timeout');
      refuseLink(link, CONTROL_CLOSE_PROTOCOL, 'no_hello', 'no hello');
    }
  }, HELLO_TIMEOUT_MS);
  link.helloTimer.unref?.();
  link.heartbeat = socketLiveness({
    intervalMs: HEARTBEAT_MS,
    pongTimeoutMs: HEARTBEAT_MS,
    ping: () => { try { ws.ping(); } catch { /* telemetry-exempt: a closing socket */ } },
    onDead: () => { refuseLink(link, 1001, 'heartbeat', 'no heartbeat'); },
  });
  ws.on('pong', () => { link.heartbeat?.markAlive(); });
  link.heartbeat.start();
  ws.on('message', (data: RawData, isBinary: boolean) => onFrame(link, data, isBinary));
  let errorRecorded = false;
  ws.on('close', (code: number) => {
    if (!link.closed && (code === CONTROL_CLOSE_VERSION || !errorRecorded && code !== 1000 && code !== 1001)) {
      annexLinkHealth.record(fingerprint, 'control', direction, 'error', code === CONTROL_CLOSE_VERSION ? 'incompatible' : 'connection closed');
    }
    closeLink(link, 1000, 'closed', code === CONTROL_CLOSE_REVOKED ? 'authorization_revoked' : 'transport_unavailable');
  });
  ws.on('error', (err) => {
    errorRecorded = true;
    annexLinkHealth.record(fingerprint, 'control', direction, 'error', err);
    appLog('core:annex', 'debug', 'Annex control connection error', { meta: { code: classifyConnectionError(err) } });
  });
  return link;
}

function onFrame(link: Link, data: RawData, isBinary: boolean): void {
  if (link.closed) return;
  link.heartbeat?.markAlive();
  if (!inboundStillAllowed(link)) return;
  if (isBinary) {
    if (!link.features?.has('bulk') || rawLength(data) > BULK_CHUNK_BYTES + 40) { refuseLink(link, CONTROL_CLOSE_PROTOCOL, 'protocol', 'binary frame'); return; }
    link.bulk.binary(Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data as Buffer)); return;
  }
  // The socket takes frames up to the event cap, but only a subscription's `event`, to the side that
  // accepted the connection, may be that large. Everything else keeps CONTROL_FRAME_MAX_BYTES.
  const bytes = rawLength(data);
  if (bytes > CONTROL_FRAME_MAX_BYTES && link.direction === 'out') { refuseLink(link, CONTROL_CLOSE_TOO_LARGE, 'too_large', `${bytes} byte frame`); return; }
  const parsed = parseControlMessage(data.toString());
  if (bytes > CONTROL_FRAME_MAX_BYTES && (!('message' in parsed) || parsed.message.type !== 'event')) {
    refuseLink(link, CONTROL_CLOSE_TOO_LARGE, 'too_large', `${bytes} byte frame`);
    return;
  }
  if ('reason' in parsed) {
    if (parsed.reason === 'version') { refuseLink(link, CONTROL_CLOSE_VERSION, 'version', `version ${parsed.detail}`); return; }
    // A request this side would take, but malformed: answered, not fatal.
    if (parsed.id && link.direction === 'out' && link.features?.has('request')) { rawSend(link, { v: 1, type: 'error', id: parsed.id, code: 'invalid_request' }); return; }
    refuseLink(link, CONTROL_CLOSE_PROTOCOL, 'protocol', parsed.detail);
    return;
  }
  const message = parsed.message;
  if (!link.features) { onHello(link, message); return; }
  if (message.type === 'bulk') {
    if (!link.features?.has('bulk')) { refuseLink(link, CONTROL_CLOSE_PROTOCOL, 'protocol', 'bulk without capability'); return; }
    link.bulk.receive(message); return;
  }
  if (link.direction === 'out') {
    if (message.type === 'request') { void onRequest(link, message); return; }
    if (message.type === 'cancel') { link.bulk.cancel(message.id); link.replying.get(message.id)?.abort('cancelled'); return; }
    if (message.type === 'subscribe') { onSubscribe(link, message.id, message.snapshotVersions); return; }
    if (message.type === 'unsubscribe') { if (link.subscription?.id === message.id) stopServing(link); return; }
    if (message.type === 'client') { onClientFrame(link, message); return; }
  } else {
    if (message.type === 'event' || message.type === 'ended' || (message.type === 'error' && link.subscriptions.has(message.id))) {
      onSubscriptionFrame(link, message);
      return;
    }
    if (message.type === 'response' || message.type === 'error') { onAnswer(link, message); return; }
  }
  refuseLink(link, CONTROL_CLOSE_PROTOCOL, 'protocol', `unexpected ${message.type}`);
}

/** Close code for a frame larger than its type may be (the WebSocket "message too big"). */
const CONTROL_CLOSE_TOO_LARGE = 1009;

function rawLength(data: RawData): number {
  if (Array.isArray(data)) return data.reduce((total, chunk) => total + chunk.length, 0);
  return data instanceof ArrayBuffer ? data.byteLength : data.length;
}

/** The opener's hello: what it supports. It speaks first. */
function informationalClient(): AnnexClientInfo | undefined {
  try { return parseAnnexClientInfo(target?.clientInfo?.()) ?? undefined; }
  catch { /* telemetry-exempt: missing display metadata never affects a connection */ return undefined; }
}

function sendOffer(link: Link, features: string[]): void {
  link.offered = new Set(features);
  rawSend(link, { v: CONTROL_PROTOCOL_VERSION, type: 'hello', features, contractRange: link.localContractRange, ...(target?.clientInfo && { client: informationalClient() }) });
}

function onHello(link: Link, message: ControlMessage): void {
  if (message.type !== 'hello') { refuseLink(link, CONTROL_CLOSE_PROTOCOL, 'protocol', `${message.type} before hello`); return; }
  link.remoteContractRange = message.contractRange;
  link.negotiatedContractVersion = negotiateAnnexContractVersion(link.localContractRange, message.contractRange);
  if (message.contractRange && link.negotiatedContractVersion === null) {
    refuseLink(link, CONTROL_CLOSE_VERSION, 'version', 'incompatible contract range'); return;
  }
  const known = new Set<string>(CONTROL_FEATURES);
  if (link.direction === 'in') {
    // The opener's offer. Answer with what both support; nothing else is ever sent on this connection.
    const agreed = new Set(message.features.filter((f): f is ControlFeature => known.has(f) && (!acceptedFeaturesForTests || acceptedFeaturesForTests.includes(f))));
    link.features = agreed;
    rawSend(link, { v: 1, type: 'hello', features: [...agreed], contractRange: link.localContractRange, ...(target?.clientInfo && { client: informationalClient() }) });
  } else {
    // The answer may only narrow the offer.
    if (!link.offered || !message.features.every((f) => link.offered!.has(f) && known.has(f))) { refuseLink(link, CONTROL_CLOSE_PROTOCOL, 'protocol', 'hello beyond offer'); return; }
    link.features = new Set(message.features as ControlFeature[]);
  }
  // Invalid/missing metadata never refuses the link; only authenticated peers can record it.
  if (message.client !== undefined && (link.direction === 'in'
    ? inboundAuthority?.stillAllowed(link.fingerprint, link.pin)
    : target?.authorize({ fingerprint: link.fingerprint, pin: link.pin, via: 'reverse' }).ok)) {
    try { target?.observeClientInfo?.(link.fingerprint, link.pin, message.client); }
    catch { appLog('core:annex', 'warn', 'Could not retain Annex client metadata', { meta: { code: 'client_info_store_failed' } }); }
  }
  if (link.helloTimer) clearTimeout(link.helloTimer);
  link.helloTimer = null;
  appLog('core:annex', 'info', 'Annex control connection ready', {
    meta: { featureCount: link.features.size },
  });
  annexStatusChanged();
  link.onReady?.();
  if (requestReady(link) && !link.announcedReady) {
    link.announcedReady = true;
    devicesChanged();
  }
}

const guardedReplies = new WeakSet<AbortController>();
const recoveryOrGroupWriteReplies = new WeakMap<AbortController, 'recovery' | 'group-write'>();
async function onRequest(link: Link, message: Extract<ControlMessage, { type: 'request' }>, fromBulk = false): Promise<void> {
  const { id } = message;
  if (!fromBulk && link.features?.has('bulk') && binaryPath(message.path) && message.body !== undefined) { refuseLink(link, CONTROL_CLOSE_PROTOCOL, 'protocol', 'binary body outside bulk'); return; }
  if (!link.features?.has('request')) { sendError(link, id, 'not_supported'); return; }
  const pendingReply = link.replying.get(id);
  if (pendingReply) {
    const original = recoveryOrGroupWriteReplies.get(pendingReply);
    if (original === 'recovery' && target?.isGuardedGroupWriteRequest?.(message) === true
      || original === 'group-write' && target?.isPairingRecoveryRequest?.(message) === true) {
      sendError(link, id, 'duplicate_id'); return;
    }
    const groupWrite = target?.isGuardedGroupWriteRequest?.(message) === true || target?.isGuardedGroupCallRequest?.(message) === true;
    if (groupWrite && guardedReplies.has(pendingReply)
      && seen.peek(SeenCache.key({ fingerprint: link.fingerprint, pin: link.pin }, id), requestDigest(message)).kind === 'conflict') {
      rawSend(link, { v: 1, type: 'response', id, ...toWire(jsonResponse(409, { error: 'request_conflict', message: 'That request id was already used for a different request.' })) }); return;
    }
    sendError(link, id, guardedReplies.has(pendingReply) && (groupWrite || target?.isPairingRecoveryRequest?.(message) || target?.isGuardedPrivateReadRequest?.(message)) ? 'replay_unavailable' : 'duplicate_id'); return;
  }
  if (link.replying.size >= MAX_IN_FLIGHT) { sendError(link, id, 'busy'); return; }
  const server = target;
  if (!server) { sendError(link, id, 'unavailable'); return; }

  // As if it had connected directly: the identity and certificate this connection verified, via reverse.
  const auth = server.authorize({ fingerprint: link.fingerprint, pin: link.pin, via: 'reverse' });
  if (isRefusal(auth)) {
    appLog('core:annex', 'warn', 'Refused a reverse request', { meta: { fingerprint: link.fingerprint, error: auth.error, status: auth.status } });
    rawSend(link, { v: 1, type: 'response', id, ...toWire(jsonResponse(auth.status, { error: auth.error, message: auth.message })) });
    return;
  }
  const principal = auth.principal;
  const request: ControlHttpRequest = {
    method: message.method, path: message.path,
    ...(message.headers && { headers: message.headers }), ...(message.body !== undefined && { body: message.body }), ...(message.encoding && { encoding: message.encoding }),
  };
  const reply = new AbortController();
  const recovery = server.isPairingRecoveryRequest?.(request) === true;
  const guarded = recovery || server.isGuardedGroupWriteRequest?.(request) === true || server.isGuardedPrivateReadRequest?.(request) === true || server.isGuardedGroupCallRequest?.(request) === true;
  if (guarded) guardedReplies.add(reply);
  if (recovery) recoveryOrGroupWriteReplies.set(reply, 'recovery');
  else if (server.isGuardedGroupWriteRequest?.(request) === true) recoveryOrGroupWriteReplies.set(reply, 'group-write');
  link.replying.set(id, reply);
  // The slot is held until the answer has been written out, not just queued.
  const release = () => { if (link.replying.get(id) === reply) link.replying.delete(id); };
  const outcome = (isReadOnlyMethod(request.method) || server.isWatchDisposal?.(request) === true)
    ? await runRead(server, principal, request, link, reply.signal)
    : await runOnce(server, principal, request, id, link, reply.signal, guarded);
  // Cancelled, or the connection went: nothing is sent.
  if (link.closed || reply.signal.aborted || outcome === 'cancelled') { release(); return; }
  // Nothing goes to a requester that lost its access while this ran.
  if (!server.stillAuthorized(principal)) {
    release();
    sendError(link, id, 'authorization_revoked');
    refuseLink(link, CONTROL_CLOSE_REVOKED, 'authorization_revoked', 'revoked while a request ran');
    return;
  }
  // Only the two mobile content surfaces opt into fenced bulk. Other private reads retain inline delivery.
  const privateRead = server.isGuardedPrivateReadRequest?.(request) === true
    && /^\/api\/v1\/mobile\/(?:agents|artifacts)\/[^/?#]+\/content(?:\?|$)/.test(request.path);
  if ((!guarded || privateRead) && outcome.kind === 'response' && link.features?.has('bulk') && (binaryPath(request.path) || outcome.response.body.length > BULK_CHUNK_BYTES)) {
    const { status, headers, body } = outcome.response;
    let retired = false;
    const current = privateRead ? () => {
      if (retired) return false;
      try { if (!outcome.assertRecoveryCurrent) throw new Error('private_authority_unavailable'); outcome.assertRecoveryCurrent(); return true; }
      catch { // telemetry-exempt: private source and native errors never enter diagnostics.
        retired = true; sendError(link, id, 'authorization_revoked'); release(); return false;
      }
    } : undefined;
    if (current && !current()) return;
    if (link.bulk.send('response', id, { status, headers }, body, release, current)) return;
    if (retired) return;
    sendError(link, id, 'busy'); release(); return;
  }
  let frame: ControlMessage = outcome.kind === 'response' ? { v: 1, type: 'response', id, ...toWire(outcome.response) }
    : { v: 1, type: 'error', id, code: outcome.kind === 'error' ? outcome.code : 'replay_unavailable' };
  if (frameFits(frame) === null) frame = { v: 1, type: 'error', id, code: 'response_too_large' };
  rawSend(link, frame, release, guarded && outcome.kind === 'response' && outcome.assertRecoveryCurrent ? () => {
    try { if (!outcome.assertRecoveryCurrent) throw new Error('recovery_authority_unavailable'); outcome.assertRecoveryCurrent(); return true; }
    catch { // telemetry-exempt: retired recovery scope; never log secret-bearing answers or errors.
      sendError(link, id, 'authorization_revoked'); return false;
    }
  } : undefined);
}

/** How one run of a handler ended. Only `complete` carries an answer. */
type RunOutcome = { kind: 'complete'; response: ControlResult; assertRecoveryCurrent?: () => void } | { kind: 'incomplete'; timedOut: boolean } | { kind: 'failed' };

interface Run {
  /** Settles with the handler's response. Its slot frees later, once the route's own work has settled too. */
  done: Promise<RunOutcome>;
  deadline: AbortSignal;
  /** The requester stopped waiting: the handler sees its request close. */
  cancel(): void;
  /** Ends it now: cancelled, and the response cut off. */
  stop(): void;
}

function canStart(principal: AnnexPrincipal): boolean {
  return (activeRuns.get(runKey(principal)) ?? 0) < MAX_IN_FLIGHT;
}

/** Starts the handler for an authorized request, holding one of the requester's slots until it settles. Null when they're all taken. */
function startRun(server: ControlTarget, principal: AnnexPrincipal, request: ControlHttpRequest, link: Link): Run | null {
  const peer = principal.fingerprint;
  const budget = runKey(principal);
  if (!canStart(principal)) return null;
  activeRuns.set(budget, (activeRuns.get(budget) ?? 0) + 1);
  const cancel = new AbortController();
  const deadline = new AbortController();
  const timer = setTimeout(() => deadline.abort('timeout'), targetTimeoutMs);
  timer.unref?.();
  const ctx: DispatchContext = { remoteAddress: link.remoteAddress, signal: cancel.signal, deadline: deadline.signal, linkOpen: () => !link.closed && link.ws.readyState === WebSocket.OPEN, responseLimit: link.features?.has('bulk') ? responseBodyLimit(request.path, request.method) : CONTROL_FRAME_MAX_BYTES };
  let dispatched: Promise<DispatchResult>;
  try { dispatched = server.dispatch(principal, request, ctx); } catch (err) { // telemetry-exempt: passed on as a rejection, logged below
    dispatched = Promise.reject(err);
  }
  const done = dispatched
    .then((result): RunOutcome => {
      const { status, headers, body } = result;
      return result.complete ? { kind: 'complete', response: { status, headers, body }, ...(result.assertRecoveryCurrent && { assertRecoveryCurrent: result.assertRecoveryCurrent }) } : { kind: 'incomplete', timedOut: deadline.signal.reason === 'timeout' };
    })
    .catch((err): RunOutcome => {
      // telemetry-exempt: guarded group write errors can carry private native content; return only the disposition.
      if (server.isGuardedPrivateReadRequest?.(request)) appLog('core:annex', 'error', 'A reverse private read failed', { meta: { fingerprint: peer, method: request.method, code: 'private_read_failed' } });
      else if (server.isGuardedGroupCallRequest?.(request)) appLog('core:annex', 'error', 'A reverse group call failed', { meta: { fingerprint: peer, method: request.method, code: 'group_call_failed' } });
      else if (!server.isGuardedGroupWriteRequest?.(request)) appLog('core:annex', 'error', 'A reverse request failed', { meta: { fingerprint: peer, method: request.method, error: err instanceof Error ? err.message : String(err) } });
      return { kind: 'failed' };
    })
    .finally(() => clearTimeout(timer));
  // The slot frees only when both the response and the route's own work have settled.
  const settled = dispatched.then((result): Promise<void> | undefined => result.operations, (): undefined => undefined).then((): void => undefined, (): void => undefined);
  void settled.finally(() => {
    const left = (activeRuns.get(budget) ?? 1) - 1;
    if (left > 0) activeRuns.set(budget, left);
    else activeRuns.delete(budget);
  });
  return {
    done, deadline: deadline.signal,
    cancel: () => cancel.abort('cancelled'),
    stop: () => { cancel.abort('cancelled'); deadline.abort('cancelled'); },
  };
}

/** What the requester that ran it gets. A handler that threw answers 500, as an uncaught failure would; one cut off answers `timeout`. */
function answerForRun(outcome: RunOutcome, requireAssertion: boolean): Stored {
  if (outcome.kind === 'complete') return requireAssertion && !outcome.assertRecoveryCurrent ? { kind: 'error', code: 'authorization_revoked' }
    : { kind: 'response', response: outcome.response, ...(outcome.assertRecoveryCurrent && { assertRecoveryCurrent: outcome.assertRecoveryCurrent }) };
  if (outcome.kind === 'failed') return { kind: 'response', response: jsonResponse(500, { error: 'internal_error' }) };
  return { kind: 'error', code: outcome.timedOut ? 'timeout' : 'cancelled' };
}

/** What a retry gets: a completed answer within the retention cap, otherwise no replay. */
function retainedForRun(outcome: RunOutcome): Stored {
  return outcome.kind === 'complete' && !outcome.assertRecoveryCurrent && outcome.response.body.length <= SEEN_RETAIN_MAX_BYTES
    ? { kind: 'response', response: outcome.response } : { kind: 'not_retained' };
}

function onAbort(signal: AbortSignal, fn: () => void): void {
  if (signal.aborted) fn();
  else signal.addEventListener('abort', fn, { once: true });
}

/** Waits for `work`, until the requester stops waiting (`cancelled`), or until the run's time is up (`timeout`). */
function untilDone(work: Promise<Stored>, reply: AbortSignal, deadline: AbortSignal | null): Promise<Stored | 'cancelled'> {
  return new Promise((resolve) => {
    void work.then(resolve);
    onAbort(reply, () => resolve('cancelled'));
    if (deadline) onAbort(deadline, () => resolve({ kind: 'error', code: 'timeout' }));
  });
}

/** A read has nothing to finish for anyone else: cancelling it ends it. */
function runRead(server: ControlTarget, principal: AnnexPrincipal, request: ControlHttpRequest, link: Link, reply: AbortSignal): Promise<Stored | 'cancelled'> {
  const requireAssertion = server.isGuardedPrivateReadRequest?.(request) === true;
  const run = startRun(server, principal, request, link);
  if (!run) return Promise.resolve({ kind: 'error', code: 'busy' });
  onAbort(reply, () => run.stop());
  return untilDone(run.done.then(outcome => answerForRun(outcome, requireAssertion)), reply, run.deadline);
}

/**
 * A non-read request runs at most once per id: a retry (on this connection
 * after a lost answer, or on a new one) gets the original outcome, waiting for
 * it if it's still running. If the requester stops waiting the handler still
 * runs to its end (or its deadline), so a retry learns what happened; only a
 * response the handler completed is ever replayed.
 */
function runOnce(server: ControlTarget, principal: AnnexPrincipal, request: ControlHttpRequest, id: string, link: Link, reply: AbortSignal, guarded = false): Promise<Stored | 'cancelled'> {
  const key = SeenCache.key(principal, id);
  const digest = requestDigest(request);
  const known = seen.peek(key, digest);
  if (known.kind === 'conflict') {
    return Promise.resolve({ kind: 'response', response: jsonResponse(409, { error: 'request_conflict', message: 'That request id was already used for a different request.' }) });
  }
  if (known.kind === 'same') return untilDone(known.settled, reply, null);
  // A new one needs a free slot and room to be remembered; running entries are never dropped.
  // Checked and taken in one synchronous step, so two requests can't both take the last slot.
  if (!canStart(principal)) return Promise.resolve({ kind: 'error', code: 'busy' });
  const slot = seen.begin(key, principal.fingerprint, digest);
  if (slot.kind !== 'new') return Promise.resolve({ kind: 'error', code: 'busy' });
  const run = startRun(server, principal, request, link)!;
  onAbort(reply, () => run.cancel());
  // Guarded writes answer their original requester once, but neither the body nor its
  // publication witness may enter a completed slot. Its spent id/digest keep the usual TTL.
  void run.done.then((outcome) => slot.finish(guarded ? { kind: 'not_retained' } : retainedForRun(outcome)));
  return untilDone(run.done.then(outcome => answerForRun(outcome, guarded)), reply, run.deadline);
}

// ---------------------------------------------------------------------------
// Target: serving a subscription (P4)
// ---------------------------------------------------------------------------

/**
 * Serves the requester this machine's /ws stream: the server registers a
 * virtual /ws client for it, authorized as it would be had it connected
 * directly, and every frame is checked again as it goes.
 */
function onSubscribe(link: Link, id: string, snapshotVersions?: SnapshotVersions): void {
  if (snapshotVersions && !link.features?.has('snapshot-versions')) { sendError(link, id, 'not_supported'); return; }
  if (!link.features?.has('subscribe')) { sendError(link, id, 'not_supported'); return; }
  if (link.subscription) { sendError(link, id, 'busy'); return; }
  const server = target;
  if (!server?.subscribe) { sendError(link, id, 'unavailable'); return; }
  // As if it had connected directly: the identity and certificate this connection verified, via reverse.
  const auth = server.authorize({ fingerprint: link.fingerprint, pin: link.pin, via: 'reverse' });
  if (isRefusal(auth)) {
    appLog('core:annex', 'warn', 'Refused a reverse subscription', { meta: { fingerprint: link.fingerprint, error: auth.error, status: auth.status } });
    sendError(link, id, 'authorization_revoked');
    return;
  }
  const principal = auth.principal;
  const served = { id, handle: null, ended: false, principal } as ServedSubscription;
  link.subscription = served;
  const end = (code: ControlEndCode) => {
    if (served.ended) return;
    served.ended = true;
    resumeServedReading(link, served);
    if (link.subscription === served) link.subscription = null;
    annexStatusChanged();
    rawSend(link, { v: 1, type: 'ended', id, code });
  };
  const sink: SubscriptionSink = {
    send: (frame) => {
      if (served.ended || link.closed) return false;
      // Every frame is authorized as it goes: nothing reaches a subscriber that has lost its access.
      if (!server.stillAuthorized(principal)) {
        end('authorization_revoked');
        refuseLink(link, CONTROL_CLOSE_REVOKED, 'authorization_revoked', 'revoked during a subscription');
        return false;
      }
      // The /ws frame goes in as it was serialized: no parse, no second encoding.
      const text = `{"v":1,"type":"event","id":${JSON.stringify(id)},"frame":${frame}}`;
      if (text.length * 3 > CONTROL_EVENT_FRAME_MAX_BYTES && Buffer.byteLength(text) > CONTROL_EVENT_FRAME_MAX_BYTES) {
        end('frame_too_large');
        return false;
      }
      return rawSendText(link, text);
    },
    end,
    pauseReading: () => {
      if (served.ended || link.closed || served.readingPaused) return;
      served.readingPaused = true;
      link.ws.pause();
    },
    resumeReading: () => resumeServedReading(link, served),
  };
  served.sink = sink;
  const subscriptionFeatures = ([DELETE_REVIEW_MODE, ANNEX_STREAM_SCOPE_FEATURE] as const).filter(feature => link.features.has(feature));
  const handle = subscriptionFeatures.length
    ? server.subscribe(principal, sink, snapshotVersions, subscriptionFeatures)
    : server.subscribe(principal, sink, snapshotVersions);
  if (!handle) {
    served.ended = true;
    link.subscription = null;
    sendError(link, id, 'unavailable');
    return;
  }
  served.handle = handle;
  annexStatusChanged();
  // Over before it was handed back (its first frame was refused): close the server's side now.
  if (served.ended) handle.close();
}

/**
 * A /ws control frame from the subscriber (P5). Only with `ws-control` agreed,
 * only for the connection's live subscription, only the /ws control set, and
 * only while the subscriber is still authorized; then the server's /ws handler
 * runs it for the subscription's virtual client and checks it again.
 */
function onClientFrame(link: Link, message: Extract<ControlMessage, { type: 'client' }>, fromBulk = false): void {
  if (!fromBulk && link.features?.has('bulk') && message.frame.type === 'clipboard:image') { refuseLink(link, CONTROL_CLOSE_PROTOCOL, 'protocol', 'clipboard outside bulk'); return; }
  if (!link.features?.has('ws-control')) { refuseLink(link, CONTROL_CLOSE_PROTOCOL, 'protocol', 'client frame without ws-control'); return; }
  const served = link.subscription;
  // For a subscription that has already ended here: it raced the end, and is dropped.
  if (!served || served.ended || served.id !== message.id || !served.handle) return;
  const server = target;
  if (!server || !server.stillAuthorized(served.principal)) {
    // Tell the subscriber, then end the server's side (its virtual client and every shell it owns):
    // end() lets go of the subscription, so its handle is taken first.
    const handle = served.handle;
    served.sink.end('authorization_revoked');
    handle.close();
    refuseLink(link, CONTROL_CLOSE_REVOKED, 'authorization_revoked', 'revoked before a client frame');
    return;
  }
  const type = message.frame.type as string;
  if (!(CONTROL_WS_CLIENT_TYPES as readonly string[]).includes(type)) {
    // Answered as /ws answers a refusal, on the subscription: it stays open.
    served.sink.send(JSON.stringify({ type: 'error', payload: { message: 'not_allowed_over_reverse', frameType: type.slice(0, 64) } }));
    return;
  }
  served.handle.receive?.(JSON.stringify(message.frame));
}

/** Requester: a frame for a subscription this machine holds. */
function onSubscriptionFrame(link: Link, message: Extract<ControlMessage, { type: 'event' | 'ended' | 'error' }>): void {
  const handlers = link.subscriptions.get(message.id);
  // For a subscription already closed here: dropped.
  if (!handlers) return;
  if (message.type === 'event') { notify(() => handlers.onFrame(message.frame)); return; }
  link.subscriptions.delete(message.id);
  annexStatusChanged();
  link.bulk.cancel(message.id);
  notify(() => handlers.onEnd(message.code));
}

/**
 * Subscribes to the /ws stream of the computer `fingerprint`, over the control
 * connection it opened to this machine: a fresh snapshot, then live events, as
 * a /ws socket to it would get them. It authorizes the subscription, and every
 * frame, as if this machine had connected directly. One per connection; after
 * it ends (or the connection goes), subscribe again for a fresh snapshot.
 *
 * Throws a `ControlRequestError` if it can't be sent.
 */
export function subscribe(fingerprint: string, handlers: SubscriptionHandlers, snapshotVersions?: SnapshotVersions): ControlSubscription {
  const id = randomUUID();
  const refuse = (code: ControlErrorCode) => new ControlRequestError(code, false, id);
  const link = linkFor(fingerprint, 'in');
  if (!link || link.ws.readyState !== WebSocket.OPEN || !link.features) throw refuse('transport_unavailable');
  if (!link.features.has('subscribe')) throw refuse('not_supported');
  if (!inboundStillAllowed(link)) throw refuse('authorization_revoked');
  if (link.subscriptions.size > 0) throw refuse('busy');
  link.subscriptions.set(id, handlers);
  const offer = link.features.has('snapshot-versions') && snapshotVersions ? { snapshotVersions } : {};
  if (!rawSend(link, { v: 1, type: 'subscribe', id, ...offer })) {
    link.subscriptions.delete(id);
    throw refuse('transport_unavailable');
  }
  annexStatusChanged();
  return {
    id,
    close: () => {
      if (!link.subscriptions.delete(id)) return;
      annexStatusChanged();
      link.bulk.cancel(id);
      rawSend(link, { v: 1, type: 'unsubscribe', id });
    },
    send: (frame) => {
      if (!link.subscriptions.has(id) || !link.features?.has('ws-control')) return false;
      if (!(CONTROL_WS_CLIENT_TYPES as readonly string[]).includes(frame.type)) return false;
      if (!inboundStillAllowed(link)) return false;
      if (frame.type === 'clipboard:image' && link.features?.has('bulk')) {
        const { base64, ...payload } = frame.payload ?? {};
        if (typeof base64 !== 'string') return false;
        if (base64.length > CLIPBOARD_IMAGE_MAX_BASE64) {
          notify(() => handlers.onFrame({ type: 'error', payload: { message: 'clipboard:image data exceeds 10MB limit' } }));
          return true;
        }
        return link.bulk.send('client', id, { frame: { ...frame, payload } }, Buffer.from(base64));
      }
      return rawSend(link, { v: 1, type: 'client', id, frame: { ...frame } });
    },
  };
}

// ---------------------------------------------------------------------------
// Requester
// ---------------------------------------------------------------------------

function onAnswer(link: Link, message: Extract<ControlMessage, { type: 'response' | 'error' }>): void {
  const pending = link.pending.get(message.id);
  // An answer to a request no longer waited for (cancelled, timed out): dropped.
  if (!pending) return;
  if (message.type === 'response' && message.status >= 200 && message.status < 300 && link.features?.has('bulk') && binaryPath(pending.path)) { refuseLink(link, CONTROL_CLOSE_PROTOCOL, 'protocol', 'binary answer outside bulk'); return; }
  link.pending.delete(message.id);
  link.bulk.cancel(message.id);
  pending.cleanup();
  if (message.type === 'error') {
    // Only an answer that says it never ran is determinate.
    const neverRan = message.code === 'busy' || message.code === 'duplicate_id' || message.code === 'invalid_request'
      || message.code === 'not_supported' || message.code === 'unavailable' || message.code === 'request_too_large';
    pending.reject(new ControlRequestError(message.code, !neverRan && !isReadOnlyMethod(pending.method), pending.id));
    return;
  }
  if (pending.maxResponseBytes !== undefined && Buffer.byteLength(message.body ?? '', message.encoding ?? 'utf8') > pending.maxResponseBytes) {
    pending.reject(new ControlRequestError('response_too_large', !isReadOnlyMethod(pending.method), pending.id));
    return;
  }
  pending.resolve({ status: message.status, headers: message.headers, body: decodeControlBody(message.body, message.encoding) });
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

/**
 * Sends a request to the computer `fingerprint` over the control connection it
 * opened to this machine. It authorizes and runs the request as if this machine
 * had connected to it directly.
 *
 * Rejects with a `ControlRequestError`. A non-read request whose answer is lost
 * (connection closed, timeout, cancelled) is `indeterminate`: it may have run.
 * Nothing is retried automatically; retry with the same `requestId` to get the
 * original outcome.
 */
export function request(fingerprint: string, input: ControlRequestInput, options: ControlRequestOptions = {}): Promise<ControlResult> {
  const id = options.requestId ?? randomUUID();
  const fail = (code: ControlErrorCode, indeterminate = false) => Promise.reject(new ControlRequestError(code, indeterminate, id));
  if (options.maxResponseBytes !== undefined && (!Number.isSafeInteger(options.maxResponseBytes) || options.maxResponseBytes < 0)) return fail('invalid_request');
  const link = linkFor(fingerprint, 'in');
  if (!link || link.ws.readyState !== WebSocket.OPEN || !link.features) return fail('transport_unavailable');
  if (!link.features.has('request')) return fail('not_supported');
  if (!inboundStillAllowed(link)) return fail('authorization_revoked');
  if (link.pending.has(id)) return fail('duplicate_id');
  if (link.pending.size >= MAX_PENDING) return fail('busy');
  if (options.signal?.aborted) return fail('cancelled');
  // Older control parsers reject unknown headers. Negotiate the viewer offer first.
  if (input.headers?.[APPROVAL_FEATURES_HEADER] && !link.features.has(DELETE_REVIEW_MODE)) {
    const { [APPROVAL_FEATURES_HEADER]: _viewerOffer, ...headers } = input.headers;
    input = { ...input, headers };
  }
  const bytes = input.body === undefined ? undefined : typeof input.body === 'string' ? Buffer.from(input.body, 'utf8') : input.body;
  const frame: ControlMessage = {
    v: 1, type: 'request', id, method: input.method, path: input.path,
    ...(input.headers && { headers: input.headers }), ...(bytes && !(link.features?.has('bulk') && (binaryPath(input.path) || bytes.length > BULK_CHUNK_BYTES)) && encodeControlBody(bytes)),
  };
  const readOnly = isReadOnlyMethod(input.method);
  return new Promise<ControlResult>((resolve, reject) => {
    const timer = setTimeout(() => giveUp('timeout'), options.timeoutMs ?? REQUEST_TIMEOUT_MS);
    timer.unref?.();
    const onAbort = () => giveUp('cancelled');
    const cleanup = () => {
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', onAbort);
    };
    function giveUp(code: ControlErrorCode): void {
      const pending = link!.pending.get(id);
      if (!pending) return;
      link!.pending.delete(id);
      if (code === 'cancelled' || code === 'timeout') rememberCancelledRequest(link!, pending);
      cleanup();
      link!.bulk.cancel(id);
      rawSend(link!, { v: 1, type: 'cancel', id });
      reject(new ControlRequestError(code, !readOnly, id));
    }
    const unsent = (code: ControlErrorCode) => {
      link.pending.delete(id);
      cleanup();
      reject(new ControlRequestError(code, false, id));
    };
    options.signal?.addEventListener('abort', onAbort, { once: true });
    link.cancelled.delete(id);
    link.pending.set(id, { id, method: input.method, path: input.path, maxResponseBytes: options.maxResponseBytes, resolve, reject, cleanup, progress: () => timer.refresh?.() });
    if (link.features?.has('bulk') && bytes && (binaryPath(input.path) || bytes.length > BULK_CHUNK_BYTES)) {
      if (bytes.length > CONTROL_FRAME_MAX_BYTES && !isAttachmentUploadPath(input.path)) { unsent('request_too_large'); return; }
      const meta = { method: input.method, path: input.path, ...(input.headers && { headers: input.headers }) };
      if (!link.bulk.send('request', id, meta, bytes)) unsent('busy');
      return;
    }
    if (frameFits(frame) === null) {
      unsent('request_too_large');
      return;
    }
    if (!rawSend(link, frame)) unsent('transport_unavailable');
  });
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

interface OutgoingHooks {
  current(): boolean;
  ready(): void;
  block(reason: 'revoked' | 'pin' | 'unsupported'): void;
  /** The other computer said no to the upgrade. With `pairingGone`, only pairing again changes that. */
  refused(pairingGone: boolean): void;
  resetBeforeUpgrade(): void;
  /** `byUs`: this machine closed the link, so `code` is its own. */
  closed(code: number, byUs: boolean): void;
}

function terminalTlsError(err: unknown): boolean {
  return ['cert-mismatch', 'cert-expired', 'cert-not-yet-valid'].includes(classifyConnectionError(err))
    || typeof err === 'object' && err !== null && 'code' in err && err.code === 'ERR_ANNEX_NEEDS_PAIRING';
}

function openOutgoing(fingerprint: string, host: string, port: number, tlsOptions: tls.ConnectionOptions, pinned: string | undefined, hooks?: OutgoingHooks): WebSocket | null {
  // Only to a computer this machine would take reverse requests from, and only while it serves.
  const eligible = (pin: string | undefined) => !!target && !!pin && target.authorize({ fingerprint, pin, via: 'reverse' }).ok;
  if (!host || !port || !eligible(pinned)) return null;
  const authority = net.isIPv6(host) ? `[${host}]` : host;
  const ws = new WebSocket(`wss://${authority}:${port}${CONTROL_CHANNEL_PATH}`, { ...tlsOptions, handshakeTimeout: 10_000, maxPayload: CONTROL_EVENT_FRAME_MAX_BYTES });
  outgoingSockets.set(fingerprint, ws);
  let link: Link | null = null;
  ws.on('upgrade', (res) => {
    const socket = res.socket;
    // The identity and certificate this handshake verified (against the pin) are who later requests come from.
    const shown = socket instanceof tls.TLSSocket ? annexTls.extractPeerFingerprint(socket) : null;
    const pin = socket instanceof tls.TLSSocket ? annexTls.extractPeerCertificateFingerprint(socket) : undefined;
    if (outgoingSockets.get(fingerprint) !== ws || hooks && !hooks.current()) {
      try { ws.terminate(); } catch { /* telemetry-exempt: superseded handshake */ }
      return;
    }
    if (shown !== fingerprint || pin !== pinned || !eligible(pin)) {
      appLog('core:annex', 'warn', 'Closed an Annex control connection to a computer that is not an eligible member', { meta: { fingerprint } });
      hooks?.block(shown !== fingerprint || pin !== pinned ? 'pin' : 'revoked');
      try { ws.terminate(); } catch { /* telemetry-exempt: refused */ }
      return;
    }
    link = attach(ws, fingerprint, pin!, 'out', host, port);
    link.onReady = () => {
      if (!hooks) return;
      if (!hooks.current()) { closeLink(link!, 1000, 'route_changed'); return; }
      if (!link!.features?.has('request')) { hooks.block('unsupported'); closeLink(link!, 1000, 'not_supported'); return; }
      hooks.ready();
    };
  });
  ws.on('open', () => {
    if (link && !link.closed) sendOffer(link, [...CONTROL_FEATURES]);
  });
  ws.on('unexpected-response', (_req, res) => {
    appLog('core:annex', 'info', 'A paired computer did not open the Annex control connection', { meta: { fingerprint, status: res.statusCode } });
    const finish = () => {
      res.resume();
      try { ws.terminate(); } catch { /* telemetry-exempt: refused upgrade */ }
    };
    if (res.statusCode === 401) {
      void refusedUpgradeCode(res).then((code) => { hooks?.refused(code === 'peer_not_paired' || code === 'needs_pairing'); finish(); });
      return;
    }
    if (res.statusCode === 403) hooks?.refused(false);
    else if (res.statusCode === 404 || res.statusCode === 405 || res.statusCode === 426) hooks?.block('unsupported');
    finish();
  });
  ws.on('error', (err) => {
    const code = (err as NodeJS.ErrnoException).code;
    if (terminalTlsError(err)) hooks?.block('pin');
    if (!link && code === 'ECONNRESET') hooks?.resetBeforeUpgrade();
    if (link) return;
    annexLinkHealth.record(fingerprint, 'control', 'out', classifyConnectionError(err) === 'timeout' ? 'handshake-timeout' : 'error', err);
    appLog('core:annex', 'info', 'Annex control connection not opened', { meta: { code: classifyConnectionError(err) } });
  });
  ws.on('close', (code) => {
    if (outgoingSockets.get(fingerprint) === ws) outgoingSockets.delete(fingerprint);
    hooks?.closed(code, !!link?.closed);
  });
  return ws;
}

/** The client supplies only locally known routes; the server's authorizer remains authoritative. */
export function setConnectionSource(source: ControlConnectionSource | null): void {
  closeAll('out');
  connectionSource = source;
  refreshConnections();
}

function allowedRoutes(plan: ControlConnectionPlan): AnnexRoute[] {
  return plan.routes.filter((route) => routeAllowed(route, plan.fingerprint, plan.localFingerprint));
}

function routesKey(plan: ControlConnectionPlan): string {
  return JSON.stringify(allowedRoutes(plan).map(({ host, port, privateTo }) => [host, port, privateTo]));
}

function cancelKept(connection: KeptConnection, revoked = false): void {
  if (connection.timer) clearTimeout(connection.timer);
  connection.timer = null;
  const ws = connection.socket;
  connection.socket = null;
  connection.route = null;
  connection.readyAt = null;
  let attached = false;
  for (const link of [...links]) {
    if (link.direction === 'out' && link.fingerprint === connection.plan.fingerprint) {
      attached = true;
      closeLink(link, revoked ? CONTROL_CLOSE_REVOKED : 1000, revoked ? 'authorization_revoked' : 'closed',
        revoked ? 'authorization_revoked' : 'transport_unavailable');
    }
  }
  if (ws) {
    if (outgoingSockets.get(connection.plan.fingerprint) === ws) outgoingSockets.delete(connection.plan.fingerprint);
    if (!attached) { try { ws.terminate(); } catch { /* telemetry-exempt: already closed */ } }
  }
}

/** Reconcile membership/routes, preserving a live socket only while its endpoint remains allowed. */
export function refreshConnections(): void {
  const plans = target && connectionSource ? connectionSource.plans() : [];
  const wanted = new Map(plans.filter((plan) => target?.authorize({ fingerprint: plan.fingerprint, pin: plan.pin, via: 'reverse' }).ok)
    .map((plan) => [plan.fingerprint, plan]));
  for (const [fingerprint, connection] of keptConnections) {
    const plan = wanted.get(fingerprint);
    if (!plan || plan.trust !== connection.plan.trust || plan.pin !== connection.plan.pin) {
      keptConnections.delete(fingerprint);
      cancelKept(connection, true);
    }
  }
  for (const plan of wanted.values()) {
    let connection = keptConnections.get(plan.fingerprint);
    if (!connection) {
      connection = {
        plan, routeKey: routesKey(plan), attempt: 0, nextRoute: 0, started: false, refused: false,
        timer: null, socket: null, route: null, readyAt: null, resetFailures: 0, everReady: false,
      };
      keptConnections.set(plan.fingerprint, connection);
    } else {
      const key = routesKey(plan);
      if (key !== connection.routeKey) {
        connection.resetFailures = 0;
        connection.everReady = false;
        connection.attempt = 0;
        connection.nextRoute = 0;
        if (connection.timer) { clearTimeout(connection.timer); connection.timer = null; }
        if (connection.blocked === 'unsupported') connection.blocked = undefined;
        if (!connection.socket) connection.started = false;
      }
      connection.routeKey = key;
      connection.plan = plan;
      if (connection.socket && !allowedRoutes(plan).some((route) =>
        route.host === connection.route?.host && route.port === connection.route?.port)) {
        cancelKept(connection);
        connection.started = false;
      }
    }
    if (!connectionSource?.autoReconnect() && connection.timer) {
      clearTimeout(connection.timer);
      connection.timer = null;
    }
    if (!connection.started && !connection.blocked && allowedRoutes(plan).length) dialKept(connection);
    else if (!connection.socket && !connection.timer) scheduleKept(connection);
  }
}

function setRefused(connection: KeptConnection, refused: boolean): void {
  if (connection.refused === refused) return;
  connection.refused = refused;
  devicesChanged();
}

/**
 * Something suggests a computer that refused may accept now: lets the next
 * refresh dial at once instead of waiting for the slow probe. Never lifts a hard stop.
 */
function recheckRefused(fingerprint: string): boolean {
  const connection = keptConnections.get(fingerprint);
  if (!connection?.refused || connection.blocked || connection.socket) return false;
  connection.attempt = 0;
  connection.started = false;
  if (connection.timer) { clearTimeout(connection.timer); connection.timer = null; }
  return true;
}

function currentPlan(connection: KeptConnection): ControlConnectionPlan | undefined {
  if (keptConnections.get(connection.plan.fingerprint) !== connection || connection.blocked || !target) return undefined;
  const plan = connectionSource?.plans().find((candidate) => candidate.fingerprint === connection.plan.fingerprint
    && candidate.trust === connection.plan.trust && candidate.pin === connection.plan.pin);
  return plan && target.authorize({ fingerprint: plan.fingerprint, pin: plan.pin, via: 'reverse' }).ok ? plan : undefined;
}

function dialKept(connection: KeptConnection): void {
  const plan = currentPlan(connection);
  if (!plan || connection.socket || connection.timer) return;
  const routes = allowedRoutes(plan);
  if (!routes.length) return;
  const route = routes[connection.nextRoute % routes.length];
  connection.started = true;
  connection.route = route;
  connection.readyAt = null;
  let resetBeforeUpgrade = false;
  let refusedNow = false;
  const current = () => {
    if (connection.socket !== ws) return false;
    const fresh = currentPlan(connection);
    return !!fresh && allowedRoutes(fresh).some((candidate) => candidate.host === route.host && candidate.port === route.port);
  };
  const closed = (code: number, byUs: boolean) => {
    if (keptConnections.get(plan.fingerprint) !== connection || connection.socket !== ws) return;
    connection.socket = null;
    connection.route = null;
    connection.resetFailures = resetBeforeUpgrade && !connection.everReady
      ? Math.min(connection.resetFailures + 1, UNKNOWN_PEER_RESET_LIMIT) : 0;
    // Our own decision stops here; theirs may be over later, so it's probed.
    if (code === CONTROL_CLOSE_REVOKED && byUs) connection.blocked = 'revoked';
    else if (code === CONTROL_CLOSE_REVOKED) refusedNow = true;
    else if (code === CONTROL_CLOSE_VERSION || code === CONTROL_CLOSE_PROTOCOL) connection.blocked = 'unsupported';
    if (connection.readyAt !== null && Date.now() - connection.readyAt >= HEARTBEAT_MS) {
      connection.attempt = 0;
    } else {
      connection.nextRoute++;
    }
    // Any other outcome, no answer included, goes back to the usual backoff.
    setRefused(connection, refusedNow);
    scheduleKept(connection);
  };
  let ws: WebSocket | null = null;
  try {
    ws = openOutgoing(plan.fingerprint, route.host, route.port, plan.tlsOptions(), plan.pin, {
      current, closed,
      ready: () => {
        if (!current()) return;
        connection.readyAt = Date.now(); connection.everReady = true; connection.resetFailures = 0;
        setRefused(connection, false);
      },
      resetBeforeUpgrade: () => { resetBeforeUpgrade = true; },
      block: (reason) => {
        if (keptConnections.get(plan.fingerprint) === connection && connection.socket === ws) connection.blocked = reason;
      },
      refused: (pairingGone) => {
        if (keptConnections.get(plan.fingerprint) !== connection || connection.socket !== ws) return;
        refusedNow = true;
        if (pairingGone) connection.blocked = 'revoked';
      },
    });
    connection.socket = ws;
    if (!ws) connection.route = null;
  } catch (err) { // telemetry-exempt: setup failure is logged below and enters bounded backoff
    annexLinkHealth.record(plan.fingerprint, 'control', 'out', 'error', err);
    appLog('core:annex', 'warn', 'Could not open an Annex control route', {
      meta: { code: classifyConnectionError(err) },
    });
    if (terminalTlsError(err)) connection.blocked = 'pin';
    connection.route = null;
    scheduleKept(connection);
  }
}

function scheduleKept(connection: KeptConnection): void {
  const plan = currentPlan(connection);
  if (!plan || !allowedRoutes(plan).length || connection.timer || connection.socket || !connectionSource?.autoReconnect()) return;
  const slow = connection.refused || connection.resetFailures >= UNKNOWN_PEER_RESET_LIMIT && !connection.everReady;
  const delay = slow
    ? Math.round(UNKNOWN_PEER_PROBE_MS * (0.5 + Math.random()))
    : Math.round(reconnectBackoff(connection.attempt));
  connection.attempt = Math.min(connection.attempt + 1, 5);
  connection.timer = setTimeout(() => {
    connection.timer = null;
    if (!connectionSource?.autoReconnect()) return;
    annexLinkHealth.record(plan.fingerprint, 'control', 'out', 'reconnect');
    dialKept(connection);
  }, delay);
  connection.timer.unref?.();
}

/** An existing explicit Retry action may re-probe, never a background membership/presence burst. */
export function retryConnection(fingerprint: string): void {
  const connection = keptConnections.get(fingerprint);
  if (connection && !connection.socket) {
    connection.blocked = undefined;
    connection.started = false;
    connection.attempt = 0;
    connection.resetFailures = 0;
    connection.nextRoute = 0;
    setRefused(connection, false);
    if (connection.timer) { clearTimeout(connection.timer); connection.timer = null; }
  }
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
  connectionSource = null;
  closeAll();
  seen.clear();
  activeRuns.clear();
  targetTimeoutMs = TARGET_TIMEOUT_MS;
  bulkTokenLimitForTests = undefined;
  acceptedFeaturesForTests = undefined;
  contractRangeForTests = undefined;
  useInboundAuthority(null);
  useTarget(null);
  nextLinkEpoch = 0;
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

/** Test helper: how long a target lets one request run (null restores the default). */
export function _setTargetTimeoutForTesting(ms: number | null): void {
  targetTimeoutMs = ms ?? TARGET_TIMEOUT_MS;
}

/** Test helper: runs not yet settled for a requester. */
export function _activeRunsForTesting(fingerprint: string, pin: string): number {
  return activeRuns.get(runKey({ fingerprint, pin })) ?? 0;
}

/** Test helper: exercise lifetime exhaustion without allocating the production history budget. */
export function _setBulkTokenLimitForTesting(limit: number): void { bulkTokenLimitForTests = limit; }
/** For testing only: answer future control hellos with at most `features`, as an older desktop would; undefined restores. */
export function _setAcceptedFeaturesForTesting(features?: readonly string[]): void { acceptedFeaturesForTests = features; }

/** For testing only: contract range captured by future links; undefined restores the production range. */
export function _setContractRangeForTesting(range?: AnnexContractRange): void { contractRangeForTests = range; }
