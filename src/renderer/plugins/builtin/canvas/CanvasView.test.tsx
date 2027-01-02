import React from 'react';
import { render, screen, fireEvent, act } from '@testing-library/react';
import { describe, it, expect, vi, afterEach } from 'vitest';

vi.mock('./AgentCanvasView', () => ({
  AgentCanvasView: () => <div data-testid="agent-canvas-view-stub" />,
}));

import { canvasApi, workspaceProps, type CanvasAgent } from './__test-utils__/canvas-workspace.qa';
import { CanvasViewComponent } from './CanvasView';
import type { ResizeDirection } from './ResizeHandles';
import { CanvasAttentionIndicators } from './CanvasAttentionIndicators';
import { CanvasWorkspace } from './CanvasWorkspace';
import * as minimap from './canvas-minimap';
import {
  MIN_VIEW_WIDTH,
  MIN_VIEW_HEIGHT,
  type AgentCanvasView,
  type AnchorCanvasView,
  type CanvasView,
  type CanvasViewAttentionLevel,
  type PluginCanvasView,
  type Position,
  type Size,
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
  agents?: CanvasAgent[];
  kill?: PluginAPI['agents']['kill'];
} = {}): PluginAPI {
  const api = canvasApi({ listAgents: () => options.agents ?? [] });
  api.agents.kill = options.kill ?? vi.fn(async () => {});
  return api;
}

function renderCard(options: {
  view?: CanvasView;
  api?: PluginAPI;
  attentionLevel?: CanvasViewAttentionLevel;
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
      attentionLevel={options.attentionLevel}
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
    renderCard({ attentionLevel: 'warning' });
    const card = screen.getByTestId('canvas-view-cv_1');
    expect(card).toHaveAttribute('data-attention', 'warning');
    expect(card.className).toContain('border-ctp-warning');
    expect(card.className).not.toContain('animate-pulse');
    expect(screen.getByTestId('canvas-view-attention')).toHaveTextContent('Needs you');
  });

  it('shows error border and "Error" label for error attention', () => {
    renderCard({ attentionLevel: 'error' });
    const card = screen.getByTestId('canvas-view-cv_1');
    expect(card).toHaveAttribute('data-attention', 'error');
    expect(card.className).toContain('border-ctp-error');
    expect(screen.getByTestId('canvas-view-attention')).toHaveTextContent('Error');
  });

  it('uses neutral border and hides the badge without attention', () => {
    renderCard();
    const card = screen.getByTestId('canvas-view-cv_1');
    expect(card).not.toHaveAttribute('data-attention');
    expect(card.className).toContain('border-surface-2');
    expect(screen.queryByTestId('canvas-view-attention')).not.toBeInTheDocument();
  });
});

describe('CanvasViewComponent — sleep button', () => {
  it('shows sleep button for running and creating agents and kills agent on click', () => {
    for (const status of ['running', 'creating'] as const) {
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
    for (const status of ['sleeping', 'error'] as const) {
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
  function renderWorkspaceForZoom(zoomedViewId: string | null) {
    const onZoomView = vi.fn();
    const views: CanvasView[] = [
      makeAgentView({ id: 'cv_1', displayName: 'One' }),
      makeAgentView({ id: 'cv_2', displayName: 'Two', position: { x: 640, y: 100 } }),
    ];
    render(<CanvasWorkspace {...workspaceProps({ api: stubApi(), views, zoomedViewId, onZoomView })} />);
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

describe('CanvasWorkspace — off-screen attention', () => {
  it('reuses a corner bubble until its position changes', () => {
    const message = vi.fn(() => 'Error');
    const view = makeAgentView({ position: { x: 2000, y: 2000 } });
    const alert = { level: 'error' as const, viewId: view.id, get message() { return message(); } };
    const props = {
      views: [view], attentionMap: new Map([[view.id, alert]]),
      containerSize: { width: 800, height: 600 }, onNavigate: noop,
    };
    const pan = (panY: number) => <CanvasAttentionIndicators {...props} viewport={{ panX: 0, panY, zoom: 1 }} />;
    const { rerender } = render(pan(0));
    const bubble = screen.getByTestId('canvas-offscreen-cv_1');
    expect(bubble.style.top).toBe('592px');
    expect(message).toHaveBeenCalled();
    message.mockClear();
    rerender(pan(-50));
    expect(message).not.toHaveBeenCalled();
    rerender(pan(-2000));
    expect(bubble.style.top).toBe('240px');
    expect(message).toHaveBeenCalled();
  });

  it('pans without searching the board for each alert and keeps navigation and messages live', () => {
    let reads = 0;
    const views = Array.from({ length: 48 }, (_, i) => ({
      ...makeAgentView({ agentId: 'agent-' + i }),
      get id() { reads++; return 'view-' + i; },
    }));
    const props = workspaceProps({ views });
    let notify: () => void;
    props.api.agents.onAnyChange = listener => {
      notify = listener;
      return { dispose: noop };
    };
    props.api.agents.getDetailedStatus = () => ({ state: 'tool_error', message: 'Error' });
    const { rerender } = render(<CanvasWorkspace {...props} />);
    const button = screen.getByTestId('canvas-offscreen-view-47');
    const left = button.style.left;
    const viewport = { zoom: 1, panX: -1000, panY: 0 };
    reads = 0;
    rerender(<CanvasWorkspace {...props} viewport={viewport} />);
    expect(reads).toBeLessThan(views.length * 16);
    expect(button.style.left).not.toBe(left);

    const onFocusView = vi.fn();
    rerender(<CanvasWorkspace {...props} viewport={viewport} onFocusView={onFocusView} />);
    fireEvent.click(button);
    expect(props.onFocusView).not.toHaveBeenCalled();
    expect(onFocusView).toHaveBeenCalledWith('view-47');
    props.api.agents.getDetailedStatus = () => ({ state: 'tool_error', message: 'Updated' });
    act(() => notify());
    expect(button.title).toBe('Updated');

    const moved = views.map(v => ({ ...v, position: { x: 900, y: -100 } }));
    rerender(<CanvasWorkspace {...props} views={moved} viewport={viewport} />);
    expect(screen.queryByTestId('canvas-offscreen-view-47')).toBeNull();
  });
});

describe('CanvasWorkspace — minimap', () => {
  it('updates only the minimap marker on a pan inside the board and reprojects when bounds change', () => {
    const project = vi.spyOn(minimap, 'canvasToMinimap');
    const views = [makeAgentView({ id: 'a' }), makeAgentView({ id: 'b', position: { x: 800, y: 100 } })];
    const props = workspaceProps({ views, selectedViewIds: ['b'] });
    const { rerender } = render(<CanvasWorkspace {...props} />);
    const box = screen.getByTestId('minimap-view-b');
    const marker = screen.getByTestId('minimap-viewport');
    const before = marker.style.left;
    const selected = box.style.backgroundColor;
    expect(selected).toContain('--ctp-accent');
    project.mockClear();
    rerender(<CanvasWorkspace {...props} viewport={{ zoom: 1, panX: -40, panY: 0 }} />);
    expect(marker.style.left).not.toBe(before);
    expect(project).toHaveBeenCalledTimes(1);

    rerender(<CanvasWorkspace {...props} selectedViewIds={['a']} />);
    expect(box.style.backgroundColor).not.toBe(selected);
    expect(screen.getByTestId('minimap-view-a').style.backgroundColor).toBe(selected);
    rerender(<CanvasWorkspace {...props} />);
    expect(screen.getByTestId('minimap-view-a').style.backgroundColor).not.toBe(selected);
    rerender(<CanvasWorkspace {...props} selectedViewId="a" />);
    expect(screen.getByTestId('minimap-view-a').style.backgroundColor).toBe(selected);
    const left = box.style.left;
    rerender(<CanvasWorkspace {...props} selectedViewId="a" viewport={{ zoom: 1, panX: -5000, panY: 0 }} />);
    expect(box.style.left).not.toBe(left);
  });

  it('refreshes a selected minimap box when only its attention changes', () => {
    const props = workspaceProps({ views: [makeAgentView()], selectedViewId: 'cv_1' });
    let notify: () => void;
    props.api.agents.onAnyChange = listener => {
      notify = listener;
      return { dispose: noop };
    };
    render(<CanvasWorkspace {...props} />);
    const box = screen.getByTestId('minimap-view-cv_1');
    expect(box.style.backgroundColor).toContain('--ctp-accent');
    props.api.agents.getDetailedStatus = () => ({ state: 'tool_error', message: 'Error' });
    act(() => notify());
    expect(box.style.backgroundColor).toContain('--ctp-error');
  });
});

describe('CanvasWorkspace — multi-drag and zone-drag visual offsets', () => {
  function renderWorkspaceForDrag(views: CanvasView[], selectedViewIds: string[] = []) {
    const onMoveViews = vi.fn();
    const onClearSelection = vi.fn();
    const props = workspaceProps({ api: stubApi(), views, selectedViewIds, onMoveViews, onClearSelection });
    render(<CanvasWorkspace {...props} />);
    return { onMoveViews, onClearSelection };
  }

  it('applies translate dragOffset only to non-primary selected views during multi-drag', () => {
    const views: CanvasView[] = [
      makeAgentView({ id: 'v1', position: { x: 100, y: 100 } }),
      makeAgentView({ id: 'v2', position: { x: 400, y: 100 } }),
      makeAgentView({ id: 'v3', position: { x: 100, y: 400 } }),
    ];
    const selected = ['v1', 'v2'];
    const scan = vi.spyOn(selected, 'includes');
    const { onMoveViews, onClearSelection } = renderWorkspaceForDrag(views, selected);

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
    expect(scan).not.toHaveBeenCalled();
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
    const onMoveViews = vi.fn();
    const props = workspaceProps({ api: stubApi(), views, onMoveViews });
    const { rerender } = render(<CanvasWorkspace {...props} />);

    fireEvent.mouseDown(screen.getByTestId('zone-drag-handle-z1'), { button: 0, clientX: 100, clientY: 100 });
    fireEvent.mouseMove(window, { clientX: 160, clientY: 140 });

    expect(screen.getByTestId('canvas-view-v1').style.transform).toBe('translate(60px, 40px)');
    expect(screen.getByTestId('canvas-view-v2').style.transform).toBe('translate(60px, 40px)');
    expect(screen.getByTestId('canvas-view-v3').style.transform).toBe('');

    // The next board snapshot changes membership, but the current drag keeps its original set.
    rerender(<CanvasWorkspace {...props} views={[{ ...zone, containedViewIds: ['v3'] }, ...views.slice(1)]} />);
    fireEvent.mouseMove(window, { clientX: 180, clientY: 140 });
    expect(screen.getByTestId('canvas-view-v1').style.transform).toBe('translate(80px, 40px)');
    expect(screen.getByTestId('canvas-view-v3').style.transform).toBe('');

    fireEvent.mouseUp(window, { clientX: 160, clientY: 140 });
    expect(onMoveViews).toHaveBeenCalledTimes(1);
    const moved = onMoveViews.mock.calls[0][0] as Map<string, Position>;
    expect(Array.from(moved.keys()).sort()).toEqual(['v1', 'v2', 'z1']);
  });

  it('registers resize window listeners once across multi-frame card resizes and commits final geometry', () => {
    const onResizeEnd = vi.fn();
    const view = makeAgentView({ position: { x: 100, y: 100 }, size: { width: 480, height: 480 } });
    const { container } = render(
      <CanvasViewComponent
        view={view}
        api={stubApi()}
        isSelected={true}
        onClose={noop}
        onFocus={noop}
        onSelect={noop}
        onToggleSelect={noop}
        onCenterView={noop}
        onZoomView={noop}
        onDragStart={noop}
        onDragEnd={noop}
        onResizeEnd={onResizeEnd}
        onUpdate={noop}
      />,
    );

    const handle = container.querySelector('[data-testid="canvas-view-resize-se"]')!;
    const addSpy = vi.spyOn(window, 'addEventListener');
    addSpy.mockClear();

    fireEvent.mouseDown(handle, { button: 0, clientX: 580, clientY: 580 });
    for (let i = 1; i <= 10; i++) {
      act(() => {
        window.dispatchEvent(new MouseEvent('mousemove', { clientX: 580 + i * 10, clientY: 580 + i * 5 }));
      });
    }
    act(() => {
      window.dispatchEvent(new MouseEvent('mouseup'));
    });

    const moveAdds = addSpy.mock.calls.filter(([type]) => type === 'mousemove').length;
    expect(moveAdds).toBe(1);
    expect(onResizeEnd).toHaveBeenCalledTimes(1);
    expect(onResizeEnd).toHaveBeenCalledWith({ width: 580, height: 530 }, { x: 100, y: 100 });
    addSpy.mockRestore();
  });

  it('registers lasso selection window listeners once across multi-frame drags and selects enclosed views', () => {
    const onSetSelectedViewIds = vi.fn();
    const views: CanvasView[] = [
      makeAgentView({ id: 'v1', position: { x: 50, y: 50 }, size: { width: 100, height: 100 } }),
      makeAgentView({ id: 'v2', position: { x: 500, y: 500 }, size: { width: 100, height: 100 } }),
    ];
    const props = workspaceProps({ api: stubApi(), views, onSetSelectedViewIds });
    render(<CanvasWorkspace {...props} />);
    const workspace = screen.getByTestId('canvas-workspace');
    vi.spyOn(workspace, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 1000, 1000));

    const addSpy = vi.spyOn(window, 'addEventListener');
    addSpy.mockClear();

    fireEvent.mouseDown(workspace, { button: 0, clientX: 10, clientY: 10 });
    for (let i = 1; i <= 10; i++) {
      act(() => {
        window.dispatchEvent(new MouseEvent('mousemove', { clientX: 10 + i * 20, clientY: 10 + i * 20 }));
      });
    }
    act(() => {
      window.dispatchEvent(new MouseEvent('mouseup'));
    });

    const moveAdds = addSpy.mock.calls.filter(([type]) => type === 'mousemove').length;
    expect(moveAdds).toBe(1);
    expect(onSetSelectedViewIds).toHaveBeenCalledWith(['v1']);
    addSpy.mockRestore();
  });
});
