/** Where canvases are kept in plugin storage, and reading one copy of them without taking a passing failure for "nothing saved". */
import type { ScopedStorage } from '../../../../shared/plugin-types';
import { ATTR } from '../../../telemetry';
import type { Classification } from '../../../telemetry/facade';
import { normalizeCanvasInstance } from './canvas-store-state';
import type { CanvasInstance } from './canvas-types';

export type CanvasLoadResult = Parameters<typeof ATTR.canvasLoadResult>[0];

/** Unreadable and failed loads leave the canvas unloaded with saves blocked: errors. */
export function canvasLoadOutcome(result: CanvasLoadResult): Classification {
  if (result === 'unreadable') return { error: 'canvas_unreadable' };
  if (result === 'failed') return { error: 'canvas_load_failed' };
  return 'ok';
}

export const STORAGE_KEY_INSTANCES = 'canvas-instances';
// Last-good backup of the instances written alongside the primary (see
// saveCanvas / loadCanvas). Guards against the primary file being torn by a
// crash mid-write, which otherwise loads as an empty canvas and gets
// overwritten on the next autosave — silently destroying all cards.
export const STORAGE_KEY_INSTANCES_BACKUP = 'canvas-instances-backup';
// When hydration has to drop malformed records, the raw on-disk value is
// copied to `canvas-instances-recovery-<epoch ms>` before the first save
// replaces the primary and backup with the cleaned data.
export const STORAGE_KEY_INSTANCES_RECOVERY_PREFIX = 'canvas-instances-recovery-';
export const STORAGE_KEY_ACTIVE = 'canvas-active-id';
export const STORAGE_KEY_WIRES = 'canvas-wires';
export const STORAGE_KEY_ZONE_WIRES = 'canvas-zone-wires';
export const STORAGE_KEY_UNSAVED_COPY_PREFIX = 'canvas-unsaved-copy-';
export const DISK_CONTENT_KEYS = [STORAGE_KEY_INSTANCES, STORAGE_KEY_INSTANCES_BACKUP, STORAGE_KEY_WIRES, STORAGE_KEY_ZONE_WIRES];
export const diskFingerprint = (value: unknown): string => JSON.stringify(value ?? null);

// Backoff between storage read attempts during hydration. A transiently
// unavailable storage directory (observed lasting ~18ms) must not be mistaken
// for "no data"; a short retry rides it out.
const LOAD_RETRY_DELAYS_MS = [25, 100, 400];

export async function readWithRetry(storage: ScopedStorage, key: string): Promise<unknown> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await storage.read(key);
    } catch (err) {
      if (attempt >= LOAD_RETRY_DELAYS_MS.length) throw err;
      await new Promise((resolve) => setTimeout(resolve, LOAD_RETRY_DELAYS_MS[attempt]));
    }
  }
}

/** Outcome of reading one persisted copy (primary or backup) of the instances. */
export type InstancesCopy =
  | { status: 'missing' }
  | { status: 'unreadable'; error: unknown }
  | { status: 'invalid'; raw: unknown }
  | { status: 'ok' | 'degraded'; raw: unknown; canvases: CanvasInstance[]; issues: string[] };

export async function readInstancesCopy(storage: ScopedStorage, key: string): Promise<InstancesCopy> {
  let raw: unknown;
  try {
    raw = await readWithRetry(storage, key);
  } catch (error) { // telemetry-exempt: returned as unreadable; clubhouse.canvas.load reports canvas_unreadable.
    return { status: 'unreadable', error };
  }
  if (raw === null || raw === undefined) return { status: 'missing' };
  // A saved canvas is always a non-empty array (>=1 instance).
  if (!Array.isArray(raw) || raw.length === 0) return { status: 'invalid', raw };
  const issues: string[] = [];
  const canvases = raw.map((s) => normalizeCanvasInstance(s, { source: 'disk', issues }));
  return { status: issues.length > 0 ? 'degraded' : 'ok', raw, canvases, issues };
}
