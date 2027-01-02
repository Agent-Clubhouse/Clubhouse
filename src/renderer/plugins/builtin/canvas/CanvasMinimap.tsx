import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { CanvasView, CanvasViewAttention, Viewport, Size } from './canvas-types';
import {
  computeMinimapBounds,
  type MinimapBounds,
  canvasToMinimap,
  fitToMinimap,
  viewportToCanvasRect,
  minimapToCanvas,
  centerViewportOn,
  MINIMAP_WIDTH,
  MINIMAP_HEIGHT,
  MINIMAP_INITIAL_HIDE_DELAY,
  MINIMAP_INTERACTION_HIDE_DELAY,
  minimapStartsCollapsed,
} from './canvas-minimap';
import type { PluginCanvasView } from './canvas-types';
import { CANVAS_Z } from './canvas-chrome';
import { AnchorIcon } from './canvas-buttons';
import { trackWindowDrag } from '../../../utils/window-drag';

// ── Types ────────────────────────────────────────────────────────────

interface CanvasMinimapProps {
  views: CanvasView[];
  viewport: Viewport;
  containerSize: Size;
  selectedViewId: string | null;
  selectedIds: ReadonlySet<string>;
  attentionMap: Map<string, CanvasViewAttention>;
  onViewportChange: (viewport: Viewport) => void;
  autoHide: boolean;
  onAutoHideChange: (value: boolean) => void;
}

// ── Tiny SVG icons for minimap view type badges ─────────────────────

function BadgeIcon({ view }: { view: CanvasView }) {
  const shape = badgeShape(view);
  return shape && (
    <svg width="8" height="8" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
      {BADGE_SHAPES[shape]}
    </svg>
  );
}

const BADGE_SHAPES = {
  agent: (
    <>
      <rect x="3" y="11" width="18" height="10" rx="2" />
      <circle cx="12" cy="5" r="4" />
    </>
  ),
  file: (
    <>
      <path d="M14 2H6a2 2 0 00-2 2v16a2 2 0 002 2h12a2 2 0 002-2V8z" />
      <polyline points="14 2 14 8 20 8" />
    </>
  ),
  terminal: (
    <>
      <polyline points="4 17 10 11 4 5" />
      <line x1="12" y1="19" x2="20" y2="19" />
    </>
  ),
  browser: (
    <>
      <circle cx="12" cy="12" r="10" />
      <line x1="2" y1="12" x2="22" y2="12" />
      <path d="M12 2a15.3 15.3 0 014 10 15.3 15.3 0 01-4 10 15.3 15.3 0 01-4-10 15.3 15.3 0 014-10z" />
    </>
  ),
  git: (
    <>
      <circle cx="12" cy="18" r="3" />
      <circle cx="6" cy="6" r="3" />
      <circle cx="18" cy="6" r="3" />
      <path d="M18 9a9 9 0 01-9 9" />
      <path d="M6 9v3a3 3 0 003 3h6" />
    </>
  ),
  plugin: <rect x="4" y="4" width="16" height="16" rx="2" />,
};

function badgeShape(view: CanvasView): keyof typeof BADGE_SHAPES | null {
  if (view.type === 'agent') return 'agent';
  if (view.type !== 'plugin') return null;
  const wt = (view as PluginCanvasView).pluginWidgetType;
  if (wt.includes('file')) return 'file';
  if (wt.includes('terminal') || wt.includes('shell')) return 'terminal';
  if (wt.includes('browser') || wt.includes('webview')) return 'browser';
  if (wt.includes('git')) return 'git';
  return 'plugin';
}

// ── Component ────────────────────────────────────────────────────────

const minimapSize: Size = { width: MINIMAP_WIDTH, height: MINIMAP_HEIGHT };

// A pan inside the padded board changes the viewport marker but leaves every
// box in place. Compare the four bounds as numbers so those pans skip the list.
const ViewBoxes = React.memo(function ViewBoxes({
  views, selectedViewId, selectedIds, attentionMap, ...worldBounds
}: Pick<CanvasMinimapProps, 'views' | 'selectedViewId' | 'selectedIds' | 'attentionMap'> & MinimapBounds) {
  return views.map((view) => {
    const rect = canvasToMinimap(
      { x: view.position.x, y: view.position.y, width: view.size.width, height: view.size.height },
      worldBounds,
      minimapSize,
    );

    // Determine highlight color
    const isSelected = view.id === selectedViewId || selectedIds.has(view.id);
    const attention = attentionMap.get(view.id);
    const highlight = attention?.level ?? (isSelected ? 'accent' : null);
    const borderColor = highlight ? `rgb(var(--ctp-${highlight}) / 0.9)` : 'rgb(var(--ctp-surface2) / 0.8)';
    const bgColor = highlight ? `rgb(var(--ctp-${highlight}) / 0.15)` : 'rgb(var(--ctp-mantle) / 0.3)';

    // Anchors render as small icons instead of boxes
    if (view.type === 'anchor') {
      return (
        <div
          key={view.id}
          className="absolute flex items-center justify-center text-ctp-accent pointer-events-none"
          style={{
            left: rect.x,
            top: rect.y,
            width: Math.max(rect.width, 10),
            height: Math.max(rect.height, 10),
          }}
          data-testid={`minimap-view-${view.id}`}
        >
          <AnchorIcon size={10} strokeWidth={2.5} />
        </div>
      );
    }

    // Minimum visible size for tiny views
    const minW = 6;
    const minH = 4;

    return (
      <div
        key={view.id}
        className="absolute flex items-center justify-center pointer-events-none"
        style={{
          left: rect.x,
          top: rect.y,
          width: Math.max(rect.width, minW),
          height: Math.max(rect.height, minH),
          border: `1px solid ${borderColor}`,
          backgroundColor: bgColor,
          borderRadius: 2,
        }}
        data-testid={`minimap-view-${view.id}`}
      >
        {/* Show icon only if the box is large enough */}
        {rect.width >= 12 && rect.height >= 12 && (
          <span className="text-ctp-overlay1 opacity-70">
            <BadgeIcon view={view} />
          </span>
        )}
      </div>
    );
  });
});

export const CanvasMinimap = React.memo(function CanvasMinimap({
  views,
  viewport,
  containerSize,
  selectedViewId,
  selectedIds,
  attentionMap,
  onViewportChange,
  autoHide,
  onAutoHideChange,
}: CanvasMinimapProps) {
  const compact = minimapStartsCollapsed(containerSize);
  const [openedCompact, setOpenedCompact] = useState(false);
  useEffect(() => { if (!compact) setOpenedCompact(false); }, [compact]);
  const [timerVisible, setVisible] = useState(true);
  // Opened by hand on a small canvas, it stays until it is closed by hand.
  const visible = compact || timerVisible;
  const hideTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const minimapRef = useRef<HTMLDivElement>(null);
  const mountTimeRef = useRef(Date.now());

  const scheduleHide = useCallback((delay: number) => {
    if (hideTimerRef.current) clearTimeout(hideTimerRef.current);
    hideTimerRef.current = setTimeout(() => setVisible(false), delay);
  }, []);

  const cancelHide = useCallback(() => {
    if (hideTimerRef.current) {
      clearTimeout(hideTimerRef.current);
      hideTimerRef.current = null;
    }
  }, []);

  // Compute hide delay: during the initial window use remaining time, then 1s
  const getHideDelay = useCallback(() => {
    const elapsed = Date.now() - mountTimeRef.current;
    if (elapsed < MINIMAP_INITIAL_HIDE_DELAY) {
      return MINIMAP_INITIAL_HIDE_DELAY - elapsed;
    }
    return MINIMAP_INTERACTION_HIDE_DELAY;
  }, []);

  // Auto-hide on viewport or view changes
  const changeFingerprint = `${viewport.panX},${viewport.panY},${viewport.zoom},${views.length}`;
  useEffect(() => {
    setVisible(true);
    if (!autoHide) {
      cancelHide();
      return;
    }
    scheduleHide(getHideDelay());
    return cancelHide;
  }, [changeFingerprint, autoHide, scheduleHide, cancelHide, getHideDelay]);

  // Show on hover even if auto-hidden
  const handleMouseEnter = useCallback(() => {
    cancelHide();
    setVisible(true);
  }, [cancelHide]);
  const handleMouseLeave = useCallback(() => {
    if (!autoHide) return;
    scheduleHide(MINIMAP_INTERACTION_HIDE_DELAY);
  }, [autoHide, scheduleHide]);

  const prevWorldBoundsRef = useRef<MinimapBounds | null>(null);
  const worldBounds = useMemo(() => {
    const next = computeMinimapBounds(views, viewport, containerSize);
    const prev = prevWorldBoundsRef.current;
    if (prev && prev.x === next.x && prev.y === next.y && prev.width === next.width && prev.height === next.height) {
      return prev;
    }
    prevWorldBoundsRef.current = next;
    return next;
  }, [views, viewport, containerSize]);
  const worldBoundsRef = useRef(worldBounds);
  worldBoundsRef.current = worldBounds;
  const zoomRef = useRef(viewport.zoom);
  zoomRef.current = viewport.zoom;
  const onViewportChangeRef = useRef(onViewportChange);
  onViewportChangeRef.current = onViewportChange;

  // Viewport rect on the minimap
  const vpCanvasRect = viewportToCanvasRect(viewport, containerSize);
  const vpMiniRect = canvasToMinimap(vpCanvasRect, worldBounds, minimapSize);

  // Click-to-navigate: recenter viewport where the user clicks
  const handleMinimapClick = useCallback((e: React.MouseEvent) => {
    const el = minimapRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const mx = e.clientX - rect.left;
    const my = e.clientY - rect.top;
    const canvasPos = minimapToCanvas(mx, my, worldBounds, minimapSize);
    const newPan = centerViewportOn(canvasPos, containerSize, viewport.zoom);
    onViewportChange({ ...viewport, ...newPan });
  }, [worldBounds, containerSize, viewport, onViewportChange]);

  // Drag to pan viewport indicator
  const [dragging, setDragging] = useState(false);
  const dragStartRef = useRef<{ mx: number; my: number; panX: number; panY: number } | null>(null);

  const handleVpMouseDown = useCallback((e: React.MouseEvent) => {
    e.stopPropagation();
    e.preventDefault();
    setDragging(true);
    dragStartRef.current = {
      mx: e.clientX,
      my: e.clientY,
      panX: viewport.panX,
      panY: viewport.panY,
    };
  }, [viewport.panX, viewport.panY]);

  useEffect(() => {
    if (!dragging) return;
    const handleMouseMove = (e: MouseEvent) => {
      const start = dragStartRef.current;
      if (!start) return;
      const el = minimapRef.current;
      if (!el) return;

      // Convert pixel delta on minimap to canvas-space delta
      const { scale } = fitToMinimap(worldBoundsRef.current, minimapSize);

      // Dragging the viewport box right means the viewport moves right in
      // canvas-space, which means panX decreases.
      onViewportChangeRef.current({
        panX: start.panX - (e.clientX - start.mx) / scale,
        panY: start.panY - (e.clientY - start.my) / scale,
        zoom: zoomRef.current,
      });
    };
    const handleMouseUp = () => setDragging(false);
    return trackWindowDrag(handleMouseMove, handleMouseUp);
  }, [dragging]);

  // Don't show minimap if no views and container is empty
  if (views.length === 0 && containerSize.width === 0) return null;

  if (compact && !openedCompact) {
    return (
      <button
        type="button"
        aria-label="Show minimap"
        aria-expanded={false}
        title="Show minimap"
        onClick={() => setOpenedCompact(true)}
        className="absolute right-3 bottom-3 w-7 h-7 rounded-md border border-surface-1 bg-ctp-mantle flex items-center justify-center text-ctp-subtext1 hover:bg-surface-0 hover:text-ctp-text cursor-pointer focus-ring"
        style={{ zIndex: CANVAS_Z.minimap }}
        data-testid="canvas-minimap-show"
      >
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M3 6l6-2 6 2 6-2v14l-6 2-6-2-6 2z" /><path d="M9 4v14M15 6v14" />
        </svg>
      </button>
    );
  }

  return (
    <div
      ref={minimapRef}
      className="absolute right-3 bottom-3 rounded-lg border border-surface-0 bg-ctp-mantle/90 backdrop-blur-sm shadow-lg overflow-hidden select-none"
      style={{
        width: MINIMAP_WIDTH,
        height: MINIMAP_HEIGHT,
        zIndex: CANVAS_Z.minimap,
        opacity: visible ? 1 : 0,
        pointerEvents: visible ? 'auto' : 'none',
        transition: 'opacity 200ms ease',
      }}
      onMouseEnter={handleMouseEnter}
      onMouseLeave={handleMouseLeave}
      onClick={handleMinimapClick}
      data-testid="canvas-minimap"
    >
      {/* View boxes */}
      <ViewBoxes
        {...worldBounds}
        views={views}
        selectedViewId={selectedViewId}
        selectedIds={selectedIds}
        attentionMap={attentionMap}
      />

      {/* Viewport indicator */}
      <div
        className="absolute border border-ctp-text/40 bg-ctp-text/5 cursor-grab active:cursor-grabbing"
        style={{
          left: vpMiniRect.x,
          top: vpMiniRect.y,
          width: Math.max(vpMiniRect.width, 4),
          height: Math.max(vpMiniRect.height, 4),
          borderRadius: 2,
          pointerEvents: 'auto',
        }}
        onMouseDown={handleVpMouseDown}
        data-testid="minimap-viewport"
      />

      {compact && (
        <button
          type="button"
          aria-label="Hide minimap"
          title="Hide minimap"
          onClick={(e) => { e.stopPropagation(); setOpenedCompact(false); }}
          className="absolute top-1 right-1 w-6 h-6 rounded-md flex items-center justify-center bg-ctp-mantle text-ctp-subtext1 hover:bg-surface-0 hover:text-ctp-text cursor-pointer focus-ring"
          data-testid="canvas-minimap-hide"
        >
          <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18" /></svg>
        </button>
      )}

      {/* Auto-hide checkbox. On a small canvas the button above decides instead. */}
      {!compact && <label
        className="absolute bottom-1 left-1.5 flex items-center gap-1 cursor-pointer"
        style={{ pointerEvents: 'auto' }}
        onClick={(e) => e.stopPropagation()}
        data-testid="minimap-autohide-label"
      >
        <input
          type="checkbox"
          checked={autoHide}
          onChange={(e) => {
            onAutoHideChange(e.target.checked);
            if (!e.target.checked) setVisible(true);
          }}
          className="w-2.5 h-2.5 accent-ctp-accent cursor-pointer"
          data-testid="minimap-autohide-checkbox"
        />
        <span className="text-[11px] text-ctp-subtext0 leading-none select-none">Auto hide</span>
      </label>}
    </div>
  );
});
