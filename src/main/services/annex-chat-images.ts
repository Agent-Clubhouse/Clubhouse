/** Desktop remote chat images over the existing pinned mobile routes (#2398).
 * This seam accepts refs or bytes only; it never accepts a filesystem path or URL. */
import {
  CHAT_FILE_MAX_BYTES, CHAT_IMAGE_ANIMATION_LIMIT_MESSAGE, CHAT_IMAGE_MAX_BYTES, CHAT_IMAGE_SOURCE_LIMIT_MESSAGE,
  CHAT_IMAGE_SOURCE_MAX_BYTES, CHAT_IMAGE_TYPES, CHAT_MEDIA_TYPES, isMediaRef, sentFileName, sniffMediaType,
} from '../../shared/chat';
import { MOBILE_CONTENT_MAX_BASE64, MOBILE_CONTENT_MAX_BYTES } from '../../shared/annex-binary-limits';
import { isRecord, onlyKeys } from '../../shared/records';
import { contentBytes, isRemoteChatTarget, type ChatFilesTransport } from './annex-chat-files';
import { parseParityJson, readParityRefusal } from './annex-parity-call';

export type ChatImageTransport = ChatFilesTransport;
type ChatImageResponse = Awaited<ReturnType<ChatFilesTransport>>;
export interface RemoteImageUpload { attachmentId: string; mimeType: string; bytes: number }
export interface RemoteFileUpload { attachmentId: string; kind: 'file'; name: string; mimeType: string; bytes: number }
const METADATA_MAX_BYTES = 64 * 1024;
const MEDIA_RESPONSE_MAX_BYTES = MOBILE_CONTENT_MAX_BASE64 + METADATA_MAX_BYTES;
const FILE_UPLOAD_RESPONSE_KEYS = ['version', 'attachmentId', 'kind', 'name', 'mimeType', 'bytes'];
const FILE_UPLOAD_ERROR_MESSAGES: Readonly<Record<string, string>> = {
  too_large: 'Files must be 20 MB or smaller',
  unsupported_media_type: 'This file could not be uploaded remotely',
  rate_limited: 'Too many remote uploads; try again in a moment',
  quota_exceeded: 'Daily remote upload quota reached',
  not_chat: 'This agent is not running in chat',
  agent_not_found: 'The remote agent could not be found',
  authorization_revoked: 'Remote access was revoked',
  peer_role_not_allowed: 'This computer does not control the remote host',
  upload_failed: 'Could not upload the attachment to the other computer',
};
const IMAGE_UPLOAD_ERROR_MESSAGES: Readonly<Record<string, string>> = {
  too_large: CHAT_IMAGE_SOURCE_LIMIT_MESSAGE,
  animated_image_too_large: CHAT_IMAGE_ANIMATION_LIMIT_MESSAGE,
  image_dimensions_too_large: 'Images must be at most 16,384 pixels per side and 64 megapixels',
  invalid_image: 'The image could not be read',
  image_fit_failed: 'The image could not be fit to 3.75 MB',
  image_fit_busy: 'Another image is being fitted. Try again in a moment',
};

function object(value: unknown): Record<string, unknown> {
  if (!isRecord(value)) throw new Error('Invalid image response from the other computer');
  return value;
}
function json(response: ChatImageResponse, max: number): Record<string, unknown> {
  if (response.body.byteLength > max) throw new Error('Image response exceeds its byte limit');
  if (response.status !== 200) {
    // Never echo an arbitrary server body (which could contain paths or private text).
    throw new Error(`The other computer refused the image request (HTTP ${response.status})`);
  }
  return object(parseParityJson(response.body));
}
function target(machine: string, agentId: string): void {
  if (!isRemoteChatTarget(machine, agentId)) throw new Error('Invalid remote image target');
}
async function capabilities(request: ChatImageTransport, machine: string): Promise<Record<string, unknown>> {
  return json(await request(machine, { method: 'GET', path: '/api/v1/mobile/capabilities', timeoutMs: 30_000, maxResponseBytes: METADATA_MAX_BYTES }), METADATA_MAX_BYTES);
}

export async function readRemoteChatMedia(request: ChatImageTransport, machine: string, agentId: string, mediaRef: string): Promise<{ mimeType: string; data: Uint8Array }> {
  target(machine, agentId);
  if (!isMediaRef(mediaRef)) throw new Error('Not a media reference');
  const caps = await capabilities(request, machine);
  const rich = object(caps.richContent);
  if (rich.version !== 1 || rich.enabled !== true || !Number.isSafeInteger(rich.maximumBytes) || Number(rich.maximumBytes) <= 0) throw new Error('Chat images are unavailable on the other computer');
  const maximum = Math.min(Number(rich.maximumBytes), MOBILE_CONTENT_MAX_BYTES);
  const response = json(await request(machine, {
    method: 'GET', path: `/api/v1/mobile/agents/${encodeURIComponent(agentId)}/content?mediaRef=${encodeURIComponent(mediaRef)}`,
    timeoutMs: 30_000, maxResponseBytes: MEDIA_RESPONSE_MAX_BYTES,
  }), MEDIA_RESPONSE_MAX_BYTES);
  if (response.tooLarge === true) throw new Error('This image is too large to show from another computer');
  if (response.kind !== 'image' || response.name !== mediaRef || typeof response.mimeType !== 'string' || !Object.prototype.hasOwnProperty.call(CHAT_MEDIA_TYPES, response.mimeType)) throw new Error('Invalid image response from the other computer');
  const data = response.base64 ? contentBytes(response.base64, maximum) : null;
  if (!data || sniffMediaType(data) !== response.mimeType) throw new Error('Invalid image bytes from the other computer');
  return { mimeType: response.mimeType, data: new Uint8Array(data) };
}

export async function uploadRemoteChatImage(request: ChatImageTransport, machine: string, agentId: string, data: Uint8Array): Promise<RemoteImageUpload> {
  target(machine, agentId);
  if (!(data instanceof Uint8Array) || !data.byteLength) throw new Error('The image is empty');
  if (data.byteLength > CHAT_IMAGE_SOURCE_MAX_BYTES) throw new Error(CHAT_IMAGE_SOURCE_LIMIT_MESSAGE);
  const body = Buffer.from(data);
  const mimeType = sniffMediaType(body);
  if (!mimeType || !CHAT_IMAGE_TYPES.includes(mimeType)) throw new Error('Remote chats take PNG, JPEG, GIF or WebP images only');
  const caps = object((await capabilities(request, machine)).attachments);
  if (caps.version !== 1 || !Array.isArray(caps.imageTypes) || !caps.imageTypes.includes(mimeType)
    || !Number.isSafeInteger(caps.maxImageBytes) || Number(caps.maxImageBytes) < data.byteLength
    || !Number.isSafeInteger(caps.maxCount) || Number(caps.maxCount) < 1) throw new Error('Image attachments are unavailable on the other computer');
  const response = await request(machine, {
    method: 'POST', path: `/api/v1/mobile/agents/${encodeURIComponent(agentId)}/attachments`,
    body, headers: { 'content-type': mimeType }, timeoutMs: 30_000, maxResponseBytes: METADATA_MAX_BYTES,
  });
  if (response.status !== 200 && response.body.byteLength <= METADATA_MAX_BYTES) {
    const { error } = readParityRefusal(response);
    if (typeof error === 'string' && Object.prototype.hasOwnProperty.call(IMAGE_UPLOAD_ERROR_MESSAGES, error)) {
      throw new Error(IMAGE_UPLOAD_ERROR_MESSAGES[error]);
    }
  }
  const result = json(response, METADATA_MAX_BYTES);
  const fitted = data.byteLength > CHAT_IMAGE_MAX_BYTES;
  if (result.version !== 1 || typeof result.attachmentId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(result.attachmentId)
    || typeof result.mimeType !== 'string' || typeof result.bytes !== 'number' || !Number.isSafeInteger(result.bytes)
    || result.bytes <= 0 || result.bytes > CHAT_IMAGE_MAX_BYTES
    || (fitted ? result.mimeType !== 'image/png' && result.mimeType !== 'image/jpeg' : result.mimeType !== mimeType || result.bytes !== data.byteLength)) {
    throw new Error('Invalid attachment response from the other computer');
  }
  return { attachmentId: result.attachmentId, mimeType: result.mimeType, bytes: result.bytes };
}

function fileUploadError(response: ChatImageResponse): Error {
  // Only a reason named above is told: the body could hold paths or private text.
  const { status, error, committed } = readParityRefusal(response);
  if (status === 409 && committed === true) return new Error('Remote access was revoked after the attachment was saved on the other computer');
  const known = typeof error === 'string' && Object.prototype.hasOwnProperty.call(FILE_UPLOAD_ERROR_MESSAGES, error) ? FILE_UPLOAD_ERROR_MESSAGES[error] : undefined;
  return new Error(known ?? `The other computer refused the file attachment request (HTTP ${status})`);
}

/**
 * Upload a file attachment to a paired host (#4668).
 * Accepts bytes only (0 bytes up to CHAT_FILE_MAX_BYTES, never a filesystem path)
 * and strictly validates the host reply.
 */
export async function uploadRemoteChatFile(
  request: ChatImageTransport,
  machine: string,
  agentId: string,
  data: Uint8Array,
  name?: string,
): Promise<RemoteFileUpload> {
  target(machine, agentId);
  if (!(data instanceof Uint8Array) || data.byteLength > CHAT_FILE_MAX_BYTES) {
    throw new Error('Files must be 20 MB or smaller');
  }
  const headers: Record<string, string> = { 'content-type': 'application/octet-stream' };
  if (name) {
    const encoded = encodeURIComponent(sentFileName(name));
    if (encoded.length > 0 && encoded.length <= 512) {
      headers['x-clubhouse-attachment-name'] = encoded;
    }
  }
  const response = await request(machine, {
    method: 'POST',
    path: `/api/v1/mobile/agents/${encodeURIComponent(agentId)}/file-attachments`,
    body: Buffer.from(data),
    headers,
    timeoutMs: 60_000,
    maxResponseBytes: METADATA_MAX_BYTES,
  });
  if (response.body.byteLength > METADATA_MAX_BYTES) {
    throw new Error('Attachment response exceeds its byte limit');
  }
  if (response.status !== 200) throw fileUploadError(response);
  const result = parseParityJson(response.body);
  if (!isRecord(result) || !onlyKeys(result, FILE_UPLOAD_RESPONSE_KEYS)
    || result.version !== 1
    || typeof result.attachmentId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(result.attachmentId)
    || result.kind !== 'file'
    || typeof result.name !== 'string' || !result.name || result.name.length > 200 || result.name !== sentFileName(result.name)
    || typeof result.mimeType !== 'string' || !result.mimeType || result.mimeType.length > 128 || !/^[a-zA-Z0-9.+-]+\/[a-zA-Z0-9.+-]+$/.test(result.mimeType)
    || result.bytes !== data.byteLength) {
    throw new Error('Invalid attachment response from the other computer');
  }
  return {
    attachmentId: result.attachmentId,
    kind: 'file',
    name: result.name,
    mimeType: result.mimeType,
    bytes: data.byteLength,
  };
}
