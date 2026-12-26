import { describe, expect, it } from 'vitest';
import {
  hasForbiddenAnnexDeviceNameChars,
  isForbiddenAnnexDeviceNameCode,
  normalizeAnnexDeviceName,
  sanitizeAnnexDeviceName,
} from './annex-device-name';

describe('Annex device names', () => {
  it.each([
    ['ASCII controls', 0x00, 0x1f],
    ['DEL and C1 controls', 0x7f, 0x9f],
    ['Arabic letter mark', 0x061c, 0x061c],
    ['zero-width space', 0x200b, 0x200b],
    ['direction marks', 0x200e, 0x200f],
    ['line separators and bidi embeddings/overrides', 0x2028, 0x202e],
    ['bidi isolates', 0x2066, 0x2069],
    ['BOM', 0xfeff, 0xfeff],
  ] as const)('rejects %s on rename and strips them from projections', (_, first, last) => {
    for (let code: number = first; code <= last; code++) {
      const name = 'A' + String.fromCharCode(code) + 'B';
      expect(isForbiddenAnnexDeviceNameCode(code), code.toString(16)).toBe(true);
      expect(normalizeAnnexDeviceName(name)).toBeNull();
      expect(sanitizeAnnexDeviceName(name)).toBe('AB');
    }
  });

  it('keeps joiners and emoji intact and trims only on rename', () => {
    const name = 'می\u200cروم 👩\u200d💻';
    expect(hasForbiddenAnnexDeviceNameChars(name)).toBe(false);
    expect(normalizeAnnexDeviceName('  ' + name + ' ')).toBe(name);
    expect(sanitizeAnnexDeviceName('  ' + name + ' ')).toBe('  ' + name + ' ');
  });

  it('rejects malformed pairs but preserves text after a lone surrogate in a projection', () => {
    for (const name of ['A\ud800B', 'A\udbffB', 'A\udc00B', 'A\udfffB']) {
      expect(hasForbiddenAnnexDeviceNameChars(name)).toBe(true);
      expect(normalizeAnnexDeviceName(name)).toBeNull();
      expect(sanitizeAnnexDeviceName(name)).toBe('AB');
    }
    expect(normalizeAnnexDeviceName('A\ud800')).toBeNull();
    expect(sanitizeAnnexDeviceName('\ud800🙂\udfff')).toBe('🙂');
  });

  it('rejects invalid rename inputs before trimming', () => {
    for (const value of [null, 42, '', '   ', '\tname', 'name\ufeff']) {
      expect(normalizeAnnexDeviceName(value)).toBeNull();
    }
    expect(sanitizeAnnexDeviceName(null)).toBe('');
  });

  it('accepts both ends of the surrogate pair range at the 200-code-unit limit', () => {
    const full = String.fromCodePoint(0x10000, 0x10ffff).repeat(50);
    expect(normalizeAnnexDeviceName(full)).toBe(full);
    expect(normalizeAnnexDeviceName(' ' + full)).toBeNull();
    expect(sanitizeAnnexDeviceName(full + '!')).toBe(full);
  });

  it('projects a prefix without splitting a pair or filling its slot from later text', () => {
    const prefix = 'x'.repeat(199);
    expect(sanitizeAnnexDeviceName(prefix + '🙂y')).toBe(prefix);
    expect(sanitizeAnnexDeviceName(prefix + '\0yz')).toBe(prefix + 'y');
  });
});
