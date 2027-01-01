import type { BigIntStats } from 'fs';

/** Only positive bigint device/inode values are usable identity evidence. */
export interface ExactFileIdentity {
  readonly dev: bigint;
  readonly ino: bigint;
}

function available(value: unknown): value is ExactFileIdentity {
  if (!value || typeof value !== 'object') return false;
  const identity = value as Partial<ExactFileIdentity>;
  return typeof identity.dev === 'bigint' && identity.dev > 0n
    && typeof identity.ino === 'bigint' && identity.ino > 0n;
}

/** Missing, mixed, zero and Number identities never compare as the same file. */
export function sameExactFileIdentity(left: unknown, right: unknown): boolean {
  return available(left) && available(right) && left.dev === right.dev && left.ino === right.ino;
}

/**
 * Whether a directory above the one being read stayed in place. Call it as well as comparing device and inode.
 * Adding or removing an unrelated entry moves mtime and ctime together, which is ordinary in `/tmp` or a home
 * folder. A ctime that moves alone means the directory itself was renamed (even if put back) or had its access changed.
 */
export function ancestorStayedInPlace(before: BigIntStats, after: BigIntStats): boolean {
  return after.isDirectory() && before.mode === after.mode
    && (before.ctimeNs === after.ctimeNs || before.mtimeNs !== after.mtimeNs);
}

/** Keep ordinary numeric timestamp DTOs, including their sub-millisecond part. */
export function statTimeMilliseconds(nanoseconds: bigint): number {
  return Number(nanoseconds / 1_000_000_000n) * 1000 + Number(nanoseconds % 1_000_000_000n) / 1_000_000;
}
