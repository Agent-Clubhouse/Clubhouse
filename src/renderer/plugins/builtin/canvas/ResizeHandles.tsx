import React from 'react';

export type ResizeDirection = 'n' | 's' | 'e' | 'w' | 'ne' | 'nw' | 'se' | 'sw';

const HANDLES: Record<ResizeDirection, { at: string; cursor: string }> = {
  n: { at: 'top-0', cursor: 'ns-resize' },
  s: { at: 'bottom-0', cursor: 'ns-resize' },
  w: { at: 'left-0', cursor: 'ew-resize' },
  e: { at: 'right-0', cursor: 'ew-resize' },
  nw: { at: 'top-0 left-0', cursor: 'nwse-resize' },
  ne: { at: 'top-0 right-0', cursor: 'nesw-resize' },
  sw: { at: 'bottom-0 left-0', cursor: 'nesw-resize' },
  se: { at: 'bottom-0 right-0', cursor: 'nwse-resize' },
};

const ALL_DIRECTIONS = Object.keys(HANDLES) as ResizeDirection[];

/** Size of edge resize zones in pixels */
const EDGE_SIZE = 6;

function handleSize(direction: ResizeDirection, corner: number): React.CSSProperties {
  if (direction.length === 2) return { width: corner, height: corner, zIndex: 11 };
  return direction === 'n' || direction === 's'
    ? { height: EDGE_SIZE, left: corner, right: corner, zIndex: 10 }
    : { width: EDGE_SIZE, top: corner, bottom: corner, zIndex: 10 };
}

/** The strips and corners a canvas card, anchor or zone is resized by. */
export function ResizeHandles({ corner, directions = ALL_DIRECTIONS, testId, onResizeStart, grip }: {
  /** Size of the corner zones in pixels, which the edges stop short of. */
  corner: number;
  directions?: ResizeDirection[];
  testId: (direction: ResizeDirection) => string;
  onResizeStart: (direction: ResizeDirection, e: React.MouseEvent) => void;
  /** Placement of the lines drawn in the bottom right corner. */
  grip?: { className: string; style?: React.CSSProperties };
}) {
  return directions.map((direction) => (
    <div
      key={direction}
      className={`absolute ${HANDLES[direction].at} pointer-events-auto`}
      style={{ ...handleSize(direction, corner), cursor: HANDLES[direction].cursor }}
      onMouseDown={(e) => onResizeStart(direction, e)}
      data-testid={testId(direction)}
    >
      {direction === 'se' && grip && (
        <svg width="12" height="12" viewBox="0 0 12 12" {...grip}>
          <line x1="10" y1="2" x2="2" y2="10" stroke="currentColor" strokeWidth="1" />
          <line x1="10" y1="6" x2="6" y2="10" stroke="currentColor" strokeWidth="1" />
        </svg>
      )}
    </div>
  ));
}
