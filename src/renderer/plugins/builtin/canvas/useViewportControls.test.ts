import { describe, it, expect, vi } from 'vitest';
import { renderHook } from '@testing-library/react';
import type React from 'react';
import { useViewportControls, type ViewportControlsOptions } from './useViewportControls';

function setup() {
  const onViewportChange = vi.fn();
  const { result } = renderHook(() => useViewportControls({
    viewport: { panX: 0, panY: 0, zoom: 1 },
    views: [],
    wireDefinitions: [],
    selectedViewId: null,
    layoutCenterId: null,
    onViewportChange,
    onMoveViews: vi.fn(),
    onUpdateWireDefinition: vi.fn(),
  }, { current: document.createElement('div') }));
  return { result, onViewportChange };
}

function keyEvent(key: string, target: EventTarget, defaultPrevented = false) {
  return { key, target, defaultPrevented, preventDefault: vi.fn() } as unknown as React.KeyboardEvent;
}

describe('useViewportControls keyboard', () => {
  it('pans with the arrow keys on the canvas', () => {
    const { result, onViewportChange } = setup();
    result.current.handleKeyDown(keyEvent('ArrowLeft', document.createElement('div')), null, [], vi.fn());
    expect(onViewportChange).toHaveBeenCalled();
  });

  it.each([
    ['a chat composer', () => document.createElement('textarea')],
    ['an input', () => document.createElement('input')],
    ['an editable element', () => Object.assign(document.createElement('div'), { contentEditable: 'true' })],
  ])('ignores arrows and Escape typed into %s', (_name, make) => {
    const { result, onViewportChange } = setup();
    const target = make();
    // jsdom doesn't compute isContentEditable from contentEditable.
    if (target instanceof HTMLDivElement) Object.defineProperty(target, 'isContentEditable', { value: true });
    const clear = vi.fn();
    result.current.handleKeyDown(keyEvent('ArrowLeft', target), null, [], clear);
    result.current.handleKeyDown(keyEvent('Escape', target), 'view-1', ['view-1'], clear);
    expect(onViewportChange).not.toHaveBeenCalled();
    expect(clear).not.toHaveBeenCalled();
  });

  it('ignores arrows a menu already handled (the context menu moving its highlight)', () => {
    const { result, onViewportChange } = setup();
    const clear = vi.fn();
    for (const key of ['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown']) {
      result.current.handleKeyDown(keyEvent(key, document.createElement('button'), true), null, [], clear);
    }
    result.current.handleKeyDown(keyEvent('Escape', document.createElement('button'), true), 'view-1', ['view-1'], clear);
    expect(onViewportChange).not.toHaveBeenCalled();
    expect(clear).not.toHaveBeenCalled();
  });

  it('clears selection on Escape when a view is selected and does nothing when nothing is selected', () => {
    const { result } = setup();
    const clear = vi.fn();

    result.current.handleKeyDown(keyEvent('Escape', document.createElement('div')), null, [], clear);
    expect(clear).not.toHaveBeenCalled();

    result.current.handleKeyDown(keyEvent('Escape', document.createElement('div')), 'view-1', [], clear);
    expect(clear).toHaveBeenCalledTimes(1);

    result.current.handleKeyDown(keyEvent('Escape', document.createElement('div')), null, ['view-1', 'view-2'], clear);
    expect(clear).toHaveBeenCalledTimes(2);
  });

  it('does not pan with arrow keys while a view is selected', () => {
    const { result, onViewportChange } = setup();
    result.current.handleKeyDown(keyEvent('ArrowRight', document.createElement('div')), 'view-1', ['view-1'], vi.fn());
    expect(onViewportChange).not.toHaveBeenCalled();
  });
});

describe('useViewportControls search focus and pan ref', () => {
  it('centers on target view and invokes onFocusView in handleSearchSelect, ignoring unknown view IDs', () => {
    const onViewportChange = vi.fn();
    const onFocusView = vi.fn();
    const container = document.createElement('div');
    container.getBoundingClientRect = () => ({ left: 0, top: 0, width: 1000, height: 800, right: 1000, bottom: 800, x: 0, y: 0, toJSON() {} });
    const views: ViewportControlsOptions['views'] = [{
      id: 'v1',
      type: 'agent',
      position: { x: 600, y: 500 },
      size: { width: 200, height: 200 },
      title: 'Agent',
      displayName: 'Agent',
      zIndex: 1,
      metadata: {},
      agentId: null,
    }];

    const { result } = renderHook(() => useViewportControls({
      viewport: { panX: 0, panY: 0, zoom: 1 },
      views,
      wireDefinitions: [],
      selectedViewId: null,
      layoutCenterId: null,
      onViewportChange,
      onMoveViews: vi.fn(),
      onUpdateWireDefinition: vi.fn(),
      onFocusView,
    }, { current: container }));

    expect(result.current.panStartRef).toEqual({ current: { x: 0, y: 0, panX: 0, panY: 0 } });

    result.current.handleSearchSelect('unknown');
    expect(onViewportChange).not.toHaveBeenCalled();
    expect(onFocusView).not.toHaveBeenCalled();

    result.current.handleSearchSelect('v1');
    expect(onViewportChange).toHaveBeenCalledWith({ panX: -200, panY: -200, zoom: 1 });
    expect(onFocusView).toHaveBeenCalledWith('v1');
  });
});
