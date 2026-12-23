import React from 'react';
import { render, screen, fireEvent, act } from '@testing-library/react';
import { describe, it, expect, vi, afterEach } from 'vitest';

vi.mock('./AgentCanvasView', () => ({
  AgentCanvasView: () => <div data-testid="agent-canvas-view-stub" />,
}));

import { CanvasViewComponent } from './CanvasView';
import type { ResizeDirection } from './ResizeHandles';
import { CanvasWorkspace } from './CanvasWorkspace';
import {
  MIN_VIEW_WIDTH,
  MIN_VIEW_HEIGHT,
  type AgentCanvasView,
  type AnchorCanvasView,
  type CanvasView,
  type CanvasViewAttention,
  type PluginCanvasView,
  type Position,
  type Size,
  type Viewport,
  type ZoneCanvasView,
} from './canvas-types';
import { registerCanvasWidgetType } from '../../canvas-widget-registry';
import type { CanvasWidgetComponentProps, Disposable, PluginAPI } from '../../../../shared/plugin-types';

const noop = () => {};

function makeAgentView(overrides: Partial<AgentCanvasView> = {}): AgentCanvasView {
  return {
    id: 'cv_1',
    type: 'agent',
    title: 'Agent',
    displayName: 'Agent One',
    position: { x: 100, y: 100 },
    size: { width: 480, height: 480 },
    zIndex: 1,
    metadata: {},
    agentId: 'agent_1',
    ...overrides,
  };
}

function makeAnchorView(overrides: Partial<AnchorCanvasView> = {}): AnchorCanvasView {
  return {
    id: 'cv_anchor',
    type: 'anchor',
    title: 'Anchor',
    displayName: 'Anchor',
    position: { x: 100, y: 100 },
    size: { width: 240, height: 50 },
    zIndex: 1,
    metadata: {},
    label: 'Anchor',
    ...overrides,
  };
}

function makePluginView(overrides: Partial<PluginCanvasView> = {}): PluginCanvasView {
  return {
    id: 'cv_plugin',
    type: 'plugin',
    title: 'Board',
    displayName: 'Board',
    position: { x: 100, y: 100 },
    size: { width: 480, height: 480 },
    zIndex: 1,
    metadata: {},
    pluginWidgetType: 'plugin:test-plugin:board',
    pluginId: 'test-plugin',
    ...overrides,
  };
}

function stubApi(options: {
  agents?: Array<{ id: string; name: string; status: string; kind: string; projectId: string }>;
  kill?: ReturnType<typeof vi.fn>;
} = {}): PluginAPI {
  const kill = options.kill ?? vi.fn(async () => {});
  return {
    agents: {
      list: () => options.agents ?? [],
      onAnyChange: () => ({ dispose: () => {} }),
      getDetailedStatus: () => null,
      kill,
    },
    projects: { list: () => [] },
    context: { mode: 'project', projectId: 'p1' },
    widgets: {
      AgentAvatar: () => null,
      AgentTerminal: () => null,
      SleepingAgent: () => null,
    },
    settings: {
      get: () => undefined,
      getAll: () => ({}),
      set: () => {},
      onChange: () => ({ dispose: () => {} }),
    },
  } as unknown as PluginAPI;
}

function renderCard(options: {
  view?: CanvasView;
  api?: PluginAPI;
  attention?: CanvasViewAttention | null;
  dragOffset?: { dx: number; dy: number };
  isZoomed?: boolean;
  onResizeEnd?: (size: Size, position: Position) => void;
  onUpdate?: (updates: Partial<CanvasView>) => void;
  onZoomView?: () => void;
} = {}) {
  const onResizeEnd = options.onResizeEnd ?? vi.fn();
  const onUpdate = options.onUpdate ?? vi.fn();
  const onZoomView = options.onZoomView ?? vi.fn();
  const result = render(
    <CanvasViewComponent
      view={options.view ?? makeAgentView()}
      api={options.api ?? stubApi()}
      attention={options.attention}
      dragOffset={options.dragOffset}
      isZoomed={options.isZoomed}
      onClose={noop}
      onFocus={noop}
      onSelect={noop}
      onToggleSelect={noop}
      onCenterView={noop}
      onZoomView={onZoomView}
      onDragStart={noop}
      onDragEnd={noop}
      onResizeEnd={onResizeEnd}
      onUpdate={onUpdate}
    />,
  );
  return { ...result, onResizeEnd, onUpdate, onZoomView };
}

describe('CanvasViewComponent — multi-directional resize', () => {
  const startW = 480;
  const startH = 480;
  const startX = 100;
  const startY = 100;

  function resize(direction: ResizeDirection, dx: number, dy: number): { size: Size; position: Position } {
    const onResizeEnd = vi.fn();
    const { unmount } = renderCard({
      view: makeAgentView({
        position: { x: startX, y: startY },
        size: { width: startW, height: startH },
      }),
      onResizeEnd,
    });
    const handle = screen.getByTestId(`canvas-view-resize-${direction}`);
    fireEvent.mouseDown(handle, { button: 0, clientX: 200, clientY: 200 });
    fireEvent.mouseMove(window, { clientX: 200 + dx, clientY: 200 + dy });
    fireEvent.mouseUp(window);
    unmount();
    expect(onResizeEnd).toHaveBeenCalledTimes(1);
    const [size, position] = onResizeEnd.mock.calls[0] as [Size, Position];
    return { size, position };
  }

  it('east (e) changes only width and clamps at MIN_VIEW_WIDTH', () => {
    const grown = resize('e', 50, 30);
    expect(grown).toEqual({ size: { width: 530, height: startH }, position: { x: startX, y: startY } });

    const clamped = resize('e', -400, 0);
    expect(clamped.size.width).toBe(MIN_VIEW_WIDTH);
    expect(clamped.position.x).toBe(startX);
  });

  it('west (w) changes width and x, adjusting x when clamped to MIN_VIEW_WIDTH', () => {
    const grown = resize('w', -50, 0);
    expect(grown).toEqual({ size: { width: 530, height: startH }, position: { x: 50, y: startY } });

    const clamped = resize('w', 400, 0);
    expect(clamped.size.width).toBe(MIN_VIEW_WIDTH);
    expect(clamped.position.x).toBe(startX + startW - MIN_VIEW_WIDTH);
  });

  it('south (s) changes only height', () => {
    const grown = resize('s', 30, 60);
    expect(grown).toEqual({ size: { width: startW, height: 540 }, position: { x: startX, y: startY } });
  });

  it('north (n) changes height and y, adjusting y when clamped to MIN_VIEW_HEIGHT', () => {
    const grown = resize('n', 0, -50);
    expect(grown).toEqual({ size: { width: startW, height: 530 }, position: { x: startX, y: 50 } });

    const clamped = resize('n', 0, 400);
    expect(clamped.size.height).toBe(MIN_VIEW_HEIGHT);
    expect(clamped.position.y).toBe(startY + startH - MIN_VIEW_HEIGHT);
  });

  it('southeast (se) changes width and height while keeping position fixed', () => {
    const grown = resize('se', 40, 60);
    expect(grown).toEqual({ size: { width: 520, height: 540 }, position: { x: startX, y: startY } });
  });

  it('northwest (nw) changes all four values and clamps both axes with position adjustment', () => {
    const grown = resize('nw', -30, -40);
    expect(grown).toEqual({ size: { width: 510, height: 520 }, position: { x: 70, y: 60 } });

    const clamped = resize('nw', 500, 500);
    expect(clamped).toEqual({
      size: { width: MIN_VIEW_WIDTH, height: MIN_VIEW_HEIGHT },
      position: { x: startX + startW - MIN_VIEW_WIDTH, y: startY + startH - MIN_VIEW_HEIGHT },
    });
  });

  it('northeast (ne) changes width right and height/y up', () => {
    const grown = resize('ne', 30, -40);
    expect(grown).toEqual({ size: { width: 510, height: 520 }, position: { x: startX, y: 60 } });
  });

  it('southwest (sw) changes height down and width/x left', () => {
    const grown = resize('sw', -30, 40);
    expect(grown).toEqual({ size: { width: 510, height: 520 }, position: { x: 70, y: startY } });
  });
});

describe('CanvasViewComponent — attention indicator', () => {
  it('shows warning border and "Needs you" label for warning attention without pulsing', () => {
    renderCard({
      attention: { level: 'warning', message: 'Needs approval', viewId: 'cv_1' },
    });
    const card = screen.getByTestId('canvas-view-cv_1');
    expect(card).toHaveAttribute('data-attention', 'warning');
    expect(card.className).toContain('border-ctp-warning');
    expect(card.className).not.toContain('animate-pulse');
    expect(screen.getByTestId('canvas-view-attention')).toHaveTextContent('Needs you');
  });

  it('shows error border and "Error" label for error attention', () => {
    renderCard({
      attention: { level: 'error', message: 'Tool failed', viewId: 'cv_1' },
    });
    const card = screen.getByTestId('canvas-view-cv_1');
    expect(card).toHaveAttribute('data-attention', 'error');
    expect(card.className).toContain('border-ctp-error');
    expect(screen.getByTestId('canvas-view-attention')).toHaveTextContent('Error');
  });

  it('uses neutral border and hides attention badge when attention is null', () => {
    renderCard({ attention: null });
    const card = screen.getByTestId('canvas-view-cv_1');
    expect(card).not.toHaveAttribute('data-attention');
    expect(card.className).toContain('border-surface-2');
    expect(screen.queryByTestId('canvas-view-attention')).not.toBeInTheDocument();
  });
});

describe('CanvasViewComponent — sleep button', () => {
  it('shows sleep button for running and creating agents and kills agent on click', () => {
    for (const status of ['running', 'creating']) {
      const kill = vi.fn(async () => {});
      const { unmount } = renderCard({
        view: makeAgentView({ agentId: 'agent_1' }),
        api: stubApi({
          agents: [{ id: 'agent_1', name: 'Alpha', status, kind: 'durable', projectId: 'p1' }],
          kill,
        }),
      });
      const sleepBtn = screen.getByTestId('canvas-view-sleep');
      fireEvent.click(sleepBtn);
      expect(kill).toHaveBeenCalledWith('agent_1');
      unmount();
    }
  });

  it('hides sleep button for sleeping, error, missing, unassigned, and non-agent views', () => {
    for (const status of ['sleeping', 'error']) {
      const { unmount } = renderCard({
        view: makeAgentView({ agentId: 'agent_1' }),
        api: stubApi({
          agents: [{ id: 'agent_1', name: 'Alpha', status, kind: 'durable', projectId: 'p1' }],
        }),
      });
      expect(screen.queryByTestId('canvas-view-sleep')).not.toBeInTheDocument();
      unmount();
    }

    // Agent missing from store
    const missing = renderCard({
      view: makeAgentView({ agentId: 'agent_missing' }),
      api: stubApi({ agents: [] }),
    });
    expect(screen.queryByTestId('canvas-view-sleep')).not.toBeInTheDocument();
    missing.unmount();

    // Unassigned agent view
    const unassigned = renderCard({
      view: makeAgentView({ agentId: null }),
      api: stubApi({ agents: [] }),
    });
    expect(screen.queryByTestId('canvas-view-sleep')).not.toBeInTheDocument();
    unassigned.unmount();

    // Non-agent views (anchor and plugin)
    const anchor = renderCard({ view: makeAnchorView() });
    expect(screen.queryByTestId('canvas-view-sleep')).not.toBeInTheDocument();
    anchor.unmount();

    const plugin = renderCard({ view: makePluginView() });
    expect(screen.queryByTestId('canvas-view-sleep')).not.toBeInTheDocument();
    plugin.unmount();
  });
});

describe('CanvasViewComponent — plugin widget metadata and registry updates', () => {
  const disposables: Disposable[] = [];

  afterEach(() => {
    act(() => {
      while (disposables.length > 0) {
        disposables.pop()!.dispose();
      }
    });
  });

  it('regenerates displayName via generatePluginWidgetDisplayName when a plugin widget updates metadata', () => {
    function TestBoardWidget({ onUpdateMetadata }: CanvasWidgetComponentProps) {
      return (
        <button
          data-testid="rename-plugin-metadata"
          onClick={() => onUpdateMetadata({ boardName: 'Roadmap' })}
        >
          Rename
        </button>
      );
    }

    disposables.push(
      registerCanvasWidgetType(
        'test-plugin',
        { id: 'board', label: 'Board' },
        {
          id: 'board',
          component: TestBoardWidget,
          generateDisplayName: (meta) => `Board: ${String(meta.boardName ?? 'Untitled')}`,
        },
      ),
    );

    const onUpdate = vi.fn();
    renderCard({ view: makePluginView(), onUpdate });

    fireEvent.click(screen.getByTestId('rename-plugin-metadata'));
    expect(onUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        displayName: 'Board: Roadmap',
        metadata: expect.objectContaining({ boardName: 'Roadmap' }),
      }),
    );
  });

  it('subscribes to widget registry changes and renders plugin view once its widget registers', () => {
    renderCard({ view: makePluginView({ pluginWidgetType: 'plugin:late-plugin:panel', pluginId: 'late-plugin' }) });
    expect(screen.getByText(/is not available/i)).toBeInTheDocument();

    function LatePanel() {
      return <div data-testid="late-panel-ready">Panel Ready</div>;
    }

    act(() => {
      disposables.push(
        registerCanvasWidgetType(
          'late-plugin',
          { id: 'panel', label: 'Panel' },
          { id: 'panel', component: LatePanel },
        ),
      );
    });

    expect(screen.getByTestId('late-panel-ready')).toHaveTextContent('Panel Ready');
  });
});

describe('CanvasWorkspace — zoom view toggle', () => {
  const defaultViewport: Viewport = { panX: 0, panY: 0, zoom: 1 };

  function renderWorkspaceForZoom(zoomedViewId: string | null) {
    const onZoomView = vi.fn();
    const noopFn = vi.fn();
    const views: CanvasView[] = [
      makeAgentView({ id: 'cv_1', displayName: 'One' }),
      makeAgentView({ id: 'cv_2', displayName: 'Two', position: { x: 640, y: 100 } }),
    ];
    render(
      <CanvasWorkspace
        views={views}
        viewport={defaultViewport}
        zoomedViewId={zoomedViewId}
        selectedViewId={null}
        selectedViewIds={[]}
        wireDefinitions={[]}
        onAddWireDefinition={noopFn}
        onRemoveWireDefinition={noopFn}
        onUpdateWireDefinition={noopFn}
        api={stubApi()}
        onViewportChange={noopFn}
        onAddView={noopFn}
        onAddPluginView={noopFn}
        onRemoveView={noopFn}
        onMoveView={noopFn}
        onMoveViews={noopFn}
        onResizeView={noopFn}
        onFocusView={noopFn}
        onUpdateView={noopFn}
        onZoomView={onZoomView}
        onSelectView={noopFn}
        onToggleSelectView={noopFn}
        onSetSelectedViewIds={noopFn}
        onClearSelection={noopFn}
        onRemoveZone={noopFn}
        onUpdateZoneTheme={noopFn}
        minimapAutoHide={false}
        onMinimapAutoHideChange={noopFn}
        elkAlgorithm="layered"
        elkDirection="RIGHT"
        layoutCenterId={null}
        onElkAlgorithmChange={noopFn}
        onElkDirectionChange={noopFn}
        onSetLayoutCenterId={noopFn}
      />,
    );
    return { onZoomView };
  }

  it('toggles zoom on when clicking zoom on an unzoomed view', () => {
    const { onZoomView } = renderWorkspaceForZoom(null);
    const zoomBtn = screen.getByTestId('canvas-view-cv_1').querySelector('[data-testid="canvas-view-zoom"]')!;
    fireEvent.click(zoomBtn);
    expect(onZoomView).toHaveBeenCalledWith('cv_1');
  });

  it('toggles zoom off when clicking zoom on the already-zoomed view', () => {
    const { onZoomView } = renderWorkspaceForZoom('cv_1');
    const zoomBtn = screen.getByTestId('canvas-view-cv_1').querySelector('[data-testid="canvas-view-zoom"]')!;
    fireEvent.click(zoomBtn);
    expect(onZoomView).toHaveBeenCalledWith(null);
  });

  it('switches to another view when clicking zoom on a different view', () => {
    const { onZoomView } = renderWorkspaceForZoom('cv_1');
    const zoomBtn = screen.getByTestId('canvas-view-cv_2').querySelector('[data-testid="canvas-view-zoom"]')!;
    fireEvent.click(zoomBtn);
    expect(onZoomView).toHaveBeenCalledWith('cv_2');
  });
});

describe('CanvasWorkspace — multi-drag and zone-drag visual offsets', () => {
  const defaultViewport: Viewport = { panX: 0, panY: 0, zoom: 1 };

  function renderWorkspaceForDrag(views: CanvasView[], selectedViewIds: string[] = []) {
    const onMoveViews = vi.fn();
    const onClearSelection = vi.fn();
    const noopFn = vi.fn();
    render(
      <CanvasWorkspace
        views={views}
        viewport={defaultViewport}
        zoomedViewId={null}
        selectedViewId={null}
        selectedViewIds={selectedViewIds}
        wireDefinitions={[]}
        onAddWireDefinition={noopFn}
        onRemoveWireDefinition={noopFn}
        onUpdateWireDefinition={noopFn}
        api={stubApi()}
        onViewportChange={noopFn}
        onAddView={noopFn}
        onAddPluginView={noopFn}
        onRemoveView={noopFn}
        onMoveView={noopFn}
        onMoveViews={onMoveViews}
        onResizeView={noopFn}
        onFocusView={noopFn}
        onUpdateView={noopFn}
        onZoomView={noopFn}
        onSelectView={noopFn}
        onToggleSelectView={noopFn}
        onSetSelectedViewIds={noopFn}
        onClearSelection={onClearSelection}
        onRemoveZone={noopFn}
        onUpdateZoneTheme={noopFn}
        minimapAutoHide={false}
        onMinimapAutoHideChange={noopFn}
        elkAlgorithm="layered"
        elkDirection="RIGHT"
        layoutCenterId={null}
        onElkAlgorithmChange={noopFn}
        onElkDirectionChange={noopFn}
        onSetLayoutCenterId={noopFn}
      />,
    );
    return { onMoveViews, onClearSelection };
  }

  it('applies translate dragOffset only to non-primary selected views during multi-drag', () => {
    const views: CanvasView[] = [
      makeAgentView({ id: 'v1', position: { x: 100, y: 100 } }),
      makeAgentView({ id: 'v2', position: { x: 400, y: 100 } }),
      makeAgentView({ id: 'v3', position: { x: 100, y: 400 } }),
    ];
    const { onMoveViews, onClearSelection } = renderWorkspaceForDrag(views, ['v1', 'v2']);

    const card1 = screen.getByTestId('canvas-view-v1');
    const card2 = screen.getByTestId('canvas-view-v2');
    const card3 = screen.getByTestId('canvas-view-v3');
    expect(card1.style.transform).toBe('');
    expect(card2.style.transform).toBe('');
    expect(card3.style.transform).toBe('');

    const titlebar1 = card1.querySelector('[data-testid="canvas-view-titlebar"]')!;
    fireEvent.mouseDown(titlebar1, { button: 0, clientX: 100, clientY: 100 });
    fireEvent.mouseMove(window, { clientX: 150, clientY: 130 });

    // Primary drag view updates left/top directly; non-primary selected view gets dragOffset transform; unselected stays untouched.
    expect(card1.style.transform).toBe('');
    expect(card2.style.transform).toBe('translate(50px, 30px)');
    expect(card3.style.transform).toBe('');

    fireEvent.mouseUp(window, { clientX: 150, clientY: 130 });
    expect(onMoveViews).toHaveBeenCalledTimes(1);
    const moved = onMoveViews.mock.calls[0][0] as Map<string, Position>;
    expect(Array.from(moved.keys()).sort()).toEqual(['v1', 'v2']);
    expect(onClearSelection).toHaveBeenCalledTimes(1);
  });

  it('applies translate dragOffset only to views contained in the dragged zone', () => {
    const zone: ZoneCanvasView = {
      id: 'z1',
      type: 'zone',
      position: { x: 0, y: 0 },
      size: { width: 700, height: 500 },
      title: 'Zone 1',
      displayName: 'Zone 1',
      zIndex: 0,
      metadata: {},
      themeId: 'catppuccin-mocha',
      containedViewIds: ['v1', 'v2'],
    };
    const views: CanvasView[] = [
      zone,
      makeAgentView({ id: 'v1', position: { x: 40, y: 40 } }),
      makeAgentView({ id: 'v2', position: { x: 300, y: 40 } }),
      makeAgentView({ id: 'v3', position: { x: 900, y: 40 } }),
    ];
    const { onMoveViews } = renderWorkspaceForDrag(views);

    fireEvent.mouseDown(screen.getByTestId('zone-drag-handle-z1'), { button: 0, clientX: 100, clientY: 100 });
    fireEvent.mouseMove(window, { clientX: 160, clientY: 140 });

    expect(screen.getByTestId('canvas-view-v1').style.transform).toBe('translate(60px, 40px)');
    expect(screen.getByTestId('canvas-view-v2').style.transform).toBe('translate(60px, 40px)');
    expect(screen.getByTestId('canvas-view-v3').style.transform).toBe('');

    fireEvent.mouseUp(window, { clientX: 160, clientY: 140 });
    expect(onMoveViews).toHaveBeenCalledTimes(1);
    const moved = onMoveViews.mock.calls[0][0] as Map<string, Position>;
    expect(Array.from(moved.keys()).sort()).toEqual(['v1', 'v2', 'z1']);
  });
});
