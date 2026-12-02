/** Windows path semantics against a modeled filesystem, runnable on every desktop test host. */
import { afterEach, expect, it, vi } from 'vitest';
import * as win from 'node:path';
const state = vi.hoisted(() => ({ roots: [] as string[] }));
vi.mock('path', async () => ({ ...(await import('node:path')).win32 }));
vi.mock('fs/promises', () => ({
  lstat: vi.fn(async () => ({ isSymbolicLink: () => false })),
  realpath: vi.fn(async (name: string) => name),
}));
vi.mock('electron', () => ({ app: { isPackaged: false, getPath: () => 'C:\\Users\\Person' } }));
vi.mock('./project-store', () => ({ list: async () => state.roots.map(path => ({ path })) }));
vi.mock('./log-service', () => ({ appLog: vi.fn() }));
vi.mock('../telemetry/facade', () => ({ tel: { count: vi.fn() } }));
import { assertAllowedPath, resolveRealPath } from './path-sandbox';
afterEach(() => vi.unstubAllGlobals());
it.each([
  ['C:\\work\\project', 'C:\\work\\project\\folder\\..\\file.zip'],
  ['C:\\work\\project', 'C:/work/project/folder/../file.zip'],
  ['\\\\server\\share\\project', '\\\\server\\share\\project\\folder\\..\\file.zip'],
])('keeps Windows separators/drive/UNC resolution inside %s', async (root, source) => {
  vi.stubGlobal('process', { ...process, platform: 'win32' }); state.roots = [root];
  expect(await resolveRealPath(source)).toBe(win.win32.resolve(source));
  await expect(assertAllowedPath(source)).resolves.toBeUndefined();
  await expect(assertAllowedPath(win.win32.join(root, '..', 'outside.zip'), { redactPath: true })).rejects.toThrow('Access denied');
});
