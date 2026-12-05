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

/** Keep ordinary numeric timestamp DTOs, including their sub-millisecond part. */
export function statTimeMilliseconds(nanoseconds: bigint): number {
  return Number(nanoseconds / 1_000_000_000n) * 1000 + Number(nanoseconds % 1_000_000_000n) / 1_000_000;
}
