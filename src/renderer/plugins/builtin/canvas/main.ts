import { applyCanvasSelection, canvasSelectionToken, cancelCanvasSelection } from './canvas-hub-selection';
import React, { useEffect, useCallback, useMemo, useRef, useState } from 'react';
import type { PluginContext, PluginAPI, PluginModule, CanvasWidgetFilter } from '../../../../shared/plugin-types';
import type { CanvasMutation } from '../../../../shared/types';
import type { CanvasView, CanvasViewType, AgentCanvasView, Position, Size } from './canvas-types';
import { createCanvasStore, type CanvasSaveToken, type DeletedCanvas } from './canvas-store';
import {
  useAppCanvasStore,
  hasProjectCanvasStore,
  getProjectCanvasStore,
  getKnownProjectIds,
} from './canvas-stores';

export { useAppCanvasStore, hasProjectCanvasStore, getProjectCanvasStore, getKnownProjectIds };
import { withCanvasPersistenceTimeout } from './canvas-persistence-timeout';
import { canPlaceAgentCard, queueAgentCard, takeAgentCards, subscribeAgentCards, placeAgentCard, canvasOfView, type PendingAgentCard } from './agent-card-queue';
import { agentCardFields, findAgentCard } from './canvas-operations';
import { connectionKeysForViews, findBindingsForView } from './canvas-bindings';
import { discardDeletedCanvasCopy, saveDeletedCanvasCopy } from './canvas-deleted-copies';
import { useToastStore } from '../../../stores/toastStore';
import { isDispatcherAgent } from '../../../features/dispatcher/dispatcherStore';
import { CanvasTabBar, type RemoveCanvasResult } from './CanvasTabBar';
import { CanvasWorkspace } from './CanvasWorkspace';
import { setCanvasQueryProvider } from '../../plugin-api-canvas';
import { applyToActiveCanvas, sendRemoteCanvasMutation, startCanvasBroadcast } from './canvas-sync';
import { PoppedOutPlaceholder } from '../../../features/popout/PoppedOutPlaceholder';
import { usePopouts } from '../../../hooks/usePopouts';
import { isRemoteProjectId, parseNamespacedId, useRemoteProjectStore } from '../../../stores/remoteProjectStore';
import type { RemoteCanvasState } from '../../../stores/remote-canvas';
import { useUIStore } from '../../../stores/uiStore';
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

/** Unbind the wires of a removed card. Cleanup, not a wire deletion: main keeps helper wires (#2225). */
function cleanUpBindings(store: ReturnType<typeof createCanvasStore>, stale: McpBindingEntry[]): void {
  const { unbind } = useMcpBindingStore.getState();
  const { removeWireDefinition } = store.getState();
  for (const b of stale) {
    unbind(b.agentId, b.targetId, MCP_UNBIND_CANVAS_CLEANUP);
    removeWireDefinition(b.agentId, b.targetId);
  }
}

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
    } catch (error) { // telemetry-exempt: markSaveTimedOut shows the unsaved state to the user.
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

export function activate(ctx: PluginContext, api: PluginAPI): void {
  const getStore = () =>
    api.context.mode === 'app' ? useAppCanvasStore : getProjectCanvasStore(api.context.projectId ?? null);

  // Wire up the canvas query provider so other plugins can query widgets via api.canvas.queryWidgets()
  ctx.subscriptions.push(setCanvasQueryProvider((filter?: CanvasWidgetFilter) => {
    const store = getStore();
    return store.getState().queryViews(filter);
  }));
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

  api.commands.register('reset-viewport', () => getStore().getState().setViewport({ panX: 0, panY: 0, zoom: 1 }));
}

export function deactivate(): void {
  // subscriptions auto-disposed
}

/** What the paired computer last sent for the canvases shown here: its app's, or a project's. */
const latestRemoteCanvases = (state: ReturnType<typeof useRemoteProjectStore.getState>, appHostId: string | null, projectId: string | undefined): RemoteCanvasState | undefined =>
  (appHostId ? state.remoteAppCanvasState[appHostId] : projectId ? state.remoteCanvasState[projectId] : undefined);

function showRemoteCanvases(store: ReturnType<typeof createCanvasStore>, snapshot: RemoteCanvasState, appHostId: string | null, projectId: string | undefined): void {
  store.getState().hydrateFromRemote(snapshot.canvases, snapshot.activeCanvasId, snapshot.wireDefinitions, snapshot.zoneWireDefinitions,
    { hostId: appHostId ?? parseNamespacedId(projectId!)!.satelliteId, snapshot });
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

  useEffect(() => { api.window.resetTitle(); }, [api]);
  const { findCanvasPopout, popoutsLoaded } = usePopouts();

  // Load persisted state (or remote canvas state for annex projects)
  const projectId = api.context.projectId;
  const isRemote = projectId ? isRemoteProjectId(projectId) : false;
  const activeHostId = useUIStore((s) => s.activeHostId);
  /** The computer whose app canvases are shown, when it isn't this one. */
  const appHostId = isAppMode && activeHostId ? activeHostId : null;
  const isRemoteApp = !!appHostId;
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

  // A store outlives its panel. Its loaded flags can still describe the last
  // visit, and an edit to that board would be replaced by the pending read.
  // Check the source during render, before a project switch runs its effects.
  const [hydratedSource, setHydratedSource] = useState<{
    store: typeof store;
    storage: typeof storage;
    activeHostId: typeof activeHostId;
  }>();
  const [loadAttempt, setLoadAttempt] = useState(0);
  const hydrated = !!navigationHandoff || (hydratedSource?.store === store
    && hydratedSource.storage === storage && hydratedSource.activeHostId === activeHostId);
  const ready = hydrated && loaded && originMatchesContext;
  const remoteHydrationReadyRef = useRef(false);
  const beforeFlush = useRef<ReturnType<typeof store.getState> | null>(null);
  const restoringWires = useRef<ReadonlySet<McpBindingEntry> | null>(null);
  useEffect(() => {
    let cancelled = false;
    const source = { store, storage, activeHostId };
    const selectionToken = canvasSelectionToken(isAppMode ? undefined : projectId);
    setHydratedSource(undefined);
    remoteHydrationReadyRef.current = false;
    beforeFlush.current = null;
    restoringWires.current = null;
    if (navigationHandoff) {
      consumeCanvasNavigationHandoff(store, navigationHandoff);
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
        const snapshot = latestRemoteCanvases(useRemoteProjectStore.getState(), appHostId, projectId);
        if (snapshot) showRemoteCanvases(store, snapshot, appHostId, projectId);
        setHydratedSource(source);
      })();
      return () => { cancelled = true; remoteHydrationReadyRef.current = false; };
    }
    // Await loadCanvas before loadWires so that wire reconciliation has
    // access to the loaded canvas views.
    (async () => {
      // Read after the previous mount's flush, including any newer edit that
      // is still in the debounce window when that write finishes.
      beforeFlush.current = store.getState();
      for (;;) {
        await waitForSaveBeforeSwitch(store);
        if (cancelled) return;
        if (pendingSaveRef.current?.owner !== store) break;
        flushSave();
      }
      beforeFlush.current = null;
      const restored = await store.getState().restoreFailedLocalState(storage);
      if (cancelled) return;
      const showBoard = () => {
        applyCanvasSelection(store.getState(), isAppMode ? undefined : projectId);
        setHydratedSource(source);
      };
      // Keep the only in-memory copy of edits whose last save failed.
      if (!restored && (!store.getState().autosaveFailed || store.getState().dataOrigin !== 'local')) {
        await store.getState().loadCanvas(storage);
        if (cancelled) return;
        if (store.getState().loadError) {
          cancelCanvasSelection(selectionToken);
          setHydratedSource(source);
          return;
        }
        await store.getState().loadWires(storage, (restoring) => {
          if (cancelled) return;
          restoringWires.current = restoring;
          showBoard();
        });
        if (cancelled || restoringWires.current) return;
      }
      showBoard();
    })();
    return () => { cancelled = true; cancelCanvasSelection(selectionToken); };
  }, [store, storage, isRemote, projectId, isRemoteApp, activeHostId, appHostId, flushSave, navigationHandoff, loadAttempt]);

  // Live updates of the paired computer's canvases
  useEffect(() => {
    if (!isRemote && !appHostId) return;
    let shown = latestRemoteCanvases(useRemoteProjectStore.getState(), appHostId, projectId);
    return useRemoteProjectStore.subscribe((state) => {
      const latest = latestRemoteCanvases(state, appHostId, projectId);
      if (!latest || latest === shown || !remoteHydrationReadyRef.current) return;
      shown = latest;
      showRemoteCanvases(store, latest, appHostId, projectId);
    });
  }, [store, isRemote, appHostId, projectId]);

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
    // Mounting a cached board must not queue a save over the data being read.
    // Other writers can still edit the store while the previous save drains.
    if (!ready && (!beforeFlush.current || beforeFlush.current === store.getState())) return;
    if (navigationHandoff && isNavigationHydrationUnchanged(store.getState(), navigationHandoff)) return;
    scheduleSave();
  }, [canvases, views, viewport, zoomedViewId, wireDefinitions, zoneWireDefinitions, minimapAutoHide, elkAlgorithm, elkDirection, layoutCenterId, loaded, wiresLoaded, originMatchesContext, ready, scheduleSave, navigationHandoff, store, navigationUnavailable]);

  // Switching projects can reuse the panel. Flush the outgoing edit even if
  // the destination is still loading when the user switches right back.
  useEffect(() => () => flushSave(), [flushSave, store, storage, activeHostId]);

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
    if (!ready || navigationUnavailable) return;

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
    const reconcile = () => {
      // A slow restore owns only its own pairs. Reconcile other wires as usual.
      const restoring = restoringWires.current;
      reconciler.reconcile(
        navigationHandoff ? navigationWireDefinitions(store.getState(), navigationHandoff) : wireDefsRef.current,
        restoring?.size ? [...bindingsRef.current, ...restoring] : bindingsRef.current,
      );
    };
    // The restore already tries each saved connection once.
    if (!restoringWires.current) reconcile();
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
  }, [ready, navigationHandoff, navigationUnavailable, store]);

  // Broadcast canvas state changes to pop-out windows and annex clients
  // (skip for remote projects/app — the satellite broadcasts its own state)
  const scope = isAppMode ? 'global' : 'project';
  const broadcast = useRef<ReturnType<typeof startCanvasBroadcast> | null>(null);
  useEffect(() => {
    if (!ready || isRemote || isRemoteApp || window.clubhouse.window.isPopout()) return;
    const owner = startCanvasBroadcast(store, isAppMode ? undefined : projectId, scope);
    broadcast.current = owner;
    return () => {
      broadcast.current = null;
      owner.dispose();
    };
  }, [store, ready, isAppMode, isRemote, isRemoteApp, projectId, scope]);
  useEffect(() => {
    broadcast.current?.update();
  }, [activeCanvasId, canvases, views, viewport, zoomedViewId, wireDefinitions, zoneWireDefinitions, wiresLoaded]);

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
    } catch (error) { // telemetry-exempt: the deleted copy is kept so a later save can finish the undo; logged.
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
      } catch (error) { // telemetry-exempt: returned as copy_failed, which the tab bar shows; nothing is deleted.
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

  // Changes made on this canvas and, for a paired computer's canvas, sent there too.
  const edits = useMemo(() => {
    const change = (mutation: CanvasMutation) => {
      remoteForward(mutation);
      applyToActiveCanvas(store, mutation);
    };
    return {
      onAddView: (viewType: CanvasViewType, position: Position) => change({ type: 'addView', viewType, position }),
      onAddPluginView: (pluginId: string, qualifiedType: string, label: string, position: Position, defaultSize?: Size) =>
        change({ type: 'addPluginView', pluginId, qualifiedType, label, position, defaultSize }),
      onMoveView: (viewId: string, position: Position) => change({ type: 'moveView', viewId, position }),
      onMoveViews: (positions: Map<string, Position>) => change({ type: 'moveViews', positions: Object.fromEntries(positions) }),
      onResizeView: (viewId: string, size: Size) => change({ type: 'resizeView', viewId, size }),
      onFocusView: (viewId: string) => change({ type: 'focusView', viewId }),
      onUpdateView: (viewId: string, updates: Partial<CanvasView>) => change({ type: 'updateView', viewId, updates: updates as Record<string, unknown> }),
      onZoomView: (viewId: string | null) => change({ type: 'zoomView', viewId }),
      onSelectView: (viewId: string | null) => change({ type: 'selectView', viewId }),
      onUpdateZoneTheme: (zoneId: string, themeId: string) => change({ type: 'updateZoneTheme', zoneId, themeId }),
    };
  }, [store, remoteForward]);

  const handleRemoveView = useCallback((viewId: string) => {
    remoteForward({ type: 'removeView', viewId });
    // Unbind any MCP wires and remove wire definitions for this view
    const views = store.getState().activeCanvas().views;
    const view = views.find((v) => v.id === viewId);
    if (view) {
      cleanUpBindings(store, bindingsToCleanUpOnRemove(view, views, bindingsRef.current));
    }
    store.getState().removeView(viewId);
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
      edits.onFocusView(existing.id);
      return;
    }
    const { position, size: newSize } = placeAgentCard(card, store.getState().views);

    remoteForward({ type: 'addView', viewType: 'agent', position });
    const newViewId = store.getState().addView('agent', position);
    if (!newViewId) return;

    const agent = api.agents.list().find((a) => a.id === card.agentId);
    const updates: Partial<AgentCanvasView> = {
      ...agentCardFields(card.agentId, agent, useProjectStore.getState().projects),
      size: newSize,
    };
    edits.onUpdateView(newViewId, updates);
    // Resize the new card to match the parent if the default differs.
    if (newSize.width !== undefined && newSize.height !== undefined) {
      edits.onResizeView(newViewId, newSize);
    }
  }, [store, remoteForward, api, edits]);

  const [agentCardTick, setAgentCardTick] = useState(0);
  useEffect(() => subscribeAgentCards(store, () => setAgentCardTick((n) => n + 1)), [store]);
  useEffect(() => {
    if (!ready) return;
    const { activeCanvasId: canvasId, canvases: all } = store.getState();
    const cards = takeAgentCards(store, canvasId, all.map((c) => c.id));
    if (cards.length === 0) return;
    for (const card of cards) placeQueuedAgentCard(card);
    // Save now rather than on the debounce: a card made from the New agent
    // page often lands just before the user opens the page again.
    scheduleSave();
    flushSave();
  }, [ready, activeCanvasId, agentCardTick, store, placeQueuedAgentCard, scheduleSave, flushSave]);

  const handleRemoveZone = useCallback((zoneId: string, removeContents: boolean) => {
    remoteForward({ type: 'removeZone', zoneId, removeContents });
    // Unbind any MCP wires and remove wire definitions for zone contents
    const zone = store.getState().activeCanvas().views.find((v) => v.id === zoneId && v.type === 'zone');
    if (zone && removeContents && 'containedViewIds' in zone) {
      for (const viewId of (zone as any).containedViewIds as string[]) {
        const view = store.getState().activeCanvas().views.find((v) => v.id === viewId);
        if (view) cleanUpBindings(store, findBindingsForView(view, bindingsRef.current));
      }
    }
    store.getState().removeZone(zoneId, removeContents);
  }, [store, remoteForward]);

  if (navigationUnavailable) {
    return React.createElement('div', { role: 'alert', className: 'p-4 text-xs text-ctp-subtext0' },
      'The Canvas or target node was deleted before it opened. Return to Connections and retry Open. No replacement Canvas was created.');
  }
  if (!ready) {
    // A failed load must not fall through to an empty, autosaving canvas —
    // the saved canvas is left untouched until it can be read.
    if (hydrated && loadError) {
      return React.createElement('div', {
        className: 'flex flex-col items-center justify-center gap-2 h-full text-ctp-subtext0 text-xs',
        'data-testid': 'canvas-load-error',
      },
      React.createElement('span', null, `${loadError}. Your saved canvas has not been modified.`),
      React.createElement('button', {
        className: 'px-2 py-1 rounded bg-surface-1 hover:bg-surface-2 text-ctp-text',
        onClick: () => setLoadAttempt((attempt) => attempt + 1),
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
  const actions = store.getState();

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
            // Group-project privileged-tool access is governed by the project's
            // admin role (see shared/group-project-admin.ts), not by a per-wire
            // default — so new wires start clean and the role sets the baseline.
            onAddWireDefinition: actions.addWireDefinition,
            onRemoveWireDefinition: actions.removeWireDefinition,
            onUpdateWireDefinition: actions.updateWireDefinition,
            onRouteWires: actions.updateWireRoutes,
            zoneWireDefinitions,
            zoneSessionKey: `${activeCanvasId}:${hydrationSeq}`,
            navigationBaseline: reconciledNavigation === navigationHandoff ? undefined : navigationHandoff?.state,
            navigationFocus: navigationHandoff && !navigationHandoff.revealed ? {
              viewId: navigationHandoff.target.viewId,
              onRevealed: () => completeCanvasNavigationReveal(store, navigationHandoff),
            } : undefined,
            onAddZoneWireDefinition: actions.addZoneWireDefinition,
            onRemoveZoneWireDefinition: actions.removeZoneWireDefinition,
            api,
            // Viewport and selection are always local (controller navigation state)
            onViewportChange: actions.setViewport,
            ...edits,
            onRemoveView: handleRemoveView,
            onCreateAgentCard: handleCreateAgentCard,
            onToggleSelectView: actions.toggleSelectView,
            onSetSelectedViewIds: actions.setSelectedViewIds,
            onClearSelection: actions.clearSelection,
            onRemoveZone: handleRemoveZone,
            minimapAutoHide,
            onMinimapAutoHideChange: actions.setMinimapAutoHide,
            elkAlgorithm,
            elkDirection,
            onElkAlgorithmChange: actions.setElkAlgorithm,
            onElkDirectionChange: actions.setElkDirection,
            layoutCenterId,
            onSetLayoutCenterId: actions.setLayoutCenterId,
            bidirectionalWires,
            createBidirectionalWires,
          }),
        ),
  );
}

// Compile-time type assertion
const _: PluginModule = { activate, deactivate, MainPanel };
void _;
