import { useToastStore } from '../../../stores/toastStore';
/**
 * Canvas state synchronisation between main window (leader) and pop-out
 * windows (followers), as well as annex controller ↔ satellite sync.
 *
 * The main window's canvas stores (per-project via `getProjectCanvasStore()` /
 * `useAppCanvasStore`) are the single source of truth.  Pop-outs and annex
 * controllers forward mutations here; this module applies them and broadcasts
 * the resulting state to all pop-out windows and annex clients via IPC.
 */
import type { StoreApi, UseBoundStore } from 'zustand';
import type { CanvasState } from './canvas-store';
import type { CanvasMutation, CanvasStateSnapshot } from '../../../../shared/types';
import type { CanvasView, CanvasViewType } from './canvas-types';
import { parseNamespacedId } from '../../../stores/remoteProjectStore';
import { wireRecord } from './canvas-bindings';
import { zoneWireRecord } from './zone-wire-store';

/**
 * Apply a mutation forwarded from a pop-out window or annex controller
 * to the correct canvas instance in the given store, then broadcast
 * the updated state.
 *
 * `projectId` and `scope` are included in the broadcast so that the main
 * process can forward state changes to annex controller clients.  Without
 * them the main-process gate (`if (state.projectId)`) silently drops the
 * update and the controller never sees the result of the mutation.
 */
export function applyCanvasMutation(
  store: UseBoundStore<StoreApi<CanvasState>>,
  canvasId: string,
  mutation: CanvasMutation,
  projectId?: string,
  scope?: string,
): void {
  // Handle store-level mutations (no canvas switching needed)
  switch (mutation.type) {
    case 'addCanvas':
      store.getState().addCanvas();
      broadcastCanvasState(store, store.getState().activeCanvasId, projectId, scope);
      return;
    case 'removeCanvas':
      // The same action as the local tab bar, so the cards' connections go too.
      store.getState().removeCanvasAndConnections(mutation.canvasId);
      broadcastCanvasState(store, store.getState().activeCanvasId, projectId, scope);
      return;
    case 'renameCanvas':
      store.getState().renameCanvas(mutation.canvasId, mutation.name);
      broadcastCanvasState(store, store.getState().activeCanvasId, projectId, scope);
      return;
    case 'setActiveCanvas':
      store.getState().setActiveCanvas(mutation.canvasId);
      broadcastCanvasState(store, mutation.canvasId, projectId, scope);
      return;
  }

  const state = store.getState();

  // Temporarily switch to the target canvas if it's not the active one
  const prevActive = state.activeCanvasId;
  if (prevActive !== canvasId) {
    store.getState().setActiveCanvas(canvasId);
  }

  applyToActiveCanvas(store, mutation);

  // Restore active canvas if we switched
  if (prevActive !== canvasId) {
    store.getState().setActiveCanvas(prevActive);
  }

  // Broadcast updated state to pop-out windows and annex clients
  broadcastCanvasState(store, canvasId, projectId, scope);
}

/** Apply a change to the views, zones or viewport of the canvas that is active in the store. */
export function applyToActiveCanvas(store: UseBoundStore<StoreApi<CanvasState>>, mutation: CanvasMutation): void {
  switch (mutation.type) {
    case 'addView':
      store.getState().addView(mutation.viewType as CanvasViewType, mutation.position);
      break;
    case 'addPluginView':
      store.getState().addPluginView(
        mutation.pluginId, mutation.qualifiedType, mutation.label,
        mutation.position, undefined, mutation.defaultSize,
      );
      break;
    case 'removeView':
      store.getState().removeView(mutation.viewId);
      break;
    case 'moveView':
      store.getState().moveView(mutation.viewId, mutation.position);
      break;
    case 'moveViews':
      store.getState().moveViews(new Map(Object.entries(mutation.positions)));
      break;
    case 'resizeView':
      store.getState().resizeView(mutation.viewId, mutation.size);
      break;
    case 'focusView':
      store.getState().focusView(mutation.viewId);
      break;
    case 'updateView':
      store.getState().updateView(mutation.viewId, mutation.updates as Partial<CanvasView>);
      break;
    case 'setViewport':
      store.getState().setViewport(mutation.viewport);
      break;
    case 'zoomView':
      store.getState().zoomView(mutation.viewId);
      break;
    case 'selectView':
      store.getState().selectView(mutation.viewId);
      break;
    case 'removeZone':
      store.getState().removeZone(mutation.zoneId, mutation.removeContents);
      break;
    case 'updateZoneTheme':
      store.getState().updateZoneTheme(mutation.zoneId, mutation.themeId);
      break;
  }
}

/**
 * Broadcast the current state of a canvas instance to all pop-out windows
 * (and, via the main process, to annex controller clients).
 *
 * Includes tab metadata so annex controllers can sync the full tab list.
 */
export function broadcastCanvasState(
  store: UseBoundStore<StoreApi<CanvasState>>,
  canvasId: string,
  projectId?: string,
  scope?: string,
): void {
  broadcastSnapshot(store.getState(), canvasId, projectId, scope);
}

function broadcastSnapshot(state: CanvasState, canvasId: string, projectId?: string, scope?: string): void {
  const canvas = state.canvases.find((c) => c.id === canvasId);
  if (!canvas) return;

  const snapshot: CanvasStateSnapshot = {
    canvasId: canvas.id,
    name: canvas.name,
    views: canvas.views,
    viewport: canvas.viewport,
    nextZIndex: canvas.nextZIndex,
    zoomedViewId: canvas.zoomedViewId,
    selectedViewId: canvas.selectedViewId,
    projectId,
    scope,
    // Tab metadata for annex controllers
    allCanvasTabs: state.canvases.map((c) => ({ id: c.id, name: c.name })),
    activeCanvasId: state.activeCanvasId,
    // Every wire, for annex controllers. An empty list says there are none, so it's left out
    // while the wires are still being read.
    wireDefinitions: state.wiresLoaded || state.wireDefinitions.length > 0
      ? state.wireDefinitions.map(wireRecord)
      : undefined,
    // Zone wire definitions for annex controllers — zone wires render as a
    // single visual wire to the zone and must survive the round-trip. They load with the canvases.
    zoneWireDefinitions: state.loaded || state.zoneWireDefinitions.length > 0
      ? state.zoneWireDefinitions.map(zoneWireRecord)
      : undefined,
  };

  window.clubhouse.window.broadcastCanvasState(snapshot);
}

// setViewport replaces the active instance and the canvases array. Only
// compare the fields included in a snapshot, without building one per frame.
function onlyViewportChanged(before: CanvasState, after: CanvasState): boolean {
  return before.activeCanvasId === after.activeCanvasId && before.hydrationSeq === after.hydrationSeq
    && before.viewport !== after.viewport && before.wiresLoaded === after.wiresLoaded
    && before.wireDefinitions === after.wireDefinitions && before.zoneWireDefinitions === after.zoneWireDefinitions
    && before.canvases.length === after.canvases.length && after.canvases.every((canvas, i) => {
      const old = before.canvases[i];
      return canvas === old || (canvas.id === after.activeCanvasId && canvas.id === old.id
        && canvas.name === old.name && canvas.views === old.views && canvas.nextZIndex === old.nextZIndex
        && canvas.selectedViewId === old.selectedViewId && canvas.zoomedViewId === old.zoomedViewId);
    });
}

/** One mounted local board. Forwarded mutations still get an immediate reply above. */
export function startCanvasBroadcast(store: StoreApi<CanvasState>, projectId: string | undefined, scope: string) {
  let last: CanvasState | undefined;
  let pending: ReturnType<typeof setTimeout> | undefined;
  let release: ReturnType<typeof setTimeout> | undefined;

  function flush() {
    if (!last) return;
    // The same store can already hold a paired computer's board on cleanup.
    // Never send it under the outgoing local project's identity.
    const current = store.getState();
    const local = current.dataOrigin === 'local' && current.loaded ? current : last;
    // Mouse-up or unmount may share a turn with a final store update that
    // React has not committed yet. A fresh local load supersedes the old tab.
    if (onlyViewportChanged(last, local)) last = local;
    else if (pending === undefined) return;
    clearTimeout(pending);
    pending = undefined;
    if (local.hydrationSeq === last.hydrationSeq) broadcastSnapshot(local, last.activeCanvasId, projectId, scope);
  }

  function update() {
    const state = store.getState();
    if (state === last || !state.loaded || state.dataOrigin !== 'local') return;
    if (last && onlyViewportChanged(last, state)) {
      last = state;
      // Do not restart the deadline on each frame of a continuous pan.
      pending ??= setTimeout(flush, 100);
      return;
    }
    // A tab's pop-out needs its final position even when the main window
    // switches away. A deleted tab is absent from the current snapshot.
    if (last && state.activeCanvasId !== last.activeCanvasId) flush();
    clearTimeout(pending);
    pending = undefined;
    last = state;
    broadcastSnapshot(state, state.activeCanvasId, projectId, scope);
  }

  function onRelease(event: MouseEvent) {
    // CanvasWorkspace commits its last animation frame in its own mouse-up
    // listener. Run after it regardless of which listener was installed first.
    if (pending === undefined && event.button !== 1) return;
    release ??= setTimeout(() => { release = undefined; flush(); }, 0);
  }

  update();
  window.addEventListener('pointerup', onRelease);
  window.addEventListener('mouseup', onRelease);
  return {
    update,
    dispose() {
      window.removeEventListener('pointerup', onRelease);
      window.removeEventListener('mouseup', onRelease);
      clearTimeout(release);
      flush();
    },
  };
}

/**
 * Forward a canvas mutation to a satellite via the annex client.
 * Used when the controller user interacts with a remote canvas.
 */
export function sendRemoteCanvasMutation(
  projectId: string,
  canvasId: string,
  scope: string,
  mutation: CanvasMutation,
): void {
  const parsed = parseNamespacedId(projectId);
  if (!parsed) return;
  const { satelliteId, agentId: origProjectId } = parsed;
  Promise.resolve(window.clubhouse.annexClient.canvasMutation(
    satelliteId,
    origProjectId,
    canvasId,
    scope,
    mutation,
  )).catch((err) => {
    useToastStore.getState().addToast(`Could not change the remote canvas: ${err instanceof Error ? err.message : String(err)}`, 'error');
  });
}
