/**
 * A canvas change from another computer, made to the saved canvas. It needs no window here,
 * so it works for a project whose canvas isn't loaded.
 */
import { randomUUID } from 'crypto';
import * as path from 'path';
import type { CanvasChange } from '../../shared/canvas-change';
import { pickFields } from '../../shared/records';
import type { CanvasMutation } from '../../shared/types';
import { keyedSerialQueue } from '../util/serial-queue';
import { readKey, writeKey } from './plugin-storage';

const enqueueCanvasChange = keyedSerialQueue();
const projectQueueKey = (projectPath: string): string => {
  const resolved = path.resolve(projectPath);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
};

interface SavedCanvas {
  id: string;
  name: string;
  views: any[];
  viewport: { panX: number; panY: number; zoom: number };
  nextZIndex: number;
  zoomedViewId?: string | null;
  selectedViewId?: string | null;
}
interface SavedCanvases { canvases: SavedCanvas[]; activeCanvasId: string }

const emptyCanvas = (id: string): SavedCanvas =>
  ({ id, name: 'Canvas', views: [], viewport: { panX: 0, panY: 0, zoom: 1 }, nextZIndex: 0, zoomedViewId: null });

/**
 * Strip `remote||satelliteId||originalId` namespace prefixes from agent/project
 * IDs in view update payloads.  Controllers send namespaced IDs but the
 * satellite must store originals so its renderer can resolve agents locally.
 */
function stripNamespacedIds(updates: Record<string, unknown>): Record<string, unknown> {
  const withOwnIds = (fields: Record<string, unknown>): Record<string, unknown> => {
    const cleaned = { ...fields };
    for (const key of ['agentId', 'projectId']) {
      const id = cleaned[key];
      if (typeof id !== 'string') continue;
      const parts = id.split('||');
      if (parts.length === 3 && parts[0] === 'remote') cleaned[key] = parts[2];
    }
    return cleaned;
  };
  const cleaned = withOwnIds(updates);
  if (cleaned.metadata && typeof cleaned.metadata === 'object') {
    cleaned.metadata = withOwnIds(cleaned.metadata as Record<string, unknown>);
  }
  return cleaned;
}

/** Changes the tabs or, on the canvas named, a card or the view. False when there is no such canvas. */
function applyMutation(saved: SavedCanvases, canvasId: string, mutation: CanvasMutation): boolean {
  switch (mutation.type) {
    case 'addCanvas': {
      const added = emptyCanvas(`hub_${randomUUID().slice(0, 8)}`);
      saved.canvases.push(added);
      saved.activeCanvasId = added.id;
      return true;
    }
    case 'removeCanvas':
      if (saved.canvases.length <= 1) return true;
      saved.canvases = saved.canvases.filter((c) => c.id !== mutation.canvasId);
      if (saved.activeCanvasId === mutation.canvasId) saved.activeCanvasId = saved.canvases[0].id;
      return true;
    case 'renameCanvas': {
      const renamed = saved.canvases.find((c) => c.id === mutation.canvasId);
      if (renamed) renamed.name = mutation.name;
      return true;
    }
    case 'setActiveCanvas':
      if (saved.canvases.some((c) => c.id === mutation.canvasId)) saved.activeCanvasId = mutation.canvasId;
      return true;
  }
  const canvas = saved.canvases.find((c) => c.id === canvasId);
  if (!canvas) return false;
  applyToCanvas(canvas, mutation);
  return true;
}

/** A field a controller left out gets a default; a card it names that is gone is left alone. */
function applyToCanvas(canvas: SavedCanvas, mutation: CanvasMutation): void {
  const find = (id: unknown) => canvas.views.find((v) => v.id === id);
  const add = (title: string, fields: Record<string, unknown>) => {
    canvas.views.push({ id: `cv_${randomUUID().slice(0, 8)}`, ...fields, title, displayName: title, zIndex: canvas.nextZIndex, metadata: {} });
    canvas.nextZIndex++;
  };

  switch (mutation.type) {
    case 'addView':
      add(mutation.viewType === 'anchor' ? 'Anchor' : 'Agent', {
        type: mutation.viewType || 'agent',
        position: mutation.position || { x: 200, y: 200 },
        size: { width: 480, height: 480 },
      });
      break;
    case 'addPluginView':
      add(mutation.label || 'Plugin', {
        type: 'plugin',
        pluginId: mutation.pluginId,
        pluginWidgetType: mutation.qualifiedType,
        position: mutation.position || { x: 300, y: 300 },
        size: mutation.defaultSize || { width: 480, height: 480 },
      });
      break;
    case 'removeView':
      canvas.views = canvas.views.filter((v) => v.id !== mutation.viewId);
      break;
    case 'moveView': {
      const view = find(mutation.viewId);
      if (view) view.position = mutation.position;
      break;
    }
    case 'moveViews':
      for (const [id, position] of Object.entries(mutation.positions ?? {})) {
        const view = find(id);
        if (view) view.position = position;
      }
      break;
    case 'resizeView': {
      const view = find(mutation.viewId);
      if (view) view.size = mutation.size;
      break;
    }
    case 'updateView': {
      const view = find(mutation.viewId);
      if (view && mutation.updates) canvas.views[canvas.views.indexOf(view)] = { ...view, ...stripNamespacedIds(mutation.updates) };
      break;
    }
    case 'focusView': {
      const view = find(mutation.viewId);
      if (view) {
        view.zIndex = canvas.nextZIndex;
        canvas.nextZIndex++;
      }
      break;
    }
    case 'setViewport':
      if (mutation.viewport) canvas.viewport = mutation.viewport;
      break;
    case 'zoomView':
      canvas.zoomedViewId = mutation.viewId ?? null;
      break;
    case 'selectView':
      canvas.selectedViewId = mutation.viewId ?? null;
      break;
  }
}

/**
 * Makes one change to a project's saved canvases. Null when nothing was written; otherwise the
 * canvas to tell controllers about, if there is one.
 */
export function changeSavedCanvas(
  projectPath: string, canvasId: string, mutation: CanvasMutation, beforeCommit?: () => void,
): Promise<{ change?: CanvasChange } | null> {
  // Serialize read-modify-write per project so concurrent controller mutations cannot clobber each other (#4479).
  return enqueueCanvasChange(projectQueueKey(projectPath), async () => {
    const where = { pluginId: 'canvas', scope: 'project-local', projectPath } as const;
    const raw = await readKey({ ...where, key: 'canvas-instances' });
    const canvases: SavedCanvas[] = Array.isArray(raw) && raw.length > 0 ? raw : [emptyCanvas(canvasId)];
    const active = await readKey({ ...where, key: 'canvas-active-id' });
    const saved: SavedCanvases = { canvases, activeCanvasId: (typeof active === 'string' && active) || canvases[0]?.id || canvasId };

    if (!applyMutation(saved, canvasId, mutation)) return null;

    // One commit point: access is checked inside the storage write, after its queue and preparation,
    // right before the first byte. Nothing is written for a controller that lost access meanwhile.
    // Once the canvas list is written the mutation is accepted, so the active-canvas write that
    // follows completes it rather than leaving the two keys torn.
    await writeKey({ ...where, key: 'canvas-instances', value: saved.canvases }, { beforeCommit });
    await writeKey({ ...where, key: 'canvas-active-id', value: saved.activeCanvasId });

    const { activeCanvasId } = saved;
    const shown = saved.canvases.find((c) => c.id === canvasId) || saved.canvases.find((c) => c.id === activeCanvasId);
    return shown ? {
      change: {
        canvasId: shown.id,
        ...pickFields(shown, ['name', 'views', 'viewport', 'nextZIndex']),
        zoomedViewId: shown.zoomedViewId ?? null,
        selectedViewId: shown.selectedViewId ?? null,
        allCanvasTabs: saved.canvases.map((c) => ({ id: c.id, name: c.name })),
        activeCanvasId,
      },
    } : {};
  });
}
