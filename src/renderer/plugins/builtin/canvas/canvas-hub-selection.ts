import type { CanvasState } from './canvas-store';
import { useUIStore } from '../../../stores/uiStore';
import { useProjectStore } from '../../../stores/projectStore';

let generation = 0;
let pending: { token: number; projectId?: string; canvasId?: string; dispose: () => void } | null = null;
export function canvasSelectionToken(projectId?: string): number | undefined {
  return pending?.projectId === projectId ? pending?.token : undefined;
}
export function cancelCanvasSelection(token: number | undefined): void {
  if (!pending || token === undefined || pending.token !== token) return;
  const selection = pending;
  pending = null;
  selection.dispose();
}
/** The caller settles the route before requesting; departure retires this intent immediately. */
export function requestCanvasSelection(projectId?: string, canvasId?: string): void {
  cancelCanvasSelection(pending?.token);
  const token = ++generation;
  const checkRoute = () => {
    const ui = useUIStore.getState();
    if (ui.explorerTab !== 'plugin:canvas' || ui.activeHostId !== null || ui.dispatcherOpen
      || useProjectStore.getState().activeProjectId !== (projectId ?? null)) cancelCanvasSelection(token);
  };
  const unsubscribeUI = useUIStore.subscribe(checkRoute);
  const unsubscribeProject = useProjectStore.subscribe(checkRoute);
  pending = { token, projectId, canvasId, dispose: () => { unsubscribeUI(); unsubscribeProject(); } };
  checkRoute();
}
/** Apply after the normal protected hydration so disk restoration cannot override the choice. */
export function applyCanvasSelection(state: CanvasState, projectId?: string): void {
  if (!pending || pending.projectId !== projectId) return;
  if (state.loadError) { cancelCanvasSelection(pending.token); return; }
  if (!state.loaded) return;
  const selection = pending;
  cancelCanvasSelection(selection.token);
  if (selection.canvasId) state.setActiveCanvas(selection.canvasId);
  else state.addCanvas();
}
