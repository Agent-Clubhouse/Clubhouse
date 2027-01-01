/** Taking a socket as a control connection: the hello, then each frame to the side it is for. */
import { type RawData, WebSocket } from 'ws';
import { CLIPBOARD_IMAGE_MAX_BASE64 } from '../../shared/annex-binary-limits';
import { type AnnexClientInfo, parseAnnexClientInfo } from '../../shared/annex-client-info';
import {
  ANNEX_CONTRACT_RANGE, type AnnexContractRange, CONTROL_CLOSE_PROTOCOL, CONTROL_CLOSE_REVOKED, CONTROL_CLOSE_VERSION, CONTROL_FEATURES,
  CONTROL_FRAME_MAX_BYTES, CONTROL_PROTOCOL_VERSION, type ControlFeature, type ControlMessage, encodeControlBody, isReadOnlyMethod,
  negotiateAnnexContractVersion, parseControlMessage,
} from '../../shared/annex-control-protocol';
import { classifyConnectionError } from '../../shared/annex-problems';
import { BULK_CHUNK_BYTES, type BulkKind, ControlBulkLane } from './annex-control-bulk';
import { HEARTBEAT_MS, HELLO_TIMEOUT_MS, isAttachmentUploadPath, requestBodyLimit, responseBodyLimit } from './annex-control-limits';
import {
  closeLink, inboundAuthority, inboundStillAllowed, jsonResponse, type Link, links, pruneCancelledRequests, rawSend, refuseLink, requestReady,
  stopServing, target, toWire,
} from './annex-control-link';
import { onAnswer, onSubscriptionFrame } from './annex-control-request';
import { onClientFrame, onRequest, onSubscribe } from './annex-control-serve';
import { ControlRequestError } from './annex-control-types';
import { devicesChanged } from './annex-device-signal';
import { annexLinkHealth } from './annex-link-status';
import { annexStatusChanged } from './annex-status-signal';
import { appLog } from './log-service';
import { socketLiveness } from './timing';

let nextLinkEpoch = 0;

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
        try { link.ws.send(bytes, written); } catch { closeLink(link, 1001, 'write_failed'); /* telemetry-exempt: a failed write closes the link with a write_failed code */ }
      };
      send(); return true;
    },
    progress: (id) => link.pending.get(id)?.progress(),
    fail: () => refuseLink(link, CONTROL_CLOSE_PROTOCOL, 'protocol', 'invalid bulk transfer'),
  }, bulkTokenLimitForTests);
}

export function attach(ws: WebSocket, fingerprint: string, pin: string, direction: 'in' | 'out', remoteAddress: string | undefined, remotePort?: number): Link {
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
export function informationalClient(): AnnexClientInfo | undefined {
  try { return parseAnnexClientInfo(target?.clientInfo?.()) ?? undefined; }
  catch { /* telemetry-exempt: missing display metadata never affects a connection */ return undefined; }
}

export function sendOffer(link: Link, features: string[]): void {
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
    catch { /* telemetry-exempt: logged as a warning, and metadata never refuses the link. */ appLog('core:annex', 'warn', 'Could not retain Annex client metadata', { meta: { code: 'client_info_store_failed' } }); }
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

/** Test helper: exercise lifetime exhaustion without allocating the production history budget. */
export function _setBulkTokenLimitForTesting(limit: number): void { bulkTokenLimitForTests = limit; }
/** For testing only: answer future control hellos with at most `features`, as an older desktop would; undefined restores. */
export function _setAcceptedFeaturesForTesting(features?: readonly string[]): void { acceptedFeaturesForTests = features; }

/** For testing only: contract range captured by future links; undefined restores the production range. */
export function _setContractRangeForTesting(range?: AnnexContractRange): void { contractRangeForTests = range; }

/** Test helper: what later connections offer and accept is the shipped set again. */
export function resetFramesForTests(): void {
  bulkTokenLimitForTests = undefined;
  acceptedFeaturesForTests = undefined;
  contractRangeForTests = undefined;
  nextLinkEpoch = 0;
}
