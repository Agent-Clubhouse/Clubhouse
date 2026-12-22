import { describe, it, expect, beforeEach } from 'vitest';
import {
  isViewFullyInRect,
} from './canvas-operations';
import { createCanvasStore } from './canvas-store';
import type { CanvasView } from './canvas-types';

// ── Helper to create a minimal view for testing ─────────────────────

function makeView(id: string, x: number, y: number, w = 200, h = 200): CanvasView {
  return {
    id,
    type: 'agent',
    position: { x, y },
    size: { width: w, height: h },
    title: id,
    displayName: id,
    zIndex: 0,
    metadata: {},
    agentId: null,
  } as CanvasView;
}

// ── isViewFullyInRect ───────────────────────────────────────────────

describe('isViewFullyInRect', () => {
  const view = makeView('v1', 100, 100, 200, 200);

  it('returns true when view is fully inside the rect', () => {
    expect(isViewFullyInRect(view, { x: 50, y: 50, width: 300, height: 300 })).toBe(true);
  });

  it('returns true when view exactly matches the rect', () => {
    expect(isViewFullyInRect(view, { x: 100, y: 100, width: 200, height: 200 })).toBe(true);
  });

  it('returns false when view is partially outside (right edge)', () => {
    expect(isViewFullyInRect(view, { x: 50, y: 50, width: 200, height: 300 })).toBe(false);
  });

  it('returns false when view is partially outside (bottom edge)', () => {
    expect(isViewFullyInRect(view, { x: 50, y: 50, width: 300, height: 200 })).toBe(false);
  });

  it('returns false when view is completely outside', () => {
    expect(isViewFullyInRect(view, { x: 500, y: 500, width: 100, height: 100 })).toBe(false);
  });

  it('handles negative-direction rects (drag from bottom-right to top-left)', () => {
    // Rect specified as origin at bottom-right with negative width/height
    expect(isViewFullyInRect(view, { x: 350, y: 350, width: -300, height: -300 })).toBe(true);
  });

  it('rejects partially overlapping views with negative rects', () => {
    expect(isViewFullyInRect(view, { x: 250, y: 250, width: -100, height: -100 })).toBe(false);
  });
});

// ── Store multi-select actions ──────────────────────────────────────

describe('canvas-store multi-select', () => {
  let store: ReturnType<typeof createCanvasStore>;

  beforeEach(() => {
    store = createCanvasStore();
  });

  it('starts with empty selectedViewIds', () => {
    expect(store.getState().selectedViewIds).toEqual([]);
  });

  it('toggleSelectView adds a view', () => {
    const id = store.getState().addView('agent', { x: 0, y: 0 });
    store.getState().toggleSelectView(id);
    expect(store.getState().selectedViewIds).toEqual([id]);
  });

  it('toggleSelectView removes a view on second call', () => {
    const id = store.getState().addView('agent', { x: 0, y: 0 });
    store.getState().toggleSelectView(id);
    store.getState().toggleSelectView(id);
    expect(store.getState().selectedViewIds).toEqual([]);
  });

  it('toggleSelectView supports multiple views', () => {
    const id1 = store.getState().addView('agent', { x: 0, y: 0 });
    const id2 = store.getState().addView('agent', { x: 200, y: 0 });
    store.getState().toggleSelectView(id1);
    store.getState().toggleSelectView(id2);
    expect(store.getState().selectedViewIds).toEqual([id1, id2]);
  });

  it('setSelectedViewIds replaces the selection', () => {
    const id1 = store.getState().addView('agent', { x: 0, y: 0 });
    const id2 = store.getState().addView('agent', { x: 200, y: 0 });
    store.getState().setSelectedViewIds([id1, id2]);
    expect(store.getState().selectedViewIds).toEqual([id1, id2]);

    store.getState().setSelectedViewIds([id1]);
    expect(store.getState().selectedViewIds).toEqual([id1]);
  });

  it('clearSelection clears both selectedViewIds and selectedViewId', () => {
    const id = store.getState().addView('agent', { x: 0, y: 0 });
    store.getState().selectView(id);
    store.getState().toggleSelectView(id);
    expect(store.getState().selectedViewId).toBe(id);
    expect(store.getState().selectedViewIds).toEqual([id]);

    store.getState().clearSelection();
    expect(store.getState().selectedViewId).toBeNull();
    expect(store.getState().selectedViewIds).toEqual([]);
  });

  it('moveViews updates positions of multiple views', () => {
    const id1 = store.getState().addView('agent', { x: 0, y: 0 });
    const id2 = store.getState().addView('agent', { x: 200, y: 0 });
    const id3 = store.getState().addView('anchor', { x: 400, y: 0 });

    const positions = new Map<string, { x: number; y: number }>([
      [id1, { x: 100, y: 100 }],
      [id2, { x: 300, y: 100 }],
    ]);

    store.getState().moveViews(positions);

    const views = store.getState().views;
    expect(views.find((v) => v.id === id1)!.position).toEqual({ x: 100, y: 100 });
    expect(views.find((v) => v.id === id2)!.position).toEqual({ x: 300, y: 100 });
    // id3 should be unchanged
    expect(views.find((v) => v.id === id3)!.position).toEqual({ x: 400, y: 0 });
  });

  it('moveViews clamps positions to canvas bounds', () => {
    const id = store.getState().addView('agent', { x: 0, y: 0 });
    const positions = new Map([[id, { x: 999999, y: -999999 }]]);

    store.getState().moveViews(positions);

    const pos = store.getState().views[0].position;
    expect(pos.x).toBeLessThanOrEqual(20000);
    expect(pos.y).toBeGreaterThanOrEqual(-20000);
  });

  it('selectedViewIds is not persisted to storage', async () => {
    const dataStore = new Map<string, unknown>();
    const storage = {
      read: async (key: string) => dataStore.get(key) ?? undefined,
      write: async (key: string, value: unknown) => { dataStore.set(key, value); },
      delete: async (key: string) => { dataStore.delete(key); },
      list: async () => [...dataStore.keys()],
    };

    await store.getState().loadCanvas(storage as any);
    const id = store.getState().addView('agent', { x: 0, y: 0 });
    store.getState().setSelectedViewIds([id]);
    await store.getState().saveCanvas(storage as any);

    // Load into a fresh store — selectedViewIds should be empty
    const store2 = createCanvasStore();
    await store2.getState().loadCanvas(storage as any);
    expect(store2.getState().selectedViewIds).toEqual([]);
  });
});
