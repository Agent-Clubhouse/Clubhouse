import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import type React from 'react';
import { useCanvasContextMenu } from './useCanvasContextMenu';

function setup() {
  return renderHook(() => useCanvasContextMenu({
    viewport: { panX: 0, panY: 0, zoom: 1 },
    containerRef: { current: document.createElement('div') },
    layoutCenterId: null,
    onAddView: vi.fn(), onAddPluginView: vi.fn(), onSetLayoutCenterId: vi.fn(),
  })).result;
}
function event(target: Element, defaultPrevented = false) {
  const nativeEvent = new MouseEvent('contextmenu', { clientX: 12, clientY: 20 });
  Object.defineProperty(nativeEvent, 'target', { value: target });
  return { target, nativeEvent, defaultPrevented, clientX: 12, clientY: 20,
    preventDefault: vi.fn(), stopPropagation: vi.fn() } as unknown as React.MouseEvent;
}
afterEach(() => { document.body.innerHTML = ''; document.getSelection()?.removeAllRanges(); });
describe('canvas content context menu boundary', () => {
  it.each(['link', 'image', 'selection', 'input'])('lets %s copy actions reach the native fallback', (kind) => {
    document.body.innerHTML = '<div data-testid="canvas-view-content"><a href="https://example.com">link</a><img src="https://example.com/a.png"><p>selected text</p><input></div>';
    const target = document.querySelector({ link: 'a', image: 'img', selection: 'p', input: 'input' }[kind]!)!;
    if (kind === 'image') Object.defineProperties(target, { complete: { value: true }, naturalWidth: { value: 100 } });
    if (kind === 'selection') {
      const range = document.createRange(); range.selectNodeContents(target); document.getSelection()!.addRange(range);
    }
    const result = setup(); const e = event(target);
    act(() => result.current.handleViewContextMenu('view', e));
    expect(e.preventDefault).not.toHaveBeenCalled(); expect(e.stopPropagation).not.toHaveBeenCalled();
    expect(result.current.viewContextMenu).toBeNull();
  });
  it('yields for a loaded local image even though the canvas rescales the event point', () => {
    document.body.innerHTML = '<div data-testid="canvas-view-content"><img src="data:image/png;base64,AA=="></div>';
    const img = document.querySelector('img')!;
    Object.defineProperties(img, { complete: { value: true }, naturalWidth: { value: 100 } });
    const result = setup(); const e = event(img);
    act(() => result.current.handleViewContextMenu('view', e));
    expect(e.preventDefault).not.toHaveBeenCalled(); expect(result.current.viewContextMenu).toBeNull();
  });
  it('keeps the view menu when the only selection is in another panel', () => {
    document.body.innerHTML = '<p id="elsewhere">chat text</p><div data-testid="canvas-view-content"><div id="empty"></div></div>';
    const range = document.createRange(); range.selectNodeContents(document.querySelector('#elsewhere')!); document.getSelection()!.addRange(range);
    const result = setup(); const e = event(document.querySelector('#empty')!);
    act(() => result.current.handleViewContextMenu('view', e));
    expect(e.preventDefault).toHaveBeenCalledOnce(); expect(result.current.viewContextMenu).toEqual({ viewId: 'view', x: 12, y: 20 });
  });
  it('keeps the frame menu and unselected empty content menu', () => {
    const result = setup(); const e = event(document.createElement('div'));
    act(() => result.current.handleViewContextMenu('view', e));
    expect(e.preventDefault).toHaveBeenCalledOnce();
    expect(result.current.viewContextMenu).toEqual({ viewId: 'view', x: 12, y: 20 });
  });
  it('does not replace a menu already claimed by an editor', () => {
    const result = setup(); const e = event(document.createElement('div'), true);
    act(() => result.current.handleViewContextMenu('view', e));
    expect(e.preventDefault).not.toHaveBeenCalled(); expect(result.current.viewContextMenu).toBeNull();
  });
});

describe('useCanvasContextMenu actions and layout center', () => {
  it('opens canvas menu only on container background (ignoring child clicks) and dispatches builtin and plugin selections', () => {
    const container = document.createElement('div');
    container.getBoundingClientRect = () => ({ left: 100, top: 50, width: 800, height: 600, right: 900, bottom: 650, x: 100, y: 50, toJSON() {} });
    const onAddView = vi.fn();
    const onAddPluginView = vi.fn();
    const { result } = renderHook(() => useCanvasContextMenu({
      viewport: { panX: 10, panY: 20, zoom: 1 },
      containerRef: { current: container },
      layoutCenterId: null,
      onAddView,
      onAddPluginView,
      onSetLayoutCenterId: vi.fn(),
    }));

    // Child event must be ignored (e.target !== e.currentTarget)
    const child = document.createElement('span');
    act(() => result.current.handleContextMenu({
      target: child,
      currentTarget: container,
      clientX: 200,
      clientY: 150,
      preventDefault: vi.fn(),
    } as unknown as React.MouseEvent));
    expect(result.current.contextMenu).toBeNull();

    // Background event opens menu with canvas coordinates
    const preventDefault = vi.fn();
    act(() => result.current.handleContextMenu({
      target: container,
      currentTarget: container,
      clientX: 200,
      clientY: 150,
      preventDefault,
    } as unknown as React.MouseEvent));
    expect(preventDefault).toHaveBeenCalledTimes(1);
    expect(result.current.contextMenu).toEqual({ x: 200, y: 150, canvasX: 90, canvasY: 80 });

    // Builtin action dispatches onAddView and clears menu
    act(() => result.current.handleContextMenuAction({ kind: 'builtin', type: 'agent' }));
    expect(onAddView).toHaveBeenCalledWith('agent', { x: 90, y: 80 });
    expect(result.current.contextMenu).toBeNull();

    // Re-open and dispatch plugin action
    act(() => result.current.handleContextMenu({
      target: container,
      currentTarget: container,
      clientX: 220,
      clientY: 170,
      preventDefault: vi.fn(),
    } as unknown as React.MouseEvent));
    act(() => result.current.handleContextMenuAction({
      kind: 'plugin',
      pluginId: 'browser',
      qualifiedType: 'plugin:browser:webview',
      label: 'Browser',
      defaultSize: { width: 640, height: 480 },
    }));
    expect(onAddPluginView).toHaveBeenCalledWith(
      'browser',
      'plugin:browser:webview',
      'Browser',
      { x: 110, y: 100 },
      { width: 640, height: 480 },
    );
    expect(result.current.contextMenu).toBeNull();
  });

  it('toggles layout center and centers view while dismissing the view menu', () => {
    const onSetLayoutCenterId = vi.fn();
    const { result, rerender } = renderHook(
      ({ layoutCenterId }: { layoutCenterId: string | null }) => useCanvasContextMenu({
        viewport: { panX: 0, panY: 0, zoom: 1 },
        containerRef: { current: document.createElement('div') },
        layoutCenterId,
        onAddView: vi.fn(),
        onAddPluginView: vi.fn(),
        onSetLayoutCenterId,
      }),
      { initialProps: { layoutCenterId: null as string | null } },
    );

    // Open view menu, then set layout center
    act(() => result.current.handleViewContextMenu('v1', event(document.createElement('div'))));
    expect(result.current.viewContextMenu?.viewId).toBe('v1');

    act(() => result.current.handleSetLayoutCenter('v1'));
    expect(onSetLayoutCenterId).toHaveBeenCalledWith('v1');
    expect(result.current.viewContextMenu).toBeNull();

    // Re-clicking same view clears layout center back to null
    rerender({ layoutCenterId: 'v1' });
    act(() => result.current.handleSetLayoutCenter('v1'));
    expect(onSetLayoutCenterId).toHaveBeenLastCalledWith(null);

    // Center view from menu invokes callback and dismisses view menu
    const onCenterView = vi.fn();
    act(() => result.current.handleViewContextMenu('v1', event(document.createElement('div'))));
    act(() => result.current.handleCenterViewFromMenu('v1', onCenterView));
    expect(onCenterView).toHaveBeenCalledWith('v1');
    expect(result.current.viewContextMenu).toBeNull();
  });
});
