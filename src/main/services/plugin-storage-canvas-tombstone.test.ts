import { beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs/promises';

const listTombstones = vi.hoisted(() => vi.fn());
vi.mock('./group-project-host', () => ({
  groupProjectHost: {
    listTombstones,
    // Deleted here, plus dropped copies (#3363): this test's deletes come from listTombstones.
    removedGroupProjectIds: async () => ((await listTombstones()) as Array<{ groupProjectId: string }>).map((t) => t.groupProjectId),
  },
}));
vi.mock('fs/promises', () => ({ realpath: vi.fn(async (path: string) => path), mkdir: vi.fn(), writeFile: vi.fn() }));
import { writeKey } from './plugin-storage';
import { withCanvasWriteBarrier } from './canvas-write-barrier';

beforeEach(() => { vi.clearAllMocks(); listTombstones.mockResolvedValue([{ groupProjectId: 'gp-gone' }]); });

describe('canvas persistence after group project deletion', () => {
  it('strips cards from a late renderer save before writing either copy', async () => {
    const card = { id: 'card', type: 'plugin', pluginWidgetType: 'plugin:group-project:group-project', metadata: { groupProjectId: 'gp-gone' } };
    await writeKey({ pluginId: 'canvas', scope: 'global', key: 'canvas-instances', value: [{ id: 'board', views: [card] }] });
    expect(vi.mocked(fs.writeFile)).toHaveBeenCalledTimes(2);
    for (const call of vi.mocked(fs.writeFile).mock.calls) expect(JSON.parse(String(call[1]))).toEqual([{ id: 'board', views: [] }]);
  });

  it('preserves malformed recovery data while removing recognizable deleted cards', async () => {
    const card = { id: 'card', type: 'plugin', pluginWidgetType: 'plugin:group-project:group-project', metadata: { groupProjectId: 'gp-gone' } };
    const value = [{ id: 'board', views: [null, card, { broken: true }] }, { broken: 'snapshot' }];
    await writeKey({ pluginId: 'canvas', scope: 'global', key: 'canvas-instances-recovery-123', value });
    for (const call of vi.mocked(fs.writeFile).mock.calls) expect(JSON.parse(String(call[1]))).toEqual([{ id: 'board', views: [null, { broken: true }] }, { broken: 'snapshot' }]);
  });

  it('refuses a canvas write if tombstones cannot be checked', async () => {
    listTombstones.mockRejectedValue(new Error('unreadable'));
    await expect(writeKey({ pluginId: 'canvas', scope: 'global', key: 'canvas-instances', value: [] })).rejects.toThrow('unreadable');
    expect(fs.writeFile).not.toHaveBeenCalled();
  });

  it('checks the caller inside the write barrier, after its preparation, before either copy is written (#4551)', async () => {
    let release!: () => void;
    const holder = withCanvasWriteBarrier(() => new Promise<void>((resolve) => { release = resolve; }));
    let allowed = true;
    const write = writeKey({ pluginId: 'canvas', scope: 'global', key: 'canvas-instances', value: [] },
      { beforeCommit: () => { if (!allowed) throw new Error('authorization_revoked'); } });
    await Promise.resolve();
    allowed = false;
    release();
    await holder;
    await expect(write).rejects.toThrow('authorization_revoked');
    expect(listTombstones).toHaveBeenCalled();
    expect(fs.writeFile).not.toHaveBeenCalled();
  });

  it('writes both copies when the caller still allows it at the commit point', async () => {
    await writeKey({ pluginId: 'canvas', scope: 'global', key: 'canvas-instances', value: [] }, { beforeCommit: () => {} });
    expect(fs.writeFile).toHaveBeenCalledTimes(2);
  });

  it('does not block unrelated canvas preferences on a tombstone read', async () => {
    listTombstones.mockRejectedValue(new Error('unreadable'));
    await writeKey({ pluginId: 'canvas', scope: 'global', key: 'active-canvas', value: 'board' });
    expect(listTombstones).not.toHaveBeenCalled();
    expect(fs.writeFile).toHaveBeenCalledTimes(2);
  });
});
