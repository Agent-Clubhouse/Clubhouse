import * as fsp from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { app } from 'electron';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { removeTestTempDir } from '../../../test/temp-dir';
import {
  countOfflineItems, deleteOfflineData, getOfflineDir, getTelemetryDir, OFFLINE_PRUNE_INTERVAL_MS, pruneOfflineDir,
} from './offline';

vi.mock('fs/promises', async original => ({ ...await original<typeof import('fs/promises')>() }));

const now = Date.UTC(2025, 0, 1);
let home: string;
let queue: string;

beforeEach(async () => {
  home = await fsp.mkdtemp(path.join(os.tmpdir(), 'offline-'));
  vi.spyOn(app, 'getPath').mockImplementation(name => path.join(home, name));
  queue = path.join(home, 'home', '.clubhouse', 'telemetry', 'offline');
});

afterEach(async () => {
  await removeTestTempDir(home);
});

async function batch(name: string, size: number, ageSeconds: number) {
  const file = path.join(queue, name);
  await fsp.mkdir(path.dirname(file), { recursive: true });
  await fsp.writeFile(file, '');
  await fsp.truncate(file, size);
  const time = new Date(now - ageSeconds * 1000);
  await fsp.utimes(file, time, time);
  return file;
}

describe('offline telemetry', () => {
  it('deletes only the offline queue and tolerates repeated cleanup', async () => {
    expect(getTelemetryDir()).toBe(path.dirname(queue));
    expect(getOfflineDir()).toBe(queue);
    await batch('nested/log', 5, 1);
    const sibling = path.join(path.dirname(queue), 'settings');
    await fsp.writeFile(sibling, 'keep');
    await deleteOfflineData();
    await expect(fsp.stat(queue)).rejects.toMatchObject({ code: 'ENOENT' });
    await deleteOfflineData();
    expect(await fsp.readFile(sibling, 'utf8')).toBe('keep');
    expect(await countOfflineItems(queue)).toBe(0);
  });

  it('counts batches across signal folders without following directory links', async () => {
    await batch('traces/a', 4, 1);
    await batch('logs/b', 1, 1);
    await fsp.symlink(path.join(queue, 'logs'), path.join(queue, 'alias'), 'junction');
    expect(await countOfflineItems(queue)).toBe(2);
  });

  it('continues counting after a batch disappears between listing and stat', async () => {
    await batch('first', 3, 0);
    await batch('second', 1, 0);
    vi.spyOn(fsp, 'stat').mockRejectedValueOnce(new Error('gone'));
    expect(await countOfflineItems(queue)).toBe(1);
  });

  it('defaults to a 15-minute interval and keeps batches at exactly 48 hours old', async () => {
    expect(OFFLINE_PRUNE_INTERVAL_MS).toBe(15 * 60_000);
    const limitSeconds = 48 * 60 * 60;
    await batch('stale', 2, limitSeconds + 1);
    await batch('at-limit', 3, limitSeconds);
    vi.spyOn(Date, 'now').mockReturnValue(now);
    expect(await pruneOfflineDir(queue)).toEqual({ deletedFiles: 1, remainingBytes: 3, remainingFiles: 1 });
    expect(await fsp.readdir(queue)).toEqual(['at-limit']);
  });

  it('evicts oldest first across folders and stops at exactly 20 MiB', async () => {
    const budget = 20 * 1024 * 1024;
    await batch('a/new', budget, 1);
    const old = await batch('z/old', 1, 2);
    expect(await pruneOfflineDir(queue, { now })).toEqual({
      deletedFiles: 1, remainingBytes: budget, remainingFiles: 1,
    });
    await expect(fsp.stat(old)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('counts a locked batch against the budget and continues with the next oldest', async () => {
    await batch('locked', 5, 3);
    await batch('next', 4, 2);
    await batch('new', 2, 1);
    vi.spyOn(fsp, 'unlink').mockRejectedValueOnce(new Error('busy'));
    expect(await pruneOfflineDir(queue, { now, maxBytes: 7 })).toEqual({
      deletedFiles: 1, remainingBytes: 7, remainingFiles: 2,
    });
    expect((await fsp.readdir(queue)).sort()).toEqual(['locked', 'new']);
  });
});
