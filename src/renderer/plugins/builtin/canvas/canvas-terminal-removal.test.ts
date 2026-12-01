import { afterEach, describe, expect, it, vi } from 'vitest';
import { createCanvasStore } from './canvas-store';

const kill = vi.fn().mockResolvedValue(undefined);
function terminal(store: ReturnType<typeof createCanvasStore>) {
  return store.getState().addPluginView('terminal', 'plugin:terminal:shell', 'Terminal', { x: 0, y: 0 }, { cwd: '/project' });
}

afterEach(() => { vi.unstubAllGlobals(); vi.clearAllMocks(); });

describe('permanent canvas terminal removal', () => {
  function setup() {
    kill.mockResolvedValue(undefined);
    vi.stubGlobal('window', { clubhouse: { pty: { kill } } });
    return createCanvasStore();
  }

  it('kills a removed terminal once and ignores missing cards and other widgets', () => {
    const store = setup();
    const id = terminal(store);
    store.getState().removeView(id);
    store.getState().removeView(id);
    const browser = store.getState().addPluginView('browser', 'plugin:browser:web', 'Browser', { x: 0, y: 0 });
    store.getState().removeView(browser);
    expect(kill.mock.calls).toEqual([[`canvas-widget-terminal:${id}`]]);
  });

  it.each([false, true])('kills all terminals on canvas removal (last canvas: %s)', (last) => {
    const store = setup();
    const canvas = store.getState().activeCanvasId;
    const ids = [terminal(store), terminal(store)];
    if (!last) { store.getState().addCanvas(); terminal(store); }
    store.getState().removeCanvas('missing');
    expect(kill).not.toHaveBeenCalled();
    store.getState().removeCanvas(canvas);
    expect(kill.mock.calls).toEqual(ids.map((id) => [`canvas-widget-terminal:${id}`]));
  });

  it('retains sessions across moves, reparenting, canvas switching and snapshot replacement', () => {
    const store = setup();
    const id = terminal(store);
    const original = store.getState().activeCanvasId;
    store.getState().moveView(id, { x: 10, y: 20 });
    const view = store.getState().views[0];
    store.getState().addCanvas();
    const target = store.getState().activeCanvasId;
    // Reparent/restore state without issuing permanent deletion.
    store.setState({ canvases: store.getState().canvases.map((canvas) => ({ ...canvas,
      views: canvas.id === target ? [view] : [],
    })) });
    store.getState().setActiveCanvas(original);
    store.getState().setActiveCanvas(target);
    store.setState({ canvases: [...store.getState().canvases] });
    expect(kill).not.toHaveBeenCalled();
  });
});
