import { describe, it, expect, vi, beforeEach } from 'vitest';
import React from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import { canvasApi } from './__test-utils__/canvas-workspace.qa';
import { CanvasViewComponent } from './CanvasView';
import { ANCHOR_HEIGHT, type CanvasView } from './canvas-types';

const { agentRenderCount } = vi.hoisted(() => ({ agentRenderCount: { value: 0 } }));

vi.mock('./AgentCanvasView', () => ({
  AgentCanvasView: (): null => {
    agentRenderCount.value += 1;
    return null;
  },
}));

// ── Fixtures ────────────────────────────────────────────────────────────

const baseView: CanvasView = {
  id: 'cv_zoom_1',
  type: 'agent',
  title: 'Agent',
  displayName: 'Zoom Test',
  position: { x: 100, y: 100 },
  size: { width: 400, height: 300 },
  zIndex: 0,
  metadata: {},
  agentId: 'agent_1',
} as CanvasView;

const noop = () => {};

// ── Tests ────────────────────────────────────────────────────────────────

describe('canvas zoom mouse coordinate adjustment', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    agentRenderCount.value = 0;
  });

  function renderView(zoom: number) {
    return render(
      <div style={{ '--canvas-zoom': zoom } as React.CSSProperties}>
        <CanvasViewComponent
          view={baseView}
          api={canvasApi()}
        isSelected={false}
        onClose={noop}
        onFocus={noop}
        onSelect={noop}
        onToggleSelect={noop}
        onCenterView={noop}
        onZoomView={noop}
        onDragStart={noop}
        onDragEnd={noop}
        onResizeEnd={noop}
        onUpdate={noop}
        />
      </div>,
    );
  }

  it('does not re-render a card when only the wrapper zoom changes', () => {
    const api = canvasApi();
    const rendered = render(
      <div style={{ '--canvas-zoom': 1 } as React.CSSProperties}>
        <CanvasViewComponent
          view={baseView}
          api={api}
          isSelected={false}
          onClose={noop}
          onFocus={noop}
          onSelect={noop}
          onToggleSelect={noop}
          onCenterView={noop}
          onZoomView={noop}
          onDragStart={noop}
          onDragEnd={noop}
          onResizeEnd={noop}
          onUpdate={noop}
        />
      </div>,
    );
    expect(agentRenderCount.value).toBe(1);

    rendered.rerender(
      <div style={{ '--canvas-zoom': 0.5 } as React.CSSProperties}>
        <CanvasViewComponent
          view={baseView}
          api={api}
          isSelected={false}
          onClose={noop}
          onFocus={noop}
          onSelect={noop}
          onToggleSelect={noop}
          onCenterView={noop}
          onZoomView={noop}
          onDragStart={noop}
          onDragEnd={noop}
          onResizeEnd={noop}
          onUpdate={noop}
        />
      </div>,
    );

    expect(agentRenderCount.value).toBe(1);
  });

  /**
   * Helper: dispatch a MouseEvent on a target element and return the
   * clientX/clientY that downstream listeners would see.  We add a
   * bubble-phase listener (which fires AFTER the capture-phase adjuster)
   * to read the final property values.
   */
  function dispatchAndCapture(
    target: Element,
    type: string,
    clientX: number,
    clientY: number,
  ): { clientX: number; clientY: number } {
    const result = { clientX: 0, clientY: 0 };

    // Bubble-phase listener reads the (possibly overridden) values
    const listener = (e: Event) => {
      const me = e as MouseEvent;
      result.clientX = me.clientX;
      result.clientY = me.clientY;
    };
    target.addEventListener(type, listener, false);

    const event = new MouseEvent(type, {
      clientX,
      clientY,
      bubbles: true,
      cancelable: true,
    });
    target.dispatchEvent(event);

    target.removeEventListener(type, listener, false);
    return result;
  }

  it('does not adjust mouse coordinates at zoom = 1', () => {
    const { container } = renderView(1);
    const contentArea = container.querySelector('.flex-1.min-h-0.overflow-hidden');
    expect(contentArea).toBeTruthy();

    // Mock getBoundingClientRect on the content area
    vi.spyOn(contentArea!, 'getBoundingClientRect').mockReturnValue({
      left: 100,
      top: 50,
      right: 500,
      bottom: 350,
      width: 400,
      height: 300,
      x: 100,
      y: 50,
      toJSON: () => {},
    });

    const captured = dispatchAndCapture(contentArea!, 'mousedown', 300, 200);
    expect(captured.clientX).toBe(300);
    expect(captured.clientY).toBe(200);
  });

  it('adjusts mouse coordinates at zoom < 1 (e.g. 0.5)', () => {
    const { container } = renderView(0.5);
    const contentArea = container.querySelector('.flex-1.min-h-0.overflow-hidden');
    expect(contentArea).toBeTruthy();

    // At zoom 0.5 the element's visual bounds are scaled:
    // layout (100,50)→(500,350) → visual (50,25)→(250,175)
    // getBoundingClientRect returns the scaled visual bounds.
    vi.spyOn(contentArea!, 'getBoundingClientRect').mockReturnValue({
      left: 50,
      top: 25,
      right: 250,
      bottom: 175,
      width: 200,
      height: 150,
      x: 50,
      y: 25,
      toJSON: () => {},
    });

    // Click at screen position (150, 100) which is offset (100, 75) from visual left/top.
    // Adjusted: left + offset/zoom = 50 + 100/0.5 = 250, 25 + 75/0.5 = 175
    const captured = dispatchAndCapture(contentArea!, 'mousedown', 150, 100);
    expect(captured.clientX).toBe(250);
    expect(captured.clientY).toBe(175);
  });

  it('adjusts mouse coordinates at zoom > 1 (e.g. 2.0)', () => {
    const { container } = renderView(2);
    const contentArea = container.querySelector('.flex-1.min-h-0.overflow-hidden');
    expect(contentArea).toBeTruthy();

    // At zoom 2 the visual bounds are doubled:
    // layout (100,50)→(500,350) → visual (200,100)→(1000,700)
    vi.spyOn(contentArea!, 'getBoundingClientRect').mockReturnValue({
      left: 200,
      top: 100,
      right: 1000,
      bottom: 700,
      width: 800,
      height: 600,
      x: 200,
      y: 100,
      toJSON: () => {},
    });

    // Click at screen (600, 400) → offset (400, 300) from visual left/top.
    // Adjusted: 200 + 400/2 = 400, 100 + 300/2 = 250
    const captured = dispatchAndCapture(contentArea!, 'mousedown', 600, 400);
    expect(captured.clientX).toBe(400);
    expect(captured.clientY).toBe(250);
  });

  it('adjusts all mouse event types', () => {
    const { container } = renderView(0.5);
    const contentArea = container.querySelector('.flex-1.min-h-0.overflow-hidden');
    expect(contentArea).toBeTruthy();

    vi.spyOn(contentArea!, 'getBoundingClientRect').mockReturnValue({
      left: 50,
      top: 25,
      right: 250,
      bottom: 175,
      width: 200,
      height: 150,
      x: 50,
      y: 25,
      toJSON: () => {},
    });

    const eventTypes = ['mousedown', 'mouseup', 'mousemove', 'click', 'dblclick', 'contextmenu'];
    for (const type of eventTypes) {
      const captured = dispatchAndCapture(contentArea!, type, 150, 100);
      expect(captured.clientX).toBe(250);
      expect(captured.clientY).toBe(175);
    }
  });

  it('adjusts coordinates on child elements (events bubble up)', () => {
    const { container } = renderView(0.75);
    const contentArea = container.querySelector('.flex-1.min-h-0.overflow-hidden');
    expect(contentArea).toBeTruthy();

    // At zoom 0.75: visual bounds scaled
    vi.spyOn(contentArea!, 'getBoundingClientRect').mockReturnValue({
      left: 75,
      top: 37.5,
      right: 375,
      bottom: 262.5,
      width: 300,
      height: 225,
      x: 75,
      y: 37.5,
      toJSON: () => {},
    });

    // Create a child element to dispatch from — simulates xterm.js's screen element
    const child = document.createElement('div');
    contentArea!.appendChild(child);

    // Click at (225, 150) → offset from content area (150, 112.5)
    // Adjusted: 75 + 150/0.75 = 275, 37.5 + 112.5/0.75 = 187.5
    const captured = dispatchAndCapture(child, 'mousedown', 225, 150);
    expect(captured.clientX).toBe(275);
    expect(captured.clientY).toBe(187.5);

    contentArea!.removeChild(child);
  });
});

describe('anchor drag and resize at canvas zoom', () => {
  const position = { x: 100, y: 100 };

  function renderAnchor(zoom: number, autoCollapse = false) {
    const onDragEnd = vi.fn();
    const onResizeEnd = vi.fn();
    const view = {
      id: 'cv_anchor_1',
      type: 'anchor',
      title: 'Anchor',
      displayName: 'Anchor',
      label: 'Anchor',
      position,
      size: { width: 400, height: ANCHOR_HEIGHT },
      zIndex: 0,
      metadata: {},
      autoCollapse,
    } as CanvasView;
    const api = canvasApi();
    const tree = (z: number) => (
      <div style={{ '--canvas-zoom': z } as React.CSSProperties}>
        <CanvasViewComponent
          view={view}
          api={api}
          isSelected={false}
          onClose={noop}
          onFocus={noop}
          onSelect={noop}
          onToggleSelect={noop}
          onCenterView={noop}
          onZoomView={noop}
          onDragStart={noop}
          onDragEnd={onDragEnd}
          onResizeEnd={onResizeEnd}
          onUpdate={noop}
        />
      </div>
    );
    const { rerender } = render(tree(zoom));
    return {
      onDragEnd,
      onResizeEnd,
      setZoom: (z: number) => rerender(tree(z)),
      frame: screen.getByTestId('canvas-view-cv_anchor_1'),
    };
  }

  // A 60 x 30 screen px drag moves 60 / zoom by 30 / zoom canvas px.
  it.each([
    { zoom: 0.5, autoCollapse: false, end: { x: 220, y: 160 } },
    { zoom: 0.5, autoCollapse: true, end: { x: 220, y: 160 } },
    { zoom: 2, autoCollapse: false, end: { x: 130, y: 115 } },
    { zoom: 2, autoCollapse: true, end: { x: 130, y: 115 } },
  ])('drags with the pointer at zoom $zoom (autoCollapse: $autoCollapse)', ({ zoom, autoCollapse, end }) => {
    const { frame, onDragEnd } = renderAnchor(zoom, autoCollapse);
    expect(frame.hasAttribute('data-collapsed')).toBe(autoCollapse);

    fireEvent.mouseDown(screen.getByTestId('canvas-view-titlebar'), { button: 0, clientX: 300, clientY: 200 });
    fireEvent.mouseMove(window, { clientX: 360, clientY: 230 });
    expect(frame.style.left).toBe(`${end.x}px`);
    expect(frame.style.top).toBe(`${end.y}px`);

    fireEvent.mouseUp(window);
    expect(onDragEnd).toHaveBeenCalledExactlyOnceWith(end);
  });

  it('uses the live zoom when it changes mid-drag', () => {
    const { onDragEnd, setZoom } = renderAnchor(2);
    fireEvent.mouseDown(screen.getByTestId('canvas-view-titlebar'), { button: 0, clientX: 300, clientY: 200 });
    fireEvent.mouseMove(window, { clientX: 360, clientY: 230 });
    setZoom(0.5);
    fireEvent.mouseMove(window, { clientX: 360, clientY: 230 });
    fireEvent.mouseUp(window);
    expect(onDragEnd).toHaveBeenCalledExactlyOnceWith({ x: 220, y: 160 });
  });

  it.each([
    { zoom: 0.5, direction: 'e', width: 520, x: 100 },
    { zoom: 0.5, direction: 'w', width: 280, x: 220 },
    { zoom: 2, direction: 'e', width: 430, x: 100 },
    { zoom: 2, direction: 'w', width: 370, x: 130 },
  ])('resizes $direction with the pointer at zoom $zoom', ({ zoom, direction, width, x }) => {
    const { frame, onResizeEnd } = renderAnchor(zoom);
    fireEvent.mouseDown(screen.getByTestId(`canvas-view-resize-${direction}`), { button: 0, clientX: 300, clientY: 200 });
    fireEvent.mouseMove(window, { clientX: 360, clientY: 230 });
    expect(frame.style.width).toBe(`${width}px`);
    expect(frame.style.left).toBe(`${x}px`);
    expect(frame.style.height).toBe(`${ANCHOR_HEIGHT}px`);

    fireEvent.mouseUp(window);
    expect(onResizeEnd).toHaveBeenCalledExactlyOnceWith({ width, height: ANCHOR_HEIGHT }, { x, y: position.y });
  });
});
