import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { CanvasMinimap } from './CanvasMinimap';
import type { CanvasView } from './canvas-types';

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
});
