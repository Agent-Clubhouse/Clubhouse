import type { ChatFileKind } from './media';
import { CHAT_MEDIA_MAX_PIXELS, CHAT_FILE_PREVIEW_TEXT_MAX_BYTES } from './media';
import { CHAT_FILE_MAX_BYTES } from './attachments';

/** A sent file version on its originating host; no filesystem path is a wire identity. */
export interface ChatFileAttachment {
  version: 1;
  ref: string;
  sessionId: string;
  name: string;
  kind: ChatFileKind;
  mimeType: string;
  size: number;
  width?: number;
  height?: number;
  availability: 'available' | 'unsupported' | 'too_large';
  expiresAt: string;
}
export const SENT_FILE_TTL_MS = 30 * 24 * 60 * 60 * 1000;
export const SENT_FILE_PREVIEW_MAX_BYTES = 8 * 1024 * 1024;
export const SENT_FILE_REFERENCE_MAX = 1000;
export const FILE_ATTACHMENTS_CAPABILITY = {
  version: 1, path: '/api/v1/mobile/agents/{agentId}/attachments/{ref}?sessionId={sessionId}',
  identity: 'sent-file-version', retentionMs: SENT_FILE_TTL_MS, maxReferences: SENT_FILE_REFERENCE_MAX,
  maxFileBytes: CHAT_FILE_MAX_BYTES, maxPreviewBytes: SENT_FILE_PREVIEW_MAX_BYTES, maxTextBytes: CHAT_FILE_PREVIEW_TEXT_MAX_BYTES,
  previewQuery: 'preview=1', legacy: 'filename',
} as const;
export type SentFileStatus = 'missing' | 'expired' | 'changed' | 'unsupported' | 'too_large' | 'unreadable' | 'refused' | 'busy';
export type SentFileResult = { version: 1; status: SentFileStatus; attachment?: ChatFileAttachment }
  | { version: 1; status: 'available'; attachment: ChatFileAttachment; preview?: { text?: string; base64?: string; truncated: boolean } };

export function isSentFileRef(value: unknown): value is string {
  return typeof value === 'string' && /^att_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value);
}
export function isChatFileAttachment(value: unknown): value is ChatFileAttachment {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const row = value as ChatFileAttachment;
  return Object.keys(row).every(key => ['version', 'ref', 'sessionId', 'name', 'kind', 'mimeType', 'size', 'width', 'height', 'availability', 'expiresAt'].includes(key))
    && row.version === 1 && isSentFileRef(row.ref) && typeof row.sessionId === 'string' && !!row.sessionId && row.sessionId.length <= 256
    && typeof row.name === 'string' && row.name === sentFileName(row.name)
    && ['text', 'image', 'video', 'audio', 'pdf', 'other'].includes(row.kind)
    && typeof row.mimeType === 'string' && row.mimeType.length <= 100 && /^[a-zA-Z0-9.+-]+\/[a-zA-Z0-9.+-]+$/.test(row.mimeType)
    && Number.isSafeInteger(row.size) && row.size >= 0 && row.size <= FILE_ATTACHMENTS_CAPABILITY.maxFileBytes
    && (row.width === undefined && row.height === undefined || Number.isSafeInteger(row.width) && row.width! > 0 && Number.isSafeInteger(row.height) && row.height! > 0 && row.width! * row.height! <= CHAT_MEDIA_MAX_PIXELS)
    && ['available', 'unsupported', 'too_large'].includes(row.availability)
    && typeof row.expiresAt === 'string' && Number.isFinite(Date.parse(row.expiresAt));
}
/** A label only: paths and invisible control characters cannot leak through display names. */
export function sentFileName(value: string): string {
  const name = value.split(/[\\/]/).pop() ?? '';
  return [...name.replace(/[\p{Cc}\p{Cf}]/gu, '')].slice(0, 200).join('') || 'attachment';
}
