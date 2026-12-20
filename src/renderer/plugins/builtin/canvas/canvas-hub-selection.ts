import type { CanvasState } from './canvas-store';
let pending: { projectId?: string; canvasId?: string } | null = null;
/** Apply after the normal protected hydration so disk restoration cannot override the choice. */
export function requestCanvasSelection(projectId?: string, canvasId?: string): void {
  pending = { projectId, canvasId };
}
export function applyCanvasSelection(state: CanvasState, projectId?: string): void {
  if (!pending || pending.projectId !== projectId || !state.loaded || state.loadError) return;
  const selection = pending;
  pending = null;
  if (selection.canvasId) state.setActiveCanvas(selection.canvasId);
  else state.addCanvas();
}
