import React, { useMemo, useState, useCallback } from 'react';
import type { CanvasView, CanvasViewAttention } from './canvas-types';
import { CanvasSearch } from './CanvasSearch';
import { useViewCycler } from './canvas-attention';
import { AnchorIcon, CanvasIconButton, CenterIcon } from './canvas-buttons';
import type { ElkAlgorithm, LayeredDirection } from '../../../../shared/canvas-layout-types';
import { Tooltip } from '../../../components/Tooltip';

export interface AutolayoutOptions {
  algorithm: ElkAlgorithm;
  direction?: LayeredDirection;
  /** Root node for radial — filled in by the workspace from selectedViewId. */
  rootId?: string;
}

const ALGORITHM_LABELS: Record<ElkAlgorithm, string> = {
  layered: 'Layered',
  radial: 'Radial',
  force: 'Force',
  mrtree: 'Tree',
};

const ALGORITHM_DESCRIPTIONS: Record<ElkAlgorithm, string> = {
  layered: 'Hierarchical flow with spline routing',
  radial: 'Concentric circles from selected card',
  force: 'Physics-based node spreading',
  mrtree: 'Compact tree hierarchy',
};

const DIRECTION_LABELS: Record<LayeredDirection, string> = {
  RIGHT: '\u2192',
  DOWN: '\u2193',
  LEFT: '\u2190',
  UP: '\u2191',
};

const DIRECTIONS: LayeredDirection[] = ['RIGHT', 'DOWN', 'LEFT', 'UP'];
const ALGORITHMS: ElkAlgorithm[] = ['layered', 'radial', 'force', 'mrtree'];
const usesDirection = (algorithm: ElkAlgorithm) => algorithm === 'layered' || algorithm === 'mrtree';

const BUTTON_SIZE = 'w-7 h-7';

/** Previous and next buttons around a count, and the divider after them. */
function Cycler({ what, testId, goPrev, goNext, children }: {
  what: string;
  testId: string;
  goPrev: () => void;
  goNext: () => void;
  children: React.ReactNode;
}) {
  return (
    <>
      <div className="flex items-center gap-0.5" data-testid={`${testId}-cycler`}>
        <CanvasIconButton tooltip={`Previous ${what}`} size={BUTTON_SIZE} testId={`${testId}-prev`} onClick={goPrev}>
          <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
            <polyline points="15 18 9 12 15 6" />
          </svg>
        </CanvasIconButton>
        {children}
        <CanvasIconButton tooltip={`Next ${what}`} size={BUTTON_SIZE} testId={`${testId}-next`} onClick={goNext}>
          <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
            <polyline points="9 18 15 12 9 6" />
          </svg>
        </CanvasIconButton>
      </div>
      <div className="w-px h-4 bg-surface-1 mx-0.5" />
    </>
  );
}

interface CanvasControlsProps {
  zoom: number;
  /** Opens the Add menu at a screen point. */
  onAdd?: (x: number, y: number) => void;
  hasViews?: boolean;
  views: CanvasView[];
  onZoomIn: () => void;
  onZoomOut: () => void;
  onZoomReset: () => void;
  onCenter: () => void;
  onSizeToFit: () => void;
  onSelectView: (viewId: string) => void;
  onAutolayout?: (options: AutolayoutOptions) => void;
  hasSelection?: boolean;
  elkAlgorithm?: ElkAlgorithm;
  elkDirection?: LayeredDirection;
  layoutCenterId?: string | null;
  onElkAlgorithmChange?: (algorithm: ElkAlgorithm) => void;
  onElkDirectionChange?: (direction: LayeredDirection) => void;
  attentionMap?: Map<string, CanvasViewAttention>;
}

export function CanvasControls({ zoom, onAdd, hasViews, views, onZoomIn, onZoomOut, onZoomReset, onCenter, onSizeToFit, onSelectView, onAutolayout, hasSelection, elkAlgorithm: storedAlgorithm, elkDirection: storedDirection, layoutCenterId, onElkAlgorithmChange, onElkDirectionChange, attentionMap }: CanvasControlsProps) {
  const zoomPercent = Math.round(zoom * 100);
  const { count, goNext, goPrev } = useViewCycler(useMemo(() => Array.from(attentionMap?.keys() ?? []), [attentionMap]), onSelectView, 'first');
  const anchors = useViewCycler(useMemo(() => views.filter((v) => v.type === 'anchor').map((v) => v.id), [views]), onSelectView, 'last');
  const [showLayoutMenu, setShowLayoutMenu] = useState(false);
  const algorithm = storedAlgorithm ?? 'layered';
  const direction = storedDirection ?? 'RIGHT';

  const handleLayout = useCallback(() => {
    if (!onAutolayout) return;
    onAutolayout({ algorithm, direction: usesDirection(algorithm) ? direction : undefined });
  }, [onAutolayout, algorithm, direction]);

  const handleAlgorithmSelect = useCallback((alg: ElkAlgorithm) => {
    onElkAlgorithmChange?.(alg);
    if (!onAutolayout) return;
    onAutolayout({ algorithm: alg, direction: usesDirection(alg) ? direction : undefined });
    setShowLayoutMenu(false);
  }, [onElkAlgorithmChange, onAutolayout, direction]);

  return (
    <div
      className="absolute top-2.5 right-2.5 flex items-center gap-0.5 bg-ctp-mantle rounded-lg border border-surface-1 p-0.5 z-raised"
      data-testid="canvas-controls"
    >
      {onAdd && (
        <>
          <button
            type="button"
            aria-haspopup="menu"
            data-testid="canvas-add"
            className="h-7 px-2 flex items-center gap-1 rounded-md text-xs text-ctp-text hover:bg-surface-0 focus-ring"
            onMouseDown={(e) => e.stopPropagation()}
            onClick={(e) => { e.stopPropagation(); const box = e.currentTarget.getBoundingClientRect(); onAdd(box.left, box.bottom + 4); }}
          >
            <span aria-hidden="true">+</span> Add
          </button>
          <div className="w-px h-4 bg-surface-1 mx-0.5" />
        </>
      )}
      {count > 0 && (
        <Cycler what="attention item" testId="canvas-attention" goPrev={goPrev} goNext={goNext}>
          <div
            className="flex items-center gap-1.5 px-1"
            title={`${count} card${count !== 1 ? 's' : ''} need${count === 1 ? 's' : ''} you`}
          >
            <span className="w-2 h-2 rounded-full bg-ctp-warning flex-shrink-0" aria-hidden="true" />
            <span className="text-xs text-ctp-text whitespace-nowrap">
              {count} need{count === 1 ? 's' : ''} you
            </span>
          </div>
        </Cycler>
      )}

      {anchors.count > 0 && (
        <Cycler what="anchor" testId="canvas-anchor" goPrev={anchors.goPrev} goNext={anchors.goNext}>
          <div
            className="flex items-center gap-1 px-1"
            title={`${anchors.count} anchor${anchors.count !== 1 ? 's' : ''}`}
          >
            <AnchorIcon size={14} className="text-ctp-overlay1" />
            <span className="text-xs text-ctp-subtext1 min-w-[2ch] text-center">
              {anchors.count}
            </span>
          </div>
        </Cycler>
      )}

      {hasViews && <CanvasSearch views={views} onSelectView={onSelectView} />}

      {hasViews && <div className="w-px h-4 bg-surface-1 mx-0.5" />}

      <CanvasIconButton
        tooltip="Center viewport"
        size={BUTTON_SIZE}
        testId="canvas-center"
        onClick={onCenter}
      >
        <CenterIcon size={14} />
      </CanvasIconButton>

      {hasViews && (
        <CanvasIconButton
          tooltip="Size to fit all views"
          size={BUTTON_SIZE}
          testId="canvas-size-to-fit"
          onClick={onSizeToFit}
        >
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
            <rect x="3" y="3" width="18" height="18" rx="2" />
            <rect x="7" y="7" width="10" height="10" rx="1" />
          </svg>
        </CanvasIconButton>
      )}

      {hasViews && onAutolayout && (
        <div className="relative flex items-center gap-0.5">
          <CanvasIconButton
            tooltip={`Auto layout (${ALGORITHM_LABELS[algorithm]}${usesDirection(algorithm) ? ' ' + DIRECTION_LABELS[direction] : ''})`}
            size={BUTTON_SIZE}
            testId="canvas-auto-layout"
            onClick={handleLayout}
          >
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              {/* Flow graph: left node branching to two right nodes */}
              <rect x="2" y="9" width="6" height="6" rx="1" />
              <rect x="16" y="3" width="6" height="6" rx="1" />
              <rect x="16" y="15" width="6" height="6" rx="1" />
              <path d="M 8 12 L 12 12 L 12 6 L 16 6" />
              <path d="M 12 12 L 12 18 L 16 18" />
            </svg>
          </CanvasIconButton>
          <CanvasIconButton
            tooltip="Layout options"
            size="w-4 h-7"
            testId="canvas-auto-layout-menu-toggle"
            onClick={() => setShowLayoutMenu(!showLayoutMenu)}
          >
            <svg width="8" height="8" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="3" strokeLinecap="round">
              <polyline points={showLayoutMenu ? '18 15 12 9 6 15' : '6 9 12 15 18 9'} />
            </svg>
          </CanvasIconButton>
          {showLayoutMenu && (
            <div
              className="absolute top-full right-0 mt-1 w-60 bg-ctp-mantle border border-surface-1 rounded-lg shadow-xl p-1 z-dropdown"
              data-testid="canvas-auto-layout-menu"
            >
              <div className="h-6 flex items-center px-2 text-xs text-ctp-overlay1">Auto layout</div>
              {ALGORITHMS.map((alg) => (
                <button
                  key={alg}
                  onClick={() => handleAlgorithmSelect(alg)}
                  role="menuitemradio"
                  aria-checked={algorithm === alg}
                  className="w-full text-left px-2 py-1.5 rounded-md text-xs text-ctp-text hover:bg-surface-0 transition-colors flex items-center justify-between"
                  data-testid={`layout-algorithm-${alg}`}
                >
                  <div>
                    <div>{ALGORITHM_LABELS[alg]}</div>
                    <div className="text-xs text-ctp-overlay1">{ALGORITHM_DESCRIPTIONS[alg]}</div>
                  </div>
                  {algorithm === alg && (
                    <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" className="flex-shrink-0">
                      <polyline points="20 6 9 17 4 12" />
                    </svg>
                  )}
                </button>
              ))}

              {usesDirection(algorithm) && (
                <>
                  <div className="w-full h-px bg-surface-0 my-1" />
                  <div className="h-6 flex items-center px-2 text-xs text-ctp-overlay1">Direction</div>
                  <div className="flex gap-0.5 px-1 pb-1" data-testid="layout-direction-picker">
                    {DIRECTIONS.map((dir) => (
                      <Tooltip key={dir} content={dir.charAt(0) + dir.slice(1).toLowerCase()}>
                        <button
                          onClick={() => {
                            onElkDirectionChange?.(dir);
                            onAutolayout({ algorithm, direction: dir });
                          }}
                          aria-pressed={direction === dir}
                          className={`flex-1 h-7 text-center text-[13px] rounded-md transition-colors ${
                            direction === dir
                              ? 'bg-surface-1 text-ctp-text'
                              : 'text-ctp-subtext0 hover:bg-surface-0 hover:text-ctp-text'
                          }`}
                          aria-label={dir.charAt(0) + dir.slice(1).toLowerCase()}
                          data-testid={`layout-direction-${dir.toLowerCase()}`}
                        >
                          {DIRECTION_LABELS[dir]}
                        </button>
                      </Tooltip>
                    ))}
                  </div>
                </>
              )}

              {algorithm === 'radial' && (
                <>
                  <div className="w-full h-px bg-surface-0 my-1" />
                  <div className="text-xs text-ctp-overlay1 px-2 py-1">
                    {hasSelection
                      ? 'Radiates from the selected card'
                      : layoutCenterId
                        ? 'Radiates from the layout center. Right-click a card to change it.'
                        : 'Select a card, or right-click one and choose Set as layout center.'}
                  </div>
                </>
              )}
            </div>
          )}
        </div>
      )}

      <div className="w-px h-4 bg-surface-1 mx-0.5" />

      <CanvasIconButton
        tooltip="Zoom out"
        size={BUTTON_SIZE}
        testId="canvas-zoom-out"
        onClick={onZoomOut}
      >
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
          <line x1="5" y1="12" x2="19" y2="12" />
        </svg>
      </CanvasIconButton>
      <Tooltip content="Reset zoom">
        <button
          onClick={onZoomReset}
          className="min-w-[3rem] h-7 px-1 flex items-center justify-center rounded-md text-xs text-ctp-subtext1 hover:bg-surface-0 hover:text-ctp-text transition-colors tabular-nums"
          aria-label="Reset zoom"
          data-testid="canvas-zoom-reset"
        >
          {zoomPercent}%
        </button>
      </Tooltip>
      <CanvasIconButton
        tooltip="Zoom in"
        size={BUTTON_SIZE}
        testId="canvas-zoom-in"
        onClick={onZoomIn}
      >
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
          <line x1="12" y1="5" x2="12" y2="19" />
          <line x1="5" y1="12" x2="19" y2="12" />
        </svg>
      </CanvasIconButton>
    </div>
  );
}
