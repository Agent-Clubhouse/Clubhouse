import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { describe, expect, it } from 'vitest';
import { EXACT_IDENTITY_PREFIX, exactStats, isExactStats, legacyStatMs, legacyStatNumber, matchesRecordedIdentity } from './exact-stats';

describe('exact stats (#5017)', () => {
  it('rounds 64-bit IDs the way Number Stats do, including IDs stored as negative int64', () => {
    expect(legacyStatNumber(2n ** 60n)).toBe(legacyStatNumber(2n ** 60n + 1n));
    expect(legacyStatNumber(2n ** 53n + 1n)).toBe(2 ** 53);
    // Bigint Stats hold libuv's unsigned fields as signed int64; Number Stats hold the unsigned value.
    expect(legacyStatNumber(-1n)).toBe(2 ** 64);
    expect(legacyStatNumber(-(2n ** 63n))).toBe(2 ** 63);
  });
  it('formats timestamps as seconds * 1e3 + nanoseconds / 1e6', () => {
    expect(legacyStatMs(1_765_000_000_123_456_789n)).toBe(1_765_000_000 * 1e3 + 123_456_789 / 1e6);
    expect(legacyStatMs(0n)).toBe(0);
    expect(legacyStatMs(-1n)).toBe(-1 * 1e3 + 999_999_999 / 1e6);
  });
  it('matches real Number Stats for files and directories', () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'exact-stats-'));
    try {
      const file = path.join(directory, 'file'); fs.writeFileSync(file, 'x');
      for (const name of [directory, file]) {
        const number = fs.lstatSync(name), derived = exactStats(fs.lstatSync(name, { bigint: true }));
        for (const key of ['dev', 'ino', 'mode', 'nlink', 'uid', 'gid', 'rdev', 'size', 'mtimeMs', 'ctimeMs', 'birthtimeMs'] as const) expect(derived[key], key).toBe(number[key]);
        expect(derived.isDirectory()).toBe(number.isDirectory());
        expect(derived.mtime.getTime()).toBe(number.mtime.getTime());
        expect(isExactStats(derived)).toBe(true);
        expect(isExactStats(number)).toBe(false);
      }
    } finally { fs.rmSync(directory, { recursive: true, force: true }); }
  });
  it('compares marked records exactly, unmarked records by legacy formatting, and refuses anything else', () => {
    const exact = `${EXACT_IDENTITY_PREFIX}1:1152921504606846977:5`, legacy = '1:1152921504606846976:0.000005';
    expect(matchesRecordedIdentity(exact, exact, legacy)).toBe(true);
    expect(matchesRecordedIdentity(legacy, exact, legacy)).toBe(true);
    expect(matchesRecordedIdentity(`${EXACT_IDENTITY_PREFIX}1:1152921504606846976:5`, exact, legacy)).toBe(false);
    expect(matchesRecordedIdentity(`${EXACT_IDENTITY_PREFIX}${legacy}`, exact, legacy)).toBe(false);
    for (const recorded of ['', EXACT_IDENTITY_PREFIX, 'other', undefined, null, 7, {}]) expect(matchesRecordedIdentity(recorded, exact, legacy)).toBe(false);
  });
});
