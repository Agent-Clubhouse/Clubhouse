import { describe, it, expect, vi, beforeEach } from 'vitest';
import React from 'react';
import { render, screen, fireEvent, act } from '@testing-library/react';
import { canvasApi, workspaceProps } from './__test-utils__/canvas-workspace.qa';
import { CanvasWorkspace } from './CanvasWorkspace';
import { CanvasViewComponent } from './CanvasView';
import type { CanvasView } from './canvas-types';

// ── Fixtures ────────────────────────────────────────────────────────────

const baseView: CanvasView = {
  id: 'cv_1',
  type: 'agent',
  title: 'Agent',
  displayName: 'My Agent',
  position: { x: 0, y: 0 },
  size: { width: 480, height: 480 },
  zIndex: 0,
  metadata: {},
  agentId: 'agent_1',
} as CanvasView;

// ── Helpers ─────────────────────────────────────────────────────────────

function renderWorkspace(overrides: Partial<React.ComponentProps<typeof CanvasWorkspace>> = {}) {
  return render(<CanvasWorkspace {...workspaceProps(overrides)} />);
}

// ── Tests: auto-focus & arrow-key panning ────────────────────────────────

describe('canvas keyboard focus', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it('auto-focuses the workspace container on mount', () => {
    renderWorkspace();
    const ws = screen.getByTestId('canvas-workspace');
    expect(document.activeElement).toBe(ws);
  });

  it('pans canvas with arrow keys when no widget is selected', () => {
    const onViewportChange = vi.fn();
    renderWorkspace({ onViewportChange });
    const ws = screen.getByTestId('canvas-workspace');

    fireEvent.keyDown(ws, { key: 'ArrowRight' });

    expect(onViewportChange).toHaveBeenCalledWith(
      expect.objectContaining({ panX: -40 }),
    );
  });

  it('does NOT pan canvas with arrow keys when a widget is selected', () => {
    const onViewportChange = vi.fn();
    renderWorkspace({
      views: [baseView],
      selectedViewId: baseView.id,
      onViewportChange,
    });
    const ws = screen.getByTestId('canvas-workspace');

    fireEvent.keyDown(ws, { key: 'ArrowRight' });

    expect(onViewportChange).not.toHaveBeenCalled();
  });

  it('Escape deselects and returns focus to the workspace', () => {
    const onClearSelection = vi.fn();
    renderWorkspace({
      views: [baseView],
      selectedViewId: baseView.id,
      onClearSelection,
    });
    const ws = screen.getByTestId('canvas-workspace');

    fireEvent.keyDown(ws, { key: 'Escape' });

    expect(onClearSelection).toHaveBeenCalled();
    expect(document.activeElement).toBe(ws);
  });

  it('clicking empty canvas space deselects and focuses the workspace', () => {
    const onSelectView = vi.fn();
    const onClearSelection = vi.fn();
    renderWorkspace({
      views: [baseView],
      selectedViewId: baseView.id,
      onSelectView,
      onClearSelection,
    });
    const ws = screen.getByTestId('canvas-workspace');

    // Simulate clicking empty space (target === currentTarget)
    fireEvent.mouseDown(ws, { button: 0 });

    expect(onSelectView).toHaveBeenCalledWith(null);
    expect(onClearSelection).toHaveBeenCalled();
    expect(document.activeElement).toBe(ws);
  });

  it('workspace regains focus when selectedViewId transitions to null', () => {
    const props = workspaceProps({ views: [baseView] });
    const { rerender } = render(<CanvasWorkspace {...props} selectedViewId={baseView.id} />);

    // Blur the workspace to simulate focus being on a widget's internal element
    const ws = screen.getByTestId('canvas-workspace');
    act(() => { (document.activeElement as HTMLElement)?.blur?.(); });
    expect(document.activeElement).not.toBe(ws);

    // Re-render with selection cleared
    rerender(<CanvasWorkspace {...props} />);

    expect(document.activeElement).toBe(ws);
  });
});

// ── Tests: widget content pointer-events ─────────────────────────────────

describe('canvas view pointer-events', () => {
  function renderView(isSelected: boolean, overrides: Partial<Parameters<typeof CanvasViewComponent>[0]> = {}) {
    return render(
      <CanvasViewComponent
        view={baseView}
        api={canvasApi()}
        isSelected={isSelected}
        onClose={vi.fn()}
        onFocus={vi.fn()}
        onSelect={vi.fn()}
        onToggleSelect={vi.fn()}
        onCenterView={vi.fn()}
        onZoomView={vi.fn()}
        onDragStart={vi.fn()}
        onDragEnd={vi.fn()}
        onResizeEnd={vi.fn()}
        onUpdate={vi.fn()}
        {...overrides}
      />,
    );
  }

  it('does NOT block pointer-events on content area when widget is not selected', () => {
    renderView(false);
    const viewEl = screen.getByTestId(`canvas-view-${baseView.id}`);
    const contentWrapper = viewEl.querySelector('.flex-1.min-h-0.overflow-hidden.rounded-b-lg') as HTMLElement;
    expect(contentWrapper).not.toBeNull();
    // pointer-events should not be set — content is interactive on first click
    expect(contentWrapper.style.pointerEvents).toBe('');
  });

  it('allows pointer-events on content area when widget is selected', () => {
    renderView(true);
    const viewEl = screen.getByTestId(`canvas-view-${baseView.id}`);
    const contentWrapper = viewEl.querySelector('.flex-1.min-h-0.overflow-hidden.rounded-b-lg') as HTMLElement;
    expect(contentWrapper).not.toBeNull();
    expect(contentWrapper.style.pointerEvents).toBe('');
  });

  it('clicking an unselected widget calls onSelect', () => {
    const onSelect = vi.fn();
    renderView(false, { onSelect });

    const viewEl = screen.getByTestId(`canvas-view-${baseView.id}`);
    fireEvent.mouseDown(viewEl, { button: 0 });
    expect(onSelect).toHaveBeenCalled();
  });

  it('first click on content area of unselected widget is not blocked', () => {
    renderView(false);
    const viewEl = screen.getByTestId(`canvas-view-${baseView.id}`);
    const contentWrapper = viewEl.querySelector('.flex-1.min-h-0.overflow-hidden.rounded-b-lg') as HTMLElement;
    expect(contentWrapper).not.toBeNull();
    // Pointer events are never blocked, so interactive elements receive the first click
    expect(window.getComputedStyle(contentWrapper).pointerEvents).not.toBe('none');
  });
});

// ── Tests: GH-1460 — zoomed view overlay hides canvas toolbar ───────────────

describe('canvas zoomed-view toolbar suppression (GH-1460)', () => {
  it('canvas-controls renders when no view is zoomed', () => {
    renderWorkspace({ views: [baseView] });
    expect(screen.getByTestId('canvas-controls')).toBeInTheDocument();
  });

  it('canvas-controls is removed from DOM when a view is zoomed (GH-1460)', () => {
    renderWorkspace({ views: [baseView], zoomedViewId: baseView.id });
    expect(screen.queryByTestId('canvas-controls')).not.toBeInTheDocument();
    expect(screen.getByTestId('canvas-zoom-overlay')).toBeInTheDocument();
  });
});
