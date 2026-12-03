import { expect, it, vi } from 'vitest';
import fixture from '../../../test/fixtures/annex-mobile/received-artifact-previews-v1.json';
import { ZIP_LISTING_CAPS } from '../../shared/received-artifact-previews';
import { isZipHeader, readZipListing, ZipPreviewError } from './zip-preview';

const regular = fixture.zipCases.find(row => row.name === 'regular')!;
const bytes = Buffer.from(regular.source.base64, 'base64');
const source = (body = bytes, overrides: Partial<Parameters<typeof readZipListing>[0]> = {}) => ({
  name: overrides.name ?? regular.source.name, size: overrides.size ?? body.length,
  read: vi.fn(overrides.read ?? (async (offset: number, length: number) => body.subarray(offset, offset + length))), current: overrides.current ?? vi.fn(),
});
it.each(fixture.zipCases)('matches the public $name directory-only fixture', async sample => {
  const body = Buffer.from(sample.source.base64, 'base64'), input = source(body, { name: sample.source.name });
  expect(isZipHeader(body)).toBe(true);
  if (sample.response.status === 422) {
    await expect(readZipListing(input)).rejects.toMatchObject({ reason: (sample.response.json as { reason?: string }).reason });
  } else expect(await readZipListing(input)).toEqual(sample.response.json);
  expect(input.read.mock.calls.every(([, length]) => length <= ZIP_LISTING_CAPS.maxCentralDirectoryBytes)).toBe(true);
});

it('reads a large archive through bounded ranges, without allocating or reading its compressed contents', async () => {
  const end = bytes.length - 22, oldOffset = bytes.readUInt32LE(end + 16), directory = bytes.subarray(oldOffset, end);
  const directoryOffset = 0x80000000, movedEnd = Buffer.from(bytes.subarray(end)); movedEnd.writeUInt32LE(directoryOffset, 16);
  const pieces = [{ at: 0, value: bytes.subarray(0, oldOffset) }, { at: directoryOffset, value: directory }, { at: directoryOffset + directory.length, value: movedEnd }];
  const size = directoryOffset + directory.length + movedEnd.length;
  const input = source(bytes, { size, read: vi.fn(async (offset, length) => {
    const result = Buffer.alloc(length);
    for (const piece of pieces) {
      const from = Math.max(offset, piece.at), to = Math.min(offset + length, piece.at + piece.value.length);
      if (to > from) piece.value.copy(result, from - offset, from - piece.at, to - piece.at);
    }
    return result;
  }) });
  const result = await readZipListing(input);
  expect(result).toEqual({ ...regular.response.json, size });
  expect(input.read.mock.calls.reduce((total, [, length]) => total + length, 0)).toBeLessThanOrEqual(directory.length + 65557 + 4);
  expect(input.read.mock.calls.slice(1).every(([offset]) => offset >= size - 65557)).toBe(true);
});

it.each([
  ['multi-disk', (body: Buffer) => body.writeUInt16LE(1, body.length - 22 + 4), 'malformed'],
  ['directory size admission', (body: Buffer) => body.writeUInt32LE(ZIP_LISTING_CAPS.maxCentralDirectoryBytes + 1, body.length - 22 + 12), 'bounds_exceeded'],
  ['out-of-file directory', (body: Buffer) => body.writeUInt32LE(body.length, body.length - 22 + 16), 'malformed'],
  ['ZIP64 end record with ordinary trailing counters', (body: Buffer) => body.writeUInt32LE(0x06064b50, 0), 'zip64_unsupported'],
  ['ZIP64 offset sentinel', (body: Buffer) => body.writeUInt32LE(0xffffffff, body.length - 22 + 16), 'zip64_unsupported'],
  ['record count mismatch', (body: Buffer) => body.writeUInt16LE(1, body.length - 22 + 10), 'malformed'],
  ['AES method without a trustworthy flag', (body: Buffer) => body.writeUInt16LE(99, body.readUInt32LE(body.length - 6) + 10), 'encrypted'],
  ['entry expansion bound', (body: Buffer) => body.writeUInt32LE(ZIP_LISTING_CAPS.maxTotalUncompressedBytes + 1, body.readUInt32LE(body.length - 6) + 24), 'bounds_exceeded'],
] as const)('refuses %s before exposing a partial listing', async (_name, mutate, reason) => {
  const body = Buffer.from(bytes); mutate(body);
  await expect(readZipListing(source(body))).rejects.toMatchObject({ reason });
});

it('does not turn a short read or a retired authority into a listing, and releases admission afterward', async () => {
  await expect(readZipListing(source(bytes, { read: async () => new Uint8Array() }))).rejects.toBeInstanceOf(ZipPreviewError);
  let active = true;
  await expect(readZipListing(source(bytes, { current: () => { if (!active) throw new Error('authority_retired'); },
    read: async (offset, length) => { active = false; return bytes.subarray(offset, offset + length); } }))).rejects.toThrow('authority_retired');
  expect(await readZipListing(source())).toMatchObject({ kind: 'zip', entryCount: 2 });
});

it('refuses a third concurrent reader without a waiting queue and releases both original admissions', async () => {
  const release: Array<() => void> = [];
  const held = () => source(bytes, { read: vi.fn(async (offset, length) => {
    if (offset === 0 && length === 4) await new Promise<void>(resolve => release.push(resolve));
    return bytes.subarray(offset, offset + length);
  }) });
  const one = readZipListing(held()), two = readZipListing(held());
  expect(release).toHaveLength(2);
  await expect(readZipListing(source())).rejects.toThrow('preview_busy');
  release.forEach(done => done()); await Promise.all([one, two]);
  expect(await readZipListing(source())).toMatchObject({ kind: 'zip' });
});
