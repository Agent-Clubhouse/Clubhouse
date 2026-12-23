import { describe, it, expect, beforeEach, vi } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import {
  createView,
  updateViewSize,
} from './canvas-operations';
import type { CanvasView, AnchorCanvasView } from './canvas-types';
import { DEFAULT_ANCHOR_WIDTH, DEFAULT_ANCHOR_HEIGHT, ANCHOR_HEIGHT, GRID_SIZE } from './canvas-types';
import { createCanvasStore } from './canvas-store';
import { useViewCycler } from './canvas-attention';
import type { ScopedStorage } from '../../../../shared/plugin-types';

// ── Inline search logic (mirroring canvas-search.test.ts pattern) ─────

const TYPE_LABELS: Record<string, string> = {
  agent: 'Agent',
  anchor: 'Anchor',
  plugin: 'Plugin',
};

function buildSearchableText(view: CanvasView): string {
  const parts: string[] = [
    view.displayName,
    view.title,
    view.type,
    TYPE_LABELS[view.type] ?? '',
  ];
  for (const [key, val] of Object.entries(view.metadata)) {
    if (val != null) {
      parts.push(String(key), String(val));
    }
  }
  if (view.type === 'anchor') parts.push(view.label);
  return parts.join(' ').toLowerCase();
}

function filterViews(views: CanvasView[], query: string): CanvasView[] {
  if (!query.trim()) return views;
  const terms = query.toLowerCase().trim().split(/\s+/);
  return views.filter((view) => {
    const text = buildSearchableText(view);
    return terms.every((term) => text.includes(term));
  });
}

function createMockStorage(data: Record<string, unknown> = {}): ScopedStorage {
  const store = new Map<string, unknown>(Object.entries(data));
  return {
    read: vi.fn(async (key: string) => store.get(key) ?? undefined),
    write: vi.fn(async (key: string, value: unknown) => { store.set(key, value); }),
    delete: vi.fn(async (key: string) => { store.delete(key); }),
    list: vi.fn(async () => [...store.keys()]),
  };
}

// ── Tests ─────────────────────────────────────────────────────────────

describe('anchor canvas widget', () => {
  describe('createView — anchor type', () => {
    it('creates an anchor view with correct defaults', () => {
      const view = createView('anchor', { x: 100, y: 200 }, 5);
      expect(view.type).toBe('anchor');
      expect(view.title).toBe('Anchor');
      expect(view.displayName).toBe('Anchor');
      expect((view as AnchorCanvasView).label).toBe('Anchor');
      expect(view.size.width).toBe(DEFAULT_ANCHOR_WIDTH);
      expect(view.size.height).toBe(DEFAULT_ANCHOR_HEIGHT);
      expect(view.zIndex).toBe(5);
      expect(view.metadata).toEqual({});
    });

    it('snaps anchor position to grid', () => {
      const view = createView('anchor', { x: 105, y: 213 }, 0);
      expect(view.position.x % GRID_SIZE).toBe(0);
      expect(view.position.y % GRID_SIZE).toBe(0);
    });

    it('deduplicates anchor display names', () => {
      const v1 = createView('anchor', { x: 0, y: 0 }, 0, ['Anchor']);
      expect(v1.displayName).toBe('Anchor (2)');
      expect((v1 as AnchorCanvasView).label).toBe('Anchor (2)');
    });

    it('generates unique random IDs for anchor views', () => {
      const v1 = createView('anchor', { x: 0, y: 0 }, 0);
      const v2 = createView('anchor', { x: 100, y: 0 }, 1);
      expect(v1.id).toMatch(/^cv_[0-9a-f]{8}$/);
      expect(v2.id).toMatch(/^cv_[0-9a-f]{8}$/);
      expect(v1.id).not.toBe(v2.id);
    });
  });

  describe('search — anchor views', () => {
    const anchorView: AnchorCanvasView = {
      id: 'cv_10',
      type: 'anchor',
      position: { x: 0, y: 0 },
      size: { width: DEFAULT_ANCHOR_WIDTH, height: ANCHOR_HEIGHT },
      title: 'Anchor',
      displayName: 'Section Header',
      metadata: {},
      zIndex: 0,
      label: 'Section Header',
    };

    const otherView: CanvasView = {
      id: 'cv_11',
      type: 'agent',
      position: { x: 100, y: 0 },
      size: { width: 480, height: 480 },
      title: 'Agent',
      displayName: 'My Agent',
      metadata: {},
      zIndex: 1,
      agentId: null,
    };

    const allViews: CanvasView[] = [anchorView, otherView];

    it('includes anchor label in searchable text', () => {
      const text = buildSearchableText(anchorView);
      expect(text).toContain('section header');
    });

    it('includes anchor type label in searchable text', () => {
      const text = buildSearchableText(anchorView);
      expect(text).toContain('anchor');
    });

    it('filters by anchor display name', () => {
      const result = filterViews(allViews, 'section');
      expect(result).toHaveLength(1);
      expect(result[0].id).toBe('cv_10');
    });

    it('filters by anchor type keyword', () => {
      const result = filterViews(allViews, 'anchor');
      expect(result).toHaveLength(1);
      expect(result[0].id).toBe('cv_10');
    });

    it('empty query returns all views including anchors', () => {
      const result = filterViews(allViews, '');
      expect(result).toHaveLength(2);
    });
  });

  describe('store — anchor operations', () => {
    let store: ReturnType<typeof createCanvasStore>;

    beforeEach(() => {
      store = createCanvasStore();
    });

    it('adds an anchor view to the active canvas', () => {
      const viewId = store.getState().addView('anchor', { x: 100, y: 100 });
      expect(viewId).toBeTruthy();
      const views = store.getState().views;
      expect(views).toHaveLength(1);
      expect(views[0].type).toBe('anchor');
      expect((views[0] as AnchorCanvasView).label).toBe('Anchor');
    });

    it('removes an anchor view', () => {
      const viewId = store.getState().addView('anchor', { x: 0, y: 0 });
      expect(store.getState().views).toHaveLength(1);
      store.getState().removeView(viewId);
      expect(store.getState().views).toHaveLength(0);
    });

    it('updates anchor view fields', () => {
      const viewId = store.getState().addView('anchor', { x: 0, y: 0 });
      store.getState().updateView(viewId, { label: 'New Label', displayName: 'New Label', title: 'New Label' } as Partial<AnchorCanvasView>);
      const view = store.getState().views[0] as AnchorCanvasView;
      expect(view.label).toBe('New Label');
      expect(view.displayName).toBe('New Label');
    });

    it('persists and loads anchor views round-trip', async () => {
      const storage = createMockStorage();
      await store.getState().loadCanvas(storage);

      store.getState().addView('anchor', { x: 50, y: 50 });
      store.getState().updateView(store.getState().views[0].id, {
        label: 'My Anchor',
        displayName: 'My Anchor',
        title: 'My Anchor',
      } as Partial<AnchorCanvasView>);

      await store.getState().saveCanvas(storage);

      const store2 = createCanvasStore();
      await store2.getState().loadCanvas(storage);

      expect(store2.getState().views).toHaveLength(1);
      const loaded = store2.getState().views[0] as AnchorCanvasView;
      expect(loaded.type).toBe('anchor');
      expect(loaded.label).toBe('My Anchor');
      expect(loaded.displayName).toBe('My Anchor');
    });

    it('queries anchor views by type', () => {
      store.getState().addView('anchor', { x: 0, y: 0 });
      store.getState().addView('agent', { x: 200, y: 0 });
      store.getState().addView('anchor', { x: 400, y: 0 });

      const result = store.getState().queryViews({ type: 'anchor' });
      expect(result).toHaveLength(2);
      expect(result.every((h) => h.type === 'anchor')).toBe(true);
    });
  });

  describe('compact anchor — fixed height', () => {
    it('creates anchor with height equal to ANCHOR_HEIGHT', () => {
      const view = createView('anchor', { x: 0, y: 0 }, 0);
      expect(view.size.height).toBe(ANCHOR_HEIGHT);
      expect(view.size.height).toBe(50);
    });

    it('updateViewSize forces anchor height to ANCHOR_HEIGHT', () => {
      const view = createView('anchor', { x: 0, y: 0 }, 0) as AnchorCanvasView;
      const updated = updateViewSize([view], view.id, { width: 300, height: 500 });
      expect(updated[0].size.height).toBe(ANCHOR_HEIGHT);
      expect(updated[0].size.width).toBe(300);
    });

    it('updateViewSize still enforces MIN_VIEW_HEIGHT for non-anchor views', () => {
      const agent = createView('agent', { x: 0, y: 0 }, 0);
      const updated = updateViewSize([agent], agent.id, { width: 300, height: 50 });
      expect(updated[0].size.height).toBe(150); // MIN_VIEW_HEIGHT
    });

    it('defaults autoCollapse to undefined', () => {
      const view = createView('anchor', { x: 0, y: 0 }, 0) as AnchorCanvasView;
      expect(view.autoCollapse).toBeUndefined();
    });

    it('persists autoCollapse via updateView', () => {
      const store = createCanvasStore();
      const viewId = store.getState().addView('anchor', { x: 0, y: 0 });
      store.getState().updateView(viewId, { autoCollapse: true } as Partial<AnchorCanvasView>);
      const view = store.getState().views[0] as AnchorCanvasView;
      expect(view.autoCollapse).toBe(true);
    });

    it('persists autoCollapse through save/load', async () => {
      const storage = createMockStorage();
      const store1 = createCanvasStore();
      await store1.getState().loadCanvas(storage);

      const viewId = store1.getState().addView('anchor', { x: 0, y: 0 });
      store1.getState().updateView(viewId, { autoCollapse: true } as Partial<AnchorCanvasView>);
      await store1.getState().saveCanvas(storage);

      const store2 = createCanvasStore();
      await store2.getState().loadCanvas(storage);

      const loaded = store2.getState().views[0] as AnchorCanvasView;
      expect(loaded.autoCollapse).toBe(true);
    });
  });

  describe('view cycler', () => {
    function cycler(viewIds: string[], outOfRange: 'first' | 'last') {
      const visited: string[] = [];
      const visit = (id: string) => { visited.push(id); };
      const hook = renderHook(({ ids }) => useViewCycler(ids, visit, outOfRange), { initialProps: { ids: viewIds } });
      return { ...hook, visited };
    }

    it('goes both ways and wraps around', () => {
      const { result, visited } = cycler(['cv_1', 'cv_3', 'cv_5'], 'last');
      expect(result.current.count).toBe(3);
      act(() => result.current.goNext());
      act(() => result.current.goNext());
      act(() => result.current.goNext());
      act(() => result.current.goPrev());
      expect(visited).toEqual(['cv_3', 'cv_5', 'cv_1', 'cv_5']);
    });

    it.each([['first', 'cv_3'], ['last', 'cv_1']] as const)('goes on from the %s view when the list gets shorter', (outOfRange, next) => {
      const { result, rerender, visited } = cycler(['cv_1', 'cv_3', 'cv_5'], outOfRange);
      act(() => result.current.goPrev());
      rerender({ ids: ['cv_1', 'cv_3'] });
      act(() => result.current.goNext());
      expect(visited).toEqual(['cv_5', next]);
    });

    it('does nothing with no views', () => {
      const { result, visited } = cycler([], 'first');
      act(() => result.current.goNext());
      act(() => result.current.goPrev());
      expect(visited).toEqual([]);
    });
  });
});
