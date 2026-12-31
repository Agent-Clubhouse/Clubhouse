/** Times, counts and sizes the Annex control connection keeps to. */
import { MOBILE_CONTENT_MAX_BASE64 } from '../../shared/annex-binary-limits';
import { CONTROL_FRAME_MAX_BYTES, type ControlMethod } from '../../shared/annex-control-protocol';
import { CHAT_FILE_MAX_BYTES, CHAT_IMAGE_SOURCE_MAX_BYTES } from '../../shared/chat';
import { HANDOFF_TRANSFER_BODY_BYTES } from '../../shared/handoff-transfer';
import { ICON_SERVED_MAX_BYTES } from '../../shared/icon-limits';
import { FULL_EVENT_MAX_BYTES } from './annex-full-events';

/** How long a connection may stay silent before its hello, before it's closed. */
export const HELLO_TIMEOUT_MS = 10_000;
/** A ping this often; no pong by the next one and the connection is dead. */
export const HEARTBEAT_MS = 30_000;
/** Request timeout, refreshed by progress on its bulk body as with a direct REST call. */
export const REQUEST_TIMEOUT_MS = 30_000;
/**
 * Longest a target lets one request run (the same bound as a direct request on
 * the main port). At this point the requester is told `timeout` and the
 * handler's response is cut off.
 */
export const TARGET_TIMEOUT_MS = 60_000;
/**
 * Requests a target runs at once for one requester, across its connections,
 * counting runs whose requester has stopped waiting but whose handler hasn't
 * finished. A slot frees only when the handler's run settles. Also the most
 * answers one connection may have outstanding (not yet written). More are
 * answered `busy`.
 */
export const MAX_IN_FLIGHT = 16;
/**
 * Most bytes a connection may have queued to send but not yet written: the
 * other side isn't reading. Over this the connection closes (4429) rather than
 * buffer without bound or drop a frame. Two full frames.
 */
export const CONTROL_SEND_BUFFER_MAX_BYTES = 16 * 1024 * 1024;
/** Requests a requester has waiting on one connection. */
export const MAX_PENDING = 64;
/** A request given up on locally (cancelled or timed out) tolerates one delayed bulk offer, only on that connection. */
export const CANCELLED_REQUEST_TTL_MS = 30_000;
export const CANCELLED_REQUEST_MAX_PER_LINK = MAX_PENDING;

/** Routes whose existing bodies belong on the bulk lane even when small. */
export function binaryPath(path: string): boolean {
  return /\/(?:attachments|file-attachments|content|files\/read|handoffs\/transfer|icons\/|chat\/events\/)/.test(path);
}
export function isAttachmentUploadPath(path: string): boolean {
  return /\/attachments$/.test(path) || /\/file-attachments(?:\?.*)?$/.test(path);
}
export function requestBodyLimit(path: string): number {
  if (/^\/api\/v1\/mobile\/agents\/[^/?]+\/attachments$/.test(path)) return CHAT_IMAGE_SOURCE_MAX_BYTES;
  if (/^\/api\/v1\/mobile\/agents\/[^/?]+\/file-attachments(?:\?.*)?$/.test(path)) return CHAT_FILE_MAX_BYTES;
  return CONTROL_FRAME_MAX_BYTES;
}
const GIT_DIFF_RESPONSE_MAX_BYTES = 32 * 1024 * 1024;
/** Whole bulletin boards and native transcript pages: the same finite envelope as Git diffs (#3613). */
const LARGE_READ_RESPONSE_MAX_BYTES = 32 * 1024 * 1024;
const LARGE_READ_PATHS = [
  /^\/api\/v1\/group-projects\/[^/?#]+\/bulletin\/messages(?:\?[^#]*)?$/,
  /^\/api\/v1\/group-projects\/[^/?#]+\/bulletin\/topics\/[^/?#]+(?:\?[^#]*)?$/,
  /^\/api\/v1\/agents\/[^/?#]+\/sessions\/[^/?#]+\/transcript(?:\?[^#]*)?$/,
];
/** Envelope limits only; route handlers retain their exact existing content limits. */
export function responseBodyLimit(path: string, method?: ControlMethod): number {
  if (method === 'GET' && /^\/api\/v1\/projects\/[^/?#]+\/git\/diff(?:\?[^#]*)?$/.test(path)) return GIT_DIFF_RESPONSE_MAX_BYTES;
  if (method === 'GET' && LARGE_READ_PATHS.some((pattern) => pattern.test(path))) return LARGE_READ_RESPONSE_MAX_BYTES;
  if (/^\/api\/v1\/projects\/[^/]+\/files\/read(?:\?|$)/.test(path)) return Infinity;
  if (method === 'GET' && /^\/api\/v1\/agents\/[^/?]+\/permissions\/[^/?]+$/.test(path)) return FULL_EVENT_MAX_BYTES;
  if (/\/chat\/events\/\d+(?:\?|$)/.test(path)) return FULL_EVENT_MAX_BYTES;
  if (/\/icons\//.test(path)) return ICON_SERVED_MAX_BYTES;
  if (/\/handoffs\/transfer$/.test(path)) return HANDOFF_TRANSFER_BODY_BYTES;
  // The content route caps raw bytes at 8 MiB, then base64 encodes them.
  if (/\/content(?:\?|$)/.test(path) || /^\/api\/v1\/mobile\/agents\/[^/?#]+\/attachments\/[^/?#]+(?:\?[^#]*)?$/.test(path)) return MOBILE_CONTENT_MAX_BASE64 + 64 * 1024;
  return CONTROL_FRAME_MAX_BYTES + 64 * 1024;
}
