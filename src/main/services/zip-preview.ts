/** Bounded directory inspection only. Never inflate, extract or resolve an entry name. */
import { ZIP_LISTING_CAPS as CAPS, type ZipListingPreview, type ZipPreviewEntry, type ZipPreviewRefusalReason } from '../../shared/received-artifact-previews';

export class ZipPreviewError extends Error {
  constructor(readonly reason: ZipPreviewRefusalReason) { super('zip_preview_unavailable'); }
}
export class ZipPreviewBusyError extends Error {
  constructor() { super('preview_busy'); }
}
const refuse = (reason: ZipPreviewRefusalReason = 'malformed'): never => { throw new ZipPreviewError(reason); };
const ensure = (condition: boolean, reason: ZipPreviewRefusalReason = 'malformed') => { if (!condition) refuse(reason); };
const u16 = (bytes: Uint8Array, offset: number): number => {
  ensure(offset >= 0 && offset + 2 <= bytes.length);
  return new DataView(bytes.buffer, bytes.byteOffset + offset, 2).getUint16(0, true);
};
const u32 = (bytes: Uint8Array, offset: number): number => {
  ensure(offset >= 0 && offset + 4 <= bytes.length);
  return new DataView(bytes.buffer, bytes.byteOffset + offset, 4).getUint32(0, true);
};
export function isZipHeader(bytes: Uint8Array): boolean {
  return bytes.length >= 4 && bytes[0] === 0x50 && bytes[1] === 0x4b
    && (bytes[2] === 3 && bytes[3] === 4 || bytes[2] === 5 && bytes[3] === 6
      || bytes[2] === 6 && bytes[3] === 6 || bytes[2] === 7 && bytes[3] === 8);
}
const decodeName = (bytes: Uint8Array, utf8: boolean): string => {
  ensure(bytes.length > 0 && bytes.length <= CAPS.maxNameBytes, 'bounds_exceeded');
  if (!utf8 && bytes.some(value => value >= 128)) return refuse('unsupported_encoding');
  let name: string;
  try { name = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes); }
  catch { /* telemetry-exempt: names are private display text, never reflected in an error. */ return refuse('unsupported_encoding'); }
  ensure(!Array.from(name).some(character => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127));
  return name;
};
let active = 0;
export interface ZipPreviewSource {
  name: string; size: number;
  /** Exact bounded range from an already-authorized, identity-pinned regular file. */
  read(offset: number, length: number): Promise<Uint8Array>;
  current(): void;
}

export async function readZipListing(source: ZipPreviewSource): Promise<ZipListingPreview> {
  source.current();
  if (active >= 2) throw new ZipPreviewBusyError();
  active++;
  try {
    ensure(Number.isSafeInteger(source.size) && source.size >= 22);
    const read = async (offset: number, length: number) => {
      ensure(Number.isSafeInteger(offset) && offset >= 0 && Number.isSafeInteger(length) && length > 0
        && length <= CAPS.maxCentralDirectoryBytes && offset + length <= source.size);
      source.current(); const bytes = await source.read(offset, length); source.current();
      ensure(bytes.length === length); return bytes;
    };
    const head = await read(0, 4);
    ensure(isZipHeader(head) && u32(head, 0) !== 0x08074b50);
    if (u32(head, 0) === 0x06064b50) return refuse('zip64_unsupported');
    const tailStart = Math.max(0, source.size - 22 - 65535), tail = await read(tailStart, source.size - tailStart);
    let end = -1;
    for (let offset = tail.length - 22; offset >= 0; offset--) {
      if (u32(tail, offset) === 0x06054b50 && offset + 22 + u16(tail, offset + 20) === tail.length) { end = offset; break; }
    }
    ensure(end >= 0);
    const disk = u16(tail, end + 4), directoryDisk = u16(tail, end + 6), onDisk = u16(tail, end + 8), count = u16(tail, end + 10);
    const directoryBytes = u32(tail, end + 12), directoryOffset = u32(tail, end + 16), endOffset = tailStart + end;
    if (count === 0xffff || onDisk === 0xffff || disk === 0xffff || directoryDisk === 0xffff
      || directoryBytes === 0xffffffff || directoryOffset === 0xffffffff
      || end >= 20 && u32(tail, end - 20) === 0x07064b50) return refuse('zip64_unsupported');
    ensure(disk === 0 && directoryDisk === 0 && onDisk === count);
    ensure(count <= CAPS.maxDirectoryEntries && directoryBytes <= CAPS.maxCentralDirectoryBytes, 'bounds_exceeded');
    ensure(directoryOffset + directoryBytes === endOffset && directoryBytes >= 46 * count);
    if (count === 0) {
      ensure(directoryBytes === 0); source.current();
      return { kind: 'zip', name: source.name, size: source.size, mimeType: 'application/zip', entries: [], entryCount: 0, truncated: false, caps: CAPS };
    }
    const directory = await read(directoryOffset, directoryBytes), entries: ZipPreviewEntry[] = [];
    let offset = 0, totalUncompressed = 0, totalCompressed = 0;
    for (let index = 0; index < count; index++) {
      if (index % 64 === 0) source.current();
      ensure(offset + 46 <= directory.length && u32(directory, offset) === 0x02014b50);
      const flags = u16(directory, offset + 8), compressedSize = u32(directory, offset + 20), uncompressedSize = u32(directory, offset + 24);
      const nameBytes = u16(directory, offset + 28), extraBytes = u16(directory, offset + 30), commentBytes = u16(directory, offset + 32);
      const entryDisk = u16(directory, offset + 34), attributes = u32(directory, offset + 38), localOffset = u32(directory, offset + 42);
      const next = offset + 46 + nameBytes + extraBytes + commentBytes;
      ensure(next <= directory.length);
      if (compressedSize === 0xffffffff || uncompressedSize === 0xffffffff || localOffset === 0xffffffff || entryDisk === 0xffff) return refuse('zip64_unsupported');
      ensure(entryDisk === 0);
      if (flags & (1 | 0x40 | 0x2000) || u16(directory, offset + 10) === 99) return refuse('encrypted');
      const extraEnd = offset + 46 + nameBytes + extraBytes;
      for (let extra = offset + 46 + nameBytes; extra < extraEnd;) {
        ensure(extra + 4 <= extraEnd);
        const kind = u16(directory, extra), length = u16(directory, extra + 2);
        ensure(extra + 4 + length <= extraEnd);
        if (kind === 0x0001) return refuse('zip64_unsupported');
        if (kind === 0x9901) return refuse('encrypted');
        extra += 4 + length;
      }
      ensure(localOffset + 30 <= directoryOffset && compressedSize <= directoryOffset - localOffset - 30);
      totalUncompressed += uncompressedSize; totalCompressed += compressedSize;
      ensure(Number.isSafeInteger(totalUncompressed) && totalUncompressed <= CAPS.maxTotalUncompressedBytes
        && Number.isSafeInteger(totalCompressed) && totalCompressed <= source.size
        && (uncompressedSize === 0 || compressedSize > 0 && uncompressedSize <= compressedSize * CAPS.maxCompressionRatio), 'bounds_exceeded');
      const name = decodeName(directory.subarray(offset + 46, offset + 46 + nameBytes), !!(flags & 0x800));
      if (entries.length < CAPS.maxEntries) entries.push({ name, compressedSize, uncompressedSize,
        isDirectory: name.endsWith('/') || !!(attributes & 0x10) || (attributes >>> 16 & 0xf000) === 0x4000 });
      offset = next;
    }
    ensure(offset === directory.length); source.current();
    return { kind: 'zip', name: source.name, size: source.size, mimeType: 'application/zip', entries, entryCount: count, truncated: count > entries.length, caps: CAPS };
  } finally { active--; }
}
