/**
 * useViewportControls — pan, zoom, keyboard navigation, and auto-layout.
 *
 * Extracted from CanvasWorkspace to isolate viewport state so zoom/pan
 * changes don't cascade re-renders into selection or zone sub-trees.
 */

import { useCallback, useRef } from 'react';
import type { CanvasView, Viewport, Position } from './canvas-types';
import type { CanvasState } from './canvas-store-state';
import { zoomTowardPoint, clampZoom, viewportToCenterView, viewportToFitViews, resolveRadialRootId } from './canvas-operations';
import { useBatchedViewportChange } from './canvas-viewport-batching';
import type { AutolayoutOptions } from './CanvasControls';
import type { McpBindingEntry } from '../../../stores/mcpBindingStore';
import { tel } from '../../../telemetry';

/** Pixels to pan per arrow key press. */
const ARROW_PAN_STEP = 40;
/** WheelEvent.deltaMode values, and the pixels Chromium uses for one line. */
const WHEEL_DELTA_LINE = 1;
const WHEEL_DELTA_PAGE = 2;
const WHEEL_LINE_PX = 40;

export interface ViewportControlsOptions {
  viewport: Viewport;
  views: CanvasView[];
  wireDefinitions: McpBindingEntry[];
  selectedViewId: string | null;
  layoutCenterId: string | null;
  onViewportChange: (viewport: Viewport) => void;
  onMoveViews: (positions: Map<string, Position>) => void;
  /** Pop-outs forward moves but do not own the saved wire paths. */
  onRouteWires?: CanvasState['updateWireRoutes'];
  onFocusView?: (viewId: string) => void;
}

function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  return target.isContentEditable || target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement || target instanceof HTMLSelectElement;
}

export function useViewportControls(
  {
    viewport, views, wireDefinitions, selectedViewId, layoutCenterId,
    onViewportChange, onMoveViews, onRouteWires, onFocusView,
  }: ViewportControlsOptions,
  containerRef: React.RefObject<HTMLDivElement | null>,
) {
  const panStartRef = useRef({ x: 0, y: 0, panX: 0, panY: 0 });
  const { scheduleViewportChange } = useBatchedViewportChange(onViewportChange, viewport);

  const handleWheel = useCallback((e: React.WheelEvent) => {
    if (!containerRef.current) return;
    const rect = containerRef.current.getBoundingClientRect();
    if (e.ctrlKey || e.metaKey) {
      e.preventDefault();
      const delta = -e.deltaY * 0.002;
      scheduleViewportChange((current) => {
        const newZoom = clampZoom(current.zoom * (1 + delta));
        return zoomTowardPoint(current, newZoom, e.clientX, e.clientY, rect);
      });
    } else {
      // Pan deltas can arrive in lines or pages (Windows "one screen at a time" sends deltaY = 1 page).
      const unit = e.deltaMode === WHEEL_DELTA_PAGE ? rect.height : e.deltaMode === WHEEL_DELTA_LINE ? WHEEL_LINE_PX : 1;
      const deltaX = e.deltaX * unit;
      const deltaY = e.deltaY * unit;
      scheduleViewportChange((current) => ({
        panX: current.panX - deltaX / current.zoom,
        panY: current.panY - deltaY / current.zoom,
        zoom: current.zoom,
      }));
    }
  }, [scheduleViewportChange, containerRef]);

  const handleKeyDown = useCallback((
    e: React.KeyboardEvent,
    currentSelectedViewId: string | null,
    selectedViewIds: string[],
    onClearSelection: () => void,
  ) => {
    // A menu or picker that handled the key (the shared PopupMenu moving its
    // highlight) already called preventDefault; don't pan under it.
    if (e.defaultPrevented) return;
    // Typing in a card (a chat composer, a search box) isn't a canvas gesture.
    if (isEditableTarget(e.target)) return;
    if (e.key === 'Escape') {
      if (currentSelectedViewId || selectedViewIds.length > 0) {
        e.preventDefault();
        onClearSelection();
        containerRef.current?.focus();
        return;
      }
    }
    if (currentSelectedViewId) return;

    let dx = 0;
    let dy = 0;
    switch (e.key) {
      case 'ArrowLeft':  dx = ARROW_PAN_STEP; break;
      case 'ArrowRight': dx = -ARROW_PAN_STEP; break;
      case 'ArrowUp':    dy = ARROW_PAN_STEP; break;
      case 'ArrowDown':  dy = -ARROW_PAN_STEP; break;
      default: return;
    }
    e.preventDefault();
    onViewportChange({ panX: viewport.panX + dx, panY: viewport.panY + dy, zoom: viewport.zoom });
  }, [viewport, onViewportChange, containerRef]);

  const handleZoomIn = useCallback(() => {
    onViewportChange({ ...viewport, zoom: clampZoom(viewport.zoom + 0.25) });
  }, [viewport, onViewportChange]);

  const handleZoomOut = useCallback(() => {
    onViewportChange({ ...viewport, zoom: clampZoom(viewport.zoom - 0.25) });
  }, [viewport, onViewportChange]);

  const handleZoomReset = useCallback(() => {
    onViewportChange({ panX: 0, panY: 0, zoom: 1 });
  }, [onViewportChange]);

  const handleCenter = useCallback(() => {
    onViewportChange({ panX: 0, panY: 0, zoom: viewport.zoom });
  }, [viewport.zoom, onViewportChange]);

  const handleSizeToFit = useCallback(() => {
    const rect = containerRef.current?.getBoundingClientRect();
    if (!rect || views.length === 0) return;
    onViewportChange(viewportToFitViews(views, rect.width, rect.height));
  }, [views, onViewportChange, containerRef]);

  /** Show a view in the middle of the canvas, when there is such a view. */
  const handleCenterView = useCallback((viewId: string): boolean => {
    const view = views.find((v) => v.id === viewId);
    const rect = containerRef.current?.getBoundingClientRect();
    if (!view || !rect) return false;
    onViewportChange(viewportToCenterView(view, rect.width, rect.height, viewport.zoom));
    return true;
  }, [views, viewport.zoom, onViewportChange, containerRef]);

  const handleSearchSelect = useCallback((viewId: string) => {
    if (handleCenterView(viewId)) onFocusView?.(viewId);
  }, [handleCenterView, onFocusView]);

  const handleAutolayout = useCallback(async (opts: AutolayoutOptions) => {
    if (views.length === 0) return;

    const zoneByCard = new Map<string, string>();
    const elkZones = views.filter(v => v.type === 'zone').map(z => {
      const childIds = z.containedViewIds || [];
      for (const id of childIds) if (!zoneByCard.has(id)) zoneByCard.set(id, z.id);
      return { id: z.id, width: z.size.width, height: z.size.height, childIds };
    });

    const nonZoneViews = views.filter(v => v.type !== 'zone');
    // A wire end can name either a card or an agent. The first matching card wins.
    const cardByEndpoint = new Map<string, string>();
    const elkCards = nonZoneViews.map(v => {
      if (!cardByEndpoint.has(v.id)) cardByEndpoint.set(v.id, v.id);
      if ('agentId' in v && v.agentId != null && !cardByEndpoint.has(v.agentId)) cardByEndpoint.set(v.agentId, v.id);
      return { id: v.id, width: v.size.width, height: v.size.height, zoneId: zoneByCard.get(v.id) };
    });

    const edgeIndexToWire: Array<{ agentId: string; targetId: string }> = [];
    const elkEdges: Array<{ id: string; source: string; target: string }> = [];
    for (const { agentId, targetId } of wireDefinitions) {
      const source = cardByEndpoint.get(agentId);
      const target = cardByEndpoint.get(targetId);
      if (source === undefined || target === undefined) continue;
      elkEdges.push({ id: `e${elkEdges.length}`, source, target });
      edgeIndexToWire.push({ agentId, targetId });
    }

    const rootId = resolveRadialRootId(opts.algorithm, selectedViewId, layoutCenterId);

    try {
      const result = await window.clubhouse.canvas.layoutElk({
        cards: elkCards,
        edges: elkEdges,
        zones: elkZones,
        options: { algorithm: opts.algorithm, direction: opts.direction, rootId },
      });

      const targetMap = new Map(result.nodes.map(n => [n.id, { x: n.x, y: n.y }]));
      const startPositions = new Map(nonZoneViews.map(v => [v.id, { ...v.position }]));
      const duration = 500;
      const startTime = performance.now();

      function animateStep(now: number) {
        const elapsed = now - startTime;
        const t = Math.min(elapsed / duration, 1);
        const ease = 1 - Math.pow(1 - t, 3);
        const positions = new Map<string, Position>();
        for (const [id, start] of startPositions) {
          const target = targetMap.get(id);
          if (!target) continue;
          positions.set(id, { x: Math.round(start.x + (target.x - start.x) * ease), y: Math.round(start.y + (target.y - start.y) * ease) });
        }
        onMoveViews(positions);
        if (t < 1) {
          requestAnimationFrame(animateStep);
        } else if (onRouteWires) {
          const routes = new Map<string, Map<string, string>>();
          for (const { id, path } of result.edges) {
            const wire = edgeIndexToWire[parseInt(id.slice(1))];
            if (!wire) continue;
            const targets = routes.get(wire.agentId);
            if (targets) targets.set(wire.targetId, path);
            else routes.set(wire.agentId, new Map([[wire.targetId, path]]));
          }
          if (routes.size) onRouteWires(routes);
        }
      }

      requestAnimationFrame(animateStep);
    } catch (err) {
      tel.exception(err, { handled: true });
      console.error('[Autolayout] layout failed:', err);
    }
  }, [views, wireDefinitions, selectedViewId, layoutCenterId, onMoveViews, onRouteWires]);

  return {
    handleWheel,
    handleKeyDown,
    handleZoomIn,
    handleZoomOut,
    handleZoomReset,
    handleCenter,
    handleSizeToFit,
    handleAutolayout,
    handleSearchSelect,
    handleCenterView,
    panStartRef,
  };
}
