import React from 'react';
import type { CanvasView, CanvasViewAttention, Size, Viewport } from './canvas-types';
import { matchAttentionViews, computeOffScreenIndicators, type OffScreenIndicator, type OffScreenDirection } from './canvas-attention';
import { CANVAS_Z } from './canvas-chrome';

interface CanvasAttentionIndicatorsProps {
  views: CanvasView[];
  attentionMap: Map<string, CanvasViewAttention>;
  viewport: Viewport;
  containerSize: Size;
  onNavigate: (viewId: string) => void;
}

/** Arrow rotation for each off-screen direction (degrees, 0 = pointing up). */
const ARROW_ROTATION: Record<OffScreenDirection, number> = {
  'top': 0,
  'top-right': 45,
  'right': 90,
  'bottom-right': 135,
  'bottom': 180,
  'bottom-left': 225,
  'left': 270,
  'top-left': 315,
};

export const CanvasAttentionIndicators = React.memo(function CanvasAttentionIndicators({
  views, attentionMap, viewport, containerSize, onNavigate,
}: CanvasAttentionIndicatorsProps) {
  const targets = React.useMemo(() => matchAttentionViews(views, attentionMap), [views, attentionMap]);
  const indicators = computeOffScreenIndicators(targets, viewport, containerSize);
  return indicators.map(ind => <Bubble key={ind.viewId} {...ind} onNavigate={onNavigate} />);
});

// Panning often leaves a bubble pinned to the same corner or edge.
const Bubble = React.memo(function Bubble({
  viewId, attention, direction, screenX, screenY, onNavigate,
}: OffScreenIndicator & Pick<CanvasAttentionIndicatorsProps, 'onNavigate'>) {
  const isError = attention.level === 'error';
  const rotation = ARROW_ROTATION[direction];
  return (
    <button
      className="absolute flex items-center justify-center group"
      style={{
        zIndex: CANVAS_Z.paneOverlay,
        left: screenX,
        top: screenY,
        transform: 'translate(-50%, -50%)',
      }}
      onClick={(e) => {
        e.stopPropagation();
        onNavigate(viewId);
      }}
      title={attention.message}
      data-testid={`canvas-offscreen-${viewId}`}
    >
      {/* Bubble */}
      <div
        className={`
          w-8 h-8 rounded-full flex items-center justify-center
          shadow-lg cursor-pointer transition-transform
          group-hover:scale-110
          ${isError
            ? 'bg-ctp-error/90 hover:bg-ctp-error'
            : 'bg-ctp-warning/90 hover:bg-ctp-warning'
          }
        `}
      >
        {/* Arrow pointing toward the off-screen card */}
        <svg
          width="14"
          height="14"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2.5"
          strokeLinecap="round"
          strokeLinejoin="round"
          className="text-ctp-crust"
          style={{ transform: `rotate(${rotation}deg)` }}
        >
          <line x1="12" y1="19" x2="12" y2="5" />
          <polyline points="5 12 12 5 19 12" />
        </svg>
      </div>
    </button>
  );
});
