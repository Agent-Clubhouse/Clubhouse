import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { SatelliteSnapshot } from './annex-client';
import { StreamCanvases, type CanvasStateEvent } from './annex-stream-canvases';

/** A project's canvases as the other computer returns them, one canvas with this name. */
const canvases = (name: string) => ({ canvases: [{ id: 'c1', name }], activeCanvasId: 'c1' });
const change = (name: string): CanvasStateEvent =>
  ({ projectId: 'p1', state: { canvasId: 'c1', name, views: [], viewport: { panX: 0, panY: 0, zoom: 1 }, nextZIndex: 1, zoomedViewId: null } });
const TOO_LARGE: CanvasStateEvent = { projectId: 'p1', stateOmitted: { version: 1, bytes: 9_000_000 } };

describe('StreamCanvases', () => {
  let snapshot: SatelliteSnapshot | null;
  let current: boolean;
  const show = vi.fn();
  const fetch = vi.fn<(projectId?: string) => Promise<unknown>>();
  let stream: StreamCanvases;

  beforeEach(() => {
    current = true;
    show.mockReset();
    fetch.mockReset().mockResolvedValue(null);
    snapshot = leftOut();
    stream = new StreamCanvases({
      get snapshot() { return snapshot; },
      set snapshot(next) { snapshot = next; },
      current: () => current,
      fetch,
      show,
    });
  });

  const leftOut = (canvasState?: Record<string, unknown>) =>
    ({ projects: [{ id: 'p1' }], canvasState, snapshotTruncated: { omitted: ['canvasState'] } } as unknown as SatelliteSnapshot);
  const nameOf = (projectId: string) => (snapshot?.canvasState?.[projectId] as ReturnType<typeof canvases> | undefined)?.canvases[0].name;
  const settle = () => new Promise((resolve) => { setImmediate(resolve); });

  /** A fetch that ends when told to. */
  function heldFetch() {
    let finish!: (state: unknown) => void;
    let fail!: (err: Error) => void;
    fetch.mockImplementationOnce(() => new Promise((resolve, reject) => { finish = resolve; fail = reject; }));
    return { finish: async (state: unknown) => { finish(state); await settle(); }, fail: async () => { fail(new Error('gone')); await settle(); } };
  }

  it('leaves a full snapshot that arrived during a fetch as it is', async () => {
    const held = heldFetch();
    expect(stream.changed(TOO_LARGE)).toBe(false);
    snapshot = { projects: [{ id: 'p1' }], canvasState: { p1: canvases('newer') } } as unknown as SatelliteSnapshot;
    stream.complete();
    await held.finish(canvases('older'));
    expect(nameOf('p1')).toBe('newer');
    expect(show).not.toHaveBeenCalled();
  });

  it('drops what a replaced connection returns, and asks it nothing more', async () => {
    const first = heldFetch();
    void stream.fetchLeftOut();
    current = false;
    await first.finish(canvases('stale'));
    expect(nameOf('p1')).toBeUndefined();

    current = true;
    fetch.mockClear();
    const again = heldFetch();
    stream.changed(TOO_LARGE);
    stream.changed(TOO_LARGE);
    current = false;
    await again.finish(canvases('stale'));
    expect(nameOf('p1')).toBeUndefined();
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(show).not.toHaveBeenCalled();
  });

  it('fetches a canvas again if it changed, too large to send, during the first fetch', async () => {
    const first = heldFetch();
    void stream.fetchLeftOut();
    const marked = heldFetch();
    stream.changed(TOO_LARGE);
    await first.finish(canvases('before'));
    expect(nameOf('p1')).toBe('before');
    fetch.mockResolvedValue(canvases('after'));
    await marked.finish(canvases('between'));
    await settle();
    expect(nameOf('p1')).toBe('after');
  });

  it('keeps what it has when a fetch fails, and asks again on the next marker', async () => {
    snapshot = leftOut({ p1: canvases('known') });
    const held = heldFetch();
    stream.changed(TOO_LARGE);
    expect(stream.changed(change('changed'))).toBe(true);
    await held.fail();
    expect(nameOf('p1')).toBe('changed');
    fetch.mockResolvedValue(canvases('fetched'));
    stream.changed(TOO_LARGE);
    await settle();
    expect(nameOf('p1')).toBe('fetched');
  });

  it('ignores a marker that names no canvases', async () => {
    stream.changed({ stateOmitted: { version: 1, bytes: 1 } });
    await settle();
    expect(fetch).not.toHaveBeenCalled();
  });
});
