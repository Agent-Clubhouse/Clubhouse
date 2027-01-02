import { act, fireEvent, render, screen } from '@testing-library/react';
import { useState } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { CanvasMinimap } from './CanvasMinimap';
import type { CanvasView, Viewport } from './canvas-types';

const view = { id: 'v1', type: 'agent', position: { x: 0, y: 0 }, size: { width: 300, height: 200 }, title: 'A', displayName: 'A', zIndex: 0, metadata: {} } as unknown as CanvasView;
const map = (width: number, height = 500) => (
  <CanvasMinimap views={[view]} viewport={{ panX: 0, panY: 0, zoom: 1 }} containerSize={{ width, height }} selectedViewId={null}
    selectedIds={new Set()} attentionMap={new Map()} onViewportChange={vi.fn()} autoHide={false} onAutoHideChange={vi.fn()} />
);

describe('CanvasMinimap on a small canvas', () => {
  it('starts as a button, opens on request and closes again', () => {
    render(map(533));
    expect(screen.queryByTestId('canvas-minimap')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Show minimap' }));
    expect(screen.getByTestId('minimap-view-v1')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Hide minimap' }));
    expect(screen.queryByTestId('canvas-minimap')).toBeNull();
  });

  it('shows in full with room for it, and comes back when the canvas grows', () => {
    const { rerender } = render(map(533));
    rerender(map(1200));
    expect(screen.getByTestId('canvas-minimap')).toBeInTheDocument();
    expect(screen.getByTestId('minimap-autohide-checkbox')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /minimap/ })).toBeNull();
  });

  it('registers window drag listeners once across an entire minimap viewport drag', () => {
    const emptySelected = new Set<string>();
    const emptyAttention = new Map();
    const containerSize = { width: 1200, height: 800 };
    const views = [view];
    const onAutoHideChange = vi.fn();

    function DragHarness() {
      const [viewport, setViewport] = useState<Viewport>({ panX: 0, panY: 0, zoom: 1 });
      return (
        <CanvasMinimap
          views={views}
          viewport={viewport}
          containerSize={containerSize}
          selectedViewId={null}
          selectedIds={emptySelected}
          attentionMap={emptyAttention}
          onViewportChange={setViewport}
          autoHide={false}
          onAutoHideChange={onAutoHideChange}
        />
      );
    }

    const addSpy = vi.spyOn(window, 'addEventListener');
    const remSpy = vi.spyOn(window, 'removeEventListener');
    try {
      render(<DragHarness />);
      addSpy.mockClear();
      remSpy.mockClear();

      fireEvent.mouseDown(screen.getByTestId('minimap-viewport'), { clientX: 50, clientY: 50 });
      for (let step = 1; step <= 10; step++) {
        act(() => {
          window.dispatchEvent(new MouseEvent('mousemove', { clientX: 50 + step * 5, clientY: 50 + step * 4 }));
        });
      }
      fireEvent.mouseUp(window);

      expect(addSpy.mock.calls.filter((call) => call[0] === 'mousemove')).toHaveLength(1);
      expect(remSpy.mock.calls.filter((call) => call[0] === 'mousemove')).toHaveLength(1);
    } finally {
      addSpy.mockRestore();
      remSpy.mockRestore();
    }
  });
});
