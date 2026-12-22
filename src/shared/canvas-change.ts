/** One canvas changed on a computer: that canvas in full, and the tabs next to it. */
export interface CanvasChange {
  canvasId: string;
  name: string;
  views: unknown[];
  viewport: unknown;
  nextZIndex: number;
  zoomedViewId: string | null;
  selectedViewId?: string | null;
  /** Every tab, in order. Absent from older versions. */
  allCanvasTabs?: Array<{ id: string; name: string }>;
  activeCanvasId?: string;
  /** Every wire. Empty when there are none, absent when the change doesn't say. */
  wireDefinitions?: unknown[];
  zoneWireDefinitions?: unknown[];
}

/**
 * The canvases after a change. Tabs that didn't change keep what is known of them, a tab nothing is
 * known of is empty until its own change comes, and a tab that's no longer listed is gone.
 */
export function canvasesAfterChange(known: ReadonlyArray<{ id: string }>, change: CanvasChange): Array<{ id: string }> {
  const { canvasId, name, views, viewport, nextZIndex, zoomedViewId, selectedViewId = null, allCanvasTabs } = change;
  const changed = { id: canvasId, name, views, viewport, nextZIndex, zoomedViewId, selectedViewId };
  if (allCanvasTabs) {
    return allCanvasTabs.map((tab) => (tab.id === canvasId ? changed : known.find((canvas) => canvas.id === tab.id)
      ?? { id: tab.id, name: tab.name, views: [], viewport: { panX: 0, panY: 0, zoom: 1 }, nextZIndex: 0, zoomedViewId: null, selectedViewId: null }));
  }
  return known.some((canvas) => canvas.id === canvasId)
    ? known.map((canvas) => (canvas.id === canvasId ? changed : canvas))
    : [...known, changed];
}
