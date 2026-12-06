/**
 * Composer attachments, shared by the composer (renderer) and main.
 *
 * The renderer never sends paths or bytes with a message. It stages each
 * attachment first: dropped and picked files through the preload, which
 * resolves the path of a genuine OS-provided File itself, and pasted images
 * as bytes. Main checks the file, remembers it under an opaque id and
 * SEND_MESSAGE takes only those ids. So page code (a plugin, say) can't name
 * an arbitrary local file for an agent to read and upload.
 *
 * Main turns staged attachments into contract ContentBlocks every driver
 * takes: images as `{ type: 'image', mimeType, path }` (pasted ones saved to
 * a file first) and other files as `{ type: 'file', path }`.
 */

/** Image types every provider accepts (Claude's list is the narrowest). Main sniffs the bytes; the name doesn't count. */
export const CHAT_IMAGE_TYPES: readonly string[] = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'];
/** Claude rejects images over 5 MB once base64-encoded (+33%), so raw bytes stop at 3.75 MB. */
export const CHAT_IMAGE_MAX_BYTES = Math.floor((5 * 1024 * 1024 * 3) / 4);
/** Other files go to the agent as paths; this keeps it to things an agent can sensibly read. */
export const CHAT_FILE_MAX_BYTES = 20 * 1024 * 1024;
export const CHAT_ATTACHMENTS_MAX = 10;

export function isChatImageType(mimeType: string): boolean {
  return CHAT_IMAGE_TYPES.includes(mimeType);
}

/**
 * Safe non-executable extensions a host may pair with a random UUID when
 * storing a sniffed UTF-8 text attachment (#4668). Shell, batch, binary and
 * launcher extensions are intentionally excluded.
 */
export const SAFE_TEXT_ATTACHMENT_EXTENSIONS: ReadonlySet<string> = new Set([
  'txt', 'md', 'markdown', 'json', 'jsonl', 'ndjson', 'csv', 'tsv',
  'xml', 'yaml', 'yml', 'toml', 'ini', 'cfg', 'conf', 'log',
  'diff', 'patch', 'sql', 'graphql', 'gql', 'html', 'htm',
  'css', 'scss', 'less', 'svg', 'js', 'mjs', 'cjs', 'jsx',
  'ts', 'mts', 'cts', 'tsx', 'py', 'rb', 'go', 'rs', 'java',
  'kt', 'swift', 'c', 'h', 'cc', 'cpp', 'cxx', 'hpp', 'cs',
  'php', 'lua', 'r', 'tex', 'rst', 'adoc', 'properties',
]);

export interface SniffedRemoteFile {
  mimeType: string;
  /** Sanitized lowercase extension from a closed allowlist (no leading dot). */
  ext: string;
}

const MACHO_MAGICS: ReadonlySet<number> = new Set([
  0xfeedface, 0xcefaedfe, 0xfeedfacf, 0xcffaedfe,
  0xcafebabe, 0xbebafeca, 0xcafebabf, 0xbfbafeca,
]);

const OLE2_MAGIC = [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1] as const;
const XZ_MAGIC = [0xfd, 0x37, 0x7a, 0x58, 0x5a, 0x00] as const;
const SEVEN_ZIP_MAGIC = [0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c] as const;

function u32be(b: Uint8Array, i: number): number {
  return (((b[i] << 24) >>> 0) + ((b[i + 1] << 16) | (b[i + 2] << 8) | b[i + 3])) >>> 0;
}
function u16le(b: Uint8Array, i: number): number {
  return b[i] | (b[i + 1] << 8);
}
function u32le(b: Uint8Array, i: number): number {
  return ((b[i] | (b[i + 1] << 8) | (b[i + 2] << 16)) + ((b[i + 3] << 24) >>> 0)) >>> 0;
}
function asciiSlice(b: Uint8Array, start: number, end: number): string {
  let out = '';
  for (let i = start; i < Math.min(end, b.length); i++) out += String.fromCharCode(b[i]);
  return out;
}
function startsWithBytes(b: Uint8Array, sig: readonly number[]): boolean {
  if (b.length < sig.length) return false;
  for (let i = 0; i < sig.length; i++) if (b[i] !== sig[i]) return false;
  return true;
}
function hasAsciiInSlice(b: Uint8Array, needle: string): boolean {
  const len = needle.length;
  if (!len || b.length < len) return false;
  const first = needle.charCodeAt(0);
  let pos = b.indexOf(first);
  while (pos !== -1 && pos + len <= b.length) {
    let ok = true;
    for (let i = 1; i < len; i++) {
      if (b[pos + i] !== needle.charCodeAt(i)) { ok = false; break; }
    }
    if (ok) return true;
    pos = b.indexOf(first, pos + 1);
  }
  return false;
}
function hasAsciiInZipBookends(b: Uint8Array, needle: string): boolean {
  const windowSize = 65536;
  if (b.length <= windowSize * 2) return hasAsciiInSlice(b, needle);
  return hasAsciiInSlice(b.subarray(0, windowSize), needle)
    || hasAsciiInSlice(b.subarray(b.length - windowSize), needle);
}
function isRasterImageBytes(b: Uint8Array): boolean {
  if (b.length >= 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47
    && b[4] === 0x0d && b[5] === 0x0a && b[6] === 0x1a && b[7] === 0x0a) return true;
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return true;
  if (b.length >= 6 && (asciiSlice(b, 0, 6) === 'GIF87a' || asciiSlice(b, 0, 6) === 'GIF89a')) return true;
  if (b.length >= 12 && asciiSlice(b, 0, 4) === 'RIFF' && asciiSlice(b, 8, 12) === 'WEBP') return true;
  return false;
}

/** True when `data` begins with a native executable header (Mach-O, ELF, PE/MZ) or shebang (`#!`). */
export function isRefusedExecutableBytes(b: Uint8Array): boolean {
  if (b.length >= 4) {
    const magic = u32be(b, 0);
    // ELF (\x7fELF) or Mach-O (32/64/universal BE/LE) or WebAssembly (\0asm)
    if (magic === 0x7f454c46 || MACHO_MAGICS.has(magic) || magic === 0x0061736d) return true;
  }
  // PE / DOS MZ header
  if (b.length >= 2 && b[0] === 0x4d && b[1] === 0x5a) return true;
  // Shebang script (#!), with optional UTF-8 BOM
  const offset = b.length >= 3 && b[0] === 0xef && b[1] === 0xbb && b[2] === 0xbf ? 3 : 0;
  if (b.length >= offset + 2 && b[offset] === 0x23 && b[offset + 1] === 0x21) return true;
  return false;
}

function hintExtension(nameHint: string | undefined): string | undefined {
  if (!nameHint) return undefined;
  const base = nameHint.split(/[\\/]/).pop() ?? '';
  const dot = base.lastIndexOf('.');
  if (dot <= 0 || dot === base.length - 1) return undefined;
  const ext = base.slice(dot + 1).toLowerCase();
  return /^[a-z0-9]{1,10}$/.test(ext) ? ext : undefined;
}

function sniffZipVariant(b: Uint8Array): SniffedRemoteFile {
  // OpenDocument (ODF): first entry is stored uncompressed `mimetype` at offset 30.
  if (b.length >= 68 && b[2] === 0x03 && b[3] === 0x04
    && u16le(b, 8) === 0 && u16le(b, 26) === 8 && u16le(b, 28) === 0
    && asciiSlice(b, 30, 38) === 'mimetype') {
    const mimeLen = Math.min(u32le(b, 22), 128);
    const mime = asciiSlice(b, 38, 38 + mimeLen);
    if (mime === 'application/vnd.oasis.opendocument.text') return { mimeType: mime, ext: 'odt' };
    if (mime === 'application/vnd.oasis.opendocument.spreadsheet') return { mimeType: mime, ext: 'ods' };
    if (mime === 'application/vnd.oasis.opendocument.presentation') return { mimeType: mime, ext: 'odp' };
  }
  // Office Open XML (OOXML)
  if (hasAsciiInZipBookends(b, '[Content_Types].xml')) {
    if (hasAsciiInZipBookends(b, 'word/')) {
      return { mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', ext: 'docx' };
    }
    if (hasAsciiInZipBookends(b, 'xl/')) {
      return { mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', ext: 'xlsx' };
    }
    if (hasAsciiInZipBookends(b, 'ppt/')) {
      return { mimeType: 'application/vnd.openxmlformats-officedocument.presentationml.presentation', ext: 'pptx' };
    }
  }
  return { mimeType: 'application/zip', ext: 'zip' };
}

function isValidUtf8Text(b: Uint8Array): boolean {
  for (let i = 0; i < b.length; i++) {
    const v = b[i];
    if (v === 0x00 || v === 0x7f) return false;
    if (v < 0x20 && v !== 0x09 && v !== 0x0a && v !== 0x0d && v !== 0x0c) return false;
  }
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(b);
    return true;
  } catch {
    // telemetry-exempt: non-UTF-8 binary payload is rejected without logging bytes.
    return false;
  }
}

/**
 * Sniff an uploaded non-image file by its bytes (never by its filename or
 * declared Content-Type). Refuses executables/native binaries and raster
 * images; allows text, PDF, common office and archive types and selects a
 * host-safe extension from a closed allowlist (#4668).
 */
export function sniffRemoteFileAttachment(data: Uint8Array, nameHint?: string): SniffedRemoteFile | undefined {
  if (!data.byteLength) return undefined;
  if (isRefusedExecutableBytes(data)) return undefined;
  // Raster images belong on the image upload route, which enforces capabilities.images and the 3.75 MB cap.
  if (isRasterImageBytes(data)) return undefined;

  const hint = hintExtension(nameHint);

  // PDF (%PDF-)
  if (data.length >= 5 && asciiSlice(data, 0, 5) === '%PDF-') {
    return { mimeType: 'application/pdf', ext: 'pdf' };
  }
  // ZIP / OOXML (.docx, .xlsx, .pptx) / ODF (.odt, .ods, .odp)
  if (data.length >= 4 && data[0] === 0x50 && data[1] === 0x4b
    && ((data[2] === 0x03 && data[3] === 0x04) || (data[2] === 0x05 && data[3] === 0x06) || (data[2] === 0x07 && data[3] === 0x08))) {
    return sniffZipVariant(data);
  }
  // Legacy Microsoft Office (OLE2 Compound File Binary)
  if (startsWithBytes(data, OLE2_MAGIC)) {
    const ext = hint === 'xls' || hint === 'ppt' ? hint : 'doc';
    const mimeType = ext === 'xls' ? 'application/vnd.ms-excel'
      : ext === 'ppt' ? 'application/vnd.ms-powerpoint'
      : 'application/msword';
    return { mimeType, ext };
  }
  // RTF ({\rtf)
  if (data.length >= 5 && asciiSlice(data, 0, 5) === '{\\rtf') {
    return { mimeType: 'application/rtf', ext: 'rtf' };
  }
  // GZIP
  if (data.length >= 2 && data[0] === 0x1f && data[1] === 0x8b) {
    return { mimeType: 'application/gzip', ext: hint === 'tgz' ? 'tgz' : 'gz' };
  }
  // BZIP2 (BZh1..BZh9)
  if (data.length >= 4 && data[0] === 0x42 && data[1] === 0x5a && data[2] === 0x68 && data[3] >= 0x31 && data[3] <= 0x39) {
    return { mimeType: 'application/x-bzip2', ext: 'bz2' };
  }
  // XZ
  if (startsWithBytes(data, XZ_MAGIC)) {
    return { mimeType: 'application/x-xz', ext: 'xz' };
  }
  // Zstandard
  if (data.length >= 4 && data[0] === 0x28 && data[1] === 0xb5 && data[2] === 0x2f && data[3] === 0xfd) {
    return { mimeType: 'application/zstd', ext: 'zst' };
  }
  // 7-Zip
  if (startsWithBytes(data, SEVEN_ZIP_MAGIC)) {
    return { mimeType: 'application/x-7z-compressed', ext: '7z' };
  }
  // POSIX ustar TAR
  if (data.length >= 265 && (asciiSlice(data, 257, 263) === 'ustar\0' || asciiSlice(data, 257, 265) === 'ustar  \0')) {
    return { mimeType: 'application/x-tar', ext: 'tar' };
  }
  // UTF-8 text
  if (isValidUtf8Text(data)) {
    const ext = hint && SAFE_TEXT_ATTACHMENT_EXTENSIONS.has(hint) ? hint : 'txt';
    return { mimeType: 'text/plain', ext };
  }
  return undefined;
}

/** A file main has checked and will attach when its id is sent. */
export interface StagedChatAttachment {
  id: string;
  name: string;
  /** 'image' when the bytes are a supported image within the size cap. */
  kind: 'image' | 'file';
  /** Sniffed from the bytes, for images. */
  mimeType?: string;
  size: number;
  /** Pasted from the clipboard: there's no file of the user's to fall back to when the agent can't take images. */
  pasted: boolean;
}
