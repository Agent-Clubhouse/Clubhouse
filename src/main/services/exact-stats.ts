/**
 * Exact file identities from one bigint stat (#5017).
 *
 * Number Stats round 64-bit device and file IDs to doubles, so two directories can share
 * one Number identity on Windows. New records store an exact identity with the format
 * marker below. Records without the marker were written by older builds; they are
 * compared against the same Number formatting those builds used, derived from the same
 * bigint stat, so a legacy comparison refuses and accepts exactly what it did before.
 */
import { Stats, type BigIntStats } from 'fs';

export const EXACT_IDENTITY_PREFIX = 'bigint:';

/** Number-valued Stats derived from, and carrying, one bigint stat. */
export type ExactStats = Stats & { readonly exact: BigIntStats };

const NS_PER_SECOND = 1_000_000_000n;

/**
 * Node fills Number Stats from libuv's unsigned 64-bit fields as doubles, while bigint
 * Stats hold the same bits as signed 64-bit values. Reinterpret as unsigned, then round.
 */
export function legacyStatNumber(value: bigint): number {
  return Number(BigInt.asUintN(64, value));
}

/** Node's Number timestamp: seconds * 1e3 + nanoseconds / 1e6, both as doubles. */
export function legacyStatMs(ns: bigint): number {
  let seconds = ns / NS_PER_SECOND;
  let nanoseconds = ns % NS_PER_SECOND;
  if (nanoseconds < 0n) { nanoseconds += NS_PER_SECOND; seconds -= 1n; }
  return Number(seconds) * 1e3 + Number(nanoseconds) / 1e6;
}

/** The Number Stats Node would have returned for the same stat call. */
export function exactStats(exact: BigIntStats): ExactStats {
  return Object.assign(Object.create(Stats.prototype) as Stats, {
    dev: legacyStatNumber(exact.dev), ino: legacyStatNumber(exact.ino), mode: legacyStatNumber(exact.mode),
    nlink: legacyStatNumber(exact.nlink), uid: legacyStatNumber(exact.uid), gid: legacyStatNumber(exact.gid),
    rdev: legacyStatNumber(exact.rdev), size: legacyStatNumber(exact.size), blksize: legacyStatNumber(exact.blksize),
    blocks: legacyStatNumber(exact.blocks),
    atimeMs: legacyStatMs(exact.atimeNs), mtimeMs: legacyStatMs(exact.mtimeNs),
    ctimeMs: legacyStatMs(exact.ctimeNs), birthtimeMs: legacyStatMs(exact.birthtimeNs),
    exact,
  });
}

export function isExactStats(value: unknown): value is ExactStats {
  return value instanceof Stats && typeof (value as Partial<ExactStats>).exact?.ino === 'bigint';
}

/** Marked identities compare exactly; unmarked (legacy) ones compare as older builds did. */
export function matchesRecordedIdentity(recorded: unknown, exact: string, legacy: string): boolean {
  if (typeof recorded !== 'string' || !recorded) return false;
  return recorded === (recorded.startsWith(EXACT_IDENTITY_PREFIX) ? exact : legacy);
}
