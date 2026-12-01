export interface SnapshotVersions { min: number; max: number }

/** Only implemented wire shapes belong here. A bump must retain an encoder/decoder
 * for the floor before widening this range; adjacency alone proves nothing. */
export const SNAPSHOT_VERSIONS: Readonly<SnapshotVersions> = { min: 2, max: 2 };
export const LEGACY_SNAPSHOT_VERSION = 2;

export function parseSnapshotVersions(raw: unknown): SnapshotVersions | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const { min, max } = raw as SnapshotVersions;
  return Number.isSafeInteger(min) && min > 0 && Number.isSafeInteger(max) && max >= min ? { min, max } : null;
}

/** Highest mutually implemented shape. An absent offer denotes the shipped v2 peer. */
export function negotiateSnapshotVersion(remote: unknown, local: SnapshotVersions = SNAPSHOT_VERSIONS): number | null {
  const range = remote === undefined ? { min: LEGACY_SNAPSHOT_VERSION, max: LEGACY_SNAPSHOT_VERSION } : parseSnapshotVersions(remote);
  if (!range) return null;
  const selected = Math.min(local.max, range.max);
  return selected >= Math.max(local.min, range.min) ? selected : null;
}

export function acceptsSnapshotVersion(version: unknown, remote?: unknown): boolean {
  return Number.isSafeInteger(version) && version === negotiateSnapshotVersion(remote);
}

export function snapshotVersionProblem(remote: unknown): 'incompatible' | 'incompatible-local' | 'incompatible-remote' {
  const range = parseSnapshotVersions(remote);
  if (!range) return 'incompatible';
  if (range.min > SNAPSHOT_VERSIONS.max) return 'incompatible-local';
  if (range.max < SNAPSHOT_VERSIONS.min) return 'incompatible-remote';
  return 'incompatible';
}
