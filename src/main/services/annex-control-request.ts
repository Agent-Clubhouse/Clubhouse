/** The requester's side of a control connection: sending the other computer requests, and following its /ws stream. */
import { randomUUID } from 'crypto';
import { WebSocket } from 'ws';
import { CLIPBOARD_IMAGE_MAX_BASE64 } from '../../shared/annex-binary-limits';
import {
  CONTROL_CLOSE_PROTOCOL, CONTROL_FRAME_MAX_BYTES, CONTROL_WS_CLIENT_TYPES, type ControlErrorCode, type ControlMessage, decodeControlBody,
  encodeControlBody, isReadOnlyMethod,
} from '../../shared/annex-control-protocol';
import type { SnapshotVersions } from '../../shared/annex-snapshot-protocol';
import { APPROVAL_FEATURES_HEADER, DELETE_REVIEW_MODE } from '../../shared/approval-features';
import { BULK_CHUNK_BYTES } from './annex-control-bulk';
import { binaryPath, isAttachmentUploadPath, MAX_PENDING, REQUEST_TIMEOUT_MS } from './annex-control-limits';
import { frameFits, inboundStillAllowed, type Link, linkFor, notify, rawSend, refuseLink, rememberCancelledRequest } from './annex-control-link';
import {
  ControlRequestError, type ControlRequestInput, type ControlRequestOptions, type ControlResult, type ControlSubscription, type SubscriptionHandlers,
} from './annex-control-types';
import { annexStatusChanged } from './annex-status-signal';

/** Requester: a frame for a subscription this machine holds. */
export function onSubscriptionFrame(link: Link, message: Extract<ControlMessage, { type: 'event' | 'ended' | 'error' }>): void {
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

export function onAnswer(link: Link, message: Extract<ControlMessage, { type: 'response' | 'error' }>): void {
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
