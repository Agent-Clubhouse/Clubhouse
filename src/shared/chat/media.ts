/**
 * Rich chat content (`richChatContent` flag, on unless saved off): images agents
 * return, stored by main under the agent's media folder and read back by
 * reference. Pure helpers shared by main and tests: type sniffing, header
 * dimensions and media refs.
 */

import type { ZipListingPreview } from '../received-artifact-previews';

/** The flag's id in experimental settings. */
export const RICH_CHAT_CONTENT_FLAG = 'richChatContent';

/** Image types chat shows inline. SVG only ever renders through `<img>`. */
export const CHAT_MEDIA_TYPES: Readonly<Record<string, string>> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/gif': 'gif',
  'image/webp': 'webp',
  'image/svg+xml': 'svg',
};

/** Larger images aren't stored or shown. */
export const CHAT_MEDIA_MAX_BYTES = 20 * 1024 * 1024;

/** More pixels than this (width × height from the header) aren't stored or shown. */
export const CHAT_MEDIA_MAX_PIXELS = 64 * 1024 * 1024;

const MEDIA_REF_RE = /^[0-9a-f]{64}\.(png|jpg|gif|webp|svg)$/;

export function isMediaRef(value: unknown): value is string {
  return typeof value === 'string' && MEDIA_REF_RE.test(value);
}

function ascii(b: Uint8Array, start: number, end: number): string {
  let s = '';
  for (let i = start; i < Math.min(end, b.length); i++) s += String.fromCharCode(b[i]);
  return s;
}

/**
 * True when `text` starts (after a BOM, whitespace, an XML declaration,
 * comments and a doctype) with an `<svg` root element. A linear scan: no
 * regex backtracking on untrusted bytes.
 */
function startsWithSvg(text: string): boolean {
  let i = text.charCodeAt(0) === 0xfeff ? 1 : 0;
  const skipSpace = () => { while (i < text.length && /\s/.test(text[i])) i++; };
  const skipPast = (end: string): boolean => {
    const at = text.indexOf(end, i);
    if (at < 0) return false;
    i = at + end.length;
    return true;
  };
  for (;;) {
    skipSpace();
    const rest = text.slice(i, i + 9).toLowerCase();
    if (rest.startsWith('<?xml')) { if (!skipPast('?>')) return false; continue; }
    if (rest.startsWith('<!--')) { if (!skipPast('-->')) return false; continue; }
    if (rest.startsWith('<!doctype')) { if (!skipPast('>')) return false; continue; }
    return rest.startsWith('<svg') && (i + 4 === text.length || /[\s>/]/.test(text[i + 4]));
  }
}

/** Image type from the bytes themselves (never the name or a declared type), or undefined. */
export function sniffMediaType(b: Uint8Array): string | undefined {
  if (b.length >= 8 && b[0] === 0x89 && ascii(b, 1, 4) === 'PNG' && b[4] === 0x0d && b[5] === 0x0a && b[6] === 0x1a && b[7] === 0x0a) return 'image/png';
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg';
  if (b.length >= 6 && (ascii(b, 0, 6) === 'GIF87a' || ascii(b, 0, 6) === 'GIF89a')) return 'image/gif';
  if (b.length >= 12 && ascii(b, 0, 4) === 'RIFF' && ascii(b, 8, 12) === 'WEBP') return 'image/webp';
  // SVG is text: look at the start only, and refuse anything with NUL bytes there.
  const head = b.subarray(0, 1024);
  if (head.includes(0)) return undefined;
  if (startsWithSvg(new TextDecoder('utf-8', { fatal: false, ignoreBOM: true }).decode(head))) return 'image/svg+xml';
  return undefined;
}

function u16be(b: Uint8Array, i: number): number { return (b[i] << 8) | b[i + 1]; }
function u16le(b: Uint8Array, i: number): number { return b[i] | (b[i + 1] << 8); }
function u24le(b: Uint8Array, i: number): number { return b[i] | (b[i + 1] << 8) | (b[i + 2] << 16); }
function u32be(b: Uint8Array, i: number): number { return ((b[i] << 24) >>> 0) + ((b[i + 1] << 16) | (b[i + 2] << 8) | b[i + 3]); }
function u32le(b: Uint8Array, i: number): number { return (b[i] | (b[i + 1] << 8) | (b[i + 2] << 16) | (b[i + 3] << 24)) >>> 0; }

interface Dimensions { width: number; height: number }

function jpegStartOfFrame(marker: number): boolean {
  return marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
}

function webpFrameDimensions(chunk: string, payload: Uint8Array): Dimensions | undefined {
  if (chunk === 'VP8 ' && payload.length >= 10 && payload[3] === 0x9d && payload[4] === 0x01 && payload[5] === 0x2a) {
    return { width: u16le(payload, 6) & 0x3fff, height: u16le(payload, 8) & 0x3fff };
  }
  if (chunk === 'VP8L' && payload.length >= 5 && payload[0] === 0x2f) {
    const bits = u32le(payload, 1);
    return { width: (bits & 0x3fff) + 1, height: ((bits >> 14) & 0x3fff) + 1 };
  }
  return undefined;
}

/**
 * Pixel size from the image header, without decoding it, so the transcript
 * can reserve the thumbnail's space. Undefined when the header doesn't say
 * (SVG, a truncated file).
 */
export function mediaDimensions(b: Uint8Array, mimeType: string): Dimensions | undefined {
  let size: Dimensions | undefined;
  if (mimeType === 'image/png' && b.length >= 24 && u32be(b, 8) === 13 && ascii(b, 12, 16) === 'IHDR') {
    size = { width: u32be(b, 16), height: u32be(b, 20) };
  } else if (mimeType === 'image/gif' && b.length >= 10) {
    size = { width: u16le(b, 6), height: u16le(b, 8) };
  } else if (mimeType === 'image/webp' && b.length >= 20) {
    const chunk = ascii(b, 12, 16);
    if (chunk === 'VP8X' && b.length >= 30) size = { width: u24le(b, 24) + 1, height: u24le(b, 27) + 1 };
    else size = webpFrameDimensions(chunk, b.subarray(20));
  } else if (mimeType === 'image/jpeg') {
    let i = 2;
    while (i + 9 < b.length) {
      if (b[i] !== 0xff) { i++; continue; }
      const marker = b[i + 1];
      // Start-of-frame markers (not DHT C4, JPG C8 or DAC CC) carry the size.
      if (jpegStartOfFrame(marker)) {
        size = { width: u16be(b, i + 7), height: u16be(b, i + 5) };
        break;
      }
      if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7) || marker === 0xff) { i += marker === 0xff ? 1 : 2; continue; }
      i += 2 + u16be(b, i + 2);
    }
  }
  return size && size.width > 0 && size.height > 0 ? size : undefined;
}

type ImageFrames = 'single' | 'animated' | 'invalid';

function gifFrames(b: Uint8Array, size: Dimensions): ImageFrames {
  if (b.length < 13) return 'invalid';
  const paletteBytes = (flags: number) => flags & 0x80 ? 3 * (2 << (flags & 7)) : 0;
  let offset = 13 + paletteBytes(b[10]);
  let frames = 0;
  while (offset < b.length) {
    const block = b[offset++];
    if (block === 0x3b) return offset === b.length && frames > 0 ? (frames === 1 ? 'single' : 'animated') : 'invalid';
    if (block === 0x2c) {
      if (offset + 9 > b.length) return 'invalid';
      frames++;
      const width = u16le(b, offset + 4), height = u16le(b, offset + 6);
      if (!width || !height || u16le(b, offset) + width > size.width || u16le(b, offset + 2) + height > size.height) return 'invalid';
      offset += 9 + paletteBytes(b[offset + 8]);
      if (b[offset] < 2 || b[offset] > 8 || !(b[offset + 1] > 0)) return 'invalid';
      offset++; // LZW code size
    } else if (block === 0x21) {
      offset++; // extension label
    } else return 'invalid';
    // Image data and extensions both use length-prefixed sub-blocks.
    while (offset < b.length && b[offset] !== 0) offset += 1 + b[offset];
    offset++; // sub-block terminator
  }
  return 'invalid';
}

function webpFrame(b: Uint8Array, offset: number, end: number, size: Dimensions): boolean {
  let foundFrame = false;
  while (offset + 8 <= end) {
    const chunk = ascii(b, offset, offset + 4);
    const length = u32le(b, offset + 4);
    const payload = offset + 8;
    const next = payload + length + (length % 2);
    if (next > end || chunk === 'VP8X' || chunk === 'ANIM' || chunk === 'ANMF') return false;
    if (chunk === 'VP8 ' || chunk === 'VP8L') {
      const actual = webpFrameDimensions(chunk, b.subarray(payload, payload + length));
      if (foundFrame || actual?.width !== size.width || actual.height !== size.height) return false;
      foundFrame = true;
    }
    offset = next;
  }
  return offset === end && foundFrame;
}

function webpFrames(b: Uint8Array, size: Dimensions): ImageFrames {
  if (8 + u32le(b, 4) !== b.length) return 'invalid';
  if (ascii(b, 12, 16) !== 'VP8X') return webpFrame(b, 12, b.length, size) ? 'single' : 'invalid';
  if (u32le(b, 16) !== 10) return 'invalid';
  if (!(b[20] & 0x02)) return webpFrame(b, 30, b.length, size) ? 'single' : 'invalid';

  let offset = 30;
  let animationHeader = false;
  let frames = 0;
  while (offset + 8 <= b.length) {
    const chunk = ascii(b, offset, offset + 4);
    const length = u32le(b, offset + 4);
    const payload = offset + 8;
    const end = payload + length;
    offset = end + (length % 2);
    if (offset > b.length || chunk === 'VP8X' || chunk === 'VP8 ' || chunk === 'VP8L') return 'invalid';
    if (chunk === 'ANIM') {
      if (animationHeader || length !== 6) return 'invalid';
      animationHeader = true;
    } else if (chunk === 'ANMF') {
      if (!animationHeader || length < 16) return 'invalid';
      const width = u24le(b, payload + 6) + 1, height = u24le(b, payload + 9) + 1;
      if (2 * u24le(b, payload) + width > size.width || 2 * u24le(b, payload + 3) + height > size.height
        || !webpFrame(b, payload + 16, end, { width, height })) return 'invalid';
      frames++;
    }
  }
  return offset === b.length && frames > 0 ? 'animated' : 'invalid';
}

function jpegFrames(b: Uint8Array, size: Dimensions): ImageFrames {
  let offset = 2;
  let foundFrame = false;
  let foundScan = false;
  let scanning = false;
  while (offset < b.length) {
    // Entropy data may contain FF00 stuffing and restart markers. Only an
    // unstuffed marker can terminate a scan, including in progressive JPEGs.
    if (scanning) offset = b.indexOf(0xff, offset);
    if (offset < 0 || b[offset++] !== 0xff) return 'invalid';
    while (b[offset] === 0xff) offset++;
    const marker = b[offset++];
    if (scanning && (marker === 0 || (marker >= 0xd0 && marker <= 0xd7))) continue;
    if (marker === 0xd9) return offset === b.length && foundScan ? 'single' : 'invalid';
    if (marker === 0x01) continue;
    if (marker < 0xc0 || marker === 0xd8 || (marker >= 0xd0 && marker <= 0xd7) || offset + 2 > b.length) return 'invalid';
    const length = u16be(b, offset);
    if (length < 2 || offset + length > b.length) return 'invalid';
    if (jpegStartOfFrame(marker)) {
      if (foundFrame || length < 11 || u16be(b, offset + 3) !== size.height || u16be(b, offset + 5) !== size.width) return 'invalid';
      foundFrame = true;
    }
    scanning = marker === 0xda;
    if (scanning) {
      if (!foundFrame || length < 8) return 'invalid';
      foundScan = true;
    }
    offset += length;
  }
  return 'invalid';
}

/** Check container framing and animation without decoding compressed pixels. */
export function mediaFrames(b: Uint8Array, mimeType: string, size: Dimensions): ImageFrames {
  if (mimeType === 'image/gif') return gifFrames(b, size);
  if (mimeType === 'image/webp') return webpFrames(b, size);
  if (mimeType === 'image/jpeg') return jpegFrames(b, size);
  if (mimeType === 'image/png') {
    let declaredFrames = 0;
    let frames = 0;
    let nextSequence = 0;
    let frameData: 'IDAT' | 'fdAT' | undefined;
    let frameHasData = false;
    let idat: 'before' | 'open' | 'closed' = 'before';
    let imageData = false;
    for (let offset = 8; offset + 12 <= b.length;) {
      const length = u32be(b, offset);
      const chunk = ascii(b, offset + 4, offset + 8);
      if (chunk === 'IHDR' && (offset !== 8 || length !== 13)) return 'invalid';
      const payload = offset + 8;
      offset = payload + length + 4;
      if (offset > b.length) return 'invalid';
      if (idat === 'open' && chunk !== 'IDAT') idat = 'closed';
      if (chunk === 'acTL') {
        if (length !== 8 || declaredFrames || idat !== 'before') return 'invalid';
        declaredFrames = u32be(b, payload);
        if (!declaredFrames) return 'invalid';
      } else if (chunk === 'fcTL') {
        if (length !== 26 || frames >= declaredFrames || (frameData && !frameHasData) || u32be(b, payload) !== nextSequence) return 'invalid';
        nextSequence++;
        const width = u32be(b, payload + 4), height = u32be(b, payload + 8);
        const x = u32be(b, payload + 12), y = u32be(b, payload + 16);
        if (!width || !height || x + width > size.width || y + height > size.height) return 'invalid';
        // Only a frame defined before the default image uses its IDAT stream.
        if (idat === 'before' && (x || y || width !== size.width || height !== size.height)) return 'invalid';
        frameData = idat === 'before' ? 'IDAT' : 'fdAT';
        frameHasData = false;
        frames++;
      } else if (chunk === 'fdAT') {
        if (length < 4 || frameData !== 'fdAT' || u32be(b, payload) !== nextSequence) return 'invalid';
        nextSequence++;
        if (length > 4) frameHasData = true;
      } else if (chunk === 'IDAT') {
        if (declaredFrames && idat === 'closed') return 'invalid';
        idat = 'open';
        if (length > 0) {
          imageData = true;
          if (frameData === 'IDAT') frameHasData = true;
        }
      } else if (chunk === 'IEND') {
        if (length !== 0 || offset !== b.length || !imageData) return 'invalid';
        if (!declaredFrames) return 'single';
        return frames === declaredFrames && frameHasData ? 'animated' : 'invalid';
      }
    }
  }
  return 'invalid';
}

// ── File chips ──────────────────────────────────────────────────────────────

/** Text previews stop after this many bytes. */
export const CHAT_FILE_PREVIEW_TEXT_MAX_BYTES = 512 * 1024;
/** Video and audio previews play from a data: URL (the CSP allows no blob: media), so they stop at this size. */
export const CHAT_FILE_PREVIEW_MEDIA_MAX_BYTES = 16 * 1024 * 1024;
/** PDF previews are read whole and rendered by pdf.js in the renderer, so they stop at this size. */
export const CHAT_FILE_PREVIEW_PDF_MAX_BYTES = 16 * 1024 * 1024;

export type ChatFileKind = 'text' | 'image' | 'video' | 'audio' | 'pdf' | 'zip' | 'other';

/**
 * Why a mentioned path has no chip: nothing there, a folder, something that
 * isn't a regular file (a FIFO or device), or a file that can't be opened.
 */
export type ChatFileUnavailable = 'missing' | 'folder' | 'not-a-file' | 'unreadable';

/** What main confirmed about a path an agent mentioned. Paths it can't show carry `exists: false` and why. */
export interface ChatFileInfo {
  /** The path as asked (the agent's text). */
  path: string;
  exists: boolean;
  kind?: ChatFileKind;
  size?: number;
  name?: string;
  /** Too large for its preview (it still opens in Files). */
  tooLarge?: boolean;
  /** Set when `exists` is false. */
  reason?: ChatFileUnavailable;
}

/** A file's preview: text, or bytes for an image or player; otherwise only what it is. */
export interface ChatFilePreview {
  kind: ChatFileKind;
  name: string;
  size: number;
  text?: string;
  /** The text stops before the end of the file. */
  truncated?: boolean;
  mimeType?: string;
  data?: Uint8Array;
  /** Too large to preview here; open it in Files instead. */
  tooLarge?: boolean;
  /** ZIP listings contain directory metadata only, never data/extracted entries. */
  entries?: ZipListingPreview['entries'];
  entryCount?: number;
  caps?: ZipListingPreview['caps'];
}

// ── Local images in agent markdown (#2422) ──────────────────────────────────

/** Why a local markdown image isn't shown. */
export type ChatLocalImageDenial = 'missing' | 'unsupported' | 'too-large' | 'unavailable';

/** A local markdown image stored as media, or why it wasn't. */
export type ChatLocalImageResult =
  | { ok: true; mediaRef: string; mimeType: string; width?: number; height?: number }
  | { ok: false; reason: ChatLocalImageDenial };
