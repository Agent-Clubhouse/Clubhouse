/** Changing what is on a canvas: its tabs, cards, zones, connections, view and selection. Loading and saving them is in `canvas-store.ts`. */
import { isRemoteProjectId, parseNamespacedId } from '../../../stores/remoteProjectStore';
import type { StoreApi } from 'zustand';
import { resolveThemeReplacement } from '../../../../shared/theme-replacements';
import { rendererLog } from '../../renderer-logger';
import type { CanvasView, CanvasInstance, ZoneCanvasView } from './canvas-types';
import { useMcpBindingStore, type McpBindingEntry } from '../../../stores/mcpBindingStore';
import { MCP_UNBIND_CANVAS_CLEANUP } from '../../../../shared/mcp-unbind';
import { connectionKey, connectionKeysForViews, findBindingsForView, isShellTerminalView, wireEndId } from './canvas-bindings';
import { generateZoneWireId, type ZoneWireDefinition } from './zone-wire-store';
import {
  createView as createViewOp, createPluginView as createPluginViewOp, removeView as removeViewOp, findAgentCard,
  updateViewPosition as updateViewPosOp, updateViewSize as updateViewSizeOp, bringToFront as bringToFrontOp, clampViewport, clampPosition,
  queryViews as queryViewsOp, recomputeZones,
} from './canvas-operations';
import { removeGroupProjectCanvasReferences } from '../../../../shared/group-project-canvas-cascade';
import { type CanvasState, createCanvasInstance, syncDerivedState, updateActiveCanvas } from './canvas-store-state';

// Only explicit permanent deletion owns session cleanup. Switching canvases,
// reparenting, snapshot replacement and component unmount must retain shells.
// Undoing a canvas deletion restores the board, not these sessions.
function closeRemovedTerminal(view: CanvasView, projectId?: string): void {
  if (!isShellTerminalView(view)) return;
  const ownerProjectId = (view.metadata.projectId as string | undefined) ?? projectId;
  const sessionId = `canvas-widget-terminal:${view.id}`;
  let close: Promise<void>;
  if (ownerProjectId && isRemoteProjectId(ownerProjectId)) {
    const remote = parseNamespacedId(ownerProjectId);
    if (!remote) return;
    close = window.clubhouse.annexClient.ptyCloseShell(remote.satelliteId, sessionId);
  } else {
    close = window.clubhouse.pty.kill(sessionId);
  }
  void close.catch(() => {
    rendererLog('canvas', 'error', 'Failed to close removed terminal session');
  });
}

type EditingAction =
  | 'addWireDefinition' | 'removeWireDefinition' | 'updateWireDefinition' | 'updateWireRoutes'
  | 'addZoneWireDefinition' | 'removeZoneWireDefinition' | 'addCanvas'
  | 'removeCanvas' | 'snapshotDeletedCanvas' | 'removeCanvasAndConnections' | 'restoreDeletedCanvas' | 'renameCanvas' | 'removeDeletedGroupProject'
  | 'setActiveCanvas' | 'addView' | 'addPluginView' | 'removeView' | 'moveView' | 'resizeView' | 'focusView' | 'updateView' | 'queryViews'
  | 'removeZone' | 'updateZoneTheme' | 'setViewport' | 'setMinimapAutoHide' | 'setElkAlgorithm' | 'setElkDirection' | 'setLayoutCenterId' | 'zoomView'
  | 'selectView' | 'toggleSelectView' | 'setSelectedViewIds' | 'clearSelection' | 'moveViews';

export function canvasEditingActions(
  set: StoreApi<CanvasState>['setState'], get: StoreApi<CanvasState>['getState'], projectId?: string,
): Pick<CanvasState, EditingAction> {
  /** Change the active canvas and what the store shows of it. */
  const patchActive = (update: (canvas: CanvasInstance) => Partial<CanvasInstance>): void => {
    set(updateActiveCanvas(get(), update));
  };

  return {
    addWireDefinition: (entry) => {
      set((state) => {
        const exists = state.wireDefinitions.some(
          (w) => w.agentId === entry.agentId && w.targetId === entry.targetId,
        );
        if (exists) return state;
        return { wireDefinitions: [...state.wireDefinitions, entry] };
      });
    },

    removeWireDefinition: (agentId, targetId) => {
      set((state) => ({
        wireDefinitions: state.wireDefinitions.filter(
          (w) => !(w.agentId === agentId && w.targetId === targetId),
        ),
      }));
    },

    updateWireDefinition: (agentId, targetId, updates) => {
      set((state) => ({
        wireDefinitions: state.wireDefinitions.map((w) =>
          w.agentId === agentId && w.targetId === targetId
            ? { ...w, ...updates }
            : w,
        ),
      }));
    },

    updateWireRoutes: (routes) => {
      // Layout is asynchronous. Apply just the paths to the wires that still exist.
      set((state) => {
        let changed = false;
        const wireDefinitions = state.wireDefinitions.map((wire) => {
          const routedPath = routes.get(wire.agentId)?.get(wire.targetId);
          if (routedPath === undefined || routedPath === wire.routedPath) return wire;
          changed = true;
          return { ...wire, routedPath };
        });
        return changed ? { wireDefinitions } : state;
      });
    },

    addZoneWireDefinition: (wire) => {
      // Deduplicate on (sourceZone, target) so re-dragging the same wire is a no-op.
      const existing = get().zoneWireDefinitions.find(
        (w) => w.sourceZoneId === wire.sourceZoneId && w.targetId === wire.targetId,
      );
      if (existing) return existing;
      const newWire: ZoneWireDefinition = { ...wire, id: generateZoneWireId() };
      set((state) => ({ zoneWireDefinitions: [...state.zoneWireDefinitions, newWire] }));
      return newWire;
    },

    removeZoneWireDefinition: (wireId) => {
      set((state) => ({
        zoneWireDefinitions: state.zoneWireDefinitions.filter((w) => w.id !== wireId),
      }));
    },

    // ── Canvas tab management ────────────────────────────────────

    addCanvas: () => {
      const canvas = createCanvasInstance();
      const canvases = [...get().canvases, canvas];
      set({ canvases, activeCanvasId: canvas.id, ...syncDerivedState(canvases, canvas.id) });
      return canvas.id;
    },

    removeCanvas: (canvasId) => {
      const { canvases, activeCanvasId } = get();
      const removedCanvas = canvases.find((canvas) => canvas.id === canvasId);
      if (!removedCanvas) return;
      for (const view of removedCanvas.views) closeRemovedTerminal(view, projectId);
      if (canvases.length <= 1) {
        const fresh = createCanvasInstance();
        set({ canvases: [fresh], activeCanvasId: fresh.id, ...syncDerivedState([fresh], fresh.id) });
        return;
      }
      const filtered = canvases.filter((c) => c.id !== canvasId);
      const newActive = activeCanvasId === canvasId ? filtered[0].id : activeCanvasId;
      set({ canvases: filtered, activeCanvasId: newActive, ...syncDerivedState(filtered, newActive) });
    },

    snapshotDeletedCanvas: (canvasId) => {
      const state = get();
      const index = state.canvases.findIndex((c) => c.id === canvasId);
      if (index < 0) return undefined;
      const canvas = state.canvases[index];
      // Saved definitions of these cards, bound or not (a sleeping agent has none bound).
      const keys = connectionKeysForViews(canvas.views, state.wireDefinitions);
      const wireDefinitions = state.wireDefinitions.filter((w) => keys.has(connectionKey(w)));
      return { canvas: { ...structuredClone(canvas), selectedViewId: null }, index, wireDefinitions: structuredClone(wireDefinitions) };
    },

    removeCanvasAndConnections: (canvasId) => {
      const deleted = get().snapshotDeletedCanvas(canvasId);
      if (!deleted) return undefined;
      const { bindings, unbind } = useMcpBindingStore.getState();
      const unbound = new Set<string>();
      for (const view of get().canvases[deleted.index].views) {
        for (const b of findBindingsForView(view, bindings)) {
          if (unbound.has(connectionKey(b))) continue;
          unbound.add(connectionKey(b));
          // Cleanup, not a wire deletion: main keeps helper wires (#2225).
          void unbind(b.agentId, b.targetId, MCP_UNBIND_CANVAS_CLEANUP);
        }
      }
      const removed = new Set([...unbound, ...deleted.wireDefinitions.map(connectionKey)]);
      const state = get();
      if (state.wireDefinitions.some((w) => removed.has(connectionKey(w)))) {
        set({ wireDefinitions: state.wireDefinitions.filter((w) => !removed.has(connectionKey(w))) });
      }
      get().removeCanvas(canvasId);
      return deleted;
    },

    restoreDeletedCanvas: (deleted) => {
      const state = get();
      if (state.canvases.some((c) => c.id === deleted.canvas.id)) return false;
      const canvases = [...state.canvases];
      canvases.splice(Math.min(Math.max(deleted.index, 0), canvases.length), 0, structuredClone(deleted.canvas));
      const present = new Set(state.wireDefinitions.map(connectionKey));
      const wireDefinitions = [...state.wireDefinitions,
        ...deleted.wireDefinitions.filter((w) => !present.has(connectionKey(w))).map((w) => structuredClone(w))];
      // The wire reconciler binds the restored definitions again.
      set({ canvases, wireDefinitions, activeCanvasId: deleted.canvas.id, ...syncDerivedState(canvases, deleted.canvas.id) });
      return true;
    },

    renameCanvas: (canvasId, name) => {
      const canvases = get().canvases.map((c) => c.id === canvasId ? { ...c, name } : c);
      set({ canvases });
    },

    removeDeletedGroupProject: (id) => {
      const state = get();
      if (state.dataOrigin !== 'local') return;
      const result = removeGroupProjectCanvasReferences(state.canvases, state.wireDefinitions, state.zoneWireDefinitions, id);
      const canvases = result.instances as CanvasInstance[];
      set({ canvases, wireDefinitions: result.wires as McpBindingEntry[], zoneWireDefinitions: result.zoneWires as ZoneWireDefinition[],
        ...syncDerivedState(canvases, state.activeCanvasId) });
    },

    setActiveCanvas: (canvasId) => {
      const { canvases } = get();
      if (canvases.find((c) => c.id === canvasId)) {
        set({ activeCanvasId: canvasId, ...syncDerivedState(canvases, canvasId) });
      }
    },

    // ── View operations (active canvas) ──────────────────────────

    addView: (type, position) => {
      let newViewId = '';
      patchActive((canvas) => {
        const existingNames = canvas.views.map((v) => v.displayName);
        const view = createViewOp(type, position, canvas.nextZIndex, existingNames);
        newViewId = view.id;
        const newViews = [...canvas.views, view];
        return {
          // When adding a zone, skip recomputeZones so existing agents aren't
          // auto-contained. The zone starts empty; agents join when moved in.
          views: type === 'zone' ? newViews : recomputeZones(newViews),
          nextZIndex: canvas.nextZIndex + 1,
        };
      });
      return newViewId;
    },

    addPluginView: (pluginId, pluginWidgetType, label, position, metadata, defaultSize) => {
      let newViewId = '';
      patchActive((canvas) => {
        const existingNames = canvas.views.map((v) => v.displayName);
        const view = createPluginViewOp(
          pluginId, pluginWidgetType, label, position,
          canvas.nextZIndex, existingNames, metadata ?? {}, defaultSize,
        );
        newViewId = view.id;
        return {
          views: recomputeZones([...canvas.views, view]),
          nextZIndex: canvas.nextZIndex + 1,
        };
      });
      return newViewId;
    },

    removeView: (viewId) => {
      // Determine the ID used in wire definitions — agent views use agentId,
      // other views use the view id directly (mirrors moveView logic).
      const removedView = get().views.find((v) => v.id === viewId);
      if (removedView) closeRemovedTerminal(removedView, projectId);
      const wireId = removedView ? wireEndId(removedView) : viewId;
      // A duplicate agent card (saved before #2415): the agent's other card
      // stays, and so do the wires it shares with this one.
      const agentStays = wireId !== viewId && !!findAgentCard(get().views, wireId, viewId);

      // Atomic update — remove view and clean up orphaned wires in a single set()
      const canvasUpdate = updateActiveCanvas(get(), (canvas) => ({
        views: recomputeZones(removeViewOp(canvas.views, viewId)),
        selectedViewId: canvas.selectedViewId === viewId ? null : canvas.selectedViewId,
        // Clear layoutCenterId if the removed view was the ELK layout center
        layoutCenterId: canvas.layoutCenterId === viewId ? null : canvas.layoutCenterId,
      }));

      // Remove orphaned wire definitions referencing the removed view
      const wires = get().wireDefinitions;
      const filtered = agentStays ? wires : wires.filter((w) => w.agentId !== wireId && w.targetId !== wireId);

      // Remove orphaned zone wires referencing the removed view. The view may be
      // referenced by its view id (zone/browser source/target) or by a resolved
      // id (agentId / groupProjectId) when it is a wire target.
      const removedIds = new Set<string>(agentStays ? [viewId] : [viewId, wireId]);
      const gpId = removedView?.metadata?.groupProjectId as string | undefined;
      if (gpId) removedIds.add(gpId);
      const zoneFiltered = get().zoneWireDefinitions.filter(
        (w) => !removedIds.has(w.sourceZoneId) && !removedIds.has(w.targetId),
      );

      set({
        ...canvasUpdate,
        wireDefinitions: filtered,
        zoneWireDefinitions: zoneFiltered,
      });
    },

    moveView: (viewId, position) => {
      // Atomic update — move view and invalidate wire paths in a single set()
      const movedView = get().views.find((v) => v.id === viewId);
      const affectedId = movedView ? wireEndId(movedView) : viewId;

      const canvasUpdate = updateActiveCanvas(get(), (canvas) => ({
        views: recomputeZones(updateViewPosOp(canvas.views, viewId, position)),
      }));

      // Invalidate ELK-routed paths for wires connected to the moved view
      const wires = get().wireDefinitions;
      const needsInvalidation = wires.some((w) => w.routedPath && (w.agentId === affectedId || w.targetId === affectedId));

      set({
        ...canvasUpdate,
        ...(needsInvalidation
          ? {
              wireDefinitions: wires.map((w) =>
                (w.agentId === affectedId || w.targetId === affectedId)
                  ? { ...w, routedPath: undefined }
                  : w,
              ),
            }
          : {}),
      });
    },

    resizeView: (viewId, size) => {
      patchActive((canvas) => ({
        views: recomputeZones(updateViewSizeOp(canvas.views, viewId, size)),
      }));
    },

    focusView: (viewId) => {
      patchActive((canvas) => bringToFrontOp(canvas.views, viewId, canvas.nextZIndex));
    },

    updateView: (viewId, updates) => {
      patchActive((canvas) => ({
        views: canvas.views.map((v) =>
          v.id === viewId ? { ...v, ...updates } as CanvasView : v
        ),
      }));
    },

    queryViews: (filter?) => {
      const { views } = get();
      return queryViewsOp(views, filter);
    },

    // ── Zone operations ─────────────────────────────────────────

    removeZone: (zoneId, removeContents) => {
      const state = get();
      const zone = state.views.find((v) => v.id === zoneId && v.type === 'zone') as ZoneCanvasView | undefined;
      if (!zone) return;

      const canvasUpdate = updateActiveCanvas(state, (canvas) => {
        let views = canvas.views.filter((v) => v.id !== zoneId);
        if (removeContents) {
          const contained = new Set(zone.containedViewIds);
          views = views.filter((v) => !contained.has(v.id));
        }
        return {
          views: recomputeZones(views),
          selectedViewId: canvas.selectedViewId === zoneId ? null : canvas.selectedViewId,
        };
      });

      // LB-CB-002: cascade wire cleanup — remove any wires that reference the zone
      // or (when removeContents=true) any views that were inside it.
      const removedWireIds = new Set<string>([zoneId]);
      if (removeContents) {
        for (const containedId of zone.containedViewIds) {
          const containedView = state.views.find((v) => v.id === containedId);
          removedWireIds.add(containedView ? wireEndId(containedView) : containedId);
        }
      }
      const filtered = state.wireDefinitions.filter(
        (w) => !removedWireIds.has(w.agentId) && !removedWireIds.has(w.targetId),
      );

      // Remove zone wires originating from or targeting this zone (and, when
      // removeContents, any contained views identified above).
      const zoneFiltered = state.zoneWireDefinitions.filter(
        (w) => !removedWireIds.has(w.sourceZoneId) && !removedWireIds.has(w.targetId),
      );

      set({ ...canvasUpdate, wireDefinitions: filtered, zoneWireDefinitions: zoneFiltered });
    },

    updateZoneTheme: (zoneId, themeId) => {
      patchActive((canvas) => ({
        views: canvas.views.map((v) =>
          v.id === zoneId && v.type === 'zone'
            ? { ...v, themeId: resolveThemeReplacement(themeId) } as ZoneCanvasView
            : v,
        ),
      }));
    },

    // ── Viewport ─────────────────────────────────────────────────

    setViewport: (viewport) => patchActive(() => ({ viewport: clampViewport(viewport) })),

    // ── Minimap auto-hide ─────────────────────────────────────────

    setMinimapAutoHide: (minimapAutoHide) => patchActive(() => ({ minimapAutoHide })),

    // ── ELK layout preferences ──────────────────────────────────

    setElkAlgorithm: (elkAlgorithm) => patchActive(() => ({ elkAlgorithm })),
    setElkDirection: (elkDirection) => patchActive(() => ({ elkDirection })),
    setLayoutCenterId: (layoutCenterId) => patchActive(() => ({ layoutCenterId })),

    // ── Zoom ──────────────────────────────────────────────────────

    zoomView: (zoomedViewId) => patchActive(() => ({ zoomedViewId })),

    // ── Selection ────────────────────────────────────────────────

    selectView: (viewId) => {
      patchActive((canvas) => {
        if (viewId === null) {
          return { selectedViewId: null };
        }
        // Also bring selected view to front
        return { selectedViewId: viewId, ...bringToFrontOp(canvas.views, viewId, canvas.nextZIndex) };
      });
    },

    // ── Multi-selection ──────────────────────────────────────────

    toggleSelectView: (viewId) => {
      const { selectedViewIds } = get();
      if (selectedViewIds.includes(viewId)) {
        set({ selectedViewIds: selectedViewIds.filter((id) => id !== viewId) });
      } else {
        set({ selectedViewIds: [...selectedViewIds, viewId] });
      }
    },

    setSelectedViewIds: (ids) => {
      set({ selectedViewIds: ids });
    },

    clearSelection: () => {
      set({ selectedViewIds: [], selectedViewId: null });
    },

    moveViews: (positions) => {
      patchActive((canvas) => ({
        views: recomputeZones(canvas.views.map((v) => {
          const newPos = positions.get(v.id);
          return newPos ? { ...v, position: clampPosition(newPos) } : v;
        })),
      }));
    },
  };
}
