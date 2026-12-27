import React from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { createMockAPI } from '../../testing';
import { getProjectCanvasStore, MainPanel } from './main';

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function panel(projectId: string) {
  return <MainPanel api={createMockAPI({ context: { mode: 'project', projectId, projectPath: `/tmp/${projectId}` } })} />;
}

async function mount(projectId: string, popout = false) {
  vi.spyOn(window.clubhouse.window, 'isPopout').mockReturnValue(popout);
  const send = vi.spyOn(window.clubhouse.window, 'broadcastCanvasState').mockImplementation(() => {});
  send.mockClear();
  const store = getProjectCanvasStore(projectId);
  // Hydration can commit the workspace before its passive broadcast effect runs.
  const view = await act(async () => render(panel(projectId)));
  expect(screen.getByTestId('canvas-workspace')).toBeInTheDocument();
  expect(send).toHaveBeenCalledTimes(popout ? 0 : 1);
  send.mockClear();
  vi.useFakeTimers();
  const pan = (x: number) => act(() => store.getState().setViewport({ panX: x, panY: 0, zoom: 1 }));
  return { store, view, send, pan };
}

const advance = (ms: number) => act(() => { vi.advanceTimersByTime(ms); });

it('sends the latest full state throughout a two-second pan and flushes the last frame on release', async () => {
  const { send, pan } = await mount('broadcast-pan');
  for (let i = 1; i <= 120; i++) {
    advance(Math.round(i * 2000 / 120) - Math.round((i - 1) * 2000 / 120));
    pan(i);
    if (i === 6) expect(send).not.toHaveBeenCalled();
    if (i === 7) expect(send).toHaveBeenLastCalledWith(expect.objectContaining({ viewport: expect.objectContaining({ panX: 6 }) }));
  }
  fireEvent.pointerUp(window);
  advance(0);
  expect(send.mock.calls.length).toBeGreaterThanOrEqual(16);
  expect(send.mock.calls.length).toBeLessThanOrEqual(21);
  expect(send).toHaveBeenLastCalledWith(expect.objectContaining({
    projectId: 'broadcast-pan', scope: 'project', views: [], wireDefinitions: [], zoneWireDefinitions: [],
    viewport: { panX: 120, panY: 0, zoom: 1 },
  }));
  send.mockClear();
  advance(150);
  expect(send).not.toHaveBeenCalled();
});

it.each(['single', 'continued'])('includes a %s movement still waiting on requestAnimationFrame at mouse-up', async mode => {
  const { send } = await mount(`broadcast-drag-${mode}`);
  fireEvent.mouseDown(screen.getByTestId('canvas-workspace'), { button: 1, clientX: 20, clientY: 10 });
  send.mockClear();
  if (mode === 'continued') {
    fireEvent.mouseMove(window, { clientX: 70, clientY: 30 });
    advance(20);
    expect(send).not.toHaveBeenCalled();
  }
  fireEvent.mouseMove(window, { clientX: 85, clientY: 55 });
  fireEvent.pointerUp(window, { button: 1 });
  fireEvent.mouseUp(window, { button: 1 });
  advance(0);
  expect(send).toHaveBeenCalledWith(expect.objectContaining({ viewport: { panX: 65, panY: 45, zoom: 1 } }));
  advance(150);
  expect(send).toHaveBeenCalledTimes(1);
});

it('sends edits immediately with the latest viewport and never replays an earlier state', async () => {
  const { store, send, pan } = await mount('broadcast-edits');
  const original = store.getState().activeCanvasId;
  act(() => { store.getState().addCanvas(); });
  send.mockClear();
  pan(30);
  act(() => {
    store.getState().setViewport({ panX: 40, panY: 10, zoom: 2 });
    store.getState().renameCanvas(original, 'Renamed');
  });
  expect(send).toHaveBeenCalledTimes(1);
  expect(send.mock.calls[0][0]).toMatchObject({
    allCanvasTabs: [{ id: original, name: 'Renamed' }, expect.anything()],
    viewport: { panX: 40, panY: 10, zoom: 2 },
  });
  pan(50);
  act(() => { store.getState().addView('agent', { x: 0, y: 0 }); });
  expect(send).toHaveBeenCalledTimes(2);
  const id = store.getState().views[0].id;
  act(() => { store.getState().zoomView(id); });
  expect(send.mock.calls[2][0]).toMatchObject({ zoomedViewId: id, views: [{ id }] });
  pan(60);
  act(() => { store.getState().addWireDefinition({ agentId: 'a', targetId: 'b', targetKind: 'agent', label: 'B' }); });
  expect(send.mock.calls[3][0]).toMatchObject({ wireDefinitions: [{ agentId: 'a', targetId: 'b' }], viewport: { panX: 60 } });
  act(() => {
    store.getState().setViewport({ panX: 70, panY: 0, zoom: 1 });
    store.getState().addZoneWireDefinition({ sourceZoneId: 'z', targetId: 'b', targetType: 'agent' });
  });
  expect(send.mock.calls[4][0]).toMatchObject({ zoneWireDefinitions: [{ sourceZoneId: 'z' }], viewport: { panX: 70 } });
  advance(150);
  expect(send).toHaveBeenCalledTimes(5);
});

it('flushes a retained tab before switching but never reintroduces a deleted one', async () => {
  const { store, send, pan } = await mount('broadcast-tabs');
  const first = store.getState().activeCanvasId;
  act(() => { store.getState().addCanvas(); });
  const second = store.getState().activeCanvasId;
  send.mockClear();
  pan(19);
  act(() => store.getState().setActiveCanvas(first));
  expect(send.mock.calls.map(([s]) => s)).toMatchObject([
    { canvasId: second, viewport: { panX: 19 } }, { canvasId: first },
  ]);
  send.mockClear();
  pan(44);
  act(() => store.getState().removeCanvas(first));
  advance(150);
  expect(send.mock.calls.map(([s]) => s)).toMatchObject([{ canvasId: second, allCanvasTabs: [{ id: second }] }]);
});

it.each(['unmount', 'project', 'remote'])('flushes only the outgoing local board on %s', async change => {
  const projectId = `broadcast-${change}`;
  const { store, view, send, pan } = await mount(projectId);
  const canvasId = store.getState().activeCanvasId;
  pan(70);
  expect(send).not.toHaveBeenCalled();
  if (change === 'unmount') view.unmount();
  else if (change === 'project') view.rerender(panel('broadcast-destination'));
  else act(() => store.getState().hydrateFromRemote([{ ...store.getState().canvases[0], name: 'Remote' }], canvasId));
  expect(send.mock.calls.map(([s]) => s)).toMatchObject([{ projectId, canvasId, viewport: { panX: 70 } }]);
  expect(send.mock.calls[0][0].name).not.toBe('Remote');
  advance(150);
  expect(send).toHaveBeenCalledTimes(1);
});

it('never sends from a follower', async () => {
  const { view, send, pan } = await mount('broadcast-popout', true);
  pan(12);
  advance(150);
  view.unmount();
  expect(send).not.toHaveBeenCalled();
});

it('does not replay an old tab over a fresh local load', async () => {
  const { store, send, pan } = await mount('broadcast-reload');
  pan(80);
  const replacement = { ...store.getState().canvases[0], id: 'fresh', viewport: { panX: 0, panY: 0, zoom: 1 } };
  act(() => store.setState(state => ({
    activeCanvasId: replacement.id, canvases: [replacement], viewport: replacement.viewport,
    hydrationSeq: state.hydrationSeq + 1,
  })));
  advance(150);
  expect(send.mock.calls.map(([s]) => s)).toMatchObject([{ canvasId: 'fresh', viewport: { panX: 0 } }]);
});

it('flushes a final store change when the panel closes in the same turn', async () => {
  const { view, store, send } = await mount('broadcast-last-frame');
  act(() => {
    store.getState().setViewport({ panX: 90, panY: 80, zoom: 2 });
    view.unmount();
  });
  advance(150);
  expect(send.mock.calls.map(([s]) => s)).toMatchObject([{ viewport: { panX: 90, panY: 80, zoom: 2 } }]);
});
