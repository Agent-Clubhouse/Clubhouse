import { describe, expect, it } from 'vitest';
import { createCanvasStore } from '../plugins/builtin/canvas/canvas-store';
import { applyCanvasSelection, requestCanvasSelection } from '../plugins/builtin/canvas/canvas-hub-selection';

describe('Canvas hub navigation across protected hydration', () => {
  it('waits for the intended scope and successful load before creating once', () => {
    const target = createCanvasStore('project-a');
    const other = createCanvasStore('project-b');
    const before = target.getState().canvases.length;
    requestCanvasSelection('project-a');
    applyCanvasSelection(target.getState(), 'project-a');
    expect(target.getState().canvases).toHaveLength(before);
    other.setState({ loaded: true });
    applyCanvasSelection(other.getState(), 'project-b');
    target.setState({ loaded: true, loadError: 'Unreadable' });
    applyCanvasSelection(target.getState(), 'project-a');
    expect(target.getState().canvases).toHaveLength(before);
    target.setState({ loadError: null });
    applyCanvasSelection(target.getState(), 'project-a');
    expect(target.getState().canvases).toHaveLength(before + 1);
    applyCanvasSelection(target.getState(), 'project-a');
    expect(target.getState().canvases).toHaveLength(before + 1);
  });
});
