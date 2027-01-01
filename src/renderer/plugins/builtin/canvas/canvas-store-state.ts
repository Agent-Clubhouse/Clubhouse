/** What a canvas store holds: its canvases, the active one as the window shows it, and one saved canvas made whole again. */
import type { CanvasNavigationSnapshot } from '../../../../shared/canvas-index-types';
import { REMOVED_CANVAS_VIEW_TYPES } from '../../../../shared/canvas-persistence';
import { errorText } from '../../../../shared/error-text';
import { generateCanvasName } from '../../../../shared/name-generator';
import type { CanvasWidgetFilter, CanvasWidgetHandle, CanvasWidgetMetadata, ScopedStorage } from '../../../../shared/plugin-types';
import type { McpBindingEntry } from '../../../stores/mcpBindingStore';
import { rendererLog } from '../../renderer-logger';
import { resolveThemeReplacement } from '../../../../shared/theme-replacements';
import { clampViewport, generateCanvasId } from './canvas-operations';
import type { CanvasInstance, CanvasInstanceData, CanvasView, CanvasViewType, Position, Size, Viewport } from './canvas-types';
import type { ZoneWireDefinition } from './zone-wire-store';

/** A timeout cancels only the save that owns this token. */
export interface CanvasSaveToken {
  cancelled: boolean;
}

export interface CanvasState {
  canvases: CanvasInstance[];
  activeCanvasId: string;
  loaded: boolean;
  /** In-memory provenance: Home can project a satellite's data into this store. */
  dataOrigin: 'local' | 'remote' | null;
  /** The exact host snapshot applied after CanvasView's protected save/hydration boundary. */
  remoteSource: { hostId: string; snapshot: unknown } | null;
  /** True once wireDefinitions have been restored from storage.  The auto-save
   *  effect must not fire until this is set, otherwise a debounced save can
   *  overwrite persisted wires with the initial empty array. */
  wiresLoaded: boolean;
  /** Set when loadCanvas could not read the persisted canvas (storage
   *  unreadable even after retries). The canvas stays unloaded and every save
   *  is refused, so an empty placeholder is never written over the real data. */
  loadError: string | null;
  /** Unsaved edits stay in memory across panel remounts until a save succeeds. */
  autosaveFailed: boolean;
  /** A conflict copy was saved separately before newer local data was loaded. */
  unsavedRecoveryCopy: boolean;
  /**
   * Bumped whenever the store's canvases are replaced wholesale (a load, or a
   * satellite's state). Zone expansion treats the next pass as a hydration, so
   * it never adds a group project member (#3357).
   */
  hydrationSeq: number;

  // Lifecycle
  loadCanvas: (storage: ScopedStorage, preferredCopy?: 'backup') => Promise<void>;
  hydrateForNavigation: (snapshot: CanvasNavigationSnapshot, canvasId: string) => void;
  saveCanvas: (storage: ScopedStorage, token?: CanvasSaveToken) => Promise<void>;
  /** Restore this store's failed local edits after viewing a satellite. */
  markSaveTimedOut: (token?: CanvasSaveToken) => void;
  restoreFailedLocalState: (storage: ScopedStorage) => Promise<boolean>;
  hydrateFromRemote: (canvasData: unknown[], activeCanvasId: string, wireDefinitions?: unknown[], zoneWireDefinitions?: unknown[], source?: { hostId: string; snapshot: unknown }) => void;

  // Wire persistence — wireDefinitions is the canvas-owned source of truth for
  // wires, independent of the MCP binding runtime.  Wires survive agent sleep
  // because definitions are not removed when the main process cleans up bindings.
  wireDefinitions: McpBindingEntry[];
  /** A mounted panel can show the restored definitions while the live connections catch up. */
  loadWires: (storage: ScopedStorage, onDefinitionsReady?: (restoring: ReadonlySet<McpBindingEntry>) => void) => Promise<void>;
  saveWires: (storage: ScopedStorage, token?: CanvasSaveToken) => Promise<void>;
  addWireDefinition: (entry: McpBindingEntry) => void;
  removeWireDefinition: (agentId: string, targetId: string) => void;
  updateWireDefinition: (agentId: string, targetId: string, updates: Partial<McpBindingEntry>) => void;
  updateWireRoutes: (routes: ReadonlyMap<string, ReadonlyMap<string, string>>) => void;

  // Zone wire persistence — zone wires are conceptual wires from a zone to a
  // target that expand into per-agent bindings. Persisted + synced alongside
  // wireDefinitions so they survive reload and the annex round-trip.
  zoneWireDefinitions: ZoneWireDefinition[];
  addZoneWireDefinition: (wire: Omit<ZoneWireDefinition, 'id'>) => ZoneWireDefinition;
  removeZoneWireDefinition: (wireId: string) => void;

  // Canvas tab management
  addCanvas: () => string;
  removeCanvas: (canvasId: string) => void;
  /**
   * Delete a canvas with everything on it: unbind the live connections of its
   * cards, remove their saved connection definitions, close its terminals and
   * drop it. Both the local tab bar and a forwarded removeCanvas mutation use
   * this, so the two paths can't differ. Returns what Undo needs to put it back.
   */
  removeCanvasAndConnections: (canvasId: string) => DeletedCanvas | undefined;
  /** What removeCanvasAndConnections would take away, without changing anything: the copy saved before a deletion. */
  snapshotDeletedCanvas: (canvasId: string) => DeletedCanvas | undefined;
  /** Put a deleted canvas back with its id, views, viewport and connection definitions. */
  restoreDeletedCanvas: (deleted: DeletedCanvas) => boolean;
  renameCanvas: (canvasId: string, name: string) => void;
  setActiveCanvas: (canvasId: string) => void;
  removeDeletedGroupProject: (id: string) => void;

  // View operations (on active canvas)
  addView: (type: CanvasViewType, position: Position) => string;
  addPluginView: (
    pluginId: string,
    pluginWidgetType: string,
    label: string,
    position: Position,
    metadata?: CanvasWidgetMetadata,
    defaultSize?: { width: number; height: number },
  ) => string;
  removeView: (viewId: string) => void;
  moveView: (viewId: string, position: Position) => void;
  resizeView: (viewId: string, size: Size) => void;
  focusView: (viewId: string) => void;
  updateView: (viewId: string, updates: Partial<CanvasView>) => void;
  queryViews: (filter?: CanvasWidgetFilter) => CanvasWidgetHandle[];

  // Zone operations
  removeZone: (zoneId: string, removeContents: boolean) => void;
  updateZoneTheme: (zoneId: string, themeId: string) => void;

  // Viewport
  setViewport: (viewport: Viewport) => void;

  // Zoom (temporary full-screen for a single view)
  zoomView: (viewId: string | null) => void;

  // Selection (which view receives keyboard/scroll events)
  selectView: (viewId: string | null) => void;

  // Multi-selection (group operations: lasso, Cmd+click)
  selectedViewIds: string[];
  toggleSelectView: (viewId: string) => void;
  setSelectedViewIds: (ids: string[]) => void;
  clearSelection: () => void;
  moveViews: (positions: Map<string, Position>) => void;

  // Minimap auto-hide (per canvas, persisted)
  minimapAutoHide: boolean;
  setMinimapAutoHide: (value: boolean) => void;

  // ELK layout preferences (per canvas, persisted)
  elkAlgorithm: 'layered' | 'radial' | 'force' | 'mrtree';
  elkDirection: 'RIGHT' | 'DOWN' | 'LEFT' | 'UP';
  layoutCenterId: string | null;
  setElkAlgorithm: (value: 'layered' | 'radial' | 'force' | 'mrtree') => void;
  setElkDirection: (value: 'RIGHT' | 'DOWN' | 'LEFT' | 'UP') => void;
  setLayoutCenterId: (value: string | null) => void;

  // Convenience selectors
  activeCanvas: () => CanvasInstance;
  views: CanvasView[];
  viewport: Viewport;
  zoomedViewId: string | null;
  selectedViewId: string | null;
}

/** A deleted canvas as Undo restores it. Terminal sessions are not part of it. */
export interface DeletedCanvas {
  canvas: CanvasInstance;
  /** Its position in the tab strip when it was deleted. */
  index: number;
  wireDefinitions: McpBindingEntry[];
}

const REMOVED_TYPES = REMOVED_CANVAS_VIEW_TYPES;

export function createCanvasInstance(): CanvasInstance {
  return {
    id: generateCanvasId(),
    name: generateCanvasName(),
    views: [],
    viewport: { panX: 0, panY: 0, zoom: 1 },
    nextZIndex: 0,
    zoomedViewId: null,
    selectedViewId: null,
    minimapAutoHide: true,
    elkAlgorithm: 'layered',
    elkDirection: 'RIGHT',
    layoutCenterId: null,
  };
}

export function updateActiveCanvas(state: CanvasState, updater: (canvas: CanvasInstance) => Partial<CanvasInstance>): Partial<CanvasState> {
  const canvases = state.canvases.map((c) => {
    if (c.id !== state.activeCanvasId) return c;
    return { ...c, ...updater(c) };
  });
  return { canvases, ...syncDerivedState(canvases, state.activeCanvasId) };
}

export function syncDerivedState(canvases: CanvasInstance[], activeCanvasId: string): Pick<CanvasState, 'views' | 'viewport' | 'zoomedViewId' | 'selectedViewId' | 'minimapAutoHide' | 'elkAlgorithm' | 'elkDirection' | 'layoutCenterId'> {
  const active = canvases.find((c) => c.id === activeCanvasId) ?? canvases[0];
  return {
    views: active.views,
    viewport: active.viewport,
    zoomedViewId: active.zoomedViewId,
    selectedViewId: active.selectedViewId,
    minimapAutoHide: active.minimapAutoHide,
    elkAlgorithm: active.elkAlgorithm,
    elkDirection: active.elkDirection,
    layoutCenterId: active.layoutCenterId,
  };
}

export function normalizeCanvasInstance(
  raw: unknown,
  /** `issues` collects a note for every record dropped or reset while
   *  normalizing, so disk hydration can tell clean data from degraded data. */
  options: { source: 'disk' | 'remote'; existing?: CanvasInstance; issues?: string[] },
): CanvasInstance {
  const s = raw as Partial<CanvasInstanceData> | null;
  try {
    if (!s || typeof s !== 'object') throw new Error('Canvas instance is not an object');

    if (!Array.isArray(s.views)) options.issues?.push(`canvas ${s.id}: views is not an array`);
    const restoredViews = (Array.isArray(s.views) ? s.views : [])
      .filter((v: any, index: number) => {
        // Drop just the malformed record (e.g. a null view) rather than
        // letting it throw and reset the whole canvas to empty.
        if (!v || typeof v !== 'object') {
          options.issues?.push(`canvas ${s.id}: dropped malformed view at index ${index}`);
          return false;
        }
        return !REMOVED_TYPES.has(v.type);
      })
      .map((v: any) => ({
        ...v,
        metadata: v.metadata ?? {},
        displayName: v.displayName ?? v.title ?? v.type ?? '',
        ...(v.type === 'zone' ? { containedViewIds: v.containedViewIds ?? [] } : {}),
        ...(v.type === 'zone' && typeof v.themeId === 'string' ? { themeId: resolveThemeReplacement(v.themeId) } : {}),
      })) as CanvasView[];
    const rawViewport: Partial<Viewport> = (s.viewport && typeof s.viewport === 'object') ? s.viewport : {};
    const viewport = options.source === 'remote' && options.existing
      ? options.existing.viewport
      : clampViewport({
        panX: rawViewport.panX ?? 0,
        panY: rawViewport.panY ?? 0,
        zoom: rawViewport.zoom ?? 1,
      });

    return {
      id: s.id ?? generateCanvasId(),
      name: s.name ?? generateCanvasName(),
      views: restoredViews,
      viewport,
      nextZIndex: s.nextZIndex ?? restoredViews.length,
      zoomedViewId: s.zoomedViewId ?? null,
      selectedViewId: options.source === 'remote'
        ? (s as Partial<CanvasInstance>).selectedViewId ?? options.existing?.selectedViewId ?? null
        : null,
      minimapAutoHide: options.existing?.minimapAutoHide ?? s.minimapAutoHide ?? true,
      elkAlgorithm: options.existing?.elkAlgorithm ?? s.elkAlgorithm ?? 'layered',
      elkDirection: options.existing?.elkDirection ?? s.elkDirection ?? 'RIGHT',
      layoutCenterId: options.existing?.layoutCenterId ?? s.layoutCenterId ?? null,
    };
  } catch (err) { // telemetry-exempt: recorded as a load issue; clubhouse.canvas.load reports the degraded result.
    options.issues?.push(`canvas ${s?.id}: ${errorText(err)}`);
    rendererLog('canvas', 'error', `Skipped malformed canvas instance on ${options.source}`, {
      meta: { id: s?.id, error: err instanceof Error ? err.message : String(err) },
    });
    const empty = createCanvasInstance();
    return { ...empty, id: s?.id ?? empty.id, name: s?.name ?? empty.name };
  }
}
