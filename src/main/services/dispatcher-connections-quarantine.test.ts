import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { removeTestTempDir } from '../../../test/temp-dir';

const fixture = vi.hoisted(() => ({ base: '' }));
vi.mock('./base-dir', () => ({ getBaseDirPath: () => fixture.base }));
vi.mock('./log-service', () => ({ appLog: vi.fn() }));
import { appLog } from './log-service';
import { readDispatcherConnections, dispatcherConnectionsPath, _resetDispatcherConnectionsForTesting } from './dispatcher-connections';

beforeEach(async () => {
  fixture.base = await fs.mkdtemp(path.join(os.tmpdir(), 'dispatcher-quarantine-'));
  _resetDispatcherConnectionsForTesting();
});
afterEach(async () => {
  vi.restoreAllMocks();
  await removeTestTempDir(fixture.base);
});

it.each([false, true])('quarantines corrupt state preserving an existing recovery copy: collision=%s', async (collision) => {
  vi.spyOn(Date, 'now').mockReturnValue(123456);
  const file = dispatcherConnectionsPath();
  const base = `${file}.corrupt-123456`;
  await fs.writeFile(file, '{broken');
  if (collision) await fs.writeFile(base, 'keep');
  await expect(readDispatcherConnections()).resolves.toEqual([]);
  const movedTo = collision ? `${base}-1` : base;
  expect(await fs.readFile(movedTo, 'utf-8')).toBe('{broken');
  if (collision) expect(await fs.readFile(base, 'utf-8')).toBe('keep');
  await expect(fs.stat(file)).rejects.toMatchObject({ code: 'ENOENT' });
  expect(appLog).toHaveBeenCalledWith('core:mcp', 'warn',
    'Dispatcher connections file was unreadable; moved it aside and continued with none',
    { meta: { file, movedTo, reason: expect.any(String) } });
});

it('strict reads leave corrupt bytes and directory entries unchanged', async () => {
  const file = dispatcherConnectionsPath();
  await fs.writeFile(file, '{broken');
  await expect(readDispatcherConnections({ strict: true })).rejects.toThrow(
    'Saved Dispatcher connections could not be read. Their file was left unchanged.');
  expect(await fs.readFile(file, 'utf-8')).toBe('{broken');
  expect(await fs.readdir(fixture.base)).toEqual([path.basename(file)]);
});

it('starts empty when missing', async () => {
  await expect(readDispatcherConnections()).resolves.toEqual([]);
  expect(await fs.readdir(fixture.base)).toEqual([]);
});

it('propagates a read I/O error without moving the source', async () => {
  const file = dispatcherConnectionsPath();
  // A directory yields EISDIR deterministically without permission/user assumptions.
  await fs.mkdir(file);
  await expect(readDispatcherConnections()).rejects.toMatchObject({ code: 'EISDIR' });
  expect((await fs.stat(file)).isDirectory()).toBe(true);
  expect(await fs.readdir(fixture.base)).toEqual([path.basename(file)]);
});
