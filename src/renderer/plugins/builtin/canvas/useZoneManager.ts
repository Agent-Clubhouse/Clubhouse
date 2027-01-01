/**
 * useZoneManager — zone drag, zone resize, and zone delete confirmation.
 *
 * Extracted from CanvasWorkspace to keep zone interaction state out of the
 * top-level component, enabling independent re-renders for zone operations.
 */

import { useState, useCallback, useEffect, useRef } from 'react';
import type { ZoneCanvasView, CanvasView, Viewport, Position, Size } from './canvas-types';
import type { ResizeDirection } from './ResizeHandles';
import { resizeByDrag, snapPosition, snapSize } from './canvas-operations';
import { trackWindowDrag } from '../../../utils/window-drag';

export interface ZoneDragState {
  zoneId: string;
  containedViewIds: ReadonlySet<string>;
}

export interface ZoneResizeState {
  zoneId: string;
  size: Size;
  position: Position;
}

export interface ZoneDeleteDialogState {
  zoneId: string;
  zoneName: string;
  containedCount: number;
}

export interface ZoneManagerOptions {
  views: CanvasView[];
  viewport: Viewport;
  onRemoveZone: (zoneId: string, removeContents: boolean) => void;
  onMoveViews: (positions: Map<string, Position>) => void;
  onMoveView: (viewId: string, position: Position) => void;
  onResizeView: (viewId: string, size: Size) => void;
}

export function useZoneManager(
  { views, viewport, onRemoveZone, onMoveViews, onMoveView, onResizeView }: ZoneManagerOptions,
  zones: ZoneCanvasView[],
  onSingleDragPosChange: (positions: Map<string, Position>) => void,
) {
  const [zoneDrag, setZoneDrag] = useState<ZoneDragState | null>(null);
  const [zoneDragDelta, setZoneDragDelta] = useState<{ dx: number; dy: number }>({ dx: 0, dy: 0 });
  const [zoneResize, setZoneResize] = useState<ZoneResizeState | null>(null);
  const [zoneDeleteDialog, setZoneDeleteDialog] = useState<ZoneDeleteDialogState | null>(null);
  const zoneDragCleanupRef = useRef<(() => void) | null>(null);
  const zoneResizeCleanupRef = useRef<(() => void) | null>(null);

  const handleZoneDragStart = useCallback((zoneId: string, e: React.MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    const zone = zones.find((z) => z.id === zoneId);
    if (!zone) return;

    zoneDragCleanupRef.current?.();

    const containedViewIds = new Set(zone.containedViewIds);
    setZoneDrag({ zoneId, containedViewIds });
    setZoneDragDelta({ dx: 0, dy: 0 });

    const startMouseX = e.clientX;
    const startMouseY = e.clientY;
    const startPositions = new Map<string, Position>();
    startPositions.set(zone.id, zone.position);
    if (containedViewIds.size) {
      // First matching view wins. Publish positions in zone membership order.
      const firstPositions = new Map<string, Position>();
      for (const view of views) {
        const id = view.id;
        if (containedViewIds.has(id) && !firstPositions.has(id)) firstPositions.set(id, view.position);
      }
      for (const id of containedViewIds) {
        const position = firstPositions.get(id);
        if (position) startPositions.set(id, position);
      }
    }

    const cleanup = () => {
      stopDrag();
      window.removeEventListener('blur', endDrag);
      zoneDragCleanupRef.current = null;
    };

    const endDrag = () => {
      onSingleDragPosChange(new Map());
      setZoneDrag(null);
      setZoneDragDelta({ dx: 0, dy: 0 });
      cleanup();
    };

    const deltaTo = (ev: MouseEvent) => ({
      dx: (ev.clientX - startMouseX) / viewport.zoom,
      dy: (ev.clientY - startMouseY) / viewport.zoom,
    });

    const handleMove = (ev: MouseEvent) => {
      const { dx, dy } = deltaTo(ev);
      setZoneDragDelta({ dx, dy });
      const dragPositions = new Map<string, Position>();
      for (const [id, pos] of startPositions) {
        dragPositions.set(id, { x: pos.x + dx, y: pos.y + dy });
      }
      onSingleDragPosChange(dragPositions);
    };

    const handleUp = (ev: MouseEvent) => {
      const { dx, dy } = deltaTo(ev);
      const positions = new Map<string, Position>();
      for (const [id, pos] of startPositions) {
        positions.set(id, snapPosition({ x: pos.x + dx, y: pos.y + dy }));
      }
      onMoveViews(positions);
      endDrag();
    };

    zoneDragCleanupRef.current = cleanup;
    const stopDrag = trackWindowDrag(handleMove, handleUp);
    window.addEventListener('blur', endDrag);
  }, [zones, views, viewport.zoom, onMoveViews, onSingleDragPosChange]);

  // Clean up zone drag and resize listeners on unmount
  useEffect(() => {
    return () => {
      zoneDragCleanupRef.current?.();
      zoneResizeCleanupRef.current?.();
    };
  }, []);

  const handleZoneResizeStart = useCallback((zoneId: string, direction: ResizeDirection, e: React.MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    const zone = zones.find((z) => z.id === zoneId);
    if (!zone) return;

    zoneResizeCleanupRef.current?.();
    setZoneResize(null);

    const startMouseX = e.clientX;
    const startMouseY = e.clientY;
    // Latest move, kept outside React state so mouseup can commit it before a re-render.
    let latest: { size: Size; position: Position } | null = null;

    const cleanup = () => {
      stopDrag();
      window.removeEventListener('blur', endResize);
      zoneResizeCleanupRef.current = null;
    };

    const endResize = () => {
      setZoneResize(null);
      cleanup();
    };

    const handleMove = (ev: MouseEvent) => {
      const dx = (ev.clientX - startMouseX) / viewport.zoom;
      const dy = (ev.clientY - startMouseY) / viewport.zoom;

      latest = resizeByDrag(zone.size, zone.position, direction, dx, dy);
      setZoneResize({ zoneId, ...latest });
    };

    const handleUp = () => {
      endResize();
      if (latest) {
        onResizeView(zoneId, snapSize(latest.size));
        onMoveView(zoneId, snapPosition(latest.position));
      }
    };

    zoneResizeCleanupRef.current = cleanup;
    const stopDrag = trackWindowDrag(handleMove, handleUp);
    window.addEventListener('blur', endResize);
  }, [zones, viewport.zoom, onResizeView, onMoveView]);

  const handleZoneDelete = useCallback((zoneId: string) => {
    const zone = zones.find((z) => z.id === zoneId);
    if (!zone) return;
    if (zone.containedViewIds.length === 0) {
      onRemoveZone(zoneId, false);
    } else {
      setZoneDeleteDialog({ zoneId, zoneName: zone.displayName, containedCount: zone.containedViewIds.length });
    }
  }, [zones, onRemoveZone]);

  const handleZoneDeleteConfirm = useCallback((removeContents: boolean) => {
    if (zoneDeleteDialog) {
      onRemoveZone(zoneDeleteDialog.zoneId, removeContents);
      setZoneDeleteDialog(null);
    }
  }, [zoneDeleteDialog, onRemoveZone]);

  const handleZoneDeleteCancel = useCallback(() => {
    setZoneDeleteDialog(null);
  }, []);

  return {
    zoneDrag,
    zoneDragDelta,
    zoneResize,
    zoneDeleteDialog,
    handleZoneDragStart,
    handleZoneResizeStart,
    handleZoneDelete,
    handleZoneDeleteConfirm,
    handleZoneDeleteCancel,
  };
}
