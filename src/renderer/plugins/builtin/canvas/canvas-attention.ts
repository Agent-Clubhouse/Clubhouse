// ── Canvas attention — compute which views need user attention ────────

import { useState, useEffect, useMemo, useCallback } from 'react';
import type { CanvasView, CanvasViewAttention, Viewport, Size } from './canvas-types';
import type { PluginAPI, PluginAgentDetailedStatus } from '../../../../shared/plugin-types';
import { useCanvasAgents } from './canvas-agents';

// ── Pure helpers (exported for tests) ────────────────────────────────

/** Derive attention from an agent's detailed status. */
export function agentAttention(
  viewId: string,
  status: PluginAgentDetailedStatus | null,
): CanvasViewAttention | null {
  if (!status) return null;
  if (status.state === 'needs_permission') {
    return { level: 'warning', message: status.message, viewId };
  }
  if (status.state === 'tool_error') {
    return { level: 'error', message: status.message, viewId };
  }
  return null;
}

/** Determine which edge of the viewport a view sits on (or null if visible). */
export type OffScreenDirection = 'top' | 'bottom' | 'left' | 'right' | 'top-left' | 'top-right' | 'bottom-left' | 'bottom-right';

export interface OffScreenIndicator {
  viewId: string;
  attention: CanvasViewAttention;
  direction: OffScreenDirection;
  /** Position in screen-space (px from viewport edge) for rendering the bubble. */
  screenX: number;
  screenY: number;
}

/**
 * Compute the screen-space bounding rect of a canvas view given the current viewport.
 */
export function viewToScreenRect(
  view: CanvasView,
  viewport: Viewport,
): { left: number; top: number; right: number; bottom: number } {
  const left = (view.position.x + viewport.panX) * viewport.zoom;
  const top = (view.position.y + viewport.panY) * viewport.zoom;
  const right = left + view.size.width * viewport.zoom;
  const bottom = top + view.size.height * viewport.zoom;
  return { left, top, right, bottom };
}

/**
 * Check whether a view's screen rect is fully outside the visible container area.
 */
export function isViewOffScreen(
  screenRect: { left: number; top: number; right: number; bottom: number },
  containerSize: Size,
): boolean {
  return (
    screenRect.right < 0 ||
    screenRect.bottom < 0 ||
    screenRect.left > containerSize.width ||
    screenRect.top > containerSize.height
  );
}

/**
 * Get the primary direction an off-screen view is relative to the viewport.
 */
export function getOffScreenDirection(
  screenRect: { left: number; top: number; right: number; bottom: number },
  containerSize: Size,
): OffScreenDirection {
  const cx = (screenRect.left + screenRect.right) / 2;
  const cy = (screenRect.top + screenRect.bottom) / 2;

  const vertical = cy < 0 ? 'top' : cy > containerSize.height ? 'bottom' : null;
  const horizontal = cx < 0 ? 'left' : cx > containerSize.width ? 'right' : null;

  if (vertical && horizontal) return `${vertical}-${horizontal}`;
  return vertical ?? horizontal ?? 'right';
}

/** Clamp a value to the visible container area with padding. */
function clampToContainer(value: number, max: number, pad: number): number {
  return Math.max(pad, Math.min(max - pad, value));
}

/**
 * Compute screen position for an off-screen indicator bubble.
 * The bubble is placed on the edge of the viewport closest to the off-screen view.
 */
export function computeIndicatorPosition(
  screenRect: { left: number; top: number; right: number; bottom: number },
  containerSize: Size,
  direction: OffScreenDirection,
): { screenX: number; screenY: number } {
  const cx = (screenRect.left + screenRect.right) / 2;
  const cy = (screenRect.top + screenRect.bottom) / 2;
  const pad = 24; // Keep bubbles away from corners

  return {
    screenX: direction.endsWith('left') ? 8
      : direction.endsWith('right') ? containerSize.width - 8
        : clampToContainer(cx, containerSize.width, pad),
    screenY: direction.startsWith('top') ? 8
      : direction.startsWith('bottom') ? containerSize.height - 8
        : clampToContainer(cy, containerSize.height, pad),
  };
}

interface AttentionTarget {
  viewId: string;
  attention: CanvasViewAttention;
  view: CanvasView;
}

/** Keep alert order and the first matching card, independently of viewport changes. */
export function matchAttentionViews(views: CanvasView[], attentionMap: Map<string, CanvasViewAttention>) {
  if (!attentionMap.size) return [];
  const byId = new Map<string, CanvasView>();
  for (const view of views) {
    if (byId.size === attentionMap.size) break;
    const id = view.id;
    if (attentionMap.has(id) && !byId.has(id)) byId.set(id, view);
  }
  const targets: AttentionTarget[] = [];
  for (const [viewId, attention] of attentionMap) {
    const view = byId.get(viewId);
    if (view) targets.push({ viewId, attention, view });
  }
  return targets;
}

/**
 * Compute off-screen indicators for all views that need attention.
 */
export function computeOffScreenIndicators(
  targets: AttentionTarget[],
  viewport: Viewport,
  containerSize: Size,
): OffScreenIndicator[] {
  const indicators: OffScreenIndicator[] = [];

  for (const { viewId, attention, view } of targets) {
    const screenRect = viewToScreenRect(view, viewport);
    if (!isViewOffScreen(screenRect, containerSize)) continue;

    const direction = getOffScreenDirection(screenRect, containerSize);
    const { screenX, screenY } = computeIndicatorPosition(screenRect, containerSize, direction);

    indicators.push({ viewId, attention, direction, screenX, screenY });
  }

  return indicators;
}

// ── React hook ───────────────────────────────────────────────────────

/**
 * Hook that computes attention state for all views on the canvas.
 * Returns a Map from viewId → CanvasViewAttention for views that need attention.
 */
export function useCanvasAttention(
  views: CanvasView[],
  api: PluginAPI,
): Map<string, CanvasViewAttention> {
  const statuses = useCanvasAgents(api.agents, data => views.map(view =>
    view.type === 'agent' && view.agentId ? data.detail(view.agentId) : null,
  ));

  return useMemo(() => {
    const map = new Map<string, CanvasViewAttention>();

    views.forEach((view, i) => {
      const att = agentAttention(view.id, statuses[i]);
      if (att) map.set(view.id, att);
    });

    return map;
  }, [views, statuses]);
}

/**
 * Hook for cycling through some of the canvas's views. When the list gets
 * shorter than the current position, it goes on from the first or last view.
 */
export function useViewCycler(
  viewIds: string[],
  onNavigate: (viewId: string) => void,
  outOfRange: 'first' | 'last',
): { count: number; goNext: () => void; goPrev: () => void } {
  const [currentIndex, setCurrentIndex] = useState(0);
  const count = viewIds.length;

  useEffect(() => {
    if (currentIndex >= count && count > 0) {
      setCurrentIndex(outOfRange === 'first' ? 0 : count - 1);
    }
  }, [count, currentIndex, outOfRange]);

  const go = useCallback((index: number) => {
    if (count === 0) return;
    const next = (index + count) % count;
    setCurrentIndex(next);
    onNavigate(viewIds[next]);
  }, [count, viewIds, onNavigate]);

  const goNext = useCallback(() => go(currentIndex + 1), [go, currentIndex]);
  const goPrev = useCallback(() => go(currentIndex - 1), [go, currentIndex]);

  return { count, goNext, goPrev };
}
