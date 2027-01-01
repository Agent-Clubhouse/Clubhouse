/**
 * useCanvasContextMenu — canvas and view context menu state.
 *
 * Extracted from CanvasWorkspace to isolate menu state from viewport
 * and selection re-render cycles.
 */

import { useState, useCallback } from 'react';
import type { CanvasViewType, Viewport, Position, Size } from './canvas-types';
import type { ContextMenuSelection } from './CanvasContextMenu';
import { screenToCanvas } from './canvas-operations';
import { contentContext } from '../../../../shared/content-context-target';

export interface CanvasContextMenuState {
  x: number;
  y: number;
  canvasX: number;
  canvasY: number;
}

export interface ViewContextMenuState {
  x: number;
  y: number;
  viewId: string;
}

export interface CanvasContextMenuOptions {
  viewport: Viewport;
  layoutCenterId: string | null;
  onAddView: (type: CanvasViewType, position: Position) => void;
  onAddPluginView: (pluginId: string, qualifiedType: string, label: string, position: Position, defaultSize?: Size) => void;
  onSetLayoutCenterId: (value: string | null) => void;
}

export function useCanvasContextMenu(
  { viewport, layoutCenterId, onAddView, onAddPluginView, onSetLayoutCenterId }: CanvasContextMenuOptions,
  containerRef: React.RefObject<HTMLDivElement | null>,
) {
  const [contextMenu, setContextMenu] = useState<CanvasContextMenuState | null>(null);
  const [viewContextMenu, setViewContextMenu] = useState<ViewContextMenuState | null>(null);

  const handleContextMenu = useCallback((e: React.MouseEvent) => {
    if (e.target !== e.currentTarget) return;
    e.preventDefault();
    const rect = containerRef.current?.getBoundingClientRect();
    if (!rect) return;
    const canvasPos = screenToCanvas(e.clientX, e.clientY, rect, viewport);
    setContextMenu({ x: e.clientX, y: e.clientY, canvasX: canvasPos.x, canvasY: canvasPos.y });
  }, [viewport, containerRef]);

  /** From the Add button: the menu opens there, and the card lands in the middle of what's visible. */
  const openAddMenu = useCallback((x: number, y: number) => {
    const rect = containerRef.current?.getBoundingClientRect();
    if (!rect) return;
    const centre = screenToCanvas(rect.left + rect.width / 2, rect.top + rect.height / 2, rect, viewport);
    setViewContextMenu(null);
    setContextMenu({ x, y, canvasX: centre.x, canvasY: centre.y });
  }, [viewport, containerRef]);

  const handleContextMenuAction = useCallback((selection: ContextMenuSelection) => {
    if (!contextMenu) { setContextMenu(null); return; }
    const pos = { x: contextMenu.canvasX, y: contextMenu.canvasY };
    if (selection.kind === 'builtin') {
      onAddView(selection.type, pos);
    } else {
      onAddPluginView(selection.pluginId, selection.qualifiedType, selection.label, pos, selection.defaultSize);
    }
    setContextMenu(null);
  }, [contextMenu, onAddView, onAddPluginView]);

  const handleDismissContextMenu = useCallback(() => {
    setContextMenu(null);
    setViewContextMenu(null);
  }, []);

  const handleViewContextMenu = useCallback((viewId: string, e: React.MouseEvent) => {
    // Content/editor menus win over the surrounding canvas view menu.
    if (e.defaultPrevented) return;
    // CanvasView rescales clientX/Y at zoom, so skip the image hit test here;
    // the preload sees the real coordinates and makes the menu.
    if (e.target instanceof Element && e.target.closest('[data-testid="canvas-view-content"]')
      && contentContext(e.nativeEvent, e.target.ownerDocument, false)) return;
    e.preventDefault();
    e.stopPropagation();
    setViewContextMenu({ x: e.clientX, y: e.clientY, viewId });
  }, []);

  const handleSetLayoutCenter = useCallback((viewId: string) => {
    onSetLayoutCenterId(layoutCenterId === viewId ? null : viewId);
    setViewContextMenu(null);
  }, [layoutCenterId, onSetLayoutCenterId]);

  const handleDismissViewContextMenu = useCallback(() => {
    setViewContextMenu(null);
  }, []);

  const handleCenterViewFromMenu = useCallback((viewId: string, onCenterView: (id: string) => void) => {
    onCenterView(viewId);
    setViewContextMenu(null);
  }, []);

  return {
    contextMenu,
    viewContextMenu,
    handleContextMenu,
    openAddMenu,
    handleContextMenuAction,
    handleDismissContextMenu,
    handleViewContextMenu,
    handleSetLayoutCenter,
    handleDismissViewContextMenu,
    handleCenterViewFromMenu,
  };
}
