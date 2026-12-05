import type { Stats, BigIntStats } from 'node:fs';

/** Synthetic high-bit ids only; this is portable fixture evidence, not an NTFS run. */
export const SYNTHETIC_FILE_ID = 2n ** 60n;
export type IdentityDifference = 'dev' | 'ino';
export function syntheticFileIdentity(difference: IdentityDifference, changed: boolean) {
  return { dev: SYNTHETIC_FILE_ID + (changed && difference === 'dev' ? 1n : 0n),
    ino: SYNTHETIC_FILE_ID + (changed && difference === 'ino' ? 1n : 0n) };
}

/** Honor the requested stat representation; all observed timestamps are equal. */
export function syntheticFileStat<T extends Stats | BigIntStats>(stat: T, identity: { dev: bigint; ino: bigint }): T {
  const bigint = typeof stat.ino === 'bigint', ns = 1_700_000_000_000_000_000n;
  const ms = bigint ? ns / 1_000_000n : Number(ns / 1_000_000n);
  return Object.assign(stat, { dev: bigint ? identity.dev : Number(identity.dev), ino: bigint ? identity.ino : Number(identity.ino),
    mtimeMs: ms, ctimeMs: ms, atimeMs: ms, birthtimeMs: ms,
    ...(bigint && { mtimeNs: ns, ctimeNs: ns, atimeNs: ns, birthtimeNs: ns }) });
}
