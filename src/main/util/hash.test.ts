import { createHash } from 'crypto';
import { describe, expect, it } from 'vitest';
import { sha256Hex } from './hash';

describe('sha256Hex', () => {
  it('matches known FIPS 180-4 SHA-256 test vectors', () => {
    expect(sha256Hex('')).toBe('e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
    expect(sha256Hex('abc')).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  });

  it('produces byte-identical digests for UTF-8 strings, Buffers, and Uint8Arrays', () => {
    const sample = 'café 🚀 — Clubhouse\n\0bytes';
    const expected = createHash('sha256').update(sample, 'utf8').digest('hex');
    const buf = Buffer.from(sample, 'utf8');
    const u8 = new TextEncoder().encode(sample);

    expect(sha256Hex(sample)).toBe(expected);
    expect(sha256Hex(buf)).toBe(expected);
    expect(sha256Hex(u8)).toBe(expected);
  });

  it('hashes only the slice of a Uint8Array subarray with a non-zero byteOffset', () => {
    const backing = new Uint8Array([0x00, 0x61, 0x62, 0x63, 0xff]);
    const slice = backing.subarray(1, 4);
    expect(sha256Hex(slice)).toBe(sha256Hex('abc'));
    expect(sha256Hex(slice)).toBe(sha256Hex(Buffer.from([0x61, 0x62, 0x63])));
  });

  it('hashes arbitrary non-UTF-8 binary bytes consistently across Buffer and Uint8Array', () => {
    const raw = [0xff, 0xfe, 0x00, 0x80, 0x81, 0xde, 0xad, 0xbe, 0xef];
    const buf = Buffer.from(raw);
    const u8 = new Uint8Array(raw);
    const expected = createHash('sha256').update(buf).digest('hex');

    expect(sha256Hex(buf)).toBe(expected);
    expect(sha256Hex(u8)).toBe(expected);
  });
});
