import { describe, it, expect, vi, beforeEach } from 'vitest';

const { trashItem, rm } = vi.hoisted(() => ({ trashItem: vi.fn(async () => {}), rm: vi.fn(async () => {}) }));
vi.mock('electron', () => ({ shell: { trashItem } }));
vi.mock('fs/promises', async (importOriginal) => ({ ...(await importOriginal<typeof import('fs/promises')>()), rm }));

import { trash } from './file-service';

describe('file-service trash (#4513)', () => {
  beforeEach(() => { trashItem.mockClear(); rm.mockClear(); });

  it('moves the path to the system Trash and never removes it', async () => {
    await trash('/project/src');
    expect(trashItem).toHaveBeenCalledWith('/project/src');
    expect(rm).not.toHaveBeenCalled();
  });

  it('rejects when the Trash refuses, still without removing anything', async () => {
    trashItem.mockRejectedValueOnce(new Error('no trash on this volume'));
    await expect(trash('/mnt/share/a.ts')).rejects.toThrow('no trash on this volume');
    expect(rm).not.toHaveBeenCalled();
  });
});
