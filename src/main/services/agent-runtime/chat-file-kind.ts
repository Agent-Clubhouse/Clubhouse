/** Classify bytes already read by a chat preview or a sent-file lookup. */
import * as path from 'path';
import { type ChatFileKind, sniffMediaType } from '../../../shared/chat';
import { isZipHeader } from '../zip-preview';

const VIDEO_TYPES: Record<string, string> = { '.mp4': 'video/mp4', '.m4v': 'video/mp4', '.webm': 'video/webm', '.mov': 'video/mp4', '.ogv': 'video/ogg' };
const AUDIO_TYPES: Record<string, string> = { '.mp3': 'audio/mpeg', '.m4a': 'audio/mp4', '.aac': 'audio/aac', '.wav': 'audio/wav', '.ogg': 'audio/ogg', '.oga': 'audio/ogg', '.flac': 'audio/flac', '.opus': 'audio/ogg' };

const FONTS = new Map([
  ['.woff', { mimeType: 'font/woff', signatures: ['wOFF'] }],
  ['.woff2', { mimeType: 'font/woff2', signatures: ['wOF2'] }],
  ['.otf', { mimeType: 'font/otf', signatures: ['OTTO'] }],
  ['.ttf', { mimeType: 'font/ttf', signatures: ['\x00\x01\x00\x00', 'true'] }],
]);
const PDF_MAGIC = [0x25, 0x50, 0x44, 0x46, 0x2d]; // %PDF-

/** True when the bytes start with a PDF header. */
export function isPdfHeader(head: Uint8Array): boolean {
  return head.length >= PDF_MAGIC.length && PDF_MAGIC.every((b, i) => head[i] === b);
}

/** A font MIME requires its extension and a matching four-byte SFNT or WOFF signature. */
export function sniffChatFontType(real: string, bytes: Uint8Array): string | undefined {
  const font = FONTS.get(path.extname(real).toLowerCase());
  if (!font || bytes.length < 4) return;
  const signature = String.fromCharCode(bytes[0], bytes[1], bytes[2], bytes[3]);
  if (font.signatures.includes(signature)) return font.mimeType;
}

/**
 * What a file holds, from its bytes (images, PDF, text) and then its
 * extension (video, audio). PDF comes before text: one whose first 4 KB has
 * no NUL byte would otherwise show as `%PDF-…` text.
 * Font data is opt-in for preview reads, preserving legacy stat and attachment classification.
 */
export function chatFileKind(real: string, head: Uint8Array, includeZip = false, includeFonts = false): { kind: ChatFileKind; mimeType?: string } {
  const ext = path.extname(real).toLowerCase();
  if (includeFonts && FONTS.has(ext)) {
    const mimeType = sniffChatFontType(real, head);
    return mimeType ? { kind: 'other', mimeType } : { kind: 'other' };
  }
  const image = sniffMediaType(head);
  if (image) return { kind: 'image', mimeType: image };
  if (isPdfHeader(head)) return { kind: 'pdf', mimeType: 'application/pdf' };
  if (includeZip && isZipHeader(head)) return { kind: 'zip', mimeType: 'application/zip' };
  if (VIDEO_TYPES[ext]) return { kind: 'video', mimeType: VIDEO_TYPES[ext] };
  if (AUDIO_TYPES[ext]) return { kind: 'audio', mimeType: AUDIO_TYPES[ext] };
  // Text: no NUL bytes at the start. Good enough to choose a preview.
  if (!head.includes(0)) return { kind: 'text' };
  return { kind: 'other' };
}
