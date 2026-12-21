import type { CanvasState } from './canvas-store';

let generation = 0;
let pending: { token: number; projectId?: string; canvasId?: string; create: boolean; dispose: () => void } | null = null;
export function canvasSelectionToken(projectId?: string): number | undefined {
  return pending?.projectId === projectId ? pending?.token : undefined;
}
export function cancelCanvasSelection(token: number | undefined): void {
  if (!pending || token === undefined || pending.token !== token) return;
  const selection = pending;
  pending = null;
  selection.dispose();
}
export function cancelPendingCanvasHubSelection(): void {
  cancelCanvasSelection(pending?.token);
}
/** Host navigation owns the route subscription and supplies its cleanup. */
export function requestCanvasSelection(projectId?: string, canvasId?: string, dispose: () => void = () => {}, create = true): void {
  cancelPendingCanvasHubSelection();
  pending = { token: ++generation, projectId, canvasId, dispose, create };
}
/** Apply after the normal protected hydration so disk restoration cannot override the choice. */
export function applyCanvasSelection(state: CanvasState, projectId?: string): void {
  if (!pending || pending.projectId !== projectId) return;
  if (state.loadError) { cancelCanvasSelection(pending.token); return; }
  if (!state.loaded) return;
  const selection = pending;
  cancelCanvasSelection(selection.token);
  if (selection.canvasId) state.setActiveCanvas(selection.canvasId);
  else if (selection.create || !state.canvases[0]) state.addCanvas();
  else state.setActiveCanvas(state.canvases[0].id);
}
