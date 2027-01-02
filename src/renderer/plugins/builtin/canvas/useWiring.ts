/**
 * useWiring — hook managing wire drag state, hit-testing, and validation.
 */

import { useState, useCallback, useEffect, useRef } from 'react';
import type { CanvasView, AgentCanvasView as AgentCanvasViewType, ZoneCanvasView as ZoneCanvasViewType, Position, Viewport } from './canvas-types';
import { screenToCanvas } from './canvas-operations';
import { isBrowserView, isGroupProjectView, wireEndId } from './canvas-bindings';
import { useMcpBindingStore } from '../../../stores/mcpBindingStore';
import { newWireDisabledTools } from '../../../../shared/wire-defaults';
import { trackWindowDrag } from '../../../utils/window-drag';

export interface WireDragState {
  /** The view initiating the drag (agent or zone). */
  sourceView: AgentCanvasViewType | ZoneCanvasViewType;
  /** Current mouse position in canvas-space. */
  canvasPos: Position;
  /** The view currently hovered (if valid target). */
  hoveredViewId: string | null;
  /** Whether the hovered view is a valid connection target. */
  hoveredValid: boolean;
}

export function isValidWireTarget(source: CanvasView, target: CanvasView): boolean {
  if (target.id === source.id) return false;
  // Agents and zones can both target agents, browsers, group projects and zones
  if (target.type === 'zone') return true;
  if (target.type === 'agent') return !!target.agentId;
  return isBrowserView(target) || (isGroupProjectView(target) && !!target.metadata?.groupProjectId);
}

function targetKind(view: CanvasView): 'agent' | 'browser' | 'group-project' | 'zone' {
  if (view.type === 'zone') return 'zone';
  if (view.type === 'agent') return 'agent';
  if (isGroupProjectView(view)) return 'group-project';
  return 'browser';
}

export function hitTestViews(canvasPos: Position, views: CanvasView[]): CanvasView | null {
  // Pick the highest z-index hit without copying or sorting `views` on every
  // pointer move, prioritizing non-zone views over zones so users can wire to
  // individual agents inside zones. Strict `>` preserves first-in-array tie-breaking.
  let bestNonZone: CanvasView | null = null;
  let fallbackZone: CanvasView | null = null;
  const { x, y } = canvasPos;
  for (let i = 0; i < views.length; i++) {
    const v = views[i];
    if (
      x >= v.position.x &&
      x <= v.position.x + v.size.width &&
      y >= v.position.y &&
      y <= v.position.y + v.size.height
    ) {
      if (v.type === 'zone') {
        if (!fallbackZone || v.zIndex > fallbackZone.zIndex) {
          fallbackZone = v;
        }
      } else if (!bestNonZone || v.zIndex > bestNonZone.zIndex) {
        bestNonZone = v;
      }
    }
  }
  return bestNonZone ?? fallbackZone;
}

export interface ZoneWireCallback {
  (sourceZoneId: string, targetId: string, targetType: 'zone' | 'agent' | 'group-project' | 'browser'): void;
}

export function useWiring(
  views: CanvasView[],
  viewport: Viewport,
  containerRef: React.RefObject<HTMLDivElement | null>,
  onZoneWire?: ZoneWireCallback,
  /** Callback to persist a wire definition in the canvas store. */
  onAddWireDefinition?: (entry: { agentId: string; targetId: string; targetKind: string; label: string; agentName?: string; targetName?: string; projectName?: string; disabledTools?: string[] }) => void,
  /** When true (default), agent-to-agent wires auto-create the reverse direction. */
  createBidirectional = true,
) {
  const [wireDrag, setWireDrag] = useState<WireDragState | null>(null);
  const bind = useMcpBindingStore((s) => s.bind);
  const setDisabledTools = useMcpBindingStore((s) => s.setDisabledTools);
  // Read at drop time: whether a pair already has a binding decides its default (#2969).
  const bindings = useMcpBindingStore((s) => s.bindings);
  const bindingsRef = useRef(bindings);
  bindingsRef.current = bindings;
  const onAddWireDefRef = useRef(onAddWireDefinition);
  onAddWireDefRef.current = onAddWireDefinition;
  const onZoneWireRef = useRef(onZoneWire);
  onZoneWireRef.current = onZoneWire;
  const viewsRef = useRef(views);
  viewsRef.current = views;
  const viewportRef = useRef(viewport);
  viewportRef.current = viewport;

  const wireSourceRef = useRef<AgentCanvasViewType | ZoneCanvasViewType | null>(null);
  const bindRef = useRef(bind);
  bindRef.current = bind;
  const setDisabledToolsRef = useRef(setDisabledTools);
  setDisabledToolsRef.current = setDisabledTools;
  const createBidirectionalRef = useRef(createBidirectional);
  createBidirectionalRef.current = createBidirectional;

  const startWireDrag = useCallback((sourceView: AgentCanvasViewType | ZoneCanvasViewType) => {
    wireSourceRef.current = sourceView;
    // Initialize at the source view center
    const cx = sourceView.position.x + sourceView.size.width / 2;
    const cy = sourceView.position.y + sourceView.size.height / 2;
    setWireDrag({
      sourceView,
      canvasPos: { x: cx, y: cy },
      hoveredViewId: null,
      hoveredValid: false,
    });
  }, []);

  const isWireDragging = wireDrag !== null;

  // Global mouse tracking during wire drag — register listeners once per drag.
  useEffect(() => {
    if (!isWireDragging) return;

    const handleMouseMove = (e: MouseEvent) => {
      const source = wireSourceRef.current;
      if (!source) return;
      const rect = containerRef.current?.getBoundingClientRect();
      if (!rect) return;
      const canvasPos = screenToCanvas(e.clientX, e.clientY, rect, viewportRef.current);
      const hitView = hitTestViews(canvasPos, viewsRef.current);
      const valid = hitView ? isValidWireTarget(source, hitView) : false;
      setWireDrag((prev) => prev ? {
        ...prev,
        canvasPos,
        hoveredViewId: hitView?.id ?? null,
        hoveredValid: valid,
      } : null);
    };

    const handleMouseUp = (e: MouseEvent) => {
      const source = wireSourceRef.current;
      wireSourceRef.current = null;
      const rect = containerRef.current?.getBoundingClientRect();
      if (!rect || !source) {
        setWireDrag(null);
        return;
      }
      const canvasPos = screenToCanvas(e.clientX, e.clientY, rect, viewportRef.current);
      const hitView = hitTestViews(canvasPos, viewsRef.current);

      if (hitView && isValidWireTarget(source, hitView)) {
        const kind = targetKind(hitView);
        const targetId = kind === 'group-project' ? (hitView.metadata?.groupProjectId as string) ?? hitView.id : wireEndId(hitView);

        if ((source.type === 'zone' || kind === 'zone') && onZoneWireRef.current) {
          if (source.type === 'zone') onZoneWireRef.current(source.id, targetId, kind);
          // Agent -> zone: create a zone wire from the zone to the agent
          else if (source.agentId) onZoneWireRef.current(hitView.id, source.agentId, 'agent');
        } else if (source.type === 'agent' && source.agentId) {
          const projectName = (hitView.metadata?.projectName as string)
            || (source.metadata?.projectName as string)
            || undefined;
          const existing = bindingsRef.current ?? [];
          const connect = (from: { id: string; name: string }, to: { id: string; name: string }, toKind: 'agent' | 'browser' | 'group-project') => {
            const target = {
              targetId: to.id,
              targetKind: toKind,
              label: to.name,
              agentName: from.name,
              targetName: to.name,
              projectName,
            };
            // A new agent wire lets its sender read, message and wake; reset needs turning on (#2969).
            // A pair that already has a binding (a helper or Dispatcher wire) keeps its own list.
            const disabledTools = newWireDisabledTools(existing, from.id, to.id, toKind);
            void Promise.resolve(bindRef.current(from.id, target)).then(() => {
              if (disabledTools) return setDisabledToolsRef.current(from.id, to.id, disabledTools, { start: true });
            }).catch(() => {
              // telemetry-exempt: the wire definition keeps the list, and the reconcile loop binds it again
            });
            onAddWireDefRef.current?.({ agentId: from.id, ...target, ...(disabledTools && { disabledTools }) });
          };
          const from = { id: source.agentId, name: source.displayName || source.title };
          const to = { id: targetId, name: hitView.displayName || hitView.title };
          connect(from, to, kind as 'agent' | 'browser' | 'group-project');
          // Agent-to-agent wires: optionally create reverse direction
          if (kind === 'agent' && createBidirectionalRef.current) connect(to, from, 'agent');
        }
      }

      setWireDrag(null);
    };

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        wireSourceRef.current = null;
        setWireDrag(null);
      }
    };

    const stopDrag = trackWindowDrag(handleMouseMove, handleMouseUp);
    window.addEventListener('keydown', handleKeyDown);
    return () => {
      stopDrag();
      window.removeEventListener('keydown', handleKeyDown);
    };
  }, [isWireDragging, containerRef]);

  return {
    wireDrag,
    startWireDrag,
    isWireDragging,
  };
}
