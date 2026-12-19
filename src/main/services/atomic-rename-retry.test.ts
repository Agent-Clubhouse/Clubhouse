import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { removeTestTempDir } from '../../../test/temp-dir';
import { _setRenameSleepForTesting, RENAME_RETRY_DELAYS_MS, renameWithRetry } from './atomic-rename-retry';

const realPlatform = Object.getOwnPropertyDescriptor(process, 'platform')!;
const setPlatform = (value: string) => Object.defineProperty(process, 'platform', { ...realPlatform, value });
const lockError = (code: string) => Object.assign(new Error(code), { code });

describe('renameWithRetry', () => {
  let dir = '';
  let delays: number[] = [];
  let restoreSleep: () => void;
  beforeEach(async () => {
    dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'rename-retry-'));
    delays = [];
    restoreSleep = _setRenameSleepForTesting(async (ms) => { delays.push(ms); });
    setPlatform('win32');
  });
  afterEach(async () => {
    Object.defineProperty(process, 'platform', realPlatform);
    restoreSleep();
    vi.restoreAllMocks();
    await removeTestTempDir(dir);
  });

  it.each(['EPERM', 'EBUSY', 'EACCES'])('retries a transient %s and then succeeds', async (code) => {
    const from = path.join(dir, 'a'); const to = path.join(dir, 'b');
    await fs.promises.writeFile(from, 'new');
    const real = fs.promises.rename.bind(fs.promises);
    let calls = 0;
    vi.spyOn(fs.promises, 'rename').mockImplementation(async (a, b) => { if (++calls <= 2) throw lockError(code); return real(a, b); });
    await renameWithRetry(from, to);
    expect(calls).toBe(3);
    expect(delays).toEqual(RENAME_RETRY_DELAYS_MS.slice(0, 2));
    expect(await fs.promises.readFile(to, 'utf8')).toBe('new');
  });

  it('rethrows after the bounded retries are exhausted', async () => {
    const spy = vi.spyOn(fs.promises, 'rename').mockRejectedValue(lockError('EBUSY'));
    await expect(renameWithRetry('x', 'y')).rejects.toMatchObject({ code: 'EBUSY' });
    expect(spy).toHaveBeenCalledTimes(RENAME_RETRY_DELAYS_MS.length + 1);
    expect(delays).toEqual([...RENAME_RETRY_DELAYS_MS]);
  });

  it.each(['ENOENT', 'ENOSPC'])('does not retry %s', async (code) => {
    const spy = vi.spyOn(fs.promises, 'rename').mockRejectedValue(lockError(code));
    await expect(renameWithRetry('x', 'y')).rejects.toMatchObject({ code });
    expect(spy).toHaveBeenCalledTimes(1);
    expect(delays).toEqual([]);
  });

  it('does not retry lock errors off Windows', async () => {
    setPlatform('linux');
    const spy = vi.spyOn(fs.promises, 'rename').mockRejectedValue(lockError('EPERM'));
    await expect(renameWithRetry('x', 'y')).rejects.toMatchObject({ code: 'EPERM' });
    expect(spy).toHaveBeenCalledTimes(1);
  });
});
