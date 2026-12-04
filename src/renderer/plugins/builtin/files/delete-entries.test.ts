import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createMockAPI } from '../../testing';
import { deleteEntries, trashName } from './delete-entries';

const LOCAL = { mode: 'project' as const, projectId: 'p1', projectPath: '/project' };
const REMOTE = { mode: 'project' as const, projectId: 'remote||sat||p1', projectPath: '/srv/project' };

function setup(context: typeof LOCAL, answers: boolean[] = [true, true]) {
  const remove = vi.fn(async (_rel: string) => {});
  const showConfirm = vi.fn(async (_message: string, _options?: unknown) => answers.shift() ?? false);
  const showError = vi.fn();
  const api = createMockAPI({
    files: { ...createMockAPI().files, delete: remove },
    ui: { ...createMockAPI().ui, showConfirm, showError },
    context,
  });
  return { api, remove, showConfirm, showError };
}

describe('Files tab delete (#4513)', () => {
  let trash: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    trash = vi.spyOn(window.clubhouse.file, 'trash').mockResolvedValue(undefined);
  });
  afterEach(() => { trash.mockRestore(); });

  it('moves a local item to the Trash and never deletes it permanently', async () => {
    const { api, remove, showConfirm } = setup(LOCAL);
    expect(await deleteEntries(api, [{ rel: 'src', name: 'src' }])).toBe(true);
    expect(showConfirm).toHaveBeenCalledTimes(1);
    expect(showConfirm).toHaveBeenCalledWith(`Move "src" to the ${trashName()}?`, { destructive: true, confirmLabel: `Move to ${trashName()}` });
    expect(trash).toHaveBeenCalledWith('/project/src');
    expect(remove).not.toHaveBeenCalled();
  });

  it('does nothing when the first confirmation is cancelled', async () => {
    const { api, remove } = setup(LOCAL, [false]);
    expect(await deleteEntries(api, [{ rel: 'a.ts', name: 'a.ts' }])).toBe(false);
    expect(trash).not.toHaveBeenCalled();
    expect(remove).not.toHaveBeenCalled();
  });

  it('asks again before deleting permanently when the Trash refuses, and keeps the file on No', async () => {
    trash.mockRejectedValueOnce(new Error('no trash on this volume'));
    const { api, remove, showConfirm } = setup(LOCAL, [true, false]);
    await deleteEntries(api, [{ rel: 'a.ts', name: 'a.ts' }]);
    expect(showConfirm).toHaveBeenCalledTimes(2);
    expect(showConfirm).toHaveBeenLastCalledWith(`"a.ts" can't be moved to the ${trashName()}. Delete it permanently?`, { destructive: true, confirmLabel: 'Delete permanently' });
    expect(remove).not.toHaveBeenCalled();
  });

  it('deletes permanently only after the second confirmation', async () => {
    trash.mockRejectedValueOnce(new Error('no trash on this volume'));
    const { api, remove } = setup(LOCAL, [true, true]);
    await deleteEntries(api, [{ rel: 'a.ts', name: 'a.ts' }]);
    expect(remove).toHaveBeenCalledWith('a.ts');
  });

  it('only offers permanent deletion for the items the Trash refused', async () => {
    trash.mockImplementation(async (full: string) => { if (full.endsWith('b.ts')) throw new Error('refused'); });
    const { api, remove, showConfirm } = setup(LOCAL, [true, true]);
    await deleteEntries(api, [{ rel: 'a.ts', name: 'a.ts' }, { rel: 'b.ts', name: 'b.ts' }, { rel: 'c.ts', name: 'c.ts' }]);
    expect(showConfirm).toHaveBeenNthCalledWith(1, `Move 3 items to the ${trashName()}?`, expect.anything());
    expect(showConfirm).toHaveBeenLastCalledWith(`"b.ts" can't be moved to the ${trashName()}. Delete it permanently?`, expect.objectContaining({ destructive: true }));
    expect(remove).toHaveBeenCalledTimes(1);
    expect(remove).toHaveBeenCalledWith('b.ts');
  });

  it('keeps remote deletes permanent and says so', async () => {
    const { api, remove, showConfirm } = setup(REMOTE, [true]);
    await deleteEntries(api, [{ rel: 'a.ts', name: 'a.ts' }]);
    expect(showConfirm).toHaveBeenCalledWith('Delete "a.ts"? This cannot be undone.', { destructive: true, confirmLabel: 'Delete' });
    expect(trash).not.toHaveBeenCalled();
    expect(remove).toHaveBeenCalledWith('a.ts');
  });

  it('reports how many items of a multi-delete were not deleted', async () => {
    const { api, remove, showError } = setup(REMOTE, [true]);
    const notify = vi.fn();
    remove.mockImplementation(async (rel: string) => { if (rel === 'b.ts') throw new Error('EACCES'); });
    await deleteEntries(api, [{ rel: 'a.ts', name: 'a.ts' }, { rel: 'b.ts', name: 'b.ts' }, { rel: 'c.ts', name: 'c.ts' }], notify);
    expect(remove).toHaveBeenCalledTimes(3);
    expect(showError).toHaveBeenCalledWith('1 of 3 items could not be deleted.');
    expect(notify).toHaveBeenCalledWith('1 of 3 items could not be deleted.');
  });

  it('counts a failed permanent delete after a Trash refusal against the whole selection', async () => {
    trash.mockRejectedValue(new Error('refused'));
    const { api, remove, showError } = setup(LOCAL, [true, true]);
    remove.mockRejectedValueOnce(new Error('EBUSY'));
    await deleteEntries(api, [{ rel: 'a.ts', name: 'a.ts' }, { rel: 'b.ts', name: 'b.ts' }]);
    expect(showError).toHaveBeenCalledWith('1 of 2 items could not be deleted.');
  });

  it('says Recycle Bin on Windows', () => {
    const original = window.clubhouse.platform;
    Object.defineProperty(window.clubhouse, 'platform', { value: 'win32', configurable: true, writable: true });
    try { expect(trashName()).toBe('Recycle Bin'); }
    finally { Object.defineProperty(window.clubhouse, 'platform', { value: original, configurable: true, writable: true }); }
  });
});
