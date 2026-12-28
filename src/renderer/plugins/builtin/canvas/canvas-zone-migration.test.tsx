import React from 'react';
import { cleanup, render, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { createMockAPI } from '../../testing';
import { MainPanel } from './main';

afterEach(cleanup);

it('writes a saved pack zone as the built-in on load, with no edit, and keeps the rest (#2755)', async () => {
  const zone = {
    id: 'z', type: 'zone', themeId: 'plugin:fall-themes:maple', position: { x: 0, y: 0 }, size: { width: 400, height: 300 },
    title: 'Zone', displayName: 'Zone', zIndex: 0, metadata: { keep: 'me' }, containedViewIds: [],
  };
  const saved = new Map<string, unknown>([['canvas-instances', [{ id: 'canvas_1', name: 'Board', views: [zone], viewport: { panX: 5, panY: 6, zoom: 1 }, nextZIndex: 1 }]]]);
  const api = createMockAPI({ context: { mode: 'project', projectId: 'zone-migration', projectPath: '/tmp/zone-migration' } });
  api.storage.projectLocal.read = vi.fn(async (key: string) => structuredClone(saved.get(key)));
  const write = vi.fn(async (key: string, value: unknown) => { saved.set(key, structuredClone(value)); });
  api.storage.projectLocal.write = write;
  api.storage.projectLocal.list = vi.fn(async () => [...saved.keys()]);

  const stored = () => (saved.get('canvas-instances') as Array<{ views: unknown[] }>)[0];
  const first = render(<MainPanel api={api} />);
  await waitFor(() => expect(write).toHaveBeenCalledWith('canvas-instances', expect.anything()), { timeout: 3000 });
  expect(stored()).toMatchObject({ name: 'Board', viewport: { panX: 5, panY: 6, zoom: 1 } });
  expect(stored().views).toEqual([{ ...zone, themeId: 'maple' }]);
  const migrated = structuredClone(stored());
  first.unmount();

  write.mockClear();
  render(<MainPanel api={api} />);
  // The usual save after a load writes the same thing again.
  await waitFor(() => expect(write).toHaveBeenCalledWith('canvas-instances', expect.anything()), { timeout: 3000 });
  expect(stored()).toEqual(migrated);
});
