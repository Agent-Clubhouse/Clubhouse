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

/** Query offers must be canonical and unambiguous; absence alone means legacy. */
export function snapshotVersionsFromQuery(query: URLSearchParams): SnapshotVersions | null | undefined {
  const mins = query.getAll('snapshotMin'), maxes = query.getAll('snapshotMax');
  if (!mins.length && !maxes.length) return undefined;
  if (mins.length !== 1 || maxes.length !== 1 || !/^[1-9][0-9]{0,15}$/.test(mins[0]) || !/^[1-9][0-9]{0,15}$/.test(maxes[0])) return null;
  return parseSnapshotVersions({ min: Number(mins[0]), max: Number(maxes[0]) });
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

/**
 * The `error` frame code a host sends when a connection's first snapshot cannot go out.
 * On the wire it travels in the payload's `message` field, which for these frames is a
 * fixed code, never prose; readers decode it here instead of comparing text (#4524).
 */
export type SnapshotErrorFrameCode = 'snapshot_failed';
const SNAPSHOT_ERROR_FRAME_CODES: ReadonlySet<unknown> = new Set<SnapshotErrorFrameCode>(['snapshot_failed']);

export function snapshotErrorFramePayload(code: SnapshotErrorFrameCode): { message: SnapshotErrorFrameCode } {
  return { message: code };
}

/** The typed snapshot code an `error` frame payload carries, or undefined for any other error frame. */
export function readSnapshotErrorFrameCode(payload: unknown): SnapshotErrorFrameCode | undefined {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return undefined;
  const code: unknown = Object.prototype.hasOwnProperty.call(payload, 'message') ? (payload as Record<string, unknown>).message : undefined;
  return SNAPSHOT_ERROR_FRAME_CODES.has(code) ? code as SnapshotErrorFrameCode : undefined;
}
