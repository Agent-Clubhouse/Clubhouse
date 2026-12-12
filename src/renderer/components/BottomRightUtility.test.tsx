import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest';
import { act, cleanup, render } from '@testing-library/react';
import { BottomRightUtility } from './BottomRightUtility';

// jsdom has no layout engine. Model intrinsic surface sizes and fixed bottom /
// max-height CSS, then drive the real observers and assert resulting rectangles.
const rect = (left: number, top: number, width: number, height: number) =>
  ({ left, top, right: left + width, bottom: top + height, width, height, x: left, y: top, toJSON() {} }) as DOMRect;
let callHeight: number;
let callWidth: number;
let composer: DOMRect;
let resizes: Array<{ fire: () => void; disconnect: ReturnType<typeof vi.fn> }>;
let mutations: Array<{ fire: () => void; disconnect: ReturnType<typeof vi.fn> }>;

beforeEach(() => {
  callHeight = 72; callWidth = 420; composer = rect(0, 800, 0, 0);
  resizes = []; mutations = [];
  vi.stubGlobal('innerHeight', 800);
  vi.stubGlobal('ResizeObserver', class {
    disconnect = vi.fn();
    observe = vi.fn();
    constructor(callback: () => void) { resizes.push({ fire: callback, disconnect: this.disconnect }); }
  });
  vi.stubGlobal('MutationObserver', class {
    disconnect = vi.fn();
    observe = vi.fn();
    constructor(callback: () => void) { mutations.push({ fire: callback, disconnect: this.disconnect }); }
  });
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    if (this.dataset.testid === 'chat-composer') return composer;
    if (this.dataset.utility) {
      const width = this.dataset.utility === 'call' ? callWidth : 320;
      const intrinsicHeight = this.dataset.utility === 'call' ? callHeight : 40;
      const maxHeight = this.style.maxHeight ? parseFloat(this.style.maxHeight) : Infinity;
      const height = Math.min(intrinsicHeight, maxHeight);
      return rect(1000 - 16 - width, window.innerHeight - parseFloat(this.style.bottom || '16') - height, width, height);
    }
    return rect(0, 0, 0, 0);
  });
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });
const fireResize = () => act(() => { [...resizes].filter((r) => !r.disconnect.mock.calls.length).forEach((r) => r.fire()); });
const fireMutation = () => act(() => { [...mutations].filter((r) => !r.disconnect.mock.calls.length).forEach((r) => r.fire()); });
function surfaces(call = true) {
  return <><div data-testid="chat-composer" />{call && <BottomRightUtility callId="local"><button>Call</button></BottomRightUtility>}<BottomRightUtility><span>Toast</span></BottomRightUtility></>;
}
function bounds(container: HTMLElement, kind: string) {
  return container.querySelector<HTMLElement>(`[data-utility="${kind}"]`)!.getBoundingClientRect();
}

describe('observed utility geometry', () => {
  it('publishes call height, updates on resize, and clears occupancy on unmount', () => {
    const view = render(surfaces());
    fireResize();
    expect(bounds(view.container, 'feedback').bottom).toBe(bounds(view.container, 'call').top - 8);
    callHeight = 110;
    fireResize();
    expect(bounds(view.container, 'feedback').bottom).toBe(666);
    expect(bounds(view.container, 'feedback').bottom).toBeLessThan(bounds(view.container, 'call').top);
    view.rerender(surfaces(false));
    fireResize();
    expect(bounds(view.container, 'feedback').bottom).toBe(784);
  });
  it('uses the wider call clearance even when feedback misses a split-pane composer', () => {
    // Composer right edge is 350px from the right of a 1000px viewport.
    composer = rect(0, 720, 650, 80);
    const view = render(surfaces());
    fireResize();
    expect(bounds(view.container, 'call').top).toBe(636);
    expect(bounds(view.container, 'call').bottom).toBe(708);
    expect(bounds(view.container, 'feedback').bottom).toBe(628);
    composer = rect(0, 650, 650, 150);
    fireResize();
    expect(bounds(view.container, 'feedback').bottom).toBe(558);
    composer = rect(0, 800, 0, 0);
    fireMutation();
    fireResize();
    expect(bounds(view.container, 'feedback').bottom).toBe(704);
  });
  it('responds to call width changes and new composer geometry', () => {
    composer = rect(0, 720, 650, 80);
    const view = render(surfaces());
    fireResize();
    callWidth = 300;
    fireResize();
    expect(bounds(view.container, 'call').bottom).toBe(784);
    expect(bounds(view.container, 'feedback').bottom).toBe(704);
    composer = rect(0, 700, 1000, 100);
    fireMutation();
    fireResize();
    expect(bounds(view.container, 'call').bottom).toBe(688);
    expect(bounds(view.container, 'feedback').bottom).toBe(608);
  });
  it('clips to the available short-window rectangle without crossing call or composer', () => {
    vi.stubGlobal('innerHeight', 140);
    composer = rect(0, 60, 1000, 80);
    const view = render(surfaces());
    fireResize();
    const call = bounds(view.container, 'call');
    const toast = bounds(view.container, 'feedback');
    expect(call.top).toBeGreaterThanOrEqual(16);
    expect(call.bottom).toBeLessThanOrEqual(composer.top - 12);
    expect(toast.top).toBeGreaterThanOrEqual(16);
    expect(toast.bottom).toBeLessThanOrEqual(call.top);
    expect(toast.height).toBe(0);
  });
  it('disconnects observers and removes resize listeners on unmount', () => {
    const remove = vi.spyOn(window, 'removeEventListener');
    const view = render(surfaces());
    fireResize();
    view.unmount();
    expect(resizes.every((r) => r.disconnect.mock.calls.length > 0)).toBe(true);
    expect(mutations.every((r) => r.disconnect.mock.calls.length > 0)).toBe(true);
    expect(remove).toHaveBeenCalledWith('resize', expect.any(Function));
  });
});
