import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs/promises';
import * as path from 'path';
import * as os from 'os';
import { readOnlyWorktreeFile } from './read-only-worktree-file';
vi.mock('fs/promises', async (original) => {
  const actual = await original<typeof import('fs/promises')>();
  return { ...actual, open: vi.fn(actual.open) };
});

let folder: string;
beforeEach(async () => { folder = await fs.mkdtemp(path.join(os.tmpdir(), 'clubhouse-passive-file-')); });
afterEach(async () => { await fs.rm(folder, { recursive: true, force: true }); });
describe('selected worktree passive file evidence', () => {
  it('reads ordinary bounded files and distinguishes missing, links, directories and large files', async () => {
    await fs.mkdir(path.join(folder, 'sub'));
    await fs.writeFile(path.join(folder, 'sub', 'file'), 'visible');
    expect(await readOnlyWorktreeFile(folder, 'sub/file')).toEqual({ state: 'ok', bytes: Buffer.from('visible'), mode: '100644' });
    expect(await readOnlyWorktreeFile(folder, 'missing')).toEqual({ state: 'missing' });
    expect(await readOnlyWorktreeFile(folder, 'sub')).toEqual({ state: 'directory' });
    expect(await readOnlyWorktreeFile(folder, 'sub/file', 2)).toEqual({ state: 'too-large' });
    await fs.symlink(path.join(folder, 'sub'), path.join(folder, 'alias'));
    expect(await readOnlyWorktreeFile(folder, 'alias/file')).toEqual({ state: 'unsafe' });
    await fs.symlink(path.join(folder, 'sub', 'file'), path.join(folder, 'link'));
    expect(await readOnlyWorktreeFile(folder, 'link')).toEqual({ state: 'unsafe' });
    for (const p of ['../outside', '/outside', '.git/config', 'sub/../sub/file', 'sub\\file', 'sub\0file']) expect(await readOnlyWorktreeFile(folder, p)).toEqual({ state: 'unsafe' });
  });
  it.each([false, true])('rejects a replaced ancestor before any opened descriptor bytes can escape, prefix=%s', async (prefix) => {
    const root = path.join(folder, 'root');
    const outside = path.join(folder, 'outside');
    await fs.mkdir(path.join(root, 'sub'), { recursive: true });
    await fs.mkdir(outside);
    await fs.writeFile(path.join(root, 'sub', 'file'), 'ordinary');
    await fs.writeFile(path.join(outside, 'file'), 'PRIVATE_OUTSIDE_SECRET');
    const open = vi.mocked(fs.open).getMockImplementation()!;
    vi.mocked(fs.open).mockImplementationOnce(async (...args: Parameters<typeof fs.open>) => {
      await fs.rename(path.join(root, 'sub'), path.join(root, 'original'));
      await fs.symlink(outside, path.join(root, 'sub'));
      return open(...args);
    });
    const result = await readOnlyWorktreeFile(root, 'sub/file', 1024, { prefix });
    expect.soft(result.state).not.toBe('ok');
    expect.soft(JSON.stringify(result)).not.toContain('PRIVATE_OUTSIDE_SECRET');
    expect.soft(result.state === 'ok' ? result.bytes.toString('utf8') : '').not.toContain('PRIVATE_OUTSIDE_SECRET');
  });
  it.each([false, true])('keeps default missing semantics and opts strict readers into disappearance refusal, strict=%s', async strictMissing => {
    await fs.writeFile(path.join(folder, 'history.json'), 'observed');
    const open = vi.mocked(fs.open).getMockImplementation()!;
    vi.mocked(fs.open).mockImplementationOnce(async (...args: Parameters<typeof fs.open>) => {
      await fs.rename(path.join(folder, 'history.json'), path.join(folder, 'retained.json'));
      return open(...args);
    });
    expect(await readOnlyWorktreeFile(folder, 'history.json', 1024, { strictMissing })).toEqual({ state: strictMissing ? 'unreadable' : 'missing' });
  });
  it('allows genuine initial absence in strict mode without creating files', async () => {
    expect(await readOnlyWorktreeFile(folder, 'initially-absent', 1024, { strictMissing: true })).toEqual({ state: 'missing' });
    expect(await fs.readdir(folder)).toEqual([]);
  });
  it('refuses ambiguous absence when directory contents changed after the ancestor witness', async () => {
    await fs.writeFile(path.join(folder, 'history'), 'requested');
    const actual = await vi.importActual<typeof import('fs/promises')>('fs/promises');
    const stat = vi.spyOn(fs, 'lstat').mockImplementationOnce(async (...args: Parameters<typeof fs.lstat>) => {
      const prior = await actual.lstat(...args);
      await fs.rename(path.join(folder, 'history'), path.join(folder, 'retained'));
      await fs.utimes(folder, new Date('2000-01-01T00:00:00Z'), new Date('2000-01-01T00:00:00Z'));
      return prior;
    });
    try {
      expect(await readOnlyWorktreeFile(folder, 'history', 1024, { strictMissing: true })).toEqual({ state: 'unreadable' });
    } finally { stat.mockRestore(); }
  });

  describe('strict absence while folders change', () => {
    const LONG_AGO = new Date('2000-01-01T00:00:00Z');
    beforeEach(async () => {
      await fs.mkdir(path.join(folder, 'sub'));
      for (const directory of [folder, path.join(folder, 'sub')]) await fs.utimes(directory, LONG_AGO, LONG_AGO);
    });
    afterEach(() => fs.rm(folder + '-away', { recursive: true, force: true }));

    /** Looks for sub/config, running `change` once `folder` (1) or `sub` as well (2) was observed. */
    async function lookDuring(change: () => Promise<unknown>, observed: 1 | 2 = 2) {
      const actual = await vi.importActual<typeof import('fs/promises')>('fs/promises');
      let calls = 0;
      const stat = vi.spyOn(fs, 'lstat').mockImplementation((async (...args: Parameters<typeof fs.lstat>) => {
        const result = await actual.lstat(...args);
        if (++calls === observed) await change();
        return result;
      }) as typeof fs.lstat);
      try {
        return await readOnlyWorktreeFile(folder, 'sub/config', 1024, { strictMissing: true });
      } finally { stat.mockRestore(); }
    }

    it.each([1, 2] as const)('reports a missing file while unrelated entries come and go above its folder (%s observed)', async (observed) => {
      expect(await lookDuring(async () => {
        await fs.mkdir(path.join(folder, 'another-program'));
        await fs.writeFile(path.join(folder, 'another-file'), '');
        await fs.rm(path.join(folder, 'another-file'));
      }, observed)).toEqual({ state: 'missing' });
    });

    it('refuses absence when the folder it looked in changed', async () => {
      expect(await lookDuring(() => fs.writeFile(path.join(folder, 'sub', 'another'), ''))).toEqual({ state: 'unreadable' });
    });

    it.skipIf(process.platform === 'win32')('refuses absence when a folder above was swapped, linked or moved away and back', async () => {
      const ctime = async () => (await vi.importActual<typeof import('fs/promises')>('fs/promises')).lstat(folder, { bigint: true }).then((s) => s.ctimeNs);
      const before = await ctime();
      expect(await lookDuring(async () => {
        do {
          await fs.rename(folder, folder + '-away');
          await fs.rename(folder + '-away', folder);
        } while (await ctime() === before);
      })).toEqual({ state: 'unreadable' });
      expect(await lookDuring(async () => {
        await fs.rename(folder, folder + '-away');
        await fs.mkdir(folder);
        await fs.rename(path.join(folder + '-away', 'sub'), path.join(folder, 'sub'));
      })).toEqual({ state: 'unreadable' });
      await fs.rm(folder + '-away', { recursive: true });
      expect(await lookDuring(async () => {
        await fs.rename(folder, folder + '-away');
        await fs.symlink(folder + '-away', folder);
      })).toEqual({ state: 'unreadable' });
    });
  });

  it('refuses a disappearing observed ancestor before leaf inspection in strict mode', async () => {
    await fs.mkdir(path.join(folder, 'sub'));
    const actual = await vi.importActual<typeof import('fs/promises')>('fs/promises');
    const stat = vi.spyOn(fs, 'lstat').mockImplementationOnce(async (...args: Parameters<typeof fs.lstat>) => {
      const rootStat = await actual.lstat(...args);
      await fs.rename(folder, folder + '-retained');
      return rootStat;
    });
    try {
      expect(await readOnlyWorktreeFile(folder, 'sub/history', 1024, { strictMissing: true })).toEqual({ state: 'unreadable' });
    } finally { stat.mockRestore(); await fs.rename(folder + '-retained', folder); }
  });

  it('admits an explicitly requested bounded prefix without changing full-file comparison limits', async () => {
    const file = path.join(folder, 'large'); await fs.writeFile(file, 'visible-prefix-' + 'PRIVATE_NOTES'.repeat(10000));
    const before = await fs.stat(file); let bytes = 0;
    const open = vi.mocked(fs.open).getMockImplementation()!;
    vi.mocked(fs.open).mockImplementationOnce(async (...args: Parameters<typeof fs.open>) => {
      const handle = await open(...args), read = handle.read.bind(handle);
      vi.spyOn(handle, 'read').mockImplementation(async (...args: Parameters<typeof read>) => { const result = await Reflect.apply(read, handle, args); bytes += result.bytesRead; return result; });
      return handle;
    });
    const prefix = await readOnlyWorktreeFile(folder, 'large', 14, { prefix: true });
    expect(prefix).toEqual({ state: 'ok', bytes: Buffer.from('visible-prefix'), mode: '100644', truncated: true });
    expect(bytes).toBeGreaterThan(0); expect(bytes).toBeLessThanOrEqual(15);
    expect(await readOnlyWorktreeFile(folder, 'large', 14)).toEqual({ state: 'too-large' });
    const after = await fs.stat(file); expect([after.ino, after.mtimeMs, after.size]).toEqual([before.ino, before.mtimeMs, before.size]);
    await fs.symlink(file, path.join(folder, 'linked')); expect(await readOnlyWorktreeFile(folder, 'linked', 14, { prefix: true })).toEqual({ state: 'unsafe' });
  });
  it.each([false, true])('rejects a replaced ancestor even when its leaf is a hard link to the pinned inode, prefix=%s', async (prefix) => {
    const root = path.join(folder, 'root'), outside = path.join(folder, 'outside');
    await fs.mkdir(path.join(root, 'sub'), { recursive: true });
    await fs.mkdir(outside);
    await fs.writeFile(path.join(root, 'sub', 'file'), 'ordinary');
    await fs.link(path.join(root, 'sub', 'file'), path.join(outside, 'file'));
    const open = vi.mocked(fs.open).getMockImplementation()!;
    vi.mocked(fs.open).mockImplementationOnce(async (...args: Parameters<typeof fs.open>) => {
      await fs.rename(path.join(root, 'sub'), path.join(root, 'original'));
      await fs.symlink(outside, path.join(root, 'sub'));
      await fs.writeFile(path.join(outside, 'file'), 'PRIVATE_HARDLINK_SECRET');
      return open(...args);
    });
    const result = await readOnlyWorktreeFile(root, 'sub/file', 1024, { prefix });
    expect.soft(result.state).not.toBe('ok');
    expect.soft(JSON.stringify(result)).not.toContain('PRIVATE_HARDLINK_SECRET');
    expect.soft(result.state === 'ok' ? result.bytes.toString('utf8') : '').not.toContain('PRIVATE_HARDLINK_SECRET');
  });
});
