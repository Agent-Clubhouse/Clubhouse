/**
 * useSelectionManager — lasso selection rect, multi-drag, and single-drag tracking.
 *
 * Extracted from CanvasWorkspace so selection state changes don't force a
 * full re-render of the viewport or zone layers.
 */

import { useState, useCallback, useEffect, useMemo, useRef } from 'react';
import type { CanvasView, Viewport, Position } from './canvas-types';
import { screenToCanvas, isViewFullyInRect, snapPosition } from './canvas-operations';
import { trackWindowDrag } from '../../../utils/window-drag';

export interface SelectionRect {
  startX: number;
  startY: number;
  currentX: number;
  currentY: number;
}

export interface MultiDragState {
  dragViewId: string;
  startMouseX: number;
  startMouseY: number;
}

export interface SelectionManagerOptions {
  views: CanvasView[];
  viewport: Viewport;
  selectedViewIds: string[];
  onSetSelectedViewIds: (ids: string[]) => void;
  onMoveViews: (positions: Map<string, Position>) => void;
  onClearSelection: () => void;
}

export function useSelectionManager(
  { views, viewport, selectedViewIds, onSetSelectedViewIds, onMoveViews, onClearSelection }: SelectionManagerOptions,
  containerRef: React.RefObject<HTMLDivElement | null>,
) {
  // The cards, minimap and drag handlers all check the same selection.
  const selectedIds = useMemo(() => new Set(selectedViewIds), [selectedViewIds]);
  const [selectionRect, setSelectionRect] = useState<SelectionRect | null>(null);
  const [multiDrag, setMultiDrag] = useState<MultiDragState | null>(null);
  const [multiDragDelta, setMultiDragDelta] = useState<{ dx: number; dy: number }>({ dx: 0, dy: 0 });
  const [singleDragPos, setSingleDragPos] = useState<Map<string, Position>>(new Map());

  const selectionRectRef = useRef<SelectionRect | null>(null);
  const viewsRef = useRef(views);
  viewsRef.current = views;
  const viewportRef = useRef(viewport);
  viewportRef.current = viewport;
  const selectedIdsRef = useRef(selectedIds);
  selectedIdsRef.current = selectedIds;
  const onSetSelectedViewIdsRef = useRef(onSetSelectedViewIds);
  onSetSelectedViewIdsRef.current = onSetSelectedViewIds;
  const onMoveViewsRef = useRef(onMoveViews);
  onMoveViewsRef.current = onMoveViews;
  const onClearSelectionRef = useRef(onClearSelection);
  onClearSelectionRef.current = onClearSelection;

  const startSelectionRect = useCallback((canvasX: number, canvasY: number) => {
    const initial: SelectionRect = { startX: canvasX, startY: canvasY, currentX: canvasX, currentY: canvasY };
    selectionRectRef.current = initial;
    setSelectionRect(initial);
  }, []);

  const isSelecting = selectionRect !== null;

  // Lasso selection tracking — register window listeners once per lasso drag.
  useEffect(() => {
    if (!isSelecting) return;

    const handleMouseMove = (e: MouseEvent) => {
      const rect = containerRef.current?.getBoundingClientRect();
      if (!rect) return;
      const prev = selectionRectRef.current;
      if (!prev) return;
      const canvasPos = screenToCanvas(e.clientX, e.clientY, rect, viewportRef.current);
      const next: SelectionRect = { ...prev, currentX: canvasPos.x, currentY: canvasPos.y };
      selectionRectRef.current = next;
      setSelectionRect(next);
    };

    const handleMouseUp = () => {
      const latest = selectionRectRef.current;
      if (latest) {
        const rectObj = {
          x: Math.min(latest.startX, latest.currentX),
          y: Math.min(latest.startY, latest.currentY),
          width: Math.abs(latest.currentX - latest.startX),
          height: Math.abs(latest.currentY - latest.startY),
        };
        const contained = viewsRef.current.filter((v) => isViewFullyInRect(v, rectObj)).map((v) => v.id);
        if (contained.length > 0) {
          onSetSelectedViewIdsRef.current(contained);
        }
      }
      selectionRectRef.current = null;
      setSelectionRect(null);
    };

    return trackWindowDrag(handleMouseMove, handleMouseUp);
  }, [isSelecting, containerRef]);

  // Multi-drag tracking
  const handleViewMultiDragStart = useCallback((viewId: string, mouseX: number, mouseY: number) => {
    if (selectedViewIds.length > 1 && selectedIds.has(viewId)) {
      setMultiDrag({ dragViewId: viewId, startMouseX: mouseX, startMouseY: mouseY });
      setMultiDragDelta({ dx: 0, dy: 0 });
    }
  }, [selectedIds, selectedViewIds.length]);

  useEffect(() => {
    if (!multiDrag) return;

    const deltaTo = (e: MouseEvent) => ({
      dx: (e.clientX - multiDrag.startMouseX) / viewportRef.current.zoom,
      dy: (e.clientY - multiDrag.startMouseY) / viewportRef.current.zoom,
    });

    const handleMouseMove = (e: MouseEvent) => setMultiDragDelta(deltaTo(e));

    const handleMouseUp = (e: MouseEvent) => {
      const { dx, dy } = deltaTo(e);
      const positions = new Map<string, Position>();
      for (const v of viewsRef.current) {
        if (selectedIdsRef.current.has(v.id)) {
          positions.set(v.id, snapPosition({ x: v.position.x + dx, y: v.position.y + dy }));
        }
      }
      if (positions.size > 0) {
        onMoveViewsRef.current(positions);
      }
      setMultiDrag(null);
      setMultiDragDelta({ dx: 0, dy: 0 });
      onClearSelectionRef.current();
    };

    return trackWindowDrag(handleMouseMove, handleMouseUp);
  }, [multiDrag]);

  const handleViewDragMove = useCallback((viewId: string, position: Position) => {
    setSingleDragPos((prev) => {
      const next = new Map(prev);
      next.set(viewId, position);
      return next;
    });
  }, []);

  const handleViewDragEnd = useCallback((viewId: string, position: Position, onMoveView: (id: string, pos: Position) => void) => {
    setSingleDragPos((prev) => {
      const next = new Map(prev);
      next.delete(viewId);
      return next;
    });
    if (multiDrag && multiDrag.dragViewId === viewId) return;
    onMoveView(viewId, snapPosition(position));
  }, [multiDrag]);

  return {
    selectedIds,
    selectionRect,
    multiDrag,
    multiDragDelta,
    singleDragPos,
    handleViewMultiDragStart,
    handleViewDragMove,
    handleViewDragEnd,
    startSelectionRect,
    setSingleDragPos,
  };
}
