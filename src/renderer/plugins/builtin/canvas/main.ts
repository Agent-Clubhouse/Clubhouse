import { applyCanvasSelection, canvasSelectionToken, cancelCanvasSelection } from './canvas-hub-selection';
import React, { useEffect, useCallback, useRef, useState } from 'react';
import type { PluginContext, PluginAPI, PluginModule, CanvasWidgetFilter } from '../../../../shared/plugin-types';
import type { CanvasMutation } from '../../../../shared/types';
import type { CanvasView, CanvasViewType, AgentCanvasView } from './canvas-types';
import { createCanvasStore, type CanvasSaveToken, type DeletedCanvas } from './canvas-store';
import { withCanvasPersistenceTimeout } from './canvas-persistence-timeout';
import { canPlaceAgentCard, queueAgentCard, takeAgentCards, subscribeAgentCards, placeAgentCard, canvasOfView, type PendingAgentCard } from './agent-card-queue';
import { findAgentCard } from './canvas-operations';
import { connectionKeysForViews, findBindingsForView } from './canvas-bindings';
import { discardDeletedCanvasCopy, saveDeletedCanvasCopy } from './canvas-deleted-copies';
import { useToastStore } from '../../../stores/toastStore';
import { isDispatcherAgent } from '../../../features/dispatcher/dispatcherStore';
import { CanvasTabBar, type RemoveCanvasResult } from './CanvasTabBar';
import { CanvasWorkspace } from './CanvasWorkspace';
import { setCanvasQueryProvider } from '../../plugin-api-canvas';
import { broadcastCanvasState, sendRemoteCanvasMutation } from './canvas-sync';
import { PoppedOutPlaceholder } from '../../../features/popout/PoppedOutPlaceholder';
import { usePopouts } from '../../../hooks/usePopouts';
import { isRemoteProjectId, parseNamespacedId, useRemoteProjectStore } from '../../../stores/remoteProjectStore';
import { useUIStore } from '../../../stores/uiStore';
import { useChromeFlagStore } from '../../../chrome/chromeFlag';
import { useMcpBindingStore, type McpBindingEntry } from '../../../stores/mcpBindingStore';
import { MCP_UNBIND_CANVAS_CLEANUP } from '../../../../shared/mcp-unbind';
import { usePluginStore } from '../../plugin-store';
import { useProjectStore } from '../../../stores/projectStore';
import { rendererLog } from '../../renderer-logger';
import { bindWireDefinition } from './wire-binding';
import { createWireReconciler } from './wire-reconcile';
import { useGroupProjectStore } from '../../../stores/groupProjectStore';
import { syncWireTools } from './connection-grants-sync';
import { completeCanvasNavigationReveal, consumeCanvasNavigationHandoff, getCanvasNavigationHandoff, isNavigationHydrationUnchanged, navigationTargetAvailable, navigationWireDefinitions, releaseNavigationWiresForAgent } from './canvas-navigation-handoff';

export { findBindingsForView } from './canvas-bindings';

/**
 * The bindings to clean up when `view` is removed. None when it's an agent card
 * whose agent has another card on the canvas (saved before #2415): the card
 * that stays keeps the agent's wires.
 */
export function bindingsToCleanUpOnRemove(view: CanvasView, views: readonly CanvasView[], bindings: McpBindingEntry[]): McpBindingEntry[] {
  const agentId = view.type === 'agent' ? (view as AgentCanvasView).agentId : null;
  if (agentId && findAgentCard(views, agentId, view.id)) return [];
  return findBindingsForView(view, bindings);
}

// App-mode canvas store: single instance shared across all projects
export const useAppCanvasStore = createCanvasStore();

/** Saves still writing, per canvas store, so a remount reads after them. */
const inflightSaves = new WeakMap<object, Promise<unknown>>();
const flushResults = new WeakMap<object, Promise<unknown>>();
const timedOutSaves = new WeakSet<Promise<unknown>>();
const saveTokens = new WeakMap<Promise<unknown>, CanvasSaveToken>();

async function waitForSaveBeforeSwitch(store: ReturnType<typeof createCanvasStore>): Promise<void> {
  for (;;) {
    const saving = inflightSaves.get(store);
    if (!saving) return;
    const result = flushResults.get(store);
    if (result && timedOutSaves.has(result)) return;
    try {
      await withCanvasPersistenceTimeout(saving);
    } catch (error) {
      // A remount can start a newer save while this waiter still owns the old
      // one. Cancel only the old writer, and leave the newer save's status alone.
      const token = result && saveTokens.get(result);
      if (token) token.cancelled = true;
      if (result) timedOutSaves.add(result);
      if (result && flushResults.get(store) === result) {
        store.getState().markSaveTimedOut(token);
        rendererLog('canvas', 'error', 'Canvas changes not saved', { meta: { error: error instanceof Error ? error.message : String(error) } });
      }
    }
    // Follow a newer save before hydrating, so a remount cannot reload stale
    // disk data while that save is still writing.
    if (inflightSaves.get(store) === saving) return;
  }
}

// Project-mode canvas stores: one per project, keyed by projectId
const projectCanvasStores = new Map<string, ReturnType<typeof createCanvasStore>>();

// Stable singleton fallback for callers that resolve a project store with a
// null/undefined projectId (e.g. transient states during project switching,
// command palette lookups when no project is active, or pop-out windows that
// haven't received their context yet). Mission 71: prior to this fix the
// fallback was `return createCanvasStore()` per call, which made every
// re-render observe a fresh store with the initial canvas — addCanvas() on
// the previous resolution was discarded, surfacing as the "+ button does
// nothing" bug Mason reported.
let nullProjectFallbackStore: ReturnType<typeof createCanvasStore> | null = null;

export function hasProjectCanvasStore(projectId: string | null): boolean {
  return projectId !== null && projectCanvasStores.has(projectId);
}

export function getProjectCanvasStore(projectId: string | null): ReturnType<typeof createCanvasStore> {
  if (!projectId) {
    if (!nullProjectFallbackStore) nullProjectFallbackStore = createCanvasStore();
    return nullProjectFallbackStore;
  }
  let store = projectCanvasStores.get(projectId);
  if (!store) {
    store = createCanvasStore(projectId);
    projectCanvasStores.set(projectId, store);
  }
  return store;
}

/** Return all known project IDs that have canvas stores (for cross-store search). */
export function getKnownProjectIds(): string[] {
  return Array.from(projectCanvasStores.keys());
}

export function activate(ctx: PluginContext, api: PluginAPI): void {
  const getStore = () =>
    api.context.mode === 'app' ? useAppCanvasStore : getProjectCanvasStore(api.context.projectId ?? null);

  // Wire up the canvas query provider so other plugins can query widgets via api.canvas.queryWidgets()
  setCanvasQueryProvider((filter?: CanvasWidgetFilter) => {
    const store = getStore();
    return store.getState().queryViews(filter);
  });
  ctx.subscriptions.push({ dispose: () => setCanvasQueryProvider(null) });
  // A wire's saved tools changed in the connection store: update this window's canvas copies (D129).
  const offGrants = window.clubhouse.mcpBinding.onConnectionGrantsChanged?.((from, to, disabledTools) => {
    syncWireTools([useAppCanvasStore, ...getKnownProjectIds().map((id) => getProjectCanvasStore(id))], from, to, disabledTools);
  });
  if (offGrants) ctx.subscriptions.push({ dispose: offGrants });

  // Commands are registered in the shared singleton pluginCommandRegistry. For 'dual'-scope
  // plugins the loader calls activate() twice (app + project context). Skip registration in the
  // project-scope activation to prevent duplicate entries, overwrite warnings, and the dispose
  // race where one scope's teardown deletes commands the other scope still needs.
  if (api.context.mode !== 'app') return;

  const addAgentCmd = api.commands.register('add-agent-view', () => {
    const store = getStore();
    store.getState().addView('agent', { x: 200, y: 200 });
  });
  ctx.subscriptions.push(addAgentCmd);

  const addFileCmd = api.commands.register('add-file-view', () => {
    const store = getStore();
    store.getState().addPluginView('files', 'plugin:files:file-viewer', 'File Viewer', { x: 300, y: 300 }, undefined, { width: 560, height: 480 });
  });
  ctx.subscriptions.push(addFileCmd);

  const addGitDiffCmd = api.commands.register('add-git-diff-view', () => {
    const store = getStore();
    store.getState().addPluginView('git', 'plugin:git:git-status', 'Git Status', { x: 250, y: 250 });
  });
  ctx.subscriptions.push(addGitDiffCmd);

  const addTerminalCmd = api.commands.register('add-terminal-view', () => {
    const store = getStore();
    store.getState().addPluginView('terminal', 'plugin:terminal:shell', 'Terminal', { x: 300, y: 200 }, undefined, { width: 480, height: 360 });
  });
  ctx.subscriptions.push(addTerminalCmd);

  const addAnchorCmd = api.commands.register('add-anchor-view', () => {
    const store = getStore();
    store.getState().addView('anchor', { x: 250, y: 250 });
  });
  ctx.subscriptions.push(addAnchorCmd);

  const resetCmd = api.commands.register('reset-viewport', () => {
    const store = getStore();
    store.getState().setViewport({ panX: 0, panY: 0, zoom: 1 });
  });
  ctx.subscriptions.push(resetCmd);
}

export function deactivate(): void {
  // subscriptions auto-disposed
}

export function MainPanel({ api }: { api: PluginAPI }) {
  const isAppMode = api.context.mode === 'app';
  const store = isAppMode ? useAppCanvasStore : getProjectCanvasStore(api.context.projectId ?? null);
  const storage = isAppMode ? api.storage.global : api.storage.projectLocal;
  const preparedNavigation = getCanvasNavigationHandoff(store);
  const [navigation, setNavigation] = useState(() => ({ store, handoff: preparedNavigation }));
  let navigationHandoff = navigation.store === store ? navigation.handoff : undefined;
  // Embedded agent cards can Open another board without unmounting this panel.
  if (navigation.store !== store || (preparedNavigation && preparedNavigation !== navigationHandoff)) {
    navigationHandoff = preparedNavigation;
    setNavigation({ store, handoff: navigationHandoff });
  }
  const [reconciledNavigation, setReconciledNavigation] = useState<typeof navigationHandoff>();

  const canvases = store((s) => s.canvases);
  const activeCanvasId = store((s) => s.activeCanvasId);
  const hydrationSeq = store((s) => s.hydrationSeq);
  const views = store((s) => s.views);
  const viewport = store((s) => s.viewport);
  const zoomedViewId = store((s) => s.zoomedViewId);
  const selectedViewId = store((s) => s.selectedViewId);
  const selectedViewIds = store((s) => s.selectedViewIds);
  const loaded = store((s) => s.loaded);
  const dataOrigin = store((s) => s.dataOrigin);
  const wiresLoaded = store((s) => s.wiresLoaded);
  const loadError = store((s) => s.loadError);
  const autosaveFailed = store((s) => s.autosaveFailed);
  const unsavedRecoveryCopy = store((s) => s.unsavedRecoveryCopy);
  const wireDefinitions = store((s) => s.wireDefinitions);
  const zoneWireDefinitions = store((s) => s.zoneWireDefinitions);
  const minimapAutoHide = store((s) => s.minimapAutoHide);
  const elkAlgorithm = store((s) => s.elkAlgorithm);
  const elkDirection = store((s) => s.elkDirection);
  const layoutCenterId = store((s) => s.layoutCenterId);
  const navigationUnavailable = !!navigationHandoff && !navigationHandoff.revealed
    && !navigationTargetAvailable(store.getState(), navigationHandoff);
  const bindings = useMcpBindingStore((s) => s.bindings);
  const settingsKey = `${isAppMode ? 'app' : api.context.projectId}:canvas`;
  const bidirectionalWires = usePluginStore(
    (s) => (s.pluginSettings[settingsKey]?.['bidirectional-wires'] as boolean) ?? false,
  );
  const createBidirectionalWires = usePluginStore(
    (s) => (s.pluginSettings[settingsKey]?.['create-bidirectional-wires'] as boolean) ?? true,
  );

  // Dynamic title: show active canvas tab name. The new chrome shows the
  // canvas name in the strip, so the breadcrumb keeps "Project / Canvas".
  const activeCanvasName = canvases.find((c) => c.id === activeCanvasId)?.name;
  const newChrome = useChromeFlagStore((s) => s.enabled);
  useEffect(() => {
    if (activeCanvasName && !newChrome) {
      api.window.setTitle(activeCanvasName);
    } else {
      api.window.resetTitle();
    }
  }, [api, activeCanvasName, newChrome]);
  const { findCanvasPopout, popoutsLoaded } = usePopouts();

  // Load persisted state (or remote canvas state for annex projects)
  const projectId = api.context.projectId;
  const isRemote = projectId ? isRemoteProjectId(projectId) : false;
  const activeHostId = useUIStore((s) => s.activeHostId);
  const isRemoteApp = isAppMode && !!activeHostId;
  const originMatchesContext = dataOrigin === (isRemote || isRemoteApp ? 'remote' : 'local');
  // The debounced local save, if one is waiting (see the auto-save below).
  const pendingSaveRef = useRef<{ timer: ReturnType<typeof setTimeout>; owner: object; run: () => void } | null>(null);
  /** Run a waiting local save now. */
  const flushSave = useCallback(() => {
    const pending = pendingSaveRef.current;
    if (!pending) return;
    clearTimeout(pending.timer);
    pendingSaveRef.current = null;
    pending.run();
  }, []);

  useEffect(() => window.clubhouse.canvas.onFlushRequested(async function flushCanvas() {
    flushSave();
    await flushResults.get(store);
  }), [flushSave, store]);

  // Whether this mount has loaded the canvas. The store outlives the panel,
  // but a remount reloads it, so queued agent cards wait for this.
  const [hydrated, setHydrated] = useState(false);
  const remoteHydrationReadyRef = useRef(false);
  useEffect(() => {
    let cancelled = false;
    const selectionToken = canvasSelectionToken(isAppMode ? undefined : projectId);
    setHydrated(false);
    remoteHydrationReadyRef.current = false;
    if (navigationHandoff) {
      consumeCanvasNavigationHandoff(store, navigationHandoff);
      setHydrated(true);
      return;
    }
    if (isRemoteApp || isRemote) {
      flushSave();
      void (async () => {
        // Wait for both writers and their failure status before replacing the
        // local store. hydrateFromRemote retains failed local edits + guards.
        await waitForSaveBeforeSwitch(store);
        if (cancelled) return;
        remoteHydrationReadyRef.current = true;
        // Read the latest snapshot after the wait, including any live updates
        // that arrived while the local flush was still in flight.
        const remoteState = isRemoteApp && activeHostId
          ? useRemoteProjectStore.getState().remoteAppCanvasState[activeHostId]
          : projectId ? useRemoteProjectStore.getState().remoteCanvasState[projectId] : undefined;
        if (remoteState) {
          store.getState().hydrateFromRemote(remoteState.canvases, remoteState.activeCanvasId, remoteState.wireDefinitions, (remoteState as { zoneWireDefinitions?: unknown[] }).zoneWireDefinitions,
            { hostId: isRemoteApp ? activeHostId! : parseNamespacedId(projectId!)!.satelliteId, snapshot: remoteState });
        }
        setHydrated(true);
      })();
      return () => { cancelled = true; remoteHydrationReadyRef.current = false; };
    }
    // Await loadCanvas before loadWires so that wire reconciliation has
    // access to the loaded canvas views.
    (async () => {
      // A save flushed by the previous mount may still be writing; read after it.
      await waitForSaveBeforeSwitch(store);
      if (cancelled) return;
      const restored = await store.getState().restoreFailedLocalState(storage);
      if (cancelled) return;
      // Keep the only in-memory copy of edits whose last save failed.
      if (!restored && (!store.getState().autosaveFailed || store.getState().dataOrigin !== 'local')) {
        await store.getState().loadCanvas(storage);
        if (store.getState().loadError) cancelCanvasSelection(selectionToken);
        if (cancelled) return;
        await store.getState().loadWires(storage);
      }
      if (!cancelled) { applyCanvasSelection(store.getState(), isAppMode ? undefined : projectId); setHydrated(true); }
    })();
    return () => { cancelled = true; cancelCanvasSelection(selectionToken); };
  }, [store, storage, isRemote, projectId, isRemoteApp, activeHostId, flushSave, navigationHandoff]);

  // Subscribe to live remote canvas state updates (project-level)
  useEffect(() => {
    if (!isRemote || !projectId) return;
    let prevState = useRemoteProjectStore.getState().remoteCanvasState[projectId];
    return useRemoteProjectStore.subscribe((state) => {
      const newState = state.remoteCanvasState[projectId];
      if (newState && newState !== prevState && remoteHydrationReadyRef.current) {
        prevState = newState;
        store.getState().hydrateFromRemote(newState.canvases, newState.activeCanvasId, newState.wireDefinitions, (newState as { zoneWireDefinitions?: unknown[] }).zoneWireDefinitions,
          { hostId: parseNamespacedId(projectId)!.satelliteId, snapshot: newState });
      }
    });
  }, [store, isRemote, projectId]);

  // Subscribe to live remote app canvas state updates (app-level satellite)
  useEffect(() => {
    if (!isRemoteApp || !activeHostId) return;
    let prevState = useRemoteProjectStore.getState().remoteAppCanvasState[activeHostId];
    return useRemoteProjectStore.subscribe((state) => {
      const newState = state.remoteAppCanvasState[activeHostId];
      if (newState && newState !== prevState && remoteHydrationReadyRef.current) {
        prevState = newState;
        store.getState().hydrateFromRemote(newState.canvases, newState.activeCanvasId, newState.wireDefinitions, (newState as { zoneWireDefinitions?: unknown[] }).zoneWireDefinitions,
          { hostId: activeHostId, snapshot: newState });
      }
    });
  }, [store, isRemoteApp, activeHostId]);

  // Ref for current live bindings — used by removal handlers to unbind MCP connections.
  const bindingsRef = useRef(bindings);
  bindingsRef.current = bindings;

  // Debounced auto-save (skip for remote projects/app — state is owned by satellite).
  // Wire definitions are saved from the canvas store (not from live MCP bindings),
  // so wires survive agent sleep/wake cycles.
  //
  // A save that is still pending when the panel unmounts (a fast tab switch,
  // the New agent page replacing the pane) or when the panel moves to another
  // store is flushed, not dropped: the next mount reloads from disk, so an
  // unsaved move, resize or new card would be lost.
  const scheduleSave = useCallback(() => {
    // Never save remote state. A local save still waiting was scheduled while
    // local, so run it (guards stop it writing a satellite's canvas).
    if (isRemote || isRemoteApp) {
      flushSave();
      return;
    }
    const run = (): void => {
      // Wait for both writers even on failure, so a remount or flush cannot
      // overtake the other writer while it is still persisting changes.
      const token: CanvasSaveToken = { cancelled: false };
      const saving = Promise.allSettled([store.getState().saveCanvas(storage, token), store.getState().saveWires(storage, token)]).then((results) => {
        const failure = results.find((result) => result.status === 'rejected');
        if (failure?.status === 'rejected') throw failure.reason;
      });
      saveTokens.set(saving, token);
      flushResults.set(store, saving);
      inflightSaves.set(store, saving.then(() => {
        if (flushResults.get(store) === saving && !timedOutSaves.has(saving)) store.setState({ autosaveFailed: false });
      }, (error: unknown) => {
        if (flushResults.get(store) === saving && !timedOutSaves.has(saving)) store.setState({ autosaveFailed: true });
        rendererLog('canvas', 'error', 'Canvas changes not saved', {
          meta: { error: error instanceof Error ? error.message : String(error) },
        });
      }));
      const clearSettled = () => { if (flushResults.get(store) === saving) flushResults.delete(store); };
      void saving.then(clearSettled, clearSettled);
    };
    const previous = pendingSaveRef.current;
    if (previous) {
      clearTimeout(previous.timer);
      if (previous.owner !== store) previous.run();
    }
    const timer = setTimeout((): void => {
      pendingSaveRef.current = null;
      run();
    }, 500);
    pendingSaveRef.current = { timer, owner: store, run };
  }, [store, storage, isRemote, isRemoteApp, flushSave]);

  useEffect(() => {
    if (!loaded || !wiresLoaded || !originMatchesContext || navigationUnavailable) return;
    if (navigationHandoff && isNavigationHydrationUnchanged(store.getState(), navigationHandoff)) return;
    scheduleSave();
  }, [canvases, views, viewport, zoomedViewId, wireDefinitions, zoneWireDefinitions, minimapAutoHide, elkAlgorithm, elkDirection, layoutCenterId, loaded, wiresLoaded, originMatchesContext, scheduleSave, navigationHandoff, store, navigationUnavailable]);

  useEffect(() => () => flushSave(), [flushSave]);

  // ── Agent wake reconciliation ────────────────────────────────────
  // When an agent wakes up (bindings appear in MCP store that match wire
  // definitions), we don't need to do anything — the binding already exists.
  // But when a previously-sleeping agent's bindings were cleaned up by the
  // main process, we recreate them from wire definitions so wires reconnect.
  // Uses exponential backoff per wire to avoid spamming failed bind attempts.
  //
  // Wire definitions and bindings are read from refs to avoid resetting
  // timers on every state change (which would prevent reconnection).
  const wireDefsRef = useRef(wireDefinitions);
  wireDefsRef.current = wireDefinitions;
  useEffect(() => {
    if (!navigationHandoff) return;
    return store.subscribe((state) => { navigationWireDefinitions(state, navigationHandoff); });
  }, [store, navigationHandoff]);
  useEffect(() => {
    if (!loaded || navigationUnavailable) return;

    // Group-project targets are checked against the projects on this machine;
    // until those have loaded, such wires wait rather than bind blindly.
    const groupProjects = useGroupProjectStore.getState();
    if (!groupProjects.loaded) void groupProjects.loadProjects();
    const reconciler = createWireReconciler({
      // With its instructions and disabled tools, as on load (#2070), read
      // from the definition as it is when bind resolves.
      bind: (def) => bindWireDefinition(def, () => wireDefsRef.current.find((w) => w.agentId === def.agentId && w.targetId === def.targetId)),
      targetState: (def) => {
        if (def.targetKind !== 'group-project') return 'ok';
        const gp = useGroupProjectStore.getState();
        if (!gp.loaded || gp.loadError) return 'unknown';
        return gp.projects.some((p) => p.id === def.targetId) ? 'ok' : 'missing';
      },
      onReport: (def, reason) => {
        rendererLog('canvas', 'warn', reason === 'missing_target'
          ? 'Wire target does not exist on this machine; not binding it'
          : 'Wire binding keeps failing; retrying every minute', {
          meta: { agentId: def.agentId, targetId: def.targetId, targetKind: def.targetKind },
        });
      },
    });

    // Initial reconciliation + periodic re-check (avoids resetting timers
    // on every wireDefinitions/bindings state change)
    const reconcile = () => reconciler.reconcile(
      navigationHandoff ? navigationWireDefinitions(store.getState(), navigationHandoff) : wireDefsRef.current,
      bindingsRef.current,
    );
    reconcile();
    const interval = setInterval(reconcile, 2000);
    const offAwoke = navigationHandoff ? window.clubhouse.agent.onAgentAwoke((agentId) => {
      releaseNavigationWiresForAgent(navigationHandoff, agentId);
      if (store.getState().views.some((view) => view.type === 'agent' && view.agentId === agentId)) {
        setReconciledNavigation(navigationHandoff);
      }
      reconcile();
    }) : undefined;

    return () => {
      clearInterval(interval);
      reconciler.dispose();
      offAwoke?.();
    };
  }, [loaded, navigationHandoff, navigationUnavailable, store]);

  // Broadcast canvas state changes to pop-out windows and annex clients
  // (skip for remote projects/app — the satellite broadcasts its own state)
  const scope = isAppMode ? 'global' : 'project';
  useEffect(() => {
    if (!loaded || isRemote || isRemoteApp || store.getState().dataOrigin !== 'local') return;
    // Only broadcast from the main window, not from pop-outs
    if (window.clubhouse.window.isPopout()) return;
    broadcastCanvasState(
      store,
      activeCanvasId,
      isAppMode ? undefined : api.context.projectId,
      scope,
    );
  }, [store, activeCanvasId, canvases, views, viewport, zoomedViewId, wireDefinitions, zoneWireDefinitions, loaded, isAppMode, isRemote, isRemoteApp, api, scope]);

  // ── Remote mutation helper ──────────────────────────────────────

  /**
   * For remote projects, forward mutations to the satellite for persistence.
   *
   * Mutations are always applied locally first (optimistic) so the controller
   * UI updates immediately.  The satellite processes the mutation, persists it,
   * and broadcasts the authoritative state back.  On hydration the satellite's
   * state replaces the local optimistic state — this is safe because the
   * mutation result is identical on both sides for modify-operations (move,
   * resize, update, remove) and for create-operations the satellite's version
   * simply has a different view ID at the same position.
   */
  const remoteForward = useCallback((mutation: CanvasMutation): void => {
    if (!isRemote || !projectId || store.getState().dataOrigin !== 'remote') return;
    sendRemoteCanvasMutation(projectId, activeCanvasId, scope, mutation);
  }, [isRemote, projectId, activeCanvasId, scope, store]);

  // ── Pop-out handler ─────────────────────────────────────────────

  const handlePopOutCanvas = useCallback(async (canvasId: string, canvasName: string) => {
    await window.clubhouse.window.createPopout({
      type: 'canvas',
      canvasId,
      projectId: isAppMode ? undefined : api.context.projectId,
      title: canvasName,
    });
  }, [isAppMode, api]);

  // ── Canvas tab bar callbacks ───────────────────────────────────

  const handleSelectCanvas = useCallback((canvasId: string) => {
    // Tab switching is local (controller may browse different tabs than satellite)
    if (navigationHandoff && canvasId !== navigationHandoff.target.canvasId) {
      consumeCanvasNavigationHandoff(store, navigationHandoff);
      navigationHandoff.popoutWindowId = undefined;
      navigationHandoff.structureRetired = true;
    }
    store.getState().setActiveCanvas(canvasId);
  }, [store, navigationHandoff]);

  const handleAddCanvas = useCallback(() => {
    remoteForward({ type: 'addCanvas' });
    store.getState().addCanvas();
  }, [store, remoteForward]);

  /** Save the board and its definitions now instead of in 500 ms. Rejects when either write fails. */
  const saveNow = useCallback((): Promise<unknown> => {
    scheduleSave();
    flushSave();
    return flushResults.get(store) ?? Promise.resolve();
  }, [store, scheduleSave, flushSave]);

  /** This computer owns the board and has read it from disk, so what the store holds is all there is. */
  const ownsLoadedBoard = useCallback(() => {
    const state = store.getState();
    return !isRemote && !isRemoteApp && state.loaded && state.dataOrigin === 'local';
  }, [store, isRemote, isRemoteApp]);

  const undoCanvasDeletion = useCallback(async (deleted: DeletedCanvas) => {
    if (!store.getState().restoreDeletedCanvas(deleted)) return;
    // The copy stays until the restored board and definitions are on disk.
    try {
      await saveNow();
      await discardDeletedCanvasCopy(storage, deleted.canvas.id);
    } catch (error) {
      rendererLog('canvas', 'warn', 'Restored canvas not saved yet; its deleted copy is kept', {
        meta: { error: error instanceof Error ? error.message : String(error) },
      });
    }
  }, [store, storage, saveNow]);

  const handleRemoveCanvas = useCallback(async (canvasId: string, options?: { withoutCopy?: boolean }): Promise<RemoveCanvasResult> => {
    const snapshot = store.getState().snapshotDeletedCanvas(canvasId);
    if (!snapshot) return 'deleted';
    // A copy and Undo only where this computer owns the canvas, and only when there is something on it.
    const keepCopy = ownsLoadedBoard() && snapshot.canvas.views.length > 0 && !options?.withoutCopy;
    if (keepCopy) {
      // The copy is on disk before anything is unbound, closed or removed. If it can't be written, nothing is deleted.
      try {
        await saveDeletedCanvasCopy(storage, snapshot);
      } catch (error) {
        rendererLog('canvas', 'error', 'Deleted canvas copy not saved; the canvas was kept', {
          meta: { error: error instanceof Error ? error.message : String(error) },
        });
        return 'copy_failed';
      }
    }
    remoteForward({ type: 'removeCanvas', canvasId });
    // One store action unbinds and removes this canvas's connections and drops it,
    // the same one a forwarded removeCanvas runs on the owning computer.
    const deleted = store.getState().removeCanvasAndConnections(canvasId);
    if (!deleted || !keepCopy) return 'deleted';
    useToastStore.getState().addToast(`Deleted ${deleted.canvas.name}`, 'info', {
      label: 'Undo',
      onClick: () => { void undoCanvasDeletion(deleted); },
    }, `canvas-deleted:${deleted.canvas.id}`);
    return 'deleted';
  }, [store, storage, remoteForward, ownsLoadedBoard, undoCanvasDeletion]);

  const describeDeletion = useCallback((canvasId: string) => {
    const state = store.getState();
    const canvas = state.canvases.find((c) => c.id === canvasId);
    const keys = canvas ? connectionKeysForViews(canvas.views, bindingsRef.current) : new Set<string>();
    if (canvas) for (const key of connectionKeysForViews(canvas.views, state.wireDefinitions)) keys.add(key);
    // A controller's other tabs are stubs with no cards until visited, so only an owned, loaded board can say it's empty.
    const contentsKnown = ownsLoadedBoard();
    return { connectionCount: keys.size, canUndo: !isRemote && !isRemoteApp, contentsKnown };
  }, [store, isRemote, isRemoteApp, ownsLoadedBoard]);

  const handleRenameCanvas = useCallback((canvasId: string, name: string) => {
    remoteForward({ type: 'renameCanvas', canvasId, name });
    store.getState().renameCanvas(canvasId, name);
  }, [store, remoteForward]);

  // ── Workspace callbacks ────────────────────────────────────────

  // Viewport and selection are always local (controller navigation state)
  const handleViewportChange = useCallback((vp: typeof viewport) => {
    store.getState().setViewport(vp);
  }, [store]);

  const handleAddView = useCallback((type: CanvasViewType, position: { x: number; y: number }) => {
    remoteForward({ type: 'addView', viewType: type, position });
    store.getState().addView(type, position);
  }, [store, remoteForward]);

  const handleAddPluginView = useCallback((
    pluginId: string, qualifiedType: string, label: string,
    position: { x: number; y: number }, defaultSize?: { width: number; height: number },
  ) => {
    remoteForward({ type: 'addPluginView', pluginId, qualifiedType, label, position, defaultSize });
    store.getState().addPluginView(pluginId, qualifiedType, label, position, undefined, defaultSize);
  }, [store, remoteForward]);

  const handleRemoveView = useCallback((viewId: string) => {
    remoteForward({ type: 'removeView', viewId });
    // Unbind any MCP wires and remove wire definitions for this view
    const views = store.getState().activeCanvas().views;
    const view = views.find((v) => v.id === viewId);
    if (view) {
      const stale = bindingsToCleanUpOnRemove(view, views, bindingsRef.current);
      const unbind = useMcpBindingStore.getState().unbind;
      const { removeWireDefinition } = store.getState();
      for (const b of stale) {
        // Cleanup, not a wire deletion: main keeps helper wires (#2225).
        unbind(b.agentId, b.targetId, MCP_UNBIND_CANVAS_CLEANUP);
        removeWireDefinition(b.agentId, b.targetId);
      }
    }
    store.getState().removeView(viewId);
  }, [store, remoteForward]);

  const handleMoveView = useCallback((viewId: string, position: { x: number; y: number }) => {
    remoteForward({ type: 'moveView', viewId, position });
    store.getState().moveView(viewId, position);
  }, [store, remoteForward]);

  const handleResizeView = useCallback((viewId: string, size: { width: number; height: number }) => {
    remoteForward({ type: 'resizeView', viewId, size });
    store.getState().resizeView(viewId, size);
  }, [store, remoteForward]);

  const handleFocusView = useCallback((viewId: string) => {
    remoteForward({ type: 'focusView', viewId });
    store.getState().focusView(viewId);
  }, [store, remoteForward]);

  const handleUpdateView = useCallback((viewId: string, updates: Partial<any>) => {
    remoteForward({ type: 'updateView', viewId, updates });
    store.getState().updateView(viewId, updates);
  }, [store, remoteForward]);

  // LB-M68: a new agent made from a card's picker lands in a NEW card next to
  // that card, which stays in picker mode. The agent is made elsewhere (the
  // New agent page or AddAgentDialog), so the card is queued and placed once
  // this mount has loaded the canvas, next to where the parent is by then
  // (agent-card-queue.ts). Persistence is handled by the scheduleSave debounce.
  const handleCreateAgentCard = useCallback((parentView: AgentCanvasView, agentId: string) => {
    // The parent's own canvas, not whichever is active now: the user may have
    // switched canvas tabs while the agent was being made.
    const { canvases: all, activeCanvasId: active } = store.getState();
    queueAgentCard(store, {
      canvasId: canvasOfView(all, parentView.id, active),
      parentViewId: parentView.id,
      fallback: { position: parentView.position, size: parentView.size },
      agentId,
    });
  }, [store]);

  const placeQueuedAgentCard = useCallback((card: PendingAgentCard) => {
    // The Dispatcher has its own pane and is never a canvas card (#3184).
    if (!canPlaceAgentCard(card.agentId, api.agents.list(), isDispatcherAgent)) return;
    // The agent already has a card here: focus it rather than add another (#2415).
    const existing = findAgentCard(store.getState().views, card.agentId);
    if (existing) {
      handleFocusView(existing.id);
      return;
    }
    const { position, size: newSize } = placeAgentCard(card, store.getState().views);

    remoteForward({ type: 'addView', viewType: 'agent', position });
    const newViewId = store.getState().addView('agent', position);
    if (!newViewId) return;

    const agent = api.agents.list().find((a) => a.id === card.agentId);
    const project = useProjectStore.getState().projects.find((p) => p.id === agent?.projectId);
    const displayName = agent?.name || card.agentId;
    const updates: Partial<AgentCanvasView> = {
      agentId: card.agentId,
      projectId: agent?.projectId,
      title: displayName,
      displayName,
      size: newSize,
      metadata: {
        agentId: card.agentId,
        projectId: agent?.projectId ?? null,
        agentName: agent?.name ?? null,
        projectName: project?.name ?? null,
        orchestrator: agent?.orchestrator ?? null,
        model: agent?.model ?? null,
      },
    };
    remoteForward({ type: 'updateView', viewId: newViewId, updates: updates as Record<string, unknown> });
    store.getState().updateView(newViewId, updates);
    // Resize the new card to match the parent if the default differs.
    if (newSize.width !== undefined && newSize.height !== undefined) {
      remoteForward({ type: 'resizeView', viewId: newViewId, size: newSize });
      store.getState().resizeView(newViewId, newSize);
    }
  }, [store, remoteForward, api, handleFocusView]);

  const [agentCardTick, setAgentCardTick] = useState(0);
  useEffect(() => subscribeAgentCards(store, () => setAgentCardTick((n) => n + 1)), [store]);
  useEffect(() => {
    if (!hydrated || !loaded || !originMatchesContext) return;
    const { activeCanvasId: canvasId, canvases: all } = store.getState();
    const cards = takeAgentCards(store, canvasId, all.map((c) => c.id));
    if (cards.length === 0) return;
    for (const card of cards) placeQueuedAgentCard(card);
    // Save now rather than on the debounce: a card made from the New agent
    // page often lands just before the user opens the page again.
    scheduleSave();
    flushSave();
  }, [hydrated, loaded, originMatchesContext, activeCanvasId, agentCardTick, store, placeQueuedAgentCard, scheduleSave, flushSave]);

  const handleZoomView = useCallback((viewId: string | null) => {
    remoteForward({ type: 'zoomView', viewId });
    store.getState().zoomView(viewId);
  }, [store, remoteForward]);

  const handleSelectView = useCallback((viewId: string | null) => {
    remoteForward({ type: 'selectView', viewId });
    store.getState().selectView(viewId);
  }, [store, remoteForward]);

  const handleMoveViews = useCallback((positions: Map<string, { x: number; y: number }>) => {
    const posObj = Object.fromEntries(positions);
    remoteForward({ type: 'moveViews', positions: posObj });
    store.getState().moveViews(positions);
  }, [store, remoteForward]);

  const handleToggleSelectView = useCallback((viewId: string) => {
    store.getState().toggleSelectView(viewId);
  }, [store]);

  const handleSetSelectedViewIds = useCallback((ids: string[]) => {
    store.getState().setSelectedViewIds(ids);
  }, [store]);

  const handleClearSelection = useCallback(() => {
    store.getState().clearSelection();
  }, [store]);

  const handleRemoveZone = useCallback((zoneId: string, removeContents: boolean) => {
    remoteForward({ type: 'removeZone', zoneId, removeContents });
    // Unbind any MCP wires and remove wire definitions for zone contents
    const zone = store.getState().activeCanvas().views.find((v) => v.id === zoneId && v.type === 'zone');
    if (zone) {
      const unbind = useMcpBindingStore.getState().unbind;
      const { removeWireDefinition } = store.getState();
      // Unbind wires for contained views if they're being removed
      if (removeContents && 'containedViewIds' in zone) {
        const contained = (zone as any).containedViewIds as string[];
        for (const viewId of contained) {
          const view = store.getState().activeCanvas().views.find((v) => v.id === viewId);
          if (view) {
            const stale = findBindingsForView(view, bindingsRef.current);
            for (const b of stale) {
              // Cleanup, not a wire deletion: main keeps helper wires (#2225).
              unbind(b.agentId, b.targetId, MCP_UNBIND_CANVAS_CLEANUP);
              removeWireDefinition(b.agentId, b.targetId);
            }
          }
        }
      }
    }
    store.getState().removeZone(zoneId, removeContents);
  }, [store, remoteForward]);

  const handleUpdateZoneTheme = useCallback((zoneId: string, themeId: string) => {
    remoteForward({ type: 'updateZoneTheme', zoneId, themeId });
    store.getState().updateZoneTheme(zoneId, themeId);
  }, [store, remoteForward]);

  if (navigationUnavailable) {
    return React.createElement('div', { role: 'alert', className: 'p-4 text-xs text-ctp-subtext0' },
      'The Canvas or target node was deleted before it opened. Return to Connections and retry Open. No replacement Canvas was created.');
  }
  // The outgoing canvas stays in memory during a flush/load, but its controls
  // must not apply edits in the destination's context before hydration finishes.
  if (!loaded || !originMatchesContext) {
    // A failed load must not fall through to an empty, autosaving canvas —
    // the saved canvas is left untouched until it can be read.
    if (loadError) {
      return React.createElement('div', {
        className: 'flex flex-col items-center justify-center gap-2 h-full text-ctp-subtext0 text-xs',
        'data-testid': 'canvas-load-error',
      },
      React.createElement('span', null, `${loadError}. Your saved canvas has not been modified.`),
      React.createElement('button', {
        className: 'px-2 py-1 rounded bg-surface-1 hover:bg-surface-2 text-ctp-text',
        onClick: async () => {
          await store.getState().loadCanvas(storage);
          await store.getState().loadWires(storage);
        },
      }, 'Retry'));
    }
    return React.createElement('div', {
      className: 'flex items-center justify-center h-full text-ctp-subtext0 text-xs',
    }, 'Loading canvas...');
  }

  const canvasPopout = findCanvasPopout(activeCanvasId, { projectId: isAppMode ? undefined : projectId });
  const poppedOutWindowId = canvasPopout?.windowId ?? (!popoutsLoaded
    && !isRemote && !isRemoteApp && navigation.store === store
    && activeCanvasId === navigationHandoff?.target.canvasId
    ? navigationHandoff?.popoutWindowId : undefined);
  const activeCanvas = canvases.find((c) => c.id === activeCanvasId);

  return React.createElement('div', { className: 'flex flex-col h-full w-full', 'data-testid': 'canvas-panel' },
    React.createElement(CanvasTabBar, {
      canvases,
      activeCanvasId,
      onSelectCanvas: handleSelectCanvas,
      onAddCanvas: handleAddCanvas,
      onRemoveCanvas: handleRemoveCanvas,
      describeDeletion,
      onRenameCanvas: handleRenameCanvas,
      onPopOutCanvas: handlePopOutCanvas,
    }),
    unsavedRecoveryCopy && !isRemote && !isRemoteApp
      ? React.createElement('div', { role: 'status', className: 'px-3 py-1 text-xs text-ctp-subtext0' }, 'Your unsaved canvas changes were kept as a recovery copy.')
      : null,
    autosaveFailed && !isRemote && !isRemoteApp
      ? React.createElement('div', { role: 'status', className: 'flex items-center gap-2 px-3 py-1 text-xs text-ctp-subtext0' },
          React.createElement('span', null, 'Canvas changes not saved'),
          React.createElement('button', { className: 'underline hover:text-ctp-text', onClick: scheduleSave }, 'Retry'),
        )
      : null,
    poppedOutWindowId !== undefined
      ? React.createElement('div', { className: 'flex-1 min-h-0' },
          React.createElement(PoppedOutPlaceholder, {
            type: 'canvas',
            name: activeCanvas?.name,
            windowId: poppedOutWindowId,
          }),
        )
      : React.createElement('div', { className: 'flex-1 min-h-0' },
          React.createElement(CanvasWorkspace, {
            views,
            viewport,
            zoomedViewId,
            selectedViewId,
            selectedViewIds,
            wireDefinitions,
            onAddWireDefinition: (entry: McpBindingEntry) => {
              // Group-project privileged-tool access is governed by the project's
              // admin role (see shared/group-project-admin.ts), not by a per-wire
              // default — so new wires start clean and the role sets the baseline.
              store.getState().addWireDefinition(entry);
            },
            onRemoveWireDefinition: (agentId: string, targetId: string) => store.getState().removeWireDefinition(agentId, targetId),
            onUpdateWireDefinition: (agentId: string, targetId: string, updates: Partial<McpBindingEntry>) => store.getState().updateWireDefinition(agentId, targetId, updates),
            zoneWireDefinitions,
            zoneSessionKey: `${activeCanvasId}:${hydrationSeq}`,
            navigationBaseline: reconciledNavigation === navigationHandoff ? undefined : navigationHandoff?.state,
            navigationFocus: navigationHandoff && !navigationHandoff.revealed ? {
              viewId: navigationHandoff.target.viewId,
              onRevealed: () => completeCanvasNavigationReveal(store, navigationHandoff),
            } : undefined,
            onAddZoneWireDefinition: (wire) => store.getState().addZoneWireDefinition(wire),
            onRemoveZoneWireDefinition: (wireId: string) => store.getState().removeZoneWireDefinition(wireId),
            api,
            onViewportChange: handleViewportChange,
            onAddView: handleAddView,
            onAddPluginView: handleAddPluginView,
            onRemoveView: handleRemoveView,
            onMoveView: handleMoveView,
            onMoveViews: handleMoveViews,
            onResizeView: handleResizeView,
            onFocusView: handleFocusView,
            onUpdateView: handleUpdateView,
            onCreateAgentCard: handleCreateAgentCard,
            onZoomView: handleZoomView,
            onSelectView: handleSelectView,
            onToggleSelectView: handleToggleSelectView,
            onSetSelectedViewIds: handleSetSelectedViewIds,
            onClearSelection: handleClearSelection,
            onRemoveZone: handleRemoveZone,
            onUpdateZoneTheme: handleUpdateZoneTheme,
            minimapAutoHide,
            onMinimapAutoHideChange: (value: boolean) => store.getState().setMinimapAutoHide(value),
            elkAlgorithm,
            elkDirection,
            onElkAlgorithmChange: (value: 'layered' | 'radial' | 'force' | 'mrtree') => store.getState().setElkAlgorithm(value),
            onElkDirectionChange: (value: 'RIGHT' | 'DOWN' | 'LEFT' | 'UP') => store.getState().setElkDirection(value),
            layoutCenterId,
            onSetLayoutCenterId: (value: string | null) => store.getState().setLayoutCenterId(value),
            bidirectionalWires,
            createBidirectionalWires,
          }),
        ),
  );
}

// Compile-time type assertion
const _: PluginModule = { activate, deactivate, MainPanel };
void _;
