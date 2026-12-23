import React, { memo, useCallback, useRef, useState, useEffect, useMemo } from 'react';
import type { CanvasView, AgentCanvasView as AgentCanvasViewType, AnchorCanvasView as AnchorCanvasViewType, PluginCanvasView as PluginCanvasViewType, Position, Size } from './canvas-types';
import { InlineRename } from './InlineRename';
import { ResizeHandles, type ResizeDirection } from './ResizeHandles';
import { MIN_VIEW_WIDTH, MIN_VIEW_HEIGHT, ANCHOR_HEIGHT } from './canvas-types';
import type { ProjectInfo } from '../../../../shared/plugin-types';
import { AgentCanvasView } from './AgentCanvasView';
import type { PluginAPI, CanvasWidgetMetadata } from '../../../../shared/plugin-types';
import type { CanvasViewAttention } from './canvas-types';
import { getRegisteredWidgetType, generatePluginWidgetDisplayName, isWidgetPending, onRegistryChange, parsePluginWidgetType } from '../../canvas-widget-registry';
import { usePluginStore } from '../../plugin-store';
import { useRemoteProjectStore, isRemoteProjectId, parseNamespacedId } from '../../../stores/remoteProjectStore';
import { AnnexUnsupportedPlaceholder } from '../../../features/annex/AnnexUnsupportedPlaceholder';
import { LinkDropdown } from './LinkDropdown';
import { PendingWidgetPlaceholder } from './PendingWidgetPlaceholder';
import { StatusDot } from '../../../features/agents/agent-status';
import { sanitizeSvg } from '../../../utils/sanitize-svg';
import { AGENT_ICON } from './canvas-icons';
import { cardDot } from './canvas-card-status';
import { AnchorIcon, CanvasIconButton, CenterIcon, CloseIcon, WireIcon } from './canvas-buttons';
import { containScrollableWheel, stopPlainWheelPropagation } from '../../../hooks/useWheelContainment';

// ── Helpers ─────────────────────────────────────────────────────────

/** Build a project context label for the title bar, e.g. "(Clubhouse)". */
export function buildProjectContext(view: CanvasView, projects: ProjectInfo[]): string | null {
  const projectId = ('projectId' in view) ? (view as AgentCanvasViewType).projectId : undefined;
  if (!projectId) return null;
  const project = projects.find((p) => p.id === projectId);
  if (!project) return null;
  return project.name;
}

interface ResizeState {
  size: Size;
  position: Position;
  direction: ResizeDirection;
}

export interface CanvasViewComponentProps {
  view: CanvasView;
  api: PluginAPI;
  isZoomed?: boolean;
  isSelected?: boolean;
  isMultiSelected?: boolean;
  /** Offset to apply during external drag (multi-drag or zone drag). */
  dragOffset?: { dx: number; dy: number };
  attention?: CanvasViewAttention | null;
  /** All views on the canvas (needed for LinkDropdown target list). */
  allViews?: CanvasView[];
  /** Zone theme ID override — used to propagate zone theme to terminal. */
  zoneThemeId?: string;
  /** Callback to start wire drag from this agent view. */
  onStartWireDrag?: (view: AgentCanvasViewType) => void;
  onClose: () => void;
  onFocus: () => void;
  onSelect: () => void;
  onToggleSelect: () => void;
  onCenterView: () => void;
  onZoomView: () => void;
  onDragStart: (viewId: string, mouseX: number, mouseY: number) => void;
  onDragMove?: (viewId: string, position: Position) => void;
  onDragEnd: (position: Position) => void;
  onResizeEnd: (size: Size, position: Position) => void;
  onUpdate: (updates: Partial<CanvasView>) => void;
  /**
   * LB-M68: Spawn a new agent card adjacent to a parent agent card. Used by
   * AgentCanvasView's "+ New Agent" picker so the new agent lands in a sibling
   * card instead of overwriting the parent.
   */
  onCreateAgentCard?: (parentView: AgentCanvasViewType, agentId: string) => void;
  /** Focus an agent's existing card when its picker picks it again (#2415). */
  onFocusAgentCard?: (pickerView: AgentCanvasViewType, agentId: string) => boolean;
  /** Right-click context menu handler for view-level actions. */
  onViewContextMenu?: (e: React.MouseEvent) => void;
  /** Whether this card is the radial layout center. */
  isLayoutCenter?: boolean;
}

export const CanvasViewComponent = memo(function CanvasViewComponent({
  view,
  api,
  isZoomed,
  isSelected,
  isMultiSelected,
  dragOffset,
  attention,
  allViews,
  zoneThemeId,
  onStartWireDrag,
  onClose,
  onFocus,
  onSelect,
  onToggleSelect,
  onCenterView,
  onZoomView,
  onDragStart: onMultiDragStart,
  onDragMove,
  onDragEnd,
  onResizeEnd,
  onUpdate,
  onCreateAgentCard,
  onFocusAgentCard,
  onViewContextMenu,
  isLayoutCenter,
}: CanvasViewComponentProps) {
  const [dragPos, setDragPos] = useState<Position | null>(null);
  const [resizeState, setResizeState] = useState<ResizeState | null>(null);
  const [anchorHovered, setAnchorHovered] = useState(false);
  const [linkDropdownOpen, setLinkDropdownOpen] = useState(false);

  // Subscribe to canvas widget registry changes so plugin views re-render
  // when their providing plugin activates (e.g. after project switch).
  const [, setRegistryTick] = useState(0);
  useEffect(() => {
    if (view.type !== 'plugin') return;
    const disposable = onRegistryChange(() => setRegistryTick((n) => n + 1));
    return () => disposable.dispose();
  }, [view.type]);

  // Security gate: track annex enablement for plugin widgets on remote projects
  const canvasProjectId = api.context.projectId;
  const pluginMatchState = useRemoteProjectStore((s) => s.pluginMatchState);
  const isCanvasRemote = canvasProjectId ? isRemoteProjectId(canvasProjectId) : false;


  const dragStartRef = useRef({ mouseX: 0, mouseY: 0, startX: 0, startY: 0 });
  const resizeStartRef = useRef({ mouseX: 0, mouseY: 0, startW: 0, startH: 0, startX: 0, startY: 0, direction: 'se' as ResizeDirection });

  // Refs for stable drag handler closures — avoids effect re-registration on
  // every render which could create a window where the mouseup handler is missing.
  const onDragEndRef = useRef(onDragEnd);
  onDragEndRef.current = onDragEnd;
  const onDragMoveRef = useRef(onDragMove);
  onDragMoveRef.current = onDragMove;
  const dragPosRef = useRef<Position | null>(null);
  const viewIdRef = useRef(view.id);
  viewIdRef.current = view.id;

  const contentRef = useRef<HTMLDivElement>(null);
  const getZoom = useCallback(() => {
    let element: HTMLElement | null = contentRef.current;
    let rawValue = element ? getComputedStyle(element).getPropertyValue('--canvas-zoom') : '';
    while (!rawValue && element) {
      rawValue = element.style.getPropertyValue('--canvas-zoom');
      element = element.parentElement;
    }
    const value = Number.parseFloat(rawValue);
    return Number.isFinite(value) && value > 0 ? value : 1;
  }, []);

  const currentPos = resizeState?.position ?? dragPos ?? view.position;
  const currentSize = resizeState?.size ?? view.size;

  // ── Permission state (agent views only) ─────────────────────────

  const [agentTick, setAgentTick] = useState(0);
  useEffect(() => {
    if (view.type !== 'agent') return;
    const sub = api.agents.onAnyChange(() => setAgentTick((n) => n + 1));
    return () => sub.dispose();
  }, [api, view.type]);

  // Agent info for identity chip
  const agentInfo = useMemo(() => {
    if (view.type !== 'agent') return null;
    const agentId = (view as AgentCanvasViewType).agentId;
    if (!agentId) return null;
    return api.agents.list().find((a) => a.id === agentId) ?? null;
  }, [api, view, agentTick]);

  // Project context for title bar
  const projectContext = useMemo(() => {
    const projects = api.projects.list();
    return buildProjectContext(view, projects);
  }, [api, view]);

  const agentDetailed = useMemo(
    () => (agentInfo ? api.agents.getDetailedStatus(agentInfo.id) : null),
    [api, agentInfo, agentTick],
  );

  // Icon for cards that have no agent: the plugin widget's icon, or the agent
  // icon on an agent card still showing its picker.
  const typeIcon = view.type === 'plugin'
    ? getRegisteredWidgetType((view as PluginCanvasViewType).pluginWidgetType)?.declaration.icon
    : view.type === 'agent' ? AGENT_ICON : undefined;

  const isAgentRunning = agentInfo != null && (agentInfo.status === 'running' || agentInfo.status === 'creating');

  const handleSleep = useCallback(async () => {
    if (view.type !== 'agent') return;
    const agentId = (view as AgentCanvasViewType).agentId;
    if (agentId) await api.agents.kill(agentId);
  }, [view, api]);

  // ── Attention: a static 1px peach or red border, no pulse or glow ──

  const borderClass = attention
    ? attention.level === 'error'
      ? 'border-ctp-error'
      : 'border-ctp-warning'
    : 'border-surface-2';

  // ── Drag ───────────────────────────────────────────────────────

  const handleDragStart = useCallback((e: React.MouseEvent) => {
    if (e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    onFocus();
    dragStartRef.current = {
      mouseX: e.clientX,
      mouseY: e.clientY,
      startX: view.position.x,
      startY: view.position.y,
    };
    dragPosRef.current = view.position;
    setDragPos(view.position);
    // Notify parent for multi-drag coordination
    onMultiDragStart(view.id, e.clientX, e.clientY);
  }, [view.position, onFocus, onMultiDragStart, view.id]);

  // Use `isDragging` boolean so the effect only registers/unregisters when
  // drag starts or ends — not on every mouse move or parent re-render.
  // Handlers read current values from refs to avoid stale closures.
  const isDragging = dragPos !== null;

  useEffect(() => {
    if (!isDragging) return;

    const handleMouseMove = (e: MouseEvent) => {
      const zoom = getZoom();
      const dx = (e.clientX - dragStartRef.current.mouseX) / zoom;
      const dy = (e.clientY - dragStartRef.current.mouseY) / zoom;
      const newPos = {
        x: dragStartRef.current.startX + dx,
        y: dragStartRef.current.startY + dy,
      };
      dragPosRef.current = newPos;
      setDragPos(newPos);
      onDragMoveRef.current?.(viewIdRef.current, newPos);
    };

    const handleMouseUp = () => {
      const pos = dragPosRef.current;
      if (pos) {
        onDragEndRef.current(pos);
      }
      dragPosRef.current = null;
      setDragPos(null);
    };

    window.addEventListener('mousemove', handleMouseMove);
    window.addEventListener('mouseup', handleMouseUp);
    return () => {
      window.removeEventListener('mousemove', handleMouseMove);
      window.removeEventListener('mouseup', handleMouseUp);
    };
  }, [getZoom, isDragging]);

  // ── Resize (multi-directional) ─────────────────────────────────

  const handleResizeStart = useCallback((direction: ResizeDirection, e: React.MouseEvent) => {
    if (e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    onFocus();
    resizeStartRef.current = {
      mouseX: e.clientX,
      mouseY: e.clientY,
      startW: view.size.width,
      startH: view.size.height,
      startX: view.position.x,
      startY: view.position.y,
      direction,
    };
    setResizeState({ size: view.size, position: view.position, direction });
  }, [view.size, view.position, onFocus]);

  useEffect(() => {
    if (resizeState === null) return;

    const handleMouseMove = (e: MouseEvent) => {
      const ref = resizeStartRef.current;
      const zoom = getZoom();
      const dx = (e.clientX - ref.mouseX) / zoom;
      const dy = (e.clientY - ref.mouseY) / zoom;
      const dir = ref.direction;

      let newW = ref.startW;
      let newH = ref.startH;
      let newX = ref.startX;
      let newY = ref.startY;

      // East component: width increases with dx
      if (dir === 'e' || dir === 'se' || dir === 'ne') {
        newW = ref.startW + dx;
      }
      // West component: width decreases with dx, position moves
      if (dir === 'w' || dir === 'sw' || dir === 'nw') {
        newW = ref.startW - dx;
        newX = ref.startX + dx;
      }
      // South component: height increases with dy
      if (dir === 's' || dir === 'se' || dir === 'sw') {
        newH = ref.startH + dy;
      }
      // North component: height decreases with dy, position moves
      if (dir === 'n' || dir === 'ne' || dir === 'nw') {
        newH = ref.startH - dy;
        newY = ref.startY + dy;
      }

      // Anchors have a fixed height — only horizontal resize allowed
      if (view.type === 'anchor') {
        newH = ANCHOR_HEIGHT;
        newY = ref.startY;
      }

      // Enforce minimum size — clamp position if needed
      if (newW < MIN_VIEW_WIDTH) {
        if (dir === 'w' || dir === 'sw' || dir === 'nw') {
          newX = ref.startX + ref.startW - MIN_VIEW_WIDTH;
        }
        newW = MIN_VIEW_WIDTH;
      }
      if (view.type !== 'anchor' && newH < MIN_VIEW_HEIGHT) {
        if (dir === 'n' || dir === 'ne' || dir === 'nw') {
          newY = ref.startY + ref.startH - MIN_VIEW_HEIGHT;
        }
        newH = MIN_VIEW_HEIGHT;
      }

      setResizeState({
        size: { width: newW, height: newH },
        position: { x: newX, y: newY },
        direction: dir,
      });
    };

    const handleMouseUp = () => {
      if (resizeState) {
        onResizeEnd(resizeState.size, resizeState.position);
      }
      setResizeState(null);
    };

    window.addEventListener('mousemove', handleMouseMove);
    window.addEventListener('mouseup', handleMouseUp);
    return () => {
      window.removeEventListener('mousemove', handleMouseMove);
      window.removeEventListener('mouseup', handleMouseUp);
    };
  }, [getZoom, resizeState, onResizeEnd]);

  // ── Mouse coordinate compensation for CSS scale(zoom) ─────────
  // The canvas workspace wraps all views in `transform: scale(zoom)`.
  // Interactive children (xterm.js terminals, Monaco editors) compute
  // cell/character positions from `clientX/Y` and cached cell dimensions
  // that are in the *unscaled* coordinate space.  At zoom ≠ 1 the
  // screen-space mouse offset divided by unscaled cell size yields the
  // wrong row/col — e.g. at zoom 0.75, clicking row 10 maps to row 7,
  // making the selection highlight appear "a few lines too high".
  //
  // Fix: intercept mouse events in the capture phase (before xterm/Monaco
  // handlers) and divide the offset from the element edge by zoom so that
  // the value reaching the library matches the unscaled cell grid.
  useEffect(() => {
    const el = contentRef.current;
    if (!el) return;

    const adjustEvent = (e: MouseEvent) => {
      const z = getZoom();
      if (z === 1) return;
      const rect = el.getBoundingClientRect();
      const adjustedX = rect.left + (e.clientX - rect.left) / z;
      const adjustedY = rect.top + (e.clientY - rect.top) / z;
      Object.defineProperty(e, 'clientX', { value: adjustedX, configurable: true });
      Object.defineProperty(e, 'clientY', { value: adjustedY, configurable: true });
    };

    const events: string[] = ['mousedown', 'mouseup', 'mousemove', 'click', 'dblclick', 'contextmenu'];
    for (const type of events) {
      el.addEventListener(type, adjustEvent as EventListener, true);
    }

    return () => {
      for (const type of events) {
        el.removeEventListener(type, adjustEvent as EventListener, true);
      }
    };
  }, [getZoom]);

  // ── Content based on view type ─────────────────────────────────

  const handleUpdateMetadata = useCallback((updates: CanvasWidgetMetadata) => {
    const mergedMetadata = { ...view.metadata, ...updates };

    // Store last canvas position for restore on unpin
    (mergedMetadata as any).__lastCanvasPosition = {
      x: view.position.x,
      y: view.position.y,
      width: view.size.width,
      height: view.size.height
    };

    const viewUpdates: Partial<CanvasView> = { metadata: mergedMetadata };

    // Regenerate displayName from the plugin's callback so the title bar
    // reflects metadata changes (e.g. naming a new group project).
    if (view.type === 'plugin') {
      const registered = getRegisteredWidgetType((view as PluginCanvasViewType).pluginWidgetType);
      if (registered) {
        viewUpdates.displayName = generatePluginWidgetDisplayName(registered, mergedMetadata);
      }
    }
    onUpdate(viewUpdates);
  }, [view.metadata, view.type, view.position, view.size, onUpdate]);

  const renderContent = () => {
    switch (view.type) {
      case 'agent':
        return (
          <AgentCanvasView
            view={view}
            api={api}
            onUpdate={onUpdate}
            zoneThemeId={zoneThemeId}
            onCreateAgentCard={onCreateAgentCard}
            onFocusAgentCard={onFocusAgentCard}
          />
        );
      case 'plugin': {
        const pluginView = view as PluginCanvasViewType;

        // Security gate: block non-annex-enabled plugin widgets on remote projects.
        // Only enforce once satellite snapshot has loaded (matches !== undefined).
        if (isCanvasRemote && canvasProjectId) {
          const parsed = parseNamespacedId(canvasProjectId);
          if (parsed) {
            const widgetParts = parsePluginWidgetType(pluginView.pluginWidgetType);
            if (widgetParts) {
              const matches = pluginMatchState[parsed.satelliteId];
              if (matches !== undefined) {
                const match = matches.find((p) => p.id === widgetParts.pluginId);
                if (!match?.annexEnabled) {
                  return (
                    <AnnexUnsupportedPlaceholder
                      widgetType={match?.name || widgetParts.pluginId}
                      reason={`${match?.name || widgetParts.pluginId} has not declared Annex compatibility.`}
                    />
                  );
                }
              }
            }
          }
        }

        const registered = getRegisteredWidgetType(pluginView.pluginWidgetType);
        if (!registered) {
          // Check if the plugin is still known (e.g. briefly unregistered during project switch for dual-scoped plugins)
          const widgetParts = parsePluginWidgetType(pluginView.pluginWidgetType);
          const pluginKnown = widgetParts && !!usePluginStore.getState().plugins[widgetParts.pluginId];
          if (pluginKnown) {
            return <PendingWidgetPlaceholder pluginId={widgetParts.pluginId} />;
          }
          return (
            <div className="flex items-center justify-center h-full text-ctp-overlay0 text-xs p-4 text-center">
              Widget type &quot;{pluginView.pluginWidgetType}&quot; is not available.
              The providing plugin may be disabled or uninstalled.
            </div>
          );
        }
        if (isWidgetPending(pluginView.pluginWidgetType)) {
          return (
            <PendingWidgetPlaceholder
              pluginId={registered.pluginId}
              label={registered.declaration.label}
            />
          );
        }
        const Component = registered.descriptor.component;
        if (!Component) {
          return (
            <div className="flex items-center justify-center h-full text-ctp-overlay0 text-xs p-4 text-center">
              {registered.declaration.label} is not available.
              The providing plugin may be disabled.
            </div>
          );
        }
        return (
          <Component
            widgetId={view.id}
            api={registered.pluginApi ?? api}
            metadata={view.metadata}
            onUpdateMetadata={handleUpdateMetadata}
            size={currentSize}
          />
        );
      }
    }
  };

  const { AgentAvatar } = api.widgets;

  // ── Selection & drag highlight ──────────────────────────────────
  const isDragActive = dragPos !== null || !!dragOffset;
  const selectionShadow = isDragActive
    ? `var(--shadow-elevation), 0 0 0 2px rgb(var(--ctp-accent))`
    : isSelected
      ? `var(--shadow-depth), 0 0 0 2px rgb(var(--ctp-accent))`
      : isMultiSelected
        ? `var(--shadow-depth), 0 0 0 2px rgb(var(--ctp-accent))`
        : `var(--shadow-depth), 0 0 0 1px rgb(var(--ctp-surface2))`;

  // ── Compact anchor strip ──────────────────────────────────────
  if (view.type === 'anchor') {
    const anchorView = view as AnchorCanvasViewType;
    const isCollapsedVisually = !!anchorView.autoCollapse && !anchorHovered && dragPos === null;
    const visualWidth = isCollapsedVisually ? ANCHOR_HEIGHT : currentSize.width;

    return (
      <div
        className={`absolute flex items-center bg-ctp-mantle border ${attention ? borderClass : 'border-surface-0'} rounded-lg select-none group/titlebar overflow-hidden`}
        style={{
          left: currentPos.x,
          top: currentPos.y,
          width: visualWidth,
          height: ANCHOR_HEIGHT,
          zIndex: view.zIndex,
          transition: isDragActive ? 'box-shadow 0.15s ease' : 'width 150ms ease, box-shadow 0.15s ease',
          boxShadow: selectionShadow,
          ...(isDragActive && { willChange: 'transform' as const }),
          ...(dragOffset && { transform: `translate(${dragOffset.dx}px, ${dragOffset.dy}px)` }),
        }}
        onMouseDown={(e) => {
          e.stopPropagation();
          if (e.metaKey || e.ctrlKey) {
            onToggleSelect();
          } else if (!isMultiSelected) {
            onSelect();
          }
        }}
        onMouseEnter={() => setAnchorHovered(true)}
        onMouseLeave={() => setAnchorHovered(false)}
        onContextMenu={onViewContextMenu}
        data-testid={`canvas-view-${view.id}`}
        data-attention={attention?.level ?? undefined}
        data-selected={isSelected ? 'true' : undefined}
        data-multi-selected={isMultiSelected ? 'true' : undefined}
        data-collapsed={isCollapsedVisually ? 'true' : undefined}
        data-layout-center={isLayoutCenter ? 'true' : undefined}
      >
        {/* Anchor icon — always visible, acts as drag handle */}
        <div
          className="w-[50px] h-[50px] flex items-center justify-center flex-shrink-0 cursor-grab active:cursor-grabbing"
          onMouseDown={handleDragStart}
          data-testid="canvas-view-titlebar"
        >
          <AnchorIcon size={20} className="text-ctp-accent" />
        </div>

        {/* Expanded content — hidden when collapsed */}
        {!isCollapsedVisually && (
          <>
            <div
              className="flex-1 min-w-0 px-1.5 cursor-grab active:cursor-grabbing"
              onMouseDown={handleDragStart}
            >
              <InlineRename
                value={view.displayName || view.title}
                onCommit={(newName) => {
                  onUpdate({
                    displayName: newName,
                    label: newName,
                    title: newName,
                  } as Partial<AnchorCanvasViewType>);
                }}
              />
            </div>

            <div className="flex items-center gap-0.5 flex-shrink-0 pr-2">
              <CanvasIconButton
                tooltip={anchorView.autoCollapse ? 'Stay expanded' : 'Auto-collapse when not hovered'}
                active={anchorView.autoCollapse}
                size="w-6 h-6"
                testId="canvas-anchor-collapse-toggle"
                onClick={(e) => {
                  e.stopPropagation();
                  onUpdate({ autoCollapse: !anchorView.autoCollapse } as Partial<AnchorCanvasViewType>);
                }}
                onMouseDown={(e) => e.stopPropagation()}
              >
                <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
                  <polyline points="4 7 9 12 4 17" />
                  <polyline points="20 7 15 12 20 17" />
                </svg>
              </CanvasIconButton>
              <CanvasIconButton
                tooltip="Remove anchor"
                size="w-6 h-6"
                testId="canvas-view-close"
                onClick={(e) => { e.stopPropagation(); onClose(); }}
                onMouseDown={(e) => e.stopPropagation()}
              >
                <CloseIcon />
              </CanvasIconButton>
            </div>
          </>
        )}

        {/* Horizontal resize handles only (hidden when collapsed) */}
        {!isCollapsedVisually && (
          <ResizeHandles corner={6} directions={['w', 'e']} testId={(direction) => `canvas-view-resize-${direction}`} onResizeStart={handleResizeStart} />
        )}
      </div>
    );
  }

  // Hide canvas widget if it's pinned to the nav bar
  const isPinned = !!(view.metadata as CanvasWidgetMetadata).__pinnedToControls;
  if (isPinned) {
    return null;
  }

  return (
    <div
      className={`absolute flex flex-col bg-ctp-base border ${borderClass} rounded-lg`}
      style={{
        left: currentPos.x,
        top: currentPos.y,
        width: currentSize.width,
        height: currentSize.height,
        zIndex: view.zIndex,
        transition: 'box-shadow 0.15s ease',
        boxShadow: selectionShadow,
        ...(isDragActive && { willChange: 'transform' as const }),
        ...(dragOffset && { transform: `translate(${dragOffset.dx}px, ${dragOffset.dy}px)` }),
      }}
      onMouseDown={(e) => {
        e.stopPropagation();
        if (e.metaKey || e.ctrlKey) {
          onToggleSelect();
        } else if (!isMultiSelected) {
          onSelect();
        }
      }}
      onContextMenu={onViewContextMenu}
      data-testid={`canvas-view-${view.id}`}
      data-attention={attention?.level ?? undefined}
      data-selected={isSelected ? 'true' : undefined}
      data-multi-selected={isMultiSelected ? 'true' : undefined}
      data-layout-center={isLayoutCenter ? 'true' : undefined}
    >
      {/* Layout center indicator */}
      {isLayoutCenter && (
        <div className="absolute -top-1.5 -right-1.5 w-4 h-4 bg-ctp-accent rounded-full flex items-center justify-center z-raised" title="Radial layout center">
          <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="rgb(var(--ctp-on-accent))" strokeWidth="3" strokeLinecap="round">
            <circle cx="12" cy="12" r="10" />
            <circle cx="12" cy="12" r="3" />
          </svg>
        </div>
      )}
      {/* Title bar — drag handle */}
      <div
        className="group/titlebar flex items-center gap-2 h-[30px] pl-2.5 pr-1 bg-ctp-mantle border-b border-surface-0 cursor-grab active:cursor-grabbing flex-shrink-0 rounded-t-lg"
        onMouseDown={handleDragStart}
        data-testid="canvas-view-titlebar"
      >
        {/* Identity: an agent's status dot and 18px avatar, or the widget's icon */}
        {agentInfo ? (
          <>
            <StatusDot dot={cardDot(agentInfo, agentDetailed, attention)} />
            <AgentAvatar agentId={agentInfo.id} size="2xs" />
          </>
        ) : typeIcon ? (
          <span
            className="flex-shrink-0 flex items-center text-ctp-overlay1 [&_svg]:w-3.5 [&_svg]:h-3.5"
            aria-hidden="true"
            dangerouslySetInnerHTML={{ __html: sanitizeSvg(typeIcon) }}
          />
        ) : null}

        <InlineRename
          value={view.displayName || view.title}
          onCommit={(newName) => {
            onUpdate({ displayName: newName });
          }}
        />
        {attention && (
          <span
            className={`text-xs flex-shrink-0 ${attention.level === 'error' ? 'text-ctp-error' : 'text-ctp-warning'}`}
            data-testid="canvas-view-attention"
          >
            {attention.level === 'error' ? 'Error' : 'Needs you'}
          </span>
        )}
        {projectContext && (
          <span className="text-xs text-ctp-overlay1 truncate flex-shrink-0 max-w-[40%]">{projectContext}</span>
        )}

        {/* Quick action buttons */}
        <div className="flex items-center gap-0.5 flex-shrink-0">
          {/* MCP Link button (agent views with assigned agent, when MCP enabled) */}
          {view.type === 'agent' && (view as AgentCanvasViewType).agentId && (
            <div className="relative">
              <CanvasIconButton
                tooltip="Connect to widget"
                active={linkDropdownOpen}
                size="w-6 h-6"
                testId="canvas-view-link"
                onClick={(e) => { e.stopPropagation(); setLinkDropdownOpen(!linkDropdownOpen); }}
                onMouseDown={(e) => e.stopPropagation()}
              >
                <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
                  <path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71" />
                  <path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71" />
                </svg>
              </CanvasIconButton>
              {linkDropdownOpen && allViews && (
                <LinkDropdown
                  agentView={view as AgentCanvasViewType}
                  views={allViews}
                  onClose={() => setLinkDropdownOpen(false)}
                />
              )}
            </div>
          )}
          {/* MCP Wire drag button (agent views with assigned agent, when MCP enabled) */}
          {view.type === 'agent' && (view as AgentCanvasViewType).agentId && onStartWireDrag && (
            <CanvasIconButton
              tooltip="Drag to connect"
              size="w-6 h-6"
              testId="canvas-view-wire"
              onMouseDown={(e) => {
                e.stopPropagation();
                e.preventDefault();
                onStartWireDrag(view as AgentCanvasViewType);
              }}
            >
              <WireIcon size={12} />
            </CanvasIconButton>
          )}
          {isAgentRunning && (
            <CanvasIconButton
              tooltip="Sleep agent"
              size="w-6 h-6"
              testId="canvas-view-sleep"
              onClick={(e) => { e.stopPropagation(); handleSleep(); }}
            >
              <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
                <path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z" />
              </svg>
            </CanvasIconButton>
          )}
          <CanvasIconButton
            tooltip="Center on this view"
            size="w-6 h-6"
            testId="canvas-view-center"
            onClick={(e) => { e.stopPropagation(); onCenterView(); }}
          >
            <CenterIcon size={12} />
          </CanvasIconButton>
          <CanvasIconButton
            tooltip={isZoomed ? 'Restore view' : 'Zoom view'}
            active={isZoomed}
            size="w-6 h-6"
            testId="canvas-view-zoom"
            onClick={(e) => { e.stopPropagation(); onZoomView(); }}
          >
            {isZoomed ? (
              <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
                <polyline points="4 14 10 14 10 20" />
                <polyline points="20 10 14 10 14 4" />
                <line x1="14" y1="10" x2="21" y2="3" />
                <line x1="3" y1="21" x2="10" y2="14" />
              </svg>
            ) : (
              <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
                <polyline points="15 3 21 3 21 9" />
                <polyline points="9 21 3 21 3 15" />
                <line x1="21" y1="3" x2="14" y2="10" />
                <line x1="3" y1="21" x2="10" y2="14" />
              </svg>
            )}
          </CanvasIconButton>
          {/* Pin to controls bar button (plugin widgets with pinnableToControls: true) */}
          {view.type === 'plugin' && (() => {
            const pluginView = view as PluginCanvasViewType;
            const registered = getRegisteredWidgetType(pluginView.pluginWidgetType);
            if (!registered?.declaration.pinnableToControls) return null;
            const isPinned = !!(view.metadata as CanvasWidgetMetadata).__pinnedToControls;
            return (
              <CanvasIconButton
                tooltip={isPinned ? 'Unpin from toolbar' : 'Pin to toolbar'}
                active={isPinned}
                size="w-6 h-6"
                testId="canvas-view-pin"
                onClick={(e) => { e.stopPropagation(); handleUpdateMetadata({ __pinnedToControls: !isPinned }); }}
              >
                <svg width="12" height="12" viewBox="0 0 24 24" fill="currentColor" stroke="none">
                  <circle cx="12" cy="5" r="3" />
                  <rect x="11" y="8" width="2" height="8" />
                  <polygon points="12 16 8 20 16 20" />
                </svg>
              </CanvasIconButton>
            );
          })()}
          <CanvasIconButton
            tooltip={view.type === 'plugin' && (view as PluginCanvasViewType).pluginWidgetType === 'plugin:group-project:group-project' ? 'Remove from this canvas. The group project stays.' : 'Close view'}
            label={view.type === 'plugin' && (view as PluginCanvasViewType).pluginWidgetType === 'plugin:group-project:group-project' ? 'Remove from this canvas' : 'Close view'}
            size="w-6 h-6"
            testId="canvas-view-close"
            onClick={(e) => { e.stopPropagation(); onClose(); }}
          >
            <CloseIcon />
          </CanvasIconButton>
        </div>
      </div>

      {/* Content area — allow pointer events so the first click on an
          interactive element (button, input, terminal) works immediately
          without requiring a separate click to select the widget first.
          Keyboard isolation is handled by the workspace's focus management
          (auto-focus on mount, reclaim on deselect via Escape / empty click).
          Wheel: a selected view contains every plain wheel. An unselected
          view contains a wheel over a region that scrolls on the wheel's
          axis (a chat transcript) or over a terminal, even at its scroll
          end, and lets the rest pan the canvas. Ctrl/Cmd+wheel always reaches the
          canvas to zoom. The header is outside this area, so it pans.
          When the view is zoomed, the overlay renders a full-size copy of the
          content, so skip rendering here to prevent duplicate terminals from
          racing on PTY resize. */}
      <div
        ref={contentRef}
        className="relative flex-1 min-h-0 overflow-hidden rounded-b-lg"
        onWheel={isSelected ? stopPlainWheelPropagation : (e) => containScrollableWheel(e, e.currentTarget)}
        data-testid="canvas-view-content"
      >
        {!isZoomed && renderContent()}
      </div>

      <ResizeHandles
        corner={12}
        testId={(direction) => `canvas-view-resize-${direction}`}
        onResizeStart={handleResizeStart}
        grip={{ className: 'text-ctp-overlay0 absolute bottom-0 right-0' }}
      />
    </div>
  );
});
