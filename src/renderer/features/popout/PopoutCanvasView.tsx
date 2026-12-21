/**
 * Pop-out canvas view — a follower viewport into the main window's canvas state.
 *
 * Architecture:
 * - The main window's canvas Zustand store is the single source of truth.
 * - This view subscribes to canvas state changes via IPC and renders the
 *   same CanvasWorkspace component using synced state.
 * - All mutations (addView, moveView, setViewport, etc.) are forwarded to
 *   the main window via IPC — no local state modification.
 * - Periodic reconciliation (every 30 seconds) catches any missed events.
 */
import React, { useEffect, useLayoutEffect, useState, useCallback, useRef } from 'react';
import { CanvasWorkspace } from '../../plugins/builtin/canvas/CanvasWorkspace';
import type { CanvasView, CanvasViewType, Viewport, Position, Size } from '../../plugins/builtin/canvas/canvas-types';
import { clampViewport } from '../../plugins/builtin/canvas/canvas-operations';
import type { ZoneWireDefinition } from '../../plugins/builtin/canvas/zone-wire-store';
import { useAgentStore } from '../../stores/agentStore';
import { useProjectStore } from '../../stores/projectStore';
import { createPluginAPI } from '../../plugins/plugin-api-factory';
import { manifest as canvasManifest } from '../../plugins/builtin/canvas/manifest';
import type { PluginAPI, Disposable } from '../../../shared/plugin-types';
import type { CanvasMutation } from '../../../shared/types';
import { useMcpBindingStore } from '../../stores/mcpBindingStore';
import type { CanvasPopoutReveal } from '../../../shared/canvas-index-types';
import { isCanvasTargetView } from '../../../shared/canvas-persistence';
import { useGroupProjectStore } from '../../stores/groupProjectStore';
import { viewStructure } from '../../plugins/builtin/canvas/canvas-navigation-handoff';
import { removedPluginFeatureMessage } from '../../../shared/removed-plugin-features';

interface PopoutCanvasViewProps {
  canvasId?: string;
  projectId?: string;
}

const RECONCILE_INTERVAL_MS = 30_000;

export function PopoutCanvasView({ canvasId, projectId }: PopoutCanvasViewProps) {
  const [views, setViews] = useState<CanvasView[]>([]);
  const [viewport, setViewport] = useState<Viewport>({ panX: 0, panY: 0, zoom: 1 });
  const [zoomedViewId, setZoomedViewId] = useState<string | null>(null);
  const [selectedViewId, setSelectedViewId] = useState<string | null>(null);
  const [selectedViewIds, setSelectedViewIds] = useState<string[]>([]);
  const [minimapAutoHide, setMinimapAutoHide] = useState(true);
  // Popout uses live MCP bindings as wire definitions — persistence is handled
  // by the main window's canvas store via the wireDefinitions system.
  const popoutWireDefinitions = useMcpBindingStore((s) => s.bindings);
  const [zoneWireDefinitions, setZoneWireDefinitions] = useState<ZoneWireDefinition[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  // Guard against mutations firing before the initial IPC snapshot resolves.
  const initializedRef = useRef(false);
  const [navigation, setNavigation] = useState<CanvasPopoutReveal | null>(null);
  const [revealedViewport, setRevealedViewport] = useState<Viewport | null>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  const navigationRef = useRef<CanvasPopoutReveal | null>(null);
  const snapshotGeneration = useRef(0);
  const pendingEdits = useRef(false);
  const viewsRef = useRef(views);
  viewsRef.current = views;
  const [navigationBaseline, setNavigationBaseline] = useState<{ views: CanvasView[]; zoneWireDefinitions: ZoneWireDefinition[] }>();

  const loadProjects = useProjectStore((s) => s.loadProjects);
  const loadDurableAgents = useAgentStore((s) => s.loadDurableAgents);

  const scope = projectId ? 'project-local' : 'global';

  const [api, setApi] = useState<PluginAPI | null>(null);
  const projectPath = useProjectStore((s) => s.projects.find((p) => p.id === projectId)?.path);

  // Own the same factory resources as a plugin activation, scoped to this window.
  // Rebuild after project hydration so file services capture the correct path.
  useEffect(() => {
    const subscriptions: Disposable[] = [];
    const nextApi = createPluginAPI({
      pluginId: canvasManifest.id,
      pluginPath: '',
      scope: canvasManifest.scope,
      projectId,
      projectPath,
      subscriptions,
      settings: {},
    }, projectId ? 'project' : 'app', canvasManifest);
    setApi(nextApi);
    return () => {
      for (const subscription of subscriptions) subscription.dispose();
    };
  }, [projectId, projectPath]);

  // ── Initial state load via IPC ────────────────────────────────────

  useEffect(() => {
    if (!canvasId) {
      setError('No canvas ID specified');
      setLoading(false);
      return;
    }

    let cancelled = false;
    const generation = snapshotGeneration.current;

    (async () => {
      await loadProjects();

      if (projectId) {
        const project = useProjectStore.getState().projects.find((p) => p.id === projectId);
        if (project) {
          await loadDurableAgents(projectId, project.path);
        }
      }

      const snapshot = await window.clubhouse.window.getCanvasState(canvasId, scope, projectId);
      if (cancelled || generation !== snapshotGeneration.current) return;

      if (snapshot) {
        setViews(snapshot.views as CanvasView[]);
        setViewport(clampViewport(snapshot.viewport));
        setZoomedViewId(snapshot.zoomedViewId);
        setZoneWireDefinitions((snapshot.zoneWireDefinitions as ZoneWireDefinition[] | undefined) ?? []);
      } else {
        setError(`Canvas "${canvasId}" not found`);
      }
      initializedRef.current = true;
      setLoading(false);
    })().catch((err) => {
      if (!cancelled) {
        if (generation !== snapshotGeneration.current) return;
        setError(`Failed to load canvas: ${err}`);
        setLoading(false);
      }
    });

    return () => { cancelled = true; };
  }, [canvasId, projectId, scope, loadProjects, loadDurableAgents]);

  useEffect(() => {
    const offReveal = window.clubhouse.window.onCanvasPopoutReveal((request) => {
      const refuse = (message: string) => window.clubhouse.window.canvasPopoutRevealed({ requestId: request.requestId, error: message });
      if (request.canvasId !== canvasId || request.projectId !== projectId || request.snapshot.canvasId !== canvasId) {
        refuse('The Canvas window no longer owns the requested Canvas. Retry Open.');
        return;
      }
      const incoming = request.snapshot.views as CanvasView[];
      if (pendingEdits.current && viewStructure(incoming) !== viewStructure(viewsRef.current)) {
        refuse('The Canvas is still applying your edits. Retry Open after they finish.');
        return;
      }
      const target = incoming.find((view) => view.id === request.viewId && isCanvasTargetView(view, request.targetKind, request.targetId));
      if (!target || !target.position || !target.size
        || ![target.position.x, target.position.y, target.size.width, target.size.height].every(Number.isFinite)) {
        refuse('The target node is no longer available on this Canvas. Retry Open.');
        return;
      }
      if (navigationRef.current) refusePrevious(navigationRef.current);
      snapshotGeneration.current++;
      navigationRef.current = request;
      initializedRef.current = true;
      const zones = (request.snapshot.zoneWireDefinitions as ZoneWireDefinition[] | undefined) ?? [];
      useGroupProjectStore.setState({ projects: request.groupProjects, loaded: true, loadError: null });
      setNavigationBaseline({ views: incoming, zoneWireDefinitions: zones });
      setViews(incoming);
      setViewport(clampViewport(request.snapshot.viewport));
      setZoomedViewId(null);
      setSelectedViewId(request.viewId);
      setSelectedViewIds([]);
      setZoneWireDefinitions(zones);
      setNavigation(request);
      setRevealedViewport(null);
      setError(null);
      setLoading(false);
    });
    const offCancel = window.clubhouse.window.onCanvasPopoutRevealCanceled((requestId) => {
      if (navigationRef.current?.requestId !== requestId) return;
      navigationRef.current = null;
      setNavigation(null);
    });
    function refusePrevious(request: CanvasPopoutReveal) {
      window.clubhouse.window.canvasPopoutRevealed({ requestId: request.requestId, error: 'Canvas navigation was superseded.' });
    }
    return () => {
      offReveal();
      offCancel();
      if (navigationRef.current) refusePrevious(navigationRef.current);
      navigationRef.current = null;
    };
  }, [canvasId, projectId]);

  useLayoutEffect(() => {
    if (!navigation || navigationRef.current !== navigation || !revealedViewport
      || viewport.panX !== revealedViewport.panX || viewport.panY !== revealedViewport.panY || viewport.zoom !== revealedViewport.zoom
      || selectedViewId !== navigation.viewId || !containerRef.current?.contains(document.activeElement)) return;
    navigationRef.current = null;
    setNavigation(null);
    window.clubhouse.window.canvasPopoutRevealed({ requestId: navigation.requestId, viewport: revealedViewport });
  }, [navigation, revealedViewport, viewport, selectedViewId]);

  // ── Subscribe to canvas state changes from main window ────────────

  useEffect(() => {
    if (!canvasId) return;
    const remove = window.clubhouse.window.onCanvasStateChanged((state) => {
      if (state.canvasId !== canvasId || state.projectId !== projectId) return;
      const pending = navigationRef.current;
      if (pending) {
        if (state.projectId !== projectId) return;
        const target = (state.views as CanvasView[]).find((view) => view.id === pending.viewId
          && isCanvasTargetView(view, pending.targetKind, pending.targetId));
        if (!target || viewStructure(state.views as CanvasView[]) !== viewStructure(pending.snapshot.views as CanvasView[])) {
          navigationRef.current = null;
          setNavigation(null);
          window.clubhouse.window.canvasPopoutRevealed({ requestId: pending.requestId, error: 'The Canvas changed before its target could be revealed. Retry Open.' });
        }
        return;
      }
      setViews(state.views as CanvasView[]);
      pendingEdits.current = false;
      setViewport(clampViewport(state.viewport));
      setZoomedViewId(state.zoomedViewId);
      setZoneWireDefinitions((state.zoneWireDefinitions as ZoneWireDefinition[] | undefined) ?? []);
    });
    return remove;
  }, [canvasId, projectId]);

  // ── Periodic reconciliation ───────────────────────────────────────

  useEffect(() => {
    if (!canvasId) return;
    let disposed = false;
    const interval = setInterval(() => {
      const generation = snapshotGeneration.current;
      window.clubhouse.window.getCanvasState(canvasId, scope, projectId).then((snapshot) => {
        if (disposed || generation !== snapshotGeneration.current || navigationRef.current) return;
        if (snapshot) {
          setViews(snapshot.views as CanvasView[]);
          setViewport(clampViewport(snapshot.viewport));
          setZoomedViewId(snapshot.zoomedViewId);
          setZoneWireDefinitions((snapshot.zoneWireDefinitions as ZoneWireDefinition[] | undefined) ?? []);
        }
      }).catch(() => { /* silent — main window may be busy */ });
    }, RECONCILE_INTERVAL_MS);
    return () => { disposed = true; clearInterval(interval); };
  }, [canvasId, scope, projectId]);

  // ── Mutation forwarding via IPC ───────────────────────────────────

  const sendMutation = useCallback((mutation: CanvasMutation) => {
    if (!canvasId || !initializedRef.current) return;
    if (!['focusView', 'setViewport', 'zoomView', 'selectView'].includes(mutation.type)) {
      pendingEdits.current = true;
      setNavigationBaseline(undefined);
      if (navigationRef.current) {
        window.clubhouse.window.canvasPopoutRevealed({ requestId: navigationRef.current.requestId, error: 'Canvas navigation was canceled by your edit. Retry Open.' });
        navigationRef.current = null;
        setNavigation(null);
      }
    }
    window.clubhouse.window.sendCanvasMutation(canvasId, scope, mutation, projectId);
  }, [canvasId, scope, projectId]);

  const handleViewportChange = useCallback((vp: Viewport) => {
    // Apply locally for responsiveness, then forward
    setViewport(vp);
    sendMutation({ type: 'setViewport', viewport: vp });
  }, [sendMutation]);
  const handleRevealViewport = useCallback((vp: Viewport) => {
    setViewport((previous) => previous.panX === vp.panX && previous.panY === vp.panY && previous.zoom === vp.zoom ? previous : vp);
  }, []);

  const handleAddView = useCallback((type: CanvasViewType, position: Position) => {
    sendMutation({ type: 'addView', viewType: type, position });
  }, [sendMutation]);

  const handleAddPluginView = useCallback((
    pluginId: string, qualifiedType: string, label: string,
    position: Position, defaultSize?: { width: number; height: number },
  ) => {
    sendMutation({ type: 'addPluginView', pluginId, qualifiedType, label, position, defaultSize });
  }, [sendMutation]);

  const handleRemoveView = useCallback((viewId: string) => {
    setViews((prev) => prev.filter((v) => v.id !== viewId));
    sendMutation({ type: 'removeView', viewId });
  }, [sendMutation]);

  // Optimistically update the local views state so drag/resize/zoom/pick
  // don't visually snap back during the IPC roundtrip to the leader window.
  // The leader's broadcast still arrives and overwrites with the authoritative
  // state, but by then our local guess matches.
  const handleMoveView = useCallback((viewId: string, position: Position) => {
    setViews((prev) => prev.map((v) => (v.id === viewId ? { ...v, position } : v)));
    sendMutation({ type: 'moveView', viewId, position });
  }, [sendMutation]);

  const handleResizeView = useCallback((viewId: string, size: Size) => {
    setViews((prev) => prev.map((v) => (v.id === viewId ? { ...v, size } : v)));
    sendMutation({ type: 'resizeView', viewId, size });
  }, [sendMutation]);

  const handleFocusView = useCallback((viewId: string) => {
    sendMutation({ type: 'focusView', viewId });
  }, [sendMutation]);

  const handleUpdateView = useCallback((viewId: string, updates: Partial<CanvasView>) => {
    setViews((prev) => prev.map((v) => (v.id === viewId ? { ...v, ...updates } as CanvasView : v)));
    sendMutation({ type: 'updateView', viewId, updates: updates as Record<string, unknown> });
  }, [sendMutation]);

  const handleZoomView = useCallback((viewId: string | null) => {
    setZoomedViewId(viewId);
    sendMutation({ type: 'zoomView', viewId });
  }, [sendMutation]);

  const handleMoveViews = useCallback((positions: Map<string, Position>) => {
    setViews((prev) => prev.map((v) => {
      const pos = positions.get(v.id);
      return pos ? { ...v, position: pos } : v;
    }));
    for (const [viewId, position] of positions) {
      sendMutation({ type: 'moveView', viewId, position });
    }
  }, [sendMutation]);

  const handleToggleSelectView = useCallback((viewId: string) => {
    setSelectedViewIds((prev) =>
      prev.includes(viewId) ? prev.filter((id) => id !== viewId) : [...prev, viewId]
    );
  }, []);

  const handleClearSelection = useCallback(() => {
    setSelectedViewIds([]);
    setSelectedViewId(null);
  }, []);

  const handleRemoveZone = useCallback((zoneId: string, removeContents: boolean) => {
    sendMutation({ type: 'removeZone', zoneId, removeContents });
  }, [sendMutation]);

  const handleUpdateZoneTheme = useCallback((zoneId: string, themeId: string) => {
    sendMutation({ type: 'updateZoneTheme', zoneId, themeId });
  }, [sendMutation]);

  // ── Render ────────────────────────────────────────────────────────

  if (loading || (!api && !error)) {
    return (
      <div className="flex items-center justify-center h-full text-ctp-subtext0 text-xs">
        Loading canvas...
      </div>
    );
  }

  if (error) {
    return (
      <div className="flex items-center justify-center h-full text-ctp-subtext0 text-sm">
        {error}
      </div>
    );
  }

  return (
    <div ref={containerRef} className="w-full h-full overflow-hidden" data-testid="popout-canvas-view">
      <CanvasWorkspace
        views={views}
        viewport={viewport}
        zoomedViewId={zoomedViewId}
        selectedViewId={selectedViewId}
        selectedViewIds={selectedViewIds}
        wireDefinitions={popoutWireDefinitions}
        onAddWireDefinition={() => {}}
        onRemoveWireDefinition={() => {}}
        onUpdateWireDefinition={() => {}}
        zoneWireDefinitions={zoneWireDefinitions}
        onAddZoneWireDefinition={(wire) => ({ ...wire, id: '' })}
        onRemoveZoneWireDefinition={() => {}}
        api={api}
        navigationBaseline={navigationBaseline}
        navigationFocus={navigation ? {
          viewId: navigation.viewId,
          onRevealed: (centered) => {
            if (navigationRef.current !== navigation) return;
            setRevealedViewport((previous) => previous?.panX === centered.panX && previous.panY === centered.panY
              && previous.zoom === centered.zoom ? previous : centered);
          },
        } : undefined}
        onViewportChange={navigation ? handleRevealViewport : handleViewportChange}
        onAddView={handleAddView}
        onAddPluginView={handleAddPluginView}
        onRemoveView={handleRemoveView}
        onMoveView={handleMoveView}
        onMoveViews={handleMoveViews}
        onResizeView={handleResizeView}
        onFocusView={handleFocusView}
        onUpdateView={handleUpdateView}
        onZoomView={handleZoomView}
        onSelectView={setSelectedViewId}
        onToggleSelectView={handleToggleSelectView}
        onSetSelectedViewIds={setSelectedViewIds}
        onClearSelection={handleClearSelection}
        onRemoveZone={handleRemoveZone}
        onUpdateZoneTheme={handleUpdateZoneTheme}
        minimapAutoHide={minimapAutoHide}
        onMinimapAutoHideChange={setMinimapAutoHide}
        elkAlgorithm="layered"
        elkDirection="RIGHT"
        onElkAlgorithmChange={() => {}}
        onElkDirectionChange={() => {}}
        layoutCenterId={null}
        onSetLayoutCenterId={() => {}}
      />
    </div>
  );
}
