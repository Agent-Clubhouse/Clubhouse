import { afterEach, describe, expect, it, vi } from 'vitest';
import { createCanvasStore } from './canvas-store';

const ptyCloseShell = vi.fn().mockResolvedValue(undefined);
const kill = vi.fn().mockResolvedValue(undefined);
function terminal(store: ReturnType<typeof createCanvasStore>, projectId?: string) {
  return store.getState().addPluginView('terminal', 'plugin:terminal:shell', 'Terminal', { x: 0, y: 0 }, { cwd: '/project', projectId });
}

afterEach(() => { vi.unstubAllGlobals(); vi.clearAllMocks(); });

describe('permanent canvas terminal removal', () => {
  function setup(projectId?: string) {
    kill.mockResolvedValue(undefined);
    ptyCloseShell.mockResolvedValue(undefined);
    vi.stubGlobal('window', { clubhouse: { pty: { kill }, annexClient: { ptyCloseShell } } });
    return createCanvasStore(projectId);
  }

  it.each([false, true])('closes a remote card using its project owner (metadata: %s)', (metadata) => {
    const projectId = 'remote||host||project';
    const store = setup(metadata ? undefined : projectId);
    const id = terminal(store, metadata ? projectId : undefined);
    store.getState().removeView(id);
    store.getState().removeView(id);
    expect(ptyCloseShell.mock.calls).toEqual([['host', `canvas-widget-terminal:${id}`]]);
    expect(kill).not.toHaveBeenCalled();
  });

  it.each([false, true])('closes remote terminals on canvas removal (last canvas: %s)', (last) => {
    const store = setup();
    const canvas = store.getState().activeCanvasId;
    const first = terminal(store, 'remote||first||project');
    const second = terminal(store, 'remote||second||project');
    const local = terminal(store);
    if (!last) { store.getState().addCanvas(); terminal(store, 'remote||retained||project'); }
    store.getState().removeCanvas(canvas);
    expect(ptyCloseShell.mock.calls).toEqual([
      ['first', `canvas-widget-terminal:${first}`], ['second', `canvas-widget-terminal:${second}`],
    ]);
    expect(kill.mock.calls).toEqual([[`canvas-widget-terminal:${local}`]]);
  });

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

  it.each([undefined, 'remote||host||project'])('retains sessions across moves, reparenting, canvas switching and snapshot replacement (%s)', (projectId) => {
    const store = setup(projectId);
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
    expect(ptyCloseShell).not.toHaveBeenCalled();
  });
});
