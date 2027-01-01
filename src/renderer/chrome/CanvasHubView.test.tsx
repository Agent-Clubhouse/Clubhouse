import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { openAppView } from './openAppView';
import { CanvasHubView, CanvasSwitcher } from './CanvasHubView';
import { useProjectStore } from '../stores/projectStore';
import { useUIStore } from '../stores/uiStore';
import { applyCanvasSelection, cancelPendingCanvasHubSelection, requestCanvasSelection } from '../plugins/builtin/canvas/canvas-hub-selection';
import { getProjectCanvasStore, useAppCanvasStore } from '../plugins/builtin/canvas/canvas-stores';
vi.mock('../plugins/builtin/canvas/canvas-stores', async () => {
  const { createCanvasStore } = await import('../plugins/builtin/canvas/canvas-store');
  return { useAppCanvasStore: createCanvasStore(), getProjectCanvasStore: vi.fn() };
});
vi.mock('../plugins/plugin-api-storage', () => ({ createScopedStorage: () => ({ read: async () => null }) }));
vi.mock('./openAppView', () => ({ openAppView: vi.fn() }));

afterEach(() => { cleanup(); cancelPendingCanvasHubSelection(); });
beforeEach(() => {
  useUIStore.setState({ explorerTab: 'plugin:app:canvas', activeHostId: null, dispatcherOpen: false });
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

it('uses the app canvas and creates in app scope despite a retained active project', async () => {
  useProjectStore.setState({ activeProjectId: 'retained-project' });
  vi.mocked(getProjectCanvasStore).mockClear();
  const initial = useAppCanvasStore.getState();
  initial.renameCanvas(initial.activeCanvasId, 'App board');
  const before = initial.canvases.length;
  await act(async () => { render(<CanvasSwitcher />); });
  fireEvent.click(screen.getByRole('button', { name: /^Switch canvas: App board$/ }));
  fireEvent.click(screen.getByRole('menuitem', { name: /^New canvas$/ }));
  expect(useProjectStore.getState().activeProjectId).toBeNull();
  expect(useUIStore.getState().explorerTab).toBe('plugin:app:canvas');
  act(() => { applyCanvasSelection(useAppCanvasStore.getState()); });
  expect(useAppCanvasStore.getState().canvases).toHaveLength(before + 1);
  expect(getProjectCanvasStore).not.toHaveBeenCalled();
});

it('opens the hydrated default canvas from an empty saved inventory without adding a tab', async () => {
  useUIStore.setState({ explorerTab: 'canvas-hub' });
  useAppCanvasStore.setState({ loaded: false });
  const before = useAppCanvasStore.getState().canvases;
  await act(async () => { render(<CanvasHubView />); });
  const section = screen.getByRole('region', { name: 'App canvases' });
  await waitFor(() => expect(section).toHaveAttribute('aria-busy', 'false'));
  fireEvent.click(await within(section).findByRole('button', { name: 'Open canvas in App canvases' }));
  expect(useUIStore.getState().explorerTab).toBe('plugin:app:canvas');
  act(() => {
    useAppCanvasStore.setState({ loaded: true });
    applyCanvasSelection(useAppCanvasStore.getState());
  });
  expect(useAppCanvasStore.getState().canvases).toBe(before);
  expect(useAppCanvasStore.getState().activeCanvasId).toBe(before[0].id);
});

describe('the canvas title while another canvas is opening', () => {
  const label = () => screen.getByRole('button', { name: /^Switch canvas:/ }).getAttribute('aria-label');
  const seen: Array<string | null> = [];

  it('never names the canvas it is leaving', async () => {
    const store = useAppCanvasStore.getState();
    store.renameCanvas(store.activeCanvasId, 'Old board');
    const next = store.addCanvas();
    useAppCanvasStore.getState().renameCanvas(next, 'New board');
    useAppCanvasStore.getState().setActiveCanvas(store.activeCanvasId);
    await act(async () => { render(<CanvasSwitcher />); });
    expect(label()).toBe('Switch canvas: Old board');
    act(() => { requestCanvasSelection(undefined, next); });
    expect(label()).toBe('Switch canvas: New board');
    const off = useAppCanvasStore.subscribe(() => { seen.push(label()); });
    act(() => { applyCanvasSelection(useAppCanvasStore.getState()); });
    off();
    expect(label()).toBe('Switch canvas: New board');
    expect(seen).not.toContain('Switch canvas: Old board');
  });

  it('says it is loading when the canvas being opened, or this board, has no name yet', async () => {
    const store = useAppCanvasStore.getState();
    store.renameCanvas(store.activeCanvasId, 'Old board');
    await act(async () => { render(<CanvasSwitcher />); });
    act(() => { requestCanvasSelection(undefined, 'not-read-yet'); });
    expect(label()).toBe('Switch canvas: Loading canvas…');
    expect(screen.getByRole('button', { name: /^Switch canvas:/ })).toHaveAttribute('aria-busy', 'true');
    act(() => { cancelPendingCanvasHubSelection(); });
    expect(label()).toBe('Switch canvas: Old board');
    act(() => { useAppCanvasStore.setState({ loaded: false }); });
    expect(label()).toBe('Switch canvas: Loading canvas…');
    act(() => { useAppCanvasStore.setState({ loaded: true, dataOrigin: 'remote' }); });
    expect(label()).toBe('Switch canvas: Loading canvas…');
  });

  it('is unaffected by a canvas opening in another project', async () => {
    const store = useAppCanvasStore.getState();
    store.renameCanvas(store.activeCanvasId, 'App board');
    await act(async () => { render(<CanvasSwitcher />); });
    act(() => { requestCanvasSelection('elsewhere', 'x'); });
    expect(label()).toBe('Switch canvas: App board');
  });
});

it('searches saved canvases by name and says when none match', async () => {
  act(() => { useAppCanvasStore.getState().renameCanvas(useAppCanvasStore.getState().activeCanvasId, 'Release board'); });
  await act(async () => { render(<CanvasHubView />); });
  const search = screen.getByRole('searchbox', { name: 'Search canvases' });
  fireEvent.change(search, { target: { value: 'release' } });
  expect(screen.getByRole('button', { name: /Release board/ })).toBeTruthy();
  fireEvent.change(search, { target: { value: 'zzz' } });
  expect(screen.queryByRole('button', { name: /Release board/ })).toBeNull();
  expect(screen.getByText('No canvases match.')).toBeTruthy();
});
