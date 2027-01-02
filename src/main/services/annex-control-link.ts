/** One Annex control connection: its state, sending a frame on it, and closing it. */
import { WebSocket } from 'ws';
import {
  type AnnexContractRange, CONTROL_CLOSE_BACKLOG, CONTROL_CLOSE_REVOKED, CONTROL_FRAME_MAX_BYTES, type ControlErrorCode, type ControlFeature,
  type ControlHttpResponse, type ControlMessage, type ControlMethod, encodeControlBody, isReadOnlyMethod,
} from '../../shared/annex-control-protocol';
import type { AnnexPrincipal } from './annex-authorizer';
import { ControlBulkLane } from './annex-control-bulk';
import { CANCELLED_REQUEST_MAX_PER_LINK, CANCELLED_REQUEST_TTL_MS, CONTROL_SEND_BUFFER_MAX_BYTES } from './annex-control-limits';
import {
  ControlRequestError, type ControlResult, type ControlTarget, type InboundAuthority, type SubscriptionHandle, type SubscriptionHandlers,
  type SubscriptionSink,
} from './annex-control-types';
import { devicesChanged } from './annex-device-signal';
import { annexLinkHealth } from './annex-link-status';
import { annexStatusChanged } from './annex-status-signal';
import { appLog } from './log-service';
import { socketLiveness } from './timing';
import { errorText } from '../../shared/error-text';

/** Target: the subscription a connection is being served. */
export interface ServedSubscription {
  id: string;
  handle: SubscriptionHandle | null;
  ended: boolean;
  principal: AnnexPrincipal;
  sink: SubscriptionSink;
  /** Reading of the connection is stopped for this subscription's paced input. */
  readingPaused?: boolean;
}

interface Pending {
  id: string;
  method: ControlMethod;
  path: string;
  maxResponseBytes?: number;
  resolve: (result: ControlResult) => void;
  reject: (err: ControlRequestError) => void;
  cleanup: () => void;
  progress: () => void;
}

interface CancelledRequest {
  method: ControlMethod;
  path: string;
  at: number;
}

export interface Link {
  connectedAt: string;
  remotePort?: number;
  bulk: ControlBulkLane;
  ws: WebSocket;
  /** The other side's identity. */
  fingerprint: string;
  /** The certificate it presented on this connection. */
  pin: string;
  /** `out`: opened here, this machine is the target. `in`: accepted here, this machine requests. */
  direction: 'in' | 'out';
  remoteAddress: string | undefined;
  /** Agreed features; null until the hellos are exchanged. */
  features: Set<ControlFeature> | null;
  localContractRange: AnnexContractRange;
  remoteContractRange?: AnnexContractRange;
  negotiatedContractVersion: number | null;
  announcedReady: boolean;
  requestEpoch: number;
  /** What the opener offered in its hello (`out` only). */
  offered: Set<string> | null;
  closed: boolean;
  helloTimer: ReturnType<typeof setTimeout> | null;
  heartbeat: ReturnType<typeof socketLiveness> | null;
  pending: Map<string, Pending>;
  /** Requester: requests given up on locally (cancelled or timed out) whose late bulk response is refused once, not treated as a protocol fault. */
  cancelled: Map<string, CancelledRequest>;
  /** Requester: subscriptions this machine holds over this connection (at most one). */
  subscriptions: Map<string, SubscriptionHandlers>;
  /** Target: the subscription this connection is being served, if any. */
  subscription: ServedSubscription | null;
  /** Target: requests this connection is owed an answer for, until it is written. Aborted on cancel or close. */
  replying: Map<string, AbortController>;
  onReady?: () => void;
}

export const links = new Set<Link>();
export let inboundAuthority: InboundAuthority | null = null;
export let target: ControlTarget | null = null;

export function pruneCancelledRequests(link: Link): void {
  const cutoff = Date.now() - CANCELLED_REQUEST_TTL_MS;
  for (const [id, request] of link.cancelled) if (request.at <= cutoff) link.cancelled.delete(id);
}

export function rememberCancelledRequest(link: Link, request: Pending): void {
  pruneCancelledRequests(link);
  link.cancelled.delete(request.id);
  if (link.cancelled.size >= CANCELLED_REQUEST_MAX_PER_LINK) {
    const oldest = link.cancelled.keys().next().value;
    if (oldest !== undefined) link.cancelled.delete(oldest);
  }
  link.cancelled.set(request.id, { method: request.method, path: request.path, at: Date.now() });
}

export function frameFits(message: ControlMessage): string | null {
  const text = JSON.stringify(message);
  return Buffer.byteLength(text) <= CONTROL_FRAME_MAX_BYTES ? text : null;
}

/**
 * Sends one frame. `onWritten` runs once it has been written out, or at once if
 * it can't be sent. A connection whose unwritten bytes would pass
 * CONTROL_SEND_BUFFER_MAX_BYTES is closed instead: the other side isn't reading.
 */
export function rawSend(link: Link, message: ControlMessage, onWritten?: () => void, beforeSend?: () => boolean): boolean {
  const text = frameFits(message);
  if (text === null) { onWritten?.(); return false; }
  return rawSendText(link, text, onWritten, beforeSend);
}

/** `rawSend` for a frame already serialized (a subscription's event, up to CONTROL_EVENT_FRAME_MAX_BYTES). */
export function rawSendText(link: Link, text: string, onWritten?: () => void, beforeSend?: () => boolean): boolean {
  let called = false;
  const written = () => { if (!called) { called = true; onWritten?.(); } };
  if (link.closed || link.ws.readyState !== WebSocket.OPEN) { written(); return false; }
  if ((link.ws.bufferedAmount ?? 0) + Buffer.byteLength(text) > CONTROL_SEND_BUFFER_MAX_BYTES) {
    refuseLink(link, CONTROL_CLOSE_BACKLOG, 'backlog', 'the other side is not reading');
    written();
    return false;
  }
  try {
    if (beforeSend && !beforeSend()) { written(); return false; }
    link.ws.send(text, () => written());
    return true;
  } catch { // telemetry-exempt: a closing socket; its close handler cleans up
    written();
    return false;
  }
}

export function closeLink(link: Link, code: number, reason: string, failWith: ControlErrorCode = 'transport_unavailable'): void {
  if (link.closed) return;
  link.closed = true;
  link.bulk.close();
  links.delete(link);
  annexStatusChanged();
  if (link.announcedReady) {
    link.announcedReady = false;
    devicesChanged();
  }
  if (link.helloTimer) clearTimeout(link.helloTimer);
  link.heartbeat?.stop();
  link.helloTimer = null;
  link.heartbeat = null;
  for (const pending of [...link.pending.values()]) {
    pending.cleanup();
    pending.reject(new ControlRequestError(failWith, !isReadOnlyMethod(pending.method), pending.id));
  }
  link.pending.clear();
  link.cancelled.clear();
  // Requesters stop waiting; their runs go on to settle (or be cut off) on their own clocks.
  for (const reply of link.replying.values()) reply.abort('closed');
  link.replying.clear();
  // A subscription lives only as long as its connection, on both sides.
  stopServing(link);
  for (const [, handlers] of [...link.subscriptions]) notify(() => handlers.onEnd(failWith));
  link.subscriptions.clear();
  try { link.ws.close(code, reason); } catch { /* telemetry-exempt: already closing */ }
  const ws = link.ws;
  const timer = setTimeout(() => { try { ws.terminate(); } catch { /* telemetry-exempt: already gone */ } }, 250);
  timer.unref?.();
}

export function refuseLink(link: Link, code: number, reason: string, _detail: string): void {
  if (reason !== 'no_hello') annexLinkHealth.record(link.fingerprint, 'control', link.direction, 'error', reason === 'version' ? 'incompatible' : reason);
  appLog('core:annex', 'warn', 'Annex control connection closed', {
    meta: { code },
  });
  closeLink(link, code, reason, code === CONTROL_CLOSE_REVOKED ? 'authorization_revoked' : 'transport_unavailable');
}

/** The accepting side checks, on every frame, that the other side is still allowed; a removal or new pin ends it at once. */
export function inboundStillAllowed(link: Link): boolean {
  if (link.direction !== 'in') return true;
  if (inboundAuthority?.stillAllowed(link.fingerprint, link.pin)) return true;
  refuseLink(link, CONTROL_CLOSE_REVOKED, 'authorization_revoked', 'no longer allowed');
  return false;
}

export function sendError(link: Link, id: string, code: ControlErrorCode): void {
  rawSend(link, { v: 1, type: 'error', id, code });
}

export function jsonResponse(status: number, body: unknown): ControlResult {
  return { status, headers: { 'content-type': 'application/json' }, body: Buffer.from(JSON.stringify(body)) };
}

export function toWire(result: ControlResult): ControlHttpResponse {
  return { status: result.status, headers: result.headers, ...encodeControlBody(result.body) };
}

/** Reading resumes when a subscription's input no longer needs it stopped, or the subscription ends. */
export function resumeServedReading(link: Link, served: ServedSubscription): void {
  if (!served.readingPaused) return;
  served.readingPaused = false;
  if (!link.closed) link.ws.resume();
}

/** Stops serving the connection's subscription, if any, without telling the subscriber (it left, or the connection went). */
export function stopServing(link: Link): void {
  const served = link.subscription;
  if (!served) return;
  link.subscription = null;
  served.ended = true;
  annexStatusChanged();
  resumeServedReading(link, served);
  link.bulk.cancel(served.id);
  served.handle?.close();
}

/** A subscriber's callback must never break the connection. */
export function notify(fn: () => void): void {
  try { fn(); } catch (err) { // telemetry-exempt: logged; a subscriber's own failure
    appLog('core:annex', 'error', 'An Annex subscription handler failed', { meta: { error: errorText(err) } });
  }
}

export function linkFor(fingerprint: string, direction: 'in' | 'out'): Link | undefined {
  let found: Link | undefined;
  for (const link of links) if (link.fingerprint === fingerprint && link.direction === direction && !link.closed) found = link;
  return found;
}

export function requestReady(link: Link | undefined): boolean {
  if (!link || link.closed || link.ws.readyState !== WebSocket.OPEN || !link.features?.has('request')) return false;
  if (link.direction === 'in') return !!inboundAuthority?.stillAllowed(link.fingerprint, link.pin);
  return !!target?.authorize({ fingerprint: link.fingerprint, pin: link.pin, via: 'reverse' }).ok;
}

/** Who may connect here, and what runs requests here; nothing while the server is stopped. */
export function useInboundAuthority(authority: InboundAuthority | null): void {
  inboundAuthority = authority;
}
export function useTarget(next: ControlTarget | null): void {
  target = next;
}
