import { describe, expect, it } from 'vitest';
import { canvasesAfterChange, type CanvasChange } from './canvas-change';

const canvas = (id: string, name = id, views: unknown[] = [{ id: `${id}-card` }]) =>
  ({ id, name, views, viewport: { panX: 1, panY: 2, zoom: 1 }, nextZIndex: 4, zoomedViewId: null as string | null, selectedViewId: null as string | null });
const change = (id: string, over: Partial<CanvasChange> = {}): CanvasChange => {
  const { id: canvasId, ...rest } = canvas(id, `${id} now`, [{ id: 'new-card' }]);
  return { canvasId, ...rest, ...over };
};
const now = (id: string) => canvas(id, `${id} now`, [{ id: 'new-card' }]);
const tabs = (...ids: string[]) => ids.map((id) => ({ id, name: `${id} tab` }));

describe('canvasesAfterChange', () => {
  it('replaces the changed canvas in place, or adds it at the end', () => {
    expect(canvasesAfterChange([canvas('a'), canvas('b')], change('a'))).toEqual([now('a'), canvas('b')]);
    expect(canvasesAfterChange([canvas('a')], change('b'))).toEqual([canvas('a'), now('b')]);
    expect(canvasesAfterChange([], change('a'))).toEqual([now('a')]);
  });

  it('follows the listed tabs: their order, new ones as empty, and none that are gone', () => {
    expect(canvasesAfterChange([canvas('a'), canvas('gone')], change('b', { allCanvasTabs: tabs('c', 'b', 'a') }))).toEqual([
      { id: 'c', name: 'c tab', views: [], viewport: { panX: 0, panY: 0, zoom: 1 }, nextZIndex: 0, zoomedViewId: null, selectedViewId: null },
      now('b'),
      canvas('a'),
    ]);
  });

  it('keeps the selected card, and clears it when an older version sends none', () => {
    expect(canvasesAfterChange([], change('a', { selectedViewId: 'new-card', zoomedViewId: 'z' }))).toMatchObject([{ selectedViewId: 'new-card', zoomedViewId: 'z' }]);
    expect(canvasesAfterChange([], change('a', { selectedViewId: undefined }))).toMatchObject([{ selectedViewId: null }]);
  });

  it('leaves what it was given alone', () => {
    const known = Object.freeze([Object.freeze(canvas('a'))]);
    canvasesAfterChange(known, change('a'));
    expect(known).toEqual([canvas('a')]);
  });
});
