/**
 * ZoneBackground — the translucent themed background area for a zone.
 * Renders at the zone's position/size with the zone's theme background color
 * and a grid dot pattern matching the canvas background in absolute position.
 * Includes resize handles on all edges and corners.
 */

import React from 'react';
import type { ZoneCanvasView, Size, Position } from './canvas-types';
import { GRID_SIZE } from './canvas-types';
import { useZoneTheme } from './ZoneThemeProvider';
import { ResizeHandles, type ResizeDirection } from './ResizeHandles';

/**
 * Zone backgrounds paint in a dedicated band strictly below every widget.
 *
 * A zone's own zIndex comes from the same counter as widgets, so a zone created
 * after a widget outranks it. Because zones deliberately do not swallow existing
 * widgets on creation, the normal way to put an older widget into a zone is to
 * drag or resize the zone over it — and the widget would then be painted behind
 * the zone's opaque background, invisible until clicked (which bumps it to the
 * front). Offsetting into a negative band keeps zone-vs-zone relative order while
 * guaranteeing the background never covers a widget. See also #1117, which fixed
 * the same class of bug for wires.
 */
export const ZONE_BACKGROUND_Z_BASE = -100000;

interface ZoneBackgroundProps {
  zone: ZoneCanvasView;
  /** Offset to apply during drag. */
  dragOffset?: { dx: number; dy: number };
  /** Override size/position during a resize operation. */
  resizeOverride?: { size: Size; position: Position };
  /** Called when the user starts resizing by dragging an edge or corner. */
  onResizeStart?: (direction: ResizeDirection, e: React.MouseEvent) => void;
}

export function ZoneBackground({ zone, dragOffset, resizeOverride, onResizeStart }: ZoneBackgroundProps) {
  const theme = useZoneTheme(zone.themeId);
  if (!theme) return null;

  const bgColor = theme.colors.crust;
  const dotColor = theme.colors.surface2;
  const borderColor = theme.colors.accent;

  const width = resizeOverride?.size.width ?? zone.size.width;
  const height = resizeOverride?.size.height ?? zone.size.height;
  const left = resizeOverride?.position.x ?? zone.position.x;
  const top = resizeOverride?.position.y ?? zone.position.y;

  return (
    <div
      className="absolute rounded-lg border-2 border-dashed"
      style={{
        left,
        top,
        width,
        height,
        zIndex: ZONE_BACKGROUND_Z_BASE + zone.zIndex,
        backgroundColor: bgColor,
        borderColor: `${borderColor}60`,
        backgroundImage: `radial-gradient(circle, ${dotColor}73 0.75px, transparent 0.75px)`,
        backgroundSize: `${GRID_SIZE}px ${GRID_SIZE}px`,
        backgroundPosition: `${-left % GRID_SIZE}px ${-top % GRID_SIZE}px`,
        pointerEvents: 'none',
        ...(dragOffset && {
          transform: `translate(${dragOffset.dx}px, ${dragOffset.dy}px)`,
          willChange: 'transform',
        }),
      }}
      data-testid={`zone-background-${zone.id}`}
    >
      {/* ── Resize handles ─────────────────────────────────── */}
      {onResizeStart && (
        <ResizeHandles
          corner={14}
          testId={(direction) => `zone-resize-${direction}-${zone.id}`}
          onResizeStart={onResizeStart}
          grip={{ className: 'absolute bottom-0.5 right-0.5', style: { color: `${borderColor}80` } }}
        />
      )}
    </div>
  );
}
