import React from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, expect, it } from 'vitest';
import type { AgentInfo } from '../../../../shared/plugin-types';
import { createMockAPI } from '../../testing';
import { agentCardFields, viewportToCenterView } from './canvas-operations';
import { getProjectCanvasStore, MainPanel } from './main';

afterEach(cleanup);

async function mountBoard(projectId: string) {
  const api = createMockAPI({ context: { mode: 'project', projectId, projectPath: `/tmp/${projectId}` } });
  const agents: AgentInfo[] = Array.from({ length: 5 }, (_, i) => ({
    id: `agent-${i}`, name: `Agent ${i}`, projectId, kind: 'durable', status: 'sleeping', color: 'blue',
  }));
  api.agents.list = () => agents;
  // Unchanged attention can also defeat memoization if a card gets a fresh object.
  api.agents.getDetailedStatus = id => id === agents[4].id ? { state: 'needs_permission', message: 'Approve' } : null;
  const rendered: string[] = [];
  api.widgets.SleepingAgent = ({ agentId }) => {
    rendered.push(agentId);
    return null;
  };
  const store = getProjectCanvasStore(projectId);
  render(<MainPanel api={api} />);
  await waitFor(() => expect(store.getState().wiresLoaded).toBe(true));
  const ids: string[] = [];
  act(() => {
    for (const [i, agent] of agents.entries()) {
      const id = store.getState().addView('agent', { x: i * 600, y: 40 });
      store.getState().updateView(id, agentCardFields(agent.id, agent, []));
      ids.push(id);
    }
  });
  expect(new Set(rendered)).toEqual(new Set(agents.map(agent => agent.id)));
  rendered.length = 0;
  const card = (index: number) => within(screen.getByTestId(`canvas-view-${ids[index]}`));
  return { store, ids, rendered, card };
}

it('only renders the moved or newly selected card and uses the latest geometry when centering', async () => {
  const { store, ids, rendered, card } = await mountBoard('canvas-render-count');
  act(() => store.getState().moveView(ids[0], { x: 300, y: 400 }));
  expect(rendered).toEqual(['agent-0']);
  expect(card(4).getByTestId('canvas-view-attention')).toHaveTextContent('Needs you');
  rendered.length = 0;
  act(() => store.getState().toggleSelectView(ids[2]));
  expect(rendered).toEqual(['agent-2']);
  rendered.length = 0;
  act(() => store.getState().setViewport({ zoom: 1.5, panX: 10, panY: 20 }));
  expect(rendered).toEqual([]);
  const { width, height } = screen.getByTestId('canvas-workspace').getBoundingClientRect();
  const view = store.getState().views.find(item => item.id === ids[0])!;
  fireEvent.click(card(0).getByTestId('canvas-view-center'));
  expect(store.getState().viewport).toEqual(viewportToCenterView(view, width, height, 1.5));
});

it('shows current link targets and keeps the open dropdown live without rendering its card again', async () => {
  const { store, ids, rendered, card } = await mountBoard('canvas-link-targets');
  act(() => store.getState().updateView(ids[1], { displayName: 'Before opening' }));
  fireEvent.click(card(0).getByTestId('canvas-view-link'));
  const target = () => screen.queryByTestId(`link-target-${ids[1]}`);
  expect(target()).toHaveTextContent('Before opening');
  rendered.length = 0;
  act(() => store.getState().updateView(ids[1], { displayName: 'After opening' }));
  expect(target()).toHaveTextContent('After opening');
  act(() => store.getState().removeView(ids[1]));
  expect(target()).toBeNull();
  expect(screen.getByTestId('link-dropdown')).toBeVisible();
  expect(rendered).not.toContain('agent-0');
});

it('centers the existing card at its new position when an older picker selects that agent', async () => {
  const { store, ids } = await mountBoard('canvas-picker-focus');
  act(() => { store.getState().addView('agent', { x: 0, y: 600 }); });
  const pick = screen.getByTestId('canvas-agent-pick-agent-1');
  act(() => store.getState().moveView(ids[1], { x: 3000, y: 800 }));
  const { width, height } = screen.getByTestId('canvas-workspace').getBoundingClientRect();
  const moved = store.getState().views.find(view => view.id === ids[1])!;
  fireEvent.click(pick);
  expect(new Set(store.getState().views.map(view => view.id))).toEqual(new Set(ids));
  expect(store.getState().viewport).toEqual(viewportToCenterView(moved, width, height, 1));
});

it('drags the latest selection together while leaving the other cards alone', async () => {
  const { store, ids, rendered, card } = await mountBoard('canvas-selection-drag');
  const selected = ids.slice(0, 2);
  act(() => store.getState().setSelectedViewIds(selected));
  const before = store.getState().views;
  rendered.length = 0;
  fireEvent.mouseDown(card(0).getByTestId('canvas-view-titlebar'), { button: 0, clientX: 100, clientY: 100 });
  const primary = screen.getByTestId(`canvas-view-${ids[0]}`);
  const secondary = screen.getByTestId(`canvas-view-${ids[1]}`);
  const start = before.find(view => view.id === ids[0])!.position;
  const expectPrimaryMovedBy = (dx: number, dy: number) => {
    expect(primary.style.left).toBe(`${start.x + dx}px`);
    expect(primary.style.top).toBe(`${start.y + dy}px`);
  };
  fireEvent.mouseMove(window, { clientX: 140, clientY: 120 });
  expectPrimaryMovedBy(40, 20);
  expect(primary.style.willChange).toBe('transform');
  expect(secondary.style.transform).toBe('translate(40px, 20px)');
  const checkpoint = rendered.length;
  fireEvent.mouseMove(window, { clientX: 180, clientY: 140 });
  expect(secondary.style.transform).toBe('translate(80px, 40px)');
  expectPrimaryMovedBy(80, 40);
  expect(rendered.slice(checkpoint)).toEqual([]);
  act(() => store.getState().updateView(ids[0], { displayName: 'Primary updated during drag' }));
  expect(primary).toHaveTextContent('Primary updated during drag');
  expectPrimaryMovedBy(80, 40);
  act(() => store.getState().updateView(ids[1], { displayName: 'Updated during drag' }));
  expect(secondary).toHaveTextContent('Updated during drag');
  expect(secondary.style.transform).toBe('translate(80px, 40px)');
  // End off the grid: the frame follows the mouse exactly, then the drop snaps.
  fireEvent.mouseMove(window, { clientX: 187, clientY: 143 });
  expectPrimaryMovedBy(87, 43);
  expect(secondary.style.transform).toBe('translate(87px, 43px)');
  fireEvent.mouseUp(window, { clientX: 187, clientY: 143 });
  expect(screen.getByTestId(`canvas-view-${ids[0]}`)).toBe(primary);
  expectPrimaryMovedBy(80, 40);
  expect(primary.style.willChange).toBe('');
  expect(screen.getByTestId(`canvas-view-${ids[1]}`)).toBe(secondary);
  expect(secondary.style.transform).toBe('');
  for (const view of before) {
    const moved = selected.includes(view.id);
    const { x, y } = view.position;
    expect(store.getState().views.find(item => item.id === view.id)?.position)
      .toEqual(moved ? { x: x + 80, y: y + 40 } : { x, y });
  }
  expect(new Set(rendered)).toEqual(new Set(['agent-0', 'agent-1']));
  expect(store.getState().selectedViewIds).toEqual([]);
});
