import { requestCanvasHubSelection as requestCanvasSelection } from './canvasHubNavigation';
import { afterEach, describe, expect, it } from 'vitest';
import { createCanvasStore } from '../plugins/builtin/canvas/canvas-store';
import { applyCanvasSelection, canvasSelectionToken, cancelCanvasSelection } from '../plugins/builtin/canvas/canvas-hub-selection';
import { useChromeStore } from './chromeStore';
import { useUIStore } from '../stores/uiStore';
import { useProjectStore } from '../stores/projectStore';

function request() {
  useChromeStore.setState({ newAgent: null });
  useProjectStore.setState({ activeProjectId: 'project-a' });
  useUIStore.setState({ explorerTab: 'plugin:canvas', activeHostId: null, dispatcherOpen: false });
  requestCanvasSelection('project-a');
}
afterEach(() => cancelCanvasSelection(canvasSelectionToken('project-a')));
describe('Canvas hub navigation across protected hydration', () => {
  it('waits for the intended scope and successful load before creating once', () => {
    const target = createCanvasStore('project-a');
    const other = createCanvasStore('project-b');
    const before = target.getState().canvases.length;
    request();
    applyCanvasSelection(target.getState(), 'project-a');
    expect(target.getState().canvases).toHaveLength(before);
    other.setState({ loaded: true });
    applyCanvasSelection(other.getState(), 'project-b');
    target.setState({ loaded: true });
    applyCanvasSelection(target.getState(), 'project-a');
    expect(target.getState().canvases).toHaveLength(before + 1);
    applyCanvasSelection(target.getState(), 'project-a');
    expect(target.getState().canvases).toHaveLength(before + 1);
  });
  it('opens the first existing canvas after hydration without creating an extra tab', () => {
    const target = createCanvasStore('project-a');
    const before = target.getState().canvases;
    request();
    requestCanvasSelection('project-a', undefined, false);
    applyCanvasSelection(target.getState(), 'project-a');
    expect(target.getState().canvases).toBe(before);
    target.setState({ loaded: true });
    applyCanvasSelection(target.getState(), 'project-a');
    expect(target.getState().canvases).toBe(before);
    expect(target.getState().activeCanvasId).toBe(before[0].id);
    applyCanvasSelection(target.getState(), 'project-a');
    expect(target.getState().canvases).toBe(before);
  });
  it('retires creation when the user leaves during hydration and later returns normally', () => {
    const target = createCanvasStore('project-a');
    const before = target.getState().canvases.length;
    request();
    useUIStore.setState({ explorerTab: 'agents' });
    target.setState({ loaded: true });
    useUIStore.setState({ explorerTab: 'plugin:canvas' });
    applyCanvasSelection(target.getState(), 'project-a');
    expect(target.getState().canvases).toHaveLength(before);
  });
  it('retires selection after loadError even when a later normal load succeeds', () => {
    const target = createCanvasStore('project-a');
    const second = target.getState().addCanvas();
    const first = target.getState().canvases[0].id;
    target.getState().setActiveCanvas(first);
    request();
    requestCanvasSelection('project-a', second);
    target.setState({ loadError: 'Unreadable' });
    applyCanvasSelection(target.getState(), 'project-a');
    useUIStore.setState({ explorerTab: 'agents' });
    target.setState({ loaded: true, loadError: null });
    useUIStore.setState({ explorerTab: 'plugin:canvas' });
    applyCanvasSelection(target.getState(), 'project-a');
    expect(target.getState().activeCanvasId).toBe(first);
  });
  it('cancels on unmount without cancelling a newer navigation token', () => {
    const target = createCanvasStore('project-a');
    const before = target.getState().canvases.length;
    request();
    const old = canvasSelectionToken('project-a');
    request();
    cancelCanvasSelection(old);
    target.setState({ loaded: true });
    applyCanvasSelection(target.getState(), 'project-a');
    expect(target.getState().canvases).toHaveLength(before + 1);
    request();
    cancelCanvasSelection(canvasSelectionToken('project-a'));
    applyCanvasSelection(target.getState(), 'project-a');
    expect(target.getState().canvases).toHaveLength(before + 1);
  });
});
