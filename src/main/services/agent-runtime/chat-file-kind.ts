/** Classify bytes already read by a chat preview or a sent-file lookup. */
import * as path from 'path';
import { type ChatFileKind, sniffMediaType } from '../../../shared/chat';
import { isZipHeader } from '../zip-preview';

const VIDEO_TYPES: Record<string, string> = { '.mp4': 'video/mp4', '.m4v': 'video/mp4', '.webm': 'video/webm', '.mov': 'video/mp4', '.ogv': 'video/ogg' };
const AUDIO_TYPES: Record<string, string> = { '.mp3': 'audio/mpeg', '.m4a': 'audio/mp4', '.aac': 'audio/aac', '.wav': 'audio/wav', '.ogg': 'audio/ogg', '.oga': 'audio/ogg', '.flac': 'audio/flac', '.opus': 'audio/ogg' };

const PDF_MAGIC = [0x25, 0x50, 0x44, 0x46, 0x2d]; // %PDF-

/** True when the bytes start with a PDF header. */
export function isPdfHeader(head: Uint8Array): boolean {
  return head.length >= PDF_MAGIC.length && PDF_MAGIC.every((b, i) => head[i] === b);
}

/**
 * What a file holds, from its bytes (images, PDF, text) and then its
 * extension (video, audio). PDF comes before text: one whose first 4 KB has
 * no NUL byte would otherwise show as `%PDF-…` text.
 */
export function chatFileKind(real: string, head: Uint8Array, includeZip = false): { kind: ChatFileKind; mimeType?: string } {
  const image = sniffMediaType(head);
  if (image) return { kind: 'image', mimeType: image };
  if (isPdfHeader(head)) return { kind: 'pdf', mimeType: 'application/pdf' };
  if (includeZip && isZipHeader(head)) return { kind: 'zip', mimeType: 'application/zip' };
  const ext = path.extname(real).toLowerCase();
  if (VIDEO_TYPES[ext]) return { kind: 'video', mimeType: VIDEO_TYPES[ext] };
  if (AUDIO_TYPES[ext]) return { kind: 'audio', mimeType: AUDIO_TYPES[ext] };
  // Text: no NUL bytes at the start. Good enough to choose a preview.
  if (!head.includes(0)) return { kind: 'text' };
  return { kind: 'other' };
}
