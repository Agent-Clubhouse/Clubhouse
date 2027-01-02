import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { CanvasMutation } from '../../shared/types';

const storage = vi.hoisted(() => ({ saved: new Map<string, unknown>(), readKey: vi.fn(), writeKey: vi.fn() }));
vi.mock('./plugin-storage', () => storage);

import { changeSavedCanvas } from './annex-canvas-mutations';

const VIEWPORT = { panX: 0, panY: 0, zoom: 1 };
const card = (id: string, extra: Record<string, unknown> = {}) => ({ id, type: 'agent', position: { x: 0, y: 0 }, size: { width: 480, height: 480 }, zIndex: 0, ...extra });
const canvas = (id: string, extra: Record<string, unknown> = {}) => ({ id, name: id, views: [card('v1'), card('v2')], viewport: VIEWPORT, nextZIndex: 5, zoomedViewId: null, ...extra });
const NEW_ID = (prefix: string) => expect.stringMatching(new RegExp(`^${prefix}_[0-9a-f]{8}$`));

describe('changeSavedCanvas', () => {
  beforeEach(() => {
    storage.saved = new Map<string, unknown>([['canvas-instances', [canvas('c1'), canvas('c2')]], ['canvas-active-id', 'c1']]);
    storage.readKey.mockReset().mockImplementation(async ({ key }) => structuredClone(storage.saved.get(key)));
    storage.writeKey.mockReset().mockImplementation(async ({ key, value }, options) => {
      options?.beforeCommit?.();
      storage.saved.set(key, structuredClone(value));
    });
  });

  const change = (mutation: CanvasMutation, canvasId = 'c1', beforeCommit?: () => void) => changeSavedCanvas('/project', canvasId, mutation, beforeCommit);
  const tabs = () => storage.saved.get('canvas-instances') as Array<ReturnType<typeof canvas>>;
  const tab = (id = 'c1') => tabs().find((entry) => entry.id === id)!;
  const active = () => storage.saved.get('canvas-active-id');

  describe('tabs', () => {
    it('adds an empty one and shows it', async () => {
      await change({ type: 'addCanvas' });
      expect(tabs()).toHaveLength(3);
      expect(tabs()[2]).toEqual({ id: NEW_ID('hub'), name: 'Canvas', views: [], viewport: VIEWPORT, nextZIndex: 0, zoomedViewId: null });
      expect(active()).toBe(tabs()[2].id);
    });

    it('removes the one shown, and shows and reports the first that is left', async () => {
      const written = await change({ type: 'removeCanvas', canvasId: 'c1' });
      expect(tabs().map(({ id }) => id)).toEqual(['c2']);
      expect(active()).toBe('c2');
      expect(written?.change).toMatchObject({ canvasId: 'c2', activeCanvasId: 'c2', allCanvasTabs: [{ id: 'c2', name: 'c2' }] });
    });

    it('keeps the last one', async () => {
      storage.saved.set('canvas-instances', [canvas('c1')]);
      await change({ type: 'removeCanvas', canvasId: 'c1' });
      expect(tabs().map(({ id }) => id)).toEqual(['c1']);
    });

    it('shows another only if there is one with that ID', async () => {
      await change({ type: 'setActiveCanvas', canvasId: 'gone' });
      expect(active()).toBe('c1');
      await change({ type: 'setActiveCanvas', canvasId: 'c2' });
      expect(active()).toBe('c2');
    });
  });

  describe('cards', () => {
    it('adds an agent card on top, with a place and size when the controller gave none', async () => {
      await change({ type: 'addView' } as CanvasMutation);
      expect(tab().views[2]).toEqual({
        id: NEW_ID('cv'), type: 'agent', position: { x: 200, y: 200 }, size: { width: 480, height: 480 }, title: 'Agent', displayName: 'Agent', zIndex: 5, metadata: {},
      });
      expect(tab().nextZIndex).toBe(6);
    });

    it('adds a plugin card with what the controller gave', async () => {
      const size = { width: 300, height: 200 }, position = { x: 1, y: 2 };
      await change({ type: 'addPluginView', pluginId: 'browser', qualifiedType: 'plugin:browser:page', label: 'Docs', position, defaultSize: size });
      expect(tab().views[2]).toMatchObject({ type: 'plugin', pluginId: 'browser', pluginWidgetType: 'plugin:browser:page', title: 'Docs', displayName: 'Docs', position, size });
    });

    it('moves, resizes, raises and removes the cards named, and skips any that are gone', async () => {
      await change({ type: 'moveViews', positions: { v1: { x: 10, y: 0 }, v2: { x: 20, y: 0 }, gone: { x: 1, y: 1 } } });
      await change({ type: 'moveView', viewId: 'v1', position: { x: 30, y: 0 } });
      await change({ type: 'resizeView', viewId: 'v2', size: { width: 1, height: 2 } });
      await change({ type: 'focusView', viewId: 'v1' });
      await change({ type: 'focusView', viewId: 'gone' });
      expect(tab().views).toMatchObject([{ id: 'v1', position: { x: 30 }, zIndex: 5 }, { id: 'v2', position: { x: 20 }, size: { width: 1, height: 2 }, zIndex: 0 }]);
      expect(tab().nextZIndex).toBe(6);
      await change({ type: 'removeView', viewId: 'v1' });
      expect(tab().views.map(({ id }) => id)).toEqual(['v2']);
      expect(tab('c2')).toEqual(canvas('c2'));
    });

    it('saves no stacking order for a card raised on a canvas that never had one', async () => {
      storage.saved.set('canvas-instances', [canvas('c1', { nextZIndex: undefined })]);
      await change({ type: 'focusView', viewId: 'v1' });
      expect(JSON.parse(JSON.stringify(tab().views[0]))).not.toHaveProperty('zIndex');
    });

    it('zooms, selects and moves the view, and clears a zoom or selection', async () => {
      await change({ type: 'zoomView', viewId: 'v1' });
      await change({ type: 'selectView', viewId: 'v2' });
      const written = await change({ type: 'setViewport', viewport: { panX: 1, panY: 2, zoom: 3 } });
      expect(written?.change).toMatchObject({ zoomedViewId: 'v1', selectedViewId: 'v2', viewport: { panX: 1, panY: 2, zoom: 3 } });
      await change({ type: 'zoomView', viewId: null });
      expect((await change({ type: 'selectView', viewId: null }))?.change).toMatchObject({ zoomedViewId: null, selectedViewId: null });
    });
  });

  it('starts a canvas with the ID it was asked for when a project has none saved', async () => {
    storage.saved.clear();
    const written = await change({ type: 'addView', viewType: 'anchor', position: { x: 1, y: 1 } }, 'fresh');
    expect(written?.change).toMatchObject({ canvasId: 'fresh', activeCanvasId: 'fresh', views: [{ type: 'anchor', title: 'Anchor' }] });
  });

  it('counts a change it does not make, such as one to a zone, as saved and leaves the tabs as they were', async () => {
    const before = structuredClone([...storage.saved]);
    expect((await change({ type: 'removeZone', zoneId: 'z1', removeContents: false }))?.change).toMatchObject({ canvasId: 'c1' });
    expect(storage.writeKey).toHaveBeenCalledTimes(2);
    expect([...storage.saved]).toEqual(before);
  });

  it('writes nothing to a canvas that is gone', async () => {
    expect(await change({ type: 'removeView', viewId: 'v1' }, 'gone')).toBeNull();
    expect(storage.writeKey).not.toHaveBeenCalled();
  });

  it('checks access once, at the first write, and changes neither key when it is refused', async () => {
    const before = structuredClone([...storage.saved]);
    const refused = vi.fn(() => { throw new Error('authorization_revoked'); });
    await expect(change({ type: 'setActiveCanvas', canvasId: 'c2' }, 'c1', refused)).rejects.toThrow('authorization_revoked');
    expect([...storage.saved]).toEqual(before);
    const allowed = vi.fn();
    await change({ type: 'setActiveCanvas', canvasId: 'c2' }, 'c1', allowed);
    expect(allowed).toHaveBeenCalledTimes(1);
  });

  describe('per-project serialization (#4479)', () => {
    it('serializes concurrent mutations for the same project so neither clobbers the other', async () => {
      let releaseFirstRead!: () => void;
      const firstReadPaused = new Promise<void>((resolve) => { releaseFirstRead = resolve; });
      let firstReadStarted!: () => void;
      const started = new Promise<void>((resolve) => { firstReadStarted = resolve; });

      storage.readKey.mockImplementationOnce(async ({ key }) => {
        firstReadStarted();
        await firstReadPaused;
        return structuredClone(storage.saved.get(key));
      });

      const first = change({ type: 'removeView', viewId: 'v1' });
      const second = change({ type: 'moveView', viewId: 'v2', position: { x: 99, y: 42 } });
      await started;
      // Second mutation must wait behind the first before reading canvas state.
      expect(storage.readKey).toHaveBeenCalledTimes(1);
      releaseFirstRead();
      await Promise.all([first, second]);

      expect(tab().views).toMatchObject([{ id: 'v2', position: { x: 99, y: 42 } }]);
    });

    it('lets queued mutations proceed after an earlier mutation fails', async () => {
      let releaseFirstRead!: () => void;
      const firstReadPaused = new Promise<void>((resolve) => { releaseFirstRead = resolve; });
      let firstReadStarted!: () => void;
      const started = new Promise<void>((resolve) => { firstReadStarted = resolve; });

      storage.readKey.mockImplementationOnce(async ({ key }) => {
        firstReadStarted();
        await firstReadPaused;
        return structuredClone(storage.saved.get(key));
      });

      const first = change({ type: 'removeView', viewId: 'v1' }, 'c1', () => { throw new Error('authorization_revoked'); });
      const second = change({ type: 'moveView', viewId: 'v1', position: { x: 7, y: 8 } });
      await started;
      releaseFirstRead();

      await expect(first).rejects.toThrow('authorization_revoked');
      await expect(second).resolves.toMatchObject({ change: { canvasId: 'c1' } });
      expect(tab().views[0]).toMatchObject({ id: 'v1', position: { x: 7, y: 8 } });
    });

    it('does not block a different project while one project is writing', async () => {
      let releaseFirstRead!: () => void;
      const firstReadPaused = new Promise<void>((resolve) => { releaseFirstRead = resolve; });
      let firstReadStarted!: () => void;
      const started = new Promise<void>((resolve) => { firstReadStarted = resolve; });

      storage.readKey.mockImplementation(async ({ projectPath, key }) => {
        if (projectPath === '/project-a' && key === 'canvas-instances') {
          firstReadStarted();
          await firstReadPaused;
        }
        return structuredClone(storage.saved.get(key));
      });

      const projectA = changeSavedCanvas('/project-a', 'c1', { type: 'removeView', viewId: 'v1' });
      await started;
      const projectB = await changeSavedCanvas('/project-b', 'c1', { type: 'moveView', viewId: 'v2', position: { x: 11, y: 22 } });
      expect(projectB?.change).toMatchObject({ canvasId: 'c1' });

      releaseFirstRead();
      await projectA;
    });
  });
});
