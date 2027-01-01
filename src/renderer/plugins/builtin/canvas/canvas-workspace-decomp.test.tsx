import React from 'react';
import { render, screen, fireEvent, renderHook, act, within } from '@testing-library/react';
import { describe, it, expect, vi, afterEach, onTestFinished } from 'vitest';

vi.mock('./AgentCanvasView', () => ({
  AgentCanvasView: ({ view }: { view: { id: string } }) => (
    <div data-testid="zoomed-agent-view">{view.id}</div>
  ),
}));

vi.mock('./ZoneThemeProvider', async (importOriginal) => {
  const original = await importOriginal<typeof import('./ZoneThemeProvider')>();
  return { ...original, useZoneTheme: vi.fn(original.useZoneTheme) };
});

import { canvasApi, workspaceProps } from './__test-utils__/canvas-workspace.qa';
import { CanvasWorkspace } from './CanvasWorkspace';
import { useSelectionManager } from './useSelectionManager';
import { useZoneManager } from './useZoneManager';
import { useZoneTheme } from './ZoneThemeProvider';
import { ZoomedViewOverlay } from './ZoomedViewOverlay';
import { PinnedWidgetBar } from './PinnedWidgetBar';
import {
  MIN_VIEW_WIDTH,
  MIN_VIEW_HEIGHT,
  type AgentCanvasView,
  type CanvasView,
  type PluginCanvasView,
  type Position,
  type Viewport,
  type ZoneCanvasView,
} from './canvas-types';
import { registerCanvasWidgetType } from '../../canvas-widget-registry';
import type { Disposable, ProjectInfo } from '../../../../shared/plugin-types';

const DEFAULT_VIEWPORT: Viewport = { panX: 0, panY: 0, zoom: 1 };

function makeAgentView(overrides: Partial<AgentCanvasView> = {}): AgentCanvasView {
  return {
    id: 'v1',
    type: 'agent',
    position: { x: 100, y: 100 },
    size: { width: 200, height: 200 },
    title: 'Agent',
    displayName: 'Alpha',
    zIndex: 1,
    metadata: {},
    agentId: 'agent-1',
    projectId: 'p1',
    ...overrides,
  };
}

function makePluginView(overrides: Partial<PluginCanvasView> = {}): PluginCanvasView {
  return {
    id: 'vp1',
    type: 'plugin',
    position: { x: 0, y: 0 },
    size: { width: 300, height: 200 },
    title: 'Widget',
    displayName: 'Widget',
    zIndex: 1,
    metadata: {},
    pluginWidgetType: 'plugin:test-decomp:panel',
    pluginId: 'test-decomp',
    ...overrides,
  };
}

function makeZone(overrides: Partial<ZoneCanvasView> = {}): ZoneCanvasView {
  return {
    id: 'z1',
    type: 'zone',
    position: { x: 0, y: 0 },
    size: { width: 500, height: 400 },
    title: 'Zone 1',
    displayName: 'Zone 1',
    zIndex: 0,
    metadata: {},
    themeId: 'catppuccin-mocha',
    containedViewIds: [],
    ...overrides,
  };
}

const stubApi = (projects: ProjectInfo[] = []) => canvasApi({ projects });

it('uses the latest add handler at the position where the workspace menu opened', () => {
  const props = workspaceProps({ viewport: { panX: 10, panY: -20, zoom: 2 } });
  const { rerender } = render(<CanvasWorkspace {...props} />);
  const workspace = screen.getByTestId('canvas-workspace');
  vi.spyOn(workspace, 'getBoundingClientRect').mockReturnValue(new DOMRect(20, 10, 800, 600));
  fireEvent.contextMenu(workspace, { clientX: 220, clientY: 130 });

  const onAddView = vi.fn();
  rerender(<CanvasWorkspace {...props} viewport={DEFAULT_VIEWPORT} onAddView={onAddView} />);
  fireEvent.click(screen.getByTestId('canvas-context-menu-agent'));
  expect(props.onAddView).not.toHaveBeenCalled();
  expect(onAddView).toHaveBeenCalledExactlyOnceWith('agent', { x: 90, y: 80 });
  expect(screen.queryByTestId('canvas-context-menu-agent')).not.toBeInTheDocument();
});

describe('workspace zone layers', () => {
  // Each zone has its own theme, so the theme IDs read show which zones rendered.
  const first = makeZone({ id: 'first', themeId: 'catppuccin-mocha' });
  const second = makeZone({ id: 'second', themeId: 'catppuccin-latte', position: { x: 1000, y: 200 } });
  const themeReads = vi.mocked(useZoneTheme);
  const themesRead = () => themeReads.mock.calls.map(([themeId]) => themeId);

  it('renders only the zone that moves or changes', () => {
    const props = workspaceProps({ views: [first, second] });
    const { rerender } = render(<CanvasWorkspace {...props} />);
    expect(new Set(themesRead())).toEqual(new Set([first.themeId, second.themeId]));

    themeReads.mockClear();
    const viewport = { panX: 30, panY: 40, zoom: 2 };
    rerender(<CanvasWorkspace {...props} viewport={viewport} />);
    expect(themesRead()).toEqual([]);

    fireEvent.mouseDown(screen.getByTestId('zone-drag-handle-first'), { clientX: 0, clientY: 0 });
    themeReads.mockClear();
    fireEvent.mouseMove(window, { clientX: 80, clientY: 40 });
    expect(themesRead()).toEqual([first.themeId, first.themeId]);
    for (const layer of ['background', 'card']) {
      expect(screen.getByTestId(`zone-${layer}-first`).style.transform).toBe('translate(40px, 20px)');
      expect(screen.getByTestId(`zone-${layer}-second`).style.transform).toBe('');
    }
    fireEvent.mouseUp(window, { clientX: 80, clientY: 40 });
    expect(props.onMoveViews).toHaveBeenCalledExactlyOnceWith(new Map([['first', { x: 40, y: 20 }]]));

    themeReads.mockClear();
    rerender(<CanvasWorkspace {...props} viewport={viewport} views={[{ ...first, displayName: 'Renamed' }, second]} />);
    expect(themesRead()).toEqual([first.themeId, first.themeId]);
    expect(screen.getByTestId('zone-card-first')).toHaveTextContent('Renamed');
  });

  it('keeps an open theme picker anchored when the canvas moves or resizes', () => {
    let notifyResize: ResizeObserverCallback = () => {};
    vi.stubGlobal('ResizeObserver', class {
      constructor(callback: ResizeObserverCallback) { notifyResize = callback; }
      observe() {}
      unobserve() {}
      disconnect() {}
    });
    onTestFinished(() => { vi.unstubAllGlobals(); });

    const props = workspaceProps({ views: [first] });
    const { rerender } = render(<CanvasWorkspace {...props} />);
    const card = screen.getByTestId('zone-card-first');
    const button = within(card).getByRole('button', { name: 'Zone theme' });
    let containerLeft = 0;
    // Read the committed world transform, so measuring during render gives the old place.
    vi.spyOn(button, 'getBoundingClientRect').mockImplementation(() => {
      const [zoom, panX, panY] = card.parentElement!.style.transform.match(/-?[\d.]+/g)!.map(Number);
      return new DOMRect(containerLeft + (100 + panX) * zoom, (50 + panY) * zoom, 20 * zoom, 20 * zoom);
    });
    fireEvent.click(button);
    const picker = screen.getByTestId('zone-theme-picker');
    expect(picker).toHaveStyle({ left: '110px', top: '78px' });

    themeReads.mockClear();
    rerender(<CanvasWorkspace {...props} viewport={{ panX: 30, panY: 40, zoom: 1 }} />);
    expect(picker).toHaveStyle({ left: '140px', top: '118px' });
    rerender(<CanvasWorkspace {...props} viewport={{ panX: 30, panY: 40, zoom: 2 }} />);
    expect(picker).toHaveStyle({ left: '280px', top: '228px' });

    containerLeft = 60;
    act(() => notifyResize([{ contentRect: new DOMRect(0, 0, 700, 600) } as ResizeObserverEntry], {} as ResizeObserver));
    expect(picker).toHaveStyle({ left: '340px', top: '228px' });
    expect(screen.getByTestId('zone-theme-picker')).toBe(picker);
    expect(themesRead()).toEqual([]);
  });

  it('resizes an unchanged zone with the latest zoom and handlers', () => {
    const props = workspaceProps({ views: [first, second] });
    const { rerender } = render(<CanvasWorkspace {...props} />);
    const onResizeView = vi.fn();
    const onMoveView = vi.fn();
    themeReads.mockClear();
    rerender(<CanvasWorkspace {...props} viewport={{ ...DEFAULT_VIEWPORT, zoom: 2 }} onResizeView={onResizeView} onMoveView={onMoveView} />);
    expect(themesRead()).toEqual([]);

    fireEvent.mouseDown(screen.getByTestId('zone-resize-se-second'), { clientX: 0, clientY: 0 });
    themeReads.mockClear();
    fireEvent.mouseMove(window, { clientX: 80, clientY: 40 });
    expect(themesRead()).toEqual([second.themeId]);
    expect(screen.getByTestId('zone-background-second')).toHaveStyle({ width: '540px', height: '420px' });
    fireEvent.mouseUp(window);
    expect(onResizeView).toHaveBeenCalledExactlyOnceWith('second', { width: 540, height: 420 });
    expect(onMoveView).toHaveBeenCalledExactlyOnceWith('second', second.position);
    expect(props.onResizeView).not.toHaveBeenCalled();
  });
});

// ── useSelectionManager ────────────────────────────────────────────────

describe('useSelectionManager', () => {
  it('selects only views fully inside a lasso selection rect and skips empty rects', () => {
    const container = document.createElement('div');
    container.getBoundingClientRect = () => ({ left: 0, top: 0, width: 1000, height: 800, right: 1000, bottom: 800, x: 0, y: 0, toJSON() {} });
    const views: CanvasView[] = [
      makeAgentView({ id: 'inside', position: { x: 100, y: 100 }, size: { width: 100, height: 100 } }),
      makeAgentView({ id: 'partial', position: { x: 250, y: 100 }, size: { width: 200, height: 100 } }),
    ];
    const onSetSelectedViewIds = vi.fn();

    const { result } = renderHook(() => useSelectionManager({
      views,
      viewport: DEFAULT_VIEWPORT,
      selectedViewIds: [],
      onSetSelectedViewIds,
      onMoveViews: vi.fn(),
      onClearSelection: vi.fn(),
    }, { current: container }));

    // Empty lasso area -> does not call onSetSelectedViewIds
    act(() => { result.current.startSelectionRect(0, 0); });
    act(() => { fireEvent.mouseMove(window, { clientX: 50, clientY: 50 }); });
    act(() => { fireEvent.mouseUp(window); });
    expect(onSetSelectedViewIds).not.toHaveBeenCalled();

    // Lasso fully enclosing 'inside' (100..200) but only partially overlapping 'partial' (250..450)
    act(() => { result.current.startSelectionRect(50, 50); });
    act(() => { fireEvent.mouseMove(window, { clientX: 300, clientY: 300 }); });
    act(() => { fireEvent.mouseUp(window); });
    expect(onSetSelectedViewIds).toHaveBeenCalledWith(['inside']);
    expect(result.current.selectionRect).toBeNull();
  });

  it('activates multi-drag only when multiple views are selected and the dragged view is selected', () => {
    const views: CanvasView[] = [
      makeAgentView({ id: 'v1', position: { x: 100, y: 100 } }),
      makeAgentView({ id: 'v2', position: { x: 400, y: 100 } }),
      makeAgentView({ id: 'v3', position: { x: 700, y: 100 } }),
    ];
    const onMoveViews = vi.fn();
    const onMoveView = vi.fn();
    const onClearSelection = vi.fn();

    const { result, rerender } = renderHook(
      ({ selectedViewIds }: { selectedViewIds: string[] }) => useSelectionManager({
        views,
        viewport: DEFAULT_VIEWPORT,
        selectedViewIds,
        onSetSelectedViewIds: vi.fn(),
        onMoveViews,
        onClearSelection,
      }, { current: document.createElement('div') }),
      { initialProps: { selectedViewIds: ['v1'] } },
    );

    // Negative: single-selected view does not start multiDrag
    act(() => { result.current.handleViewMultiDragStart('v1', 100, 100); });
    expect(result.current.multiDrag).toBeNull();

    // Single-drag end calls onMoveView with snapped position
    act(() => { result.current.handleViewDragEnd('v1', { x: 127, y: 143 }, onMoveView); });
    expect(onMoveView).toHaveBeenCalledWith('v1', { x: 120, y: 140 });

    // Negative: dragging unselected view when 2 others are selected does not start multiDrag
    rerender({ selectedViewIds: ['v1', 'v2'] });
    act(() => { result.current.handleViewMultiDragStart('v3', 100, 100); });
    expect(result.current.multiDrag).toBeNull();

    // Positive: dragging a member of the multi-selection starts multiDrag and suppresses single onMoveView
    onMoveView.mockClear();
    act(() => { result.current.handleViewMultiDragStart('v1', 100, 100); });
    expect(result.current.multiDrag).toEqual({ dragViewId: 'v1', startMouseX: 100, startMouseY: 100 });
    act(() => { result.current.handleViewDragEnd('v1', { x: 160, y: 140 }, onMoveView); });
    expect(onMoveView).not.toHaveBeenCalled();

    act(() => { fireEvent.mouseUp(window, { clientX: 163, clientY: 144 }); });
    expect(onMoveViews).toHaveBeenCalledTimes(1);
    const moved = onMoveViews.mock.calls[0][0] as Map<string, Position>;
    expect(moved.get('v1')).toEqual({ x: 160, y: 140 });
    expect(moved.get('v2')).toEqual({ x: 460, y: 140 });
    expect(moved.has('v3')).toBe(false);
    expect(onClearSelection).toHaveBeenCalledTimes(1);
  });
});

// ── useZoneManager ─────────────────────────────────────────────────────

describe('useZoneManager', () => {
  it('streams zone drag positions, resets on window blur, and cleans up listeners on unmount', () => {
    const zone = makeZone({ id: 'z1', position: { x: 20, y: 20 }, containedViewIds: ['v1'] });
    const views: CanvasView[] = [zone, makeAgentView({ id: 'v1', position: { x: 60, y: 60 } })];
    const onSingleDragPosChange = vi.fn();
    const onMoveViews = vi.fn();

    const { result, unmount } = renderHook(() => useZoneManager({
      views,
      viewport: DEFAULT_VIEWPORT,
      onRemoveZone: vi.fn(),
      onMoveViews,
      onMoveView: vi.fn(),
      onResizeView: vi.fn(),
    }, [zone], onSingleDragPosChange));

    act(() => {
      result.current.handleZoneDragStart('z1', {
        clientX: 100,
        clientY: 100,
        preventDefault: vi.fn(),
        stopPropagation: vi.fn(),
      } as unknown as React.MouseEvent);
    });
    act(() => { fireEvent.mouseMove(window, { clientX: 150, clientY: 130 }); });

    const streamed = onSingleDragPosChange.mock.calls.at(-1)![0] as Map<string, Position>;
    expect(streamed.get('z1')).toEqual({ x: 70, y: 50 });
    expect(streamed.get('v1')).toEqual({ x: 110, y: 90 });

    // Blur cancels drag and clears singleDragPos to empty Map
    act(() => { fireEvent.blur(window); });
    expect((onSingleDragPosChange.mock.calls.at(-1)![0] as Map<string, Position>).size).toBe(0);
    expect(result.current.zoneDrag).toBeNull();

    // Starting another drag and unmounting removes listeners so later mouseUp does not call onMoveViews
    act(() => {
      result.current.handleZoneDragStart('z1', {
        clientX: 100,
        clientY: 100,
        preventDefault: vi.fn(),
        stopPropagation: vi.fn(),
      } as unknown as React.MouseEvent);
    });
    unmount();
    fireEvent.mouseUp(window, { clientX: 200, clientY: 200 });
    expect(onMoveViews).not.toHaveBeenCalled();
  });

  it('starts a zone drag in member order with the first matching position in one pass', () => {
    let reads = 0;
    const members = Array.from({ length: 100 }, (_, i) => ({
      ...makeAgentView({ position: { x: i * 20, y: 40 } }),
      get id() { reads++; return 'm' + i; },
    }));
    const ids = members.map((v) => v.id).reverse();
    const zone = makeZone({ containedViewIds: ['missing', 'm99', ...ids] });
    const onMoveViews = vi.fn();
    const props = workspaceProps({
      views: [zone, ...members, makeAgentView({ id: 'm99' })],
      viewport: { ...DEFAULT_VIEWPORT, zoom: 2 }, onMoveViews,
    });
    const { result } = renderHook(() => useZoneManager(props, [zone], vi.fn()));
    reads = 0;
    act(() => result.current.handleZoneDragStart(zone.id, {
      clientX: 0, clientY: 0, preventDefault: vi.fn(), stopPropagation: vi.fn(),
    } as unknown as React.MouseEvent));
    const startReads = reads;
    fireEvent.mouseUp(window, { clientX: 78, clientY: 42 });
    expect(onMoveViews).toHaveBeenCalledTimes(1);
    const moved = onMoveViews.mock.calls[0][0] as Map<string, Position>;
    expect([...moved.keys()]).toEqual([zone.id, ...ids]);
    expect(moved.get('m99')).toEqual({ x: 2020, y: 60 });
    expect(startReads).toBeLessThan(members.length * 5);
  });

  it('clamps zone resize to MIN_VIEW_WIDTH and MIN_VIEW_HEIGHT', () => {
    const zone = makeZone({ id: 'z1', position: { x: 100, y: 100 }, size: { width: 400, height: 400 } });
    const onResizeView = vi.fn();
    const onMoveView = vi.fn();

    const { result } = renderHook(() => useZoneManager({
      views: [zone],
      viewport: DEFAULT_VIEWPORT,
      onRemoveZone: vi.fn(),
      onMoveViews: vi.fn(),
      onMoveView,
      onResizeView,
    }, [zone], vi.fn()));

    act(() => {
      result.current.handleZoneResizeStart('z1', 'nw', {
        clientX: 100,
        clientY: 100,
        preventDefault: vi.fn(),
        stopPropagation: vi.fn(),
      } as unknown as React.MouseEvent);
    });
    act(() => { fireEvent.mouseMove(window, { clientX: 500, clientY: 500 }); });
    expect(result.current.zoneResize).toEqual({
      zoneId: 'z1',
      size: { width: MIN_VIEW_WIDTH, height: MIN_VIEW_HEIGHT },
      position: { x: 100 + 400 - MIN_VIEW_WIDTH, y: 100 + 400 - MIN_VIEW_HEIGHT },
    });

    act(() => { fireEvent.mouseUp(window); });

    // mouseUp snaps clamped size/position to GRID_SIZE (20px): 150 -> 160, 350 -> 360
    expect(onResizeView).toHaveBeenCalledWith('z1', { width: 200, height: 160 });
    expect(onMoveView).toHaveBeenCalledWith('z1', { x: 300, y: 360 });
  });

  describe('zone resize lifecycle', () => {
    function setupResize(wrapper?: typeof React.StrictMode) {
      const zones = [
        makeZone({ id: 'z1', position: { x: 100, y: 100 }, size: { width: 400, height: 400 } }),
        makeZone({ id: 'z2', position: { x: 1000, y: 200 }, size: { width: 600, height: 500 } }),
      ];
      const commits: unknown[][] = [];
      const hook = renderHook(() => useZoneManager({
        views: zones,
        viewport: { ...DEFAULT_VIEWPORT, zoom: 2 },
        onRemoveZone: vi.fn(),
        onMoveViews: vi.fn(),
        onMoveView: (...args) => { commits.push(['move', ...args]); },
        onResizeView: (...args) => { commits.push(['resize', ...args]); },
      }, zones, vi.fn()), { wrapper });
      const start = (zoneId = 'z1') => act(() => {
        hook.result.current.handleZoneResizeStart(zoneId, 'nw', {
          clientX: 100, clientY: 100, preventDefault: vi.fn(), stopPropagation: vi.fn(),
        } as unknown as React.MouseEvent);
      });
      return { ...hook, commits, start };
    }

    /** Record window drag listeners from here on; returns the types still attached. */
    function trackListeners() {
      const live: { type: string; listener: unknown }[] = [];
      const add = window.addEventListener.bind(window);
      const remove = window.removeEventListener.bind(window);
      const addSpy = vi.spyOn(window, 'addEventListener').mockImplementation(
        (type: string, listener: EventListenerOrEventListenerObject, options?: boolean | AddEventListenerOptions) => {
          if (['mousemove', 'mouseup', 'blur'].includes(type)) live.push({ type, listener });
          add(type, listener, options);
        },
      );
      const removeSpy = vi.spyOn(window, 'removeEventListener').mockImplementation(
        (type: string, listener: EventListenerOrEventListenerObject, options?: boolean | EventListenerOptions) => {
          const index = live.findIndex((l) => l.type === type && l.listener === listener);
          if (index >= 0) live.splice(index, 1);
          remove(type, listener, options);
        },
      );
      onTestFinished(() => { addSpy.mockRestore(); removeSpy.mockRestore(); });
      return () => live.map((l) => l.type).sort();
    }

    // zoom 2: a (-80, -40) px move grows the nw corner by (40, 20)
    const Z1_COMMIT = [
      ['resize', 'z1', { width: 440, height: 420 }],
      ['move', 'z1', { x: 60, y: 80 }],
    ];

    it('removes every window listener when unmounted without a mouseup', () => {
      const attached = trackListeners();
      for (let i = 0; i < 3; i++) {
        const { start, unmount, commits } = setupResize();
        start();
        expect(attached()).toEqual(['blur', 'mousemove', 'mouseup']);
        act(() => { fireEvent.mouseMove(window, { clientX: 20, clientY: 60 }); });
        unmount();
        expect(attached()).toEqual([]);
        fireEvent.mouseMove(window, { clientX: 0, clientY: 0 });
        fireEvent.mouseUp(window);
        expect(commits).toEqual([]);
      }
    });

    it('cancels the preview on blur without committing, and a later resize still commits once', () => {
      const attached = trackListeners();
      const { result, start, commits } = setupResize();
      start();
      act(() => { fireEvent.mouseMove(window, { clientX: 20, clientY: 60 }); });
      expect(result.current.zoneResize).not.toBeNull();

      act(() => { fireEvent.blur(window); });
      expect(result.current.zoneResize).toBeNull();
      expect(attached()).toEqual([]);

      act(() => { fireEvent.mouseMove(window, { clientX: 300, clientY: 300 }); });
      expect(result.current.zoneResize).toBeNull();
      act(() => { fireEvent.mouseUp(window); });
      expect(commits).toEqual([]);

      start();
      act(() => { fireEvent.mouseMove(window, { clientX: 20, clientY: 60 }); });
      act(() => { fireEvent.mouseUp(window); });
      expect(commits).toEqual(Z1_COMMIT);
      expect(attached()).toEqual([]);
    });

    it('replaces an unfinished resize when a second one starts', () => {
      const attached = trackListeners();
      const { result, start, commits } = setupResize();
      start('z1');
      act(() => { fireEvent.mouseMove(window, { clientX: 20, clientY: 60 }); });
      expect(result.current.zoneResize?.zoneId).toBe('z1');

      start('z2');
      expect(result.current.zoneResize).toBeNull();
      expect(attached()).toEqual(['blur', 'mousemove', 'mouseup']);

      act(() => { fireEvent.mouseMove(window, { clientX: 20, clientY: 60 }); });
      expect(result.current.zoneResize?.zoneId).toBe('z2');
      act(() => { fireEvent.mouseUp(window); });
      expect(commits).toEqual([
        ['resize', 'z2', { width: 640, height: 520 }],
        ['move', 'z2', { x: 960, y: 180 }],
      ]);
      expect(attached()).toEqual([]);
    });

    it('commits the latest same-tick move exactly once in StrictMode, ignoring mouseup coordinates', () => {
      const { result, start, commits } = setupResize(React.StrictMode);
      start();
      act(() => {
        fireEvent.mouseMove(window, { clientX: 90, clientY: 90 });
        fireEvent.mouseMove(window, { clientX: 20, clientY: 60 });
        fireEvent.mouseUp(window, { clientX: 400, clientY: 400 });
      });
      expect(commits).toEqual(Z1_COMMIT);
      expect(result.current.zoneResize).toBeNull();

      act(() => { fireEvent.mouseUp(window); });
      expect(commits).toHaveLength(2);
    });

    it('does not commit when released without a move', () => {
      const attached = trackListeners();
      const { result, start, commits } = setupResize();
      start();
      act(() => { fireEvent.mouseUp(window, { clientX: 400, clientY: 400 }); });
      expect(commits).toEqual([]);
      expect(result.current.zoneResize).toBeNull();
      expect(attached()).toEqual([]);
    });
  });

  it('deletes empty zones directly and confirms/cancels deletion dialog for non-empty zones', () => {
    const emptyZone = makeZone({ id: 'z-empty', containedViewIds: [] });
    const fullZone = makeZone({ id: 'z-full', displayName: 'Team A', containedViewIds: ['v1', 'v2'] });
    const onRemoveZone = vi.fn();

    const { result } = renderHook(() => useZoneManager({
      views: [emptyZone, fullZone],
      viewport: DEFAULT_VIEWPORT,
      onRemoveZone,
      onMoveViews: vi.fn(),
      onMoveView: vi.fn(),
      onResizeView: vi.fn(),
    }, [emptyZone, fullZone], vi.fn()));

    // Empty zone skips confirmation dialog
    act(() => { result.current.handleZoneDelete('z-empty'); });
    expect(onRemoveZone).toHaveBeenCalledWith('z-empty', false);
    expect(result.current.zoneDeleteDialog).toBeNull();

    // Non-empty zone opens dialog; cancel dismisses without deleting
    act(() => { result.current.handleZoneDelete('z-full'); });
    expect(result.current.zoneDeleteDialog).toEqual({
      zoneId: 'z-full',
      zoneName: 'Team A',
      containedCount: 2,
    });
    act(() => { result.current.handleZoneDeleteCancel(); });
    expect(result.current.zoneDeleteDialog).toBeNull();
    expect(onRemoveZone).toHaveBeenCalledTimes(1);

    // Re-open and confirm with removeContents = true
    act(() => { result.current.handleZoneDelete('z-full'); });
    act(() => { result.current.handleZoneDeleteConfirm(true); });
    expect(onRemoveZone).toHaveBeenLastCalledWith('z-full', true);
    expect(result.current.zoneDeleteDialog).toBeNull();
  });
});

// ── ZoomedViewOverlay ──────────────────────────────────────────────────

describe('ZoomedViewOverlay', () => {
  const disposables: Disposable[] = [];

  afterEach(() => {
    act(() => {
      while (disposables.length > 0) disposables.pop()!.dispose();
    });
  });

  it('renders agent view, project context, Restore button, backdrop close, and stops wheel propagation', () => {
    const onClose = vi.fn();
    const onParentWheel = vi.fn();

    render(
      <div onWheel={onParentWheel}>
        <ZoomedViewOverlay
          view={makeAgentView({ id: 'v-agent', displayName: 'Reviewer', projectId: 'p1' })}
          api={stubApi([{ id: 'p1', name: 'Clubhouse', path: '/p1' }])}
          viewport={DEFAULT_VIEWPORT}
          onClose={onClose}
          onUpdateView={vi.fn()}
        />
      </div>,
    );

    const overlay = screen.getByTestId('canvas-zoom-overlay');
    expect(overlay).toHaveTextContent('Reviewer');
    expect(overlay).toHaveTextContent('Clubhouse');
    expect(screen.getByTestId('zoomed-agent-view')).toHaveTextContent('v-agent');

    // Negative: clicking inner card content does not close
    fireEvent.click(screen.getByTestId('zoomed-agent-view'));
    expect(onClose).not.toHaveBeenCalled();

    // Wheel inside overlay content stops propagation to parent canvas
    fireEvent.wheel(screen.getByTestId('zoomed-agent-view'), { deltaY: 120 });
    expect(onParentWheel).not.toHaveBeenCalled();

    // Clicking Restore button closes
    fireEvent.click(screen.getByTestId('canvas-zoom-restore'));
    expect(onClose).toHaveBeenCalledTimes(1);

    // Clicking backdrop closes
    fireEvent.click(overlay);
    expect(onClose).toHaveBeenCalledTimes(2);
  });

  it('renders a registered plugin widget and handles unregistered plugin views safely', () => {
    const pluginView = makePluginView({ id: 'vp-zoom', displayName: 'My Panel' });
    const { rerender } = render(
      <ZoomedViewOverlay
        view={pluginView}
        api={stubApi()}
        viewport={DEFAULT_VIEWPORT}
        onClose={vi.fn()}
        onUpdateView={vi.fn()}
      />,
    );
    expect(screen.queryByTestId('zoomed-plugin-body')).not.toBeInTheDocument();

    disposables.push(
      registerCanvasWidgetType(
        'test-decomp',
        { id: 'panel', label: 'Panel' },
        {
          id: 'panel',
          component: ({ widgetId }) => <div data-testid="zoomed-plugin-body">{widgetId}</div>,
        },
      ),
    );

    rerender(
      <ZoomedViewOverlay
        view={pluginView}
        api={stubApi()}
        viewport={DEFAULT_VIEWPORT}
        onClose={vi.fn()}
        onUpdateView={vi.fn()}
      />,
    );
    expect(screen.getByTestId('zoomed-plugin-body')).toHaveTextContent('vp-zoom');
  });
});

// ── PinnedWidgetBar ────────────────────────────────────────────────────

describe('PinnedWidgetBar', () => {
  const disposables: Disposable[] = [];

  afterEach(() => {
    act(() => {
      while (disposables.length > 0) disposables.pop()!.dispose();
    });
  });

  it('returns null when no plugin views are pinned', () => {
    const views: CanvasView[] = [
      makeAgentView({ metadata: { __pinnedToControls: true } }),
      makePluginView({ metadata: { __pinnedToControls: false } }),
    ];
    const { container } = render(
      <PinnedWidgetBar
        views={views}
        viewport={DEFAULT_VIEWPORT}
        containerRef={{ current: document.createElement('div') }}
        containerSize={{ width: 1000, height: 800 }}
        api={stubApi()}
        onUpdateView={vi.fn()}
      />,
    );
    expect(container.firstChild).toBeNull();
    expect(screen.queryByTestId('canvas-pinned-widgets')).not.toBeInTheDocument();
  });

  it('renders pinned widgets and unpins at viewport center or an unobstructed fallback candidate', () => {
    disposables.push(
      registerCanvasWidgetType(
        'test-decomp',
        { id: 'panel', label: 'Panel', pinnableToControls: true },
        {
          id: 'panel',
          component: () => <div />,
          pinnedComponent: ({ widgetId }) => <span data-testid={`pinned-chip-${widgetId}`}>Chip</span>,
        },
      ),
    );

    const container = document.createElement('div');
    container.getBoundingClientRect = () => ({ left: 0, top: 0, width: 1000, height: 800, right: 1000, bottom: 800, x: 0, y: 0, toJSON() {} });
    const pinnedView = makePluginView({
      id: 'vp-pin',
      size: { width: 300, height: 200 },
      metadata: { __pinnedToControls: true },
    });

    // Unobstructed center: 500 - 150 = 350, 400 - 100 = 300
    const onUpdateFree = vi.fn();
    const { unmount } = render(
      <PinnedWidgetBar
        views={[pinnedView]}
        viewport={DEFAULT_VIEWPORT}
        containerRef={{ current: container }}
        containerSize={{ width: 1000, height: 800 }}
        api={stubApi()}
        onUpdateView={onUpdateFree}
      />,
    );
    expect(screen.getByTestId('canvas-pinned-widgets')).toBeInTheDocument();
    expect(screen.getByTestId('pinned-chip-vp-pin')).toHaveTextContent('Chip');

    fireEvent.click(screen.getByTestId('canvas-unpin-vp-pin'));
    expect(onUpdateFree).toHaveBeenCalledWith('vp-pin', {
      metadata: { __pinnedToControls: false },
      position: { x: 350, y: 300 },
      size: { width: 300, height: 200 },
    });
    unmount();

    // Occupied center: a card sits at [450..550] x [350..450], blocking candidate 0 ([350..650] x [300..500])
    // while leaving candidate 1 ([166.67..466.67] x [133.33..333.33]) unobstructed.
    const blocker = makeAgentView({ id: 'blocker', position: { x: 450, y: 350 }, size: { width: 100, height: 100 } });
    const onUpdateBlocked = vi.fn();
    render(
      <PinnedWidgetBar
        views={[pinnedView, blocker]}
        viewport={DEFAULT_VIEWPORT}
        containerRef={{ current: container }}
        containerSize={{ width: 1000, height: 800 }}
        api={stubApi()}
        onUpdateView={onUpdateBlocked}
      />,
    );
    fireEvent.click(screen.getByTestId('canvas-unpin-vp-pin'));
    const updateArg = onUpdateBlocked.mock.calls[0][1] as { metadata: Record<string, unknown>; position: Position };
    expect(updateArg.metadata.__pinnedToControls).toBe(false);
    expect(updateArg.position).not.toEqual({ x: 350, y: 300 });
    expect(updateArg.position.x).toBeCloseTo(500 - 1000 / 3, 5);
    expect(updateArg.position.y).toBeCloseTo(400 - 800 / 3, 5);
  });
});
