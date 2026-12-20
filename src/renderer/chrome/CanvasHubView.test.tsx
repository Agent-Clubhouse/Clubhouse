import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { openAppView } from './openAppView';
import { CanvasHubView, CanvasSwitcher } from './CanvasHubView';
import { useProjectStore } from '../stores/projectStore';
import { useAppCanvasStore } from '../plugins/builtin/canvas/main';

vi.mock('../plugins/builtin/canvas/main', async () => {
  const { createCanvasStore } = await import('../plugins/builtin/canvas/canvas-store');
  return { useAppCanvasStore: createCanvasStore(), getProjectCanvasStore: vi.fn() };
});
vi.mock('../plugins/plugin-api-storage', () => ({ createScopedStorage: () => ({ read: async () => null }) }));
vi.mock('./openAppView', () => ({ openAppView: vi.fn() }));

afterEach(cleanup);
beforeEach(() => {
  useProjectStore.setState({ projects: [], activeProjectId: null });
  const state = useAppCanvasStore.getState();
  useAppCanvasStore.setState({ canvases: [state.canvases[0]], activeCanvasId: state.canvases[0].id, loaded: true, dataOrigin: 'local' });
});
describe.each(['hub', 'switcher'] as const)('live Canvas inventory in the %s', surface => {
  it('shows creation, rename and deletion without remounting', async () => {
    await act(async () => { render(surface === 'hub' ? <CanvasHubView /> : <CanvasSwitcher />); });
    if (surface === 'switcher') fireEvent.click(screen.getByRole('button', { name: /^Switch canvas:/ }));
    let id = '';
    act(() => { id = useAppCanvasStore.getState().addCanvas(); });
    const name = useAppCanvasStore.getState().canvases.find(canvas => canvas.id === id)!.name;
    const role = surface === 'hub' ? 'button' : 'menuitem';
    const label = (value: string) => surface === 'hub' ? value : `App canvases / ${value}`;
    expect(screen.getByRole(role, { name: label(name) })).toBeTruthy();
    act(() => { useAppCanvasStore.getState().renameCanvas(id, 'Renamed board'); });
    expect(screen.queryByRole(role, { name: label(name) })).toBeNull();
    expect(screen.getByRole(role, { name: label('Renamed board') })).toBeTruthy();
    act(() => { useAppCanvasStore.getState().removeCanvas(id); });
    expect(screen.queryByRole(role, { name: label('Renamed board') })).toBeNull();
  });
});

it('opens the distinct hub route from All canvases', async () => {
  await act(async () => { render(<CanvasSwitcher />); });
  fireEvent.click(screen.getByRole('button', { name: /^Switch canvas:/ }));
  fireEvent.click(screen.getByRole('menuitem', { name: /^All canvases$/ }));
  expect(openAppView).toHaveBeenCalledWith('canvas-hub');
});
