/**
 * One restorable copy per deleted canvas (#4467), kept beside the canvas keys
 * under its own prefix. The prefix does not start with `canvas-instances`, so
 * main-process readers of the live canvas and its recovery copies ignore it.
 * Only the most recent few copies are kept per store.
 */
import type { ScopedStorage } from '../../../../shared/plugin-types';
import type { CanvasInstanceData } from './canvas-types';
import type { McpBindingEntry } from '../../../stores/mcpBindingStore';
import type { DeletedCanvas } from './canvas-store';

export const DELETED_CANVAS_KEY_PREFIX = 'canvas-deleted-';
export const MAX_DELETED_CANVAS_COPIES = 5;

export interface DeletedCanvasCopy {
  version: 1;
  deletedAt: number;
  index: number;
  canvas: CanvasInstanceData;
  wireDefinitions: McpBindingEntry[];
}

export const deletedCanvasKey = (canvasId: string): string => `${DELETED_CANVAS_KEY_PREFIX}${canvasId}`;

/** Write the copy, then drop the oldest copies beyond the limit. */
export async function saveDeletedCanvasCopy(storage: ScopedStorage, deleted: DeletedCanvas, now = Date.now()): Promise<void> {
  const { canvas } = deleted;
  const copy: DeletedCanvasCopy = {
    version: 1,
    deletedAt: now,
    index: deleted.index,
    canvas: {
      id: canvas.id, name: canvas.name, views: canvas.views, viewport: canvas.viewport, nextZIndex: canvas.nextZIndex,
      zoomedViewId: canvas.zoomedViewId, minimapAutoHide: canvas.minimapAutoHide, elkAlgorithm: canvas.elkAlgorithm,
      elkDirection: canvas.elkDirection, layoutCenterId: canvas.layoutCenterId,
    },
    wireDefinitions: deleted.wireDefinitions,
  };
  await storage.write(deletedCanvasKey(canvas.id), copy);
  await pruneDeletedCanvasCopies(storage);
}

export async function pruneDeletedCanvasCopies(storage: ScopedStorage, keep = MAX_DELETED_CANVAS_COPIES): Promise<void> {
  const keys = (await storage.list()).filter((key) => key.startsWith(DELETED_CANVAS_KEY_PREFIX));
  if (keys.length <= keep) return;
  const dated = await Promise.all(keys.map(async (key) => {
    let value: Partial<DeletedCanvasCopy> | undefined;
    try { value = await storage.read(key) as Partial<DeletedCanvasCopy> | undefined; } catch { /* telemetry-exempt: an unreadable copy sorts oldest and is pruned first. */ value = undefined; }
    // An unreadable copy sorts oldest, so it goes first.
    return { key, deletedAt: typeof value?.deletedAt === 'number' ? value.deletedAt : -Infinity };
  }));
  dated.sort((a, b) => b.deletedAt - a.deletedAt);
  for (const { key } of dated.slice(keep)) await storage.delete(key);
}

/** After Undo the canvas is live again, so its copy is no longer needed. */
export async function discardDeletedCanvasCopy(storage: ScopedStorage, canvasId: string): Promise<void> {
  await storage.delete(deletedCanvasKey(canvasId));
}
