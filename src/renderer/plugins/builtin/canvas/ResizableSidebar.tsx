import React, { useState, useCallback, useLayoutEffect, useRef } from 'react';
import { useElementWidth } from '../../../hooks/useElementWidth';
import { ResizeDivider } from '../../../components/ResizeDivider';
import { useRailHover } from '../../../hooks/useRailHover';

/** Width of the collapsed rail in pixels. */
export const RAIL_WIDTH = 28;

/** Default minimum sidebar width in pixels. */
export const DEFAULT_MIN_WIDTH = 120;

/** Default maximum sidebar width in pixels. */
export const DEFAULT_MAX_WIDTH = 400;

/** What the content beside the sidebar keeps before the sidebar gives way. */
export const MIN_CONTENT_WIDTH = 260;

interface ResizableSidebarProps {
  /** Default width when first rendered. */
  defaultWidth: number;
  /** Minimum sidebar width (clamped during resize). */
  minWidth?: number;
  /** Maximum sidebar width (clamped during resize). */
  maxWidth?: number;
  /** Extra class names for the sidebar container. */
  className?: string;
  /** Sidebar content. */
  children: React.ReactNode;
}

export function ResizableSidebar({
  defaultWidth,
  minWidth = DEFAULT_MIN_WIDTH,
  maxWidth = DEFAULT_MAX_WIDTH,
  className = '',
  children,
}: ResizableSidebarProps) {
  const [width, setWidth] = useState(defaultWidth);
  const [collapsed, setCollapsed] = useState(false);
  const { hovered, setHovered, onEnter, onLeave } = useRailHover();

  const handleResize = useCallback(
    (delta: number) => {
      setWidth((w) => Math.min(maxWidth, Math.max(minWidth, w + delta)));
    },
    [minWidth, maxWidth],
  );

  // The row this sidebar shares with its content. Too narrow for both: the
  // sidebar becomes a rail that opens over the content, until there is room.
  const root = useRef<HTMLDivElement>(null);
  const row = useRef<HTMLElement | null>(null);
  useLayoutEffect(() => { row.current = root.current?.parentElement ?? null; });
  const available = useElementWidth(row, true);
  const crowded = available > 0 && available < minWidth + MIN_CONTENT_WIDTH;
  const [pinned, setPinned] = useState(false);
  const shownWidth = available > 0 && !crowded ? Math.min(width, available - MIN_CONTENT_WIDTH) : width;

  const toggleCollapse = useCallback(() => {
    setCollapsed((prev) => !prev);
    setHovered(false);
  }, [setHovered]);

  if (collapsed || crowded) {
    const open = hovered || (crowded && pinned);
    return (
      <div
        ref={root}
        className="relative flex-shrink-0"
        style={{ width: RAIL_WIDTH }}
        data-testid="resizable-sidebar-rail"
      >
        {/* Collapsed rail */}
        <button
          type="button"
          className="h-full w-full border-r border-surface-0 bg-ctp-mantle/30 flex items-center justify-center cursor-pointer focus-ring"
          onMouseEnter={onEnter}
          onMouseLeave={onLeave}
          onClick={crowded ? () => { setPinned(!open); setHovered(false); } : toggleCollapse}
          aria-label="Expand sidebar"
          aria-expanded={open}
          title="Expand sidebar"
        >
          <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className="text-ctp-subtext0" data-testid="rail-expand-icon">
            <path d={crowded && open ? 'M15 6l-6 6 6 6' : 'M9 6l6 6-6 6'} />
          </svg>
        </button>

        {/* Hover overlay — floats over the content area */}
        {open && (
          <div
            className={`absolute top-0 z-10 h-full shadow-xl border-r border-surface-0 bg-ctp-mantle ${className}`}
            // Beside the rail when crowded, so the rail can still close it; over it otherwise.
            style={{ left: crowded ? RAIL_WIDTH : 0, width: crowded ? Math.min(width, available - RAIL_WIDTH) : width }}
            onMouseEnter={onEnter}
            onMouseLeave={onLeave}
            data-testid="resizable-sidebar-overlay"
          >
            {children}
          </div>
        )}
      </div>
    );
  }

  return (
    <>
      <div
        ref={root}
        className={`flex-shrink-0 ${className}`}
        style={{ width: shownWidth }}
        data-testid="resizable-sidebar"
      >
        {children}
      </div>
      <ResizeDivider
        onResize={handleResize}
        onToggleCollapse={toggleCollapse}
        collapsed={collapsed}
      />
    </>
  );
}
