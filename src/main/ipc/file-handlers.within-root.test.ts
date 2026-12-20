import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { removeTestTempDir } from '../../../test/temp-dir';
import type { Project } from '../../shared/types';

vi.mock('electron', () => ({
  app: { isPackaged: false, getPath: () => '/not-a-project' },
  ipcMain: { handle: vi.fn() },
  BrowserWindow: { fromWebContents: vi.fn(() => ({ isDestroyed: () => false })) },
  shell: { showItemInFolder: vi.fn() },
}));
vi.mock('../services/project-store', () => ({ list: vi.fn() }));
vi.mock('../services/log-service', () => ({ appLog: vi.fn() }));
vi.mock('../services/search-service', () => ({ searchFiles: vi.fn() }));
vi.mock('../services/file-watch-service', () => ({ startWatch: vi.fn(), stopWatch: vi.fn() }));
vi.mock('./settings-handlers', () => ({ editorSettings: { getSettings: () => ({ editorCommand: 'code' }) } }));
vi.mock('../telemetry/facade', () => ({ tel: {
  count: vi.fn(),
  flow: async (_name: string, _options: unknown, run: (span: { set: (...args: unknown[]) => void }) => unknown) => run({ set: vi.fn() }),
} }));

import { ipcMain } from 'electron';
import { IPC } from '../../shared/ipc-channels';
import * as projectStore from '../services/project-store';
import { assertAllowedPath } from '../services/path-sandbox';
import { registerFileHandlers } from './file-handlers';
import { createMockHostEvent, installTestHostEntryUrl, wrapTestHostHandler } from './__test-utils__/mock-host-event';

let directory: string;
let worktree: string;
let otherProject: string;
let handlers: Map<string, (...args: unknown[]) => Promise<unknown>>;
const event = () => createMockHostEvent();

beforeEach(async () => {
  directory = await fs.mkdtemp(path.join(os.tmpdir(), 'panel-file-boundary-'));
  worktree = path.join(directory, 'worktree-a');
  otherProject = path.join(directory, 'registered-b');
  await fs.mkdir(path.join(worktree, 'src'), { recursive: true });
  await fs.mkdir(otherProject);
  await fs.writeFile(path.join(worktree, 'src', 'inside.txt'), 'inside A');
  await fs.writeFile(path.join(otherProject, 'secret.txt'), 'private B');
  await fs.symlink(otherProject, path.join(worktree, 'escape'), process.platform === 'win32' ? 'junction' : 'dir');
  vi.mocked(projectStore.list).mockResolvedValue([
    { id: 'a', name: 'A', path: worktree }, { id: 'b', name: 'B', path: otherProject },
  ] as Project[]);
  installTestHostEntryUrl();
  handlers = new Map();
  vi.mocked(ipcMain.handle).mockImplementation(((channel: string, handler: (...args: unknown[]) => Promise<unknown>) => {
    handlers.set(channel, wrapTestHostHandler(handler));
  }) as never);
  registerFileHandlers();
});
afterEach(async () => { await removeTestTempDir(directory); });

describe('desktop Files withinRoot boundary through real IPC handlers and filesystem', () => {
  it.each(['read', 'write', 'stat', 'tree'] as const)('rejects %s through a parent link into a different registered project', async operation => {
    const escaped = path.join(worktree, 'escape', 'secret.txt');
    // Both projects are authorized globally. The narrower panel boundary must still refuse B.
    await expect(assertAllowedPath(escaped)).resolves.toBeUndefined();
    const options = { withinRoot: worktree };
    const result = operation === 'read' ? handlers.get(IPC.FILE.READ)!(event(), escaped, options)
      : operation === 'write' ? handlers.get(IPC.FILE.WRITE)!(event(), escaped, 'overwrite B', options)
        : operation === 'stat' ? handlers.get(IPC.FILE.STAT)!(event(), escaped, options)
          : handlers.get(IPC.FILE.READ_TREE)!(event(), path.join(worktree, 'escape'), { ...options, depth: 2 });
    await expect(result).rejects.toThrow(/selected worktree root/);
    expect(await fs.readFile(path.join(otherProject, 'secret.txt'), 'utf8')).toBe('private B');
  });

  it('rejects a tree containing an escaping link even at depth one rather than returning partial or empty evidence', async () => {
    await expect(handlers.get(IPC.FILE.READ_TREE)!(event(), worktree, { withinRoot: worktree, depth: 1 })).rejects.toThrow(/selected worktree root/);
  });

  it('rejects an escaping link encountered below the requested tree directory', async () => {
    await fs.symlink(otherProject, path.join(worktree, 'src', 'nested-escape'), process.platform === 'win32' ? 'junction' : 'dir');
    await expect(handlers.get(IPC.FILE.READ_TREE)!(event(), path.join(worktree, 'src'), { withinRoot: worktree, depth: 2 })).rejects.toThrow(/selected worktree root/);
  });

  it('refuses an intermediate escape even when another link would lead back into A', async () => {
    await fs.symlink(path.join(worktree, 'src'), path.join(otherProject, 'return-to-a'), process.platform === 'win32' ? 'junction' : 'dir');
    const pathThroughB = path.join(worktree, 'escape', 'return-to-a', 'inside.txt');
    await expect(assertAllowedPath(pathThroughB)).resolves.toBeUndefined();
    await expect(handlers.get(IPC.FILE.READ)!(event(), pathThroughB, { withinRoot: worktree })).rejects.toThrow(/selected worktree root/);
  });

  it('allows scoped reads, stats, trees and new files in A and retains unscoped legacy behavior', async () => {
    const inside = path.join(worktree, 'src', 'inside.txt');
    const options = { withinRoot: worktree };
    await expect(handlers.get(IPC.FILE.READ)!(event(), inside, options)).resolves.toBe('inside A');
    await expect(handlers.get(IPC.FILE.STAT)!(event(), inside, options)).resolves.toMatchObject({ isFile: true, size: 8 });
    await expect(handlers.get(IPC.FILE.READ_TREE)!(event(), path.join(worktree, 'src'), { ...options, depth: 1 })).resolves.toMatchObject([{ name: 'inside.txt' }]);
    await handlers.get(IPC.FILE.WRITE)!(event(), path.join(worktree, 'new.txt'), 'new A', options);
    expect(await fs.readFile(path.join(worktree, 'new.txt'), 'utf8')).toBe('new A');
    await expect(handlers.get(IPC.FILE.READ)!(event(), path.join(worktree, 'escape', 'secret.txt'))).resolves.toBe('private B');
  });

  it('refuses creating a new file through an escaping parent without changing B', async () => {
    await expect(handlers.get(IPC.FILE.WRITE)!(event(), path.join(worktree, 'escape', 'new.txt'), 'outside', { withinRoot: worktree })).rejects.toThrow(/selected worktree root/);
    await expect(fs.stat(path.join(otherProject, 'new.txt'))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('allows an internal directory link while checking its destination against A', async () => {
    await fs.symlink(path.join(worktree, 'src'), path.join(worktree, 'internal'), process.platform === 'win32' ? 'junction' : 'dir');
    await expect(handlers.get(IPC.FILE.READ)!(event(), path.join(worktree, 'internal', 'inside.txt'), { withinRoot: worktree })).resolves.toBe('inside A');
  });

  // File symlinks require extra Windows privileges; directory junction coverage above runs on Windows too.
  it.skipIf(process.platform === 'win32')('rejects a leaf symlink and a dangling leaf that would create a file in B', async () => {
    const leaf = path.join(worktree, 'leaf.txt');
    await fs.symlink(path.join(otherProject, 'secret.txt'), leaf);
    const options = { withinRoot: worktree };
    await expect(handlers.get(IPC.FILE.READ)!(event(), leaf, options)).rejects.toThrow(/selected worktree root/);
    await expect(handlers.get(IPC.FILE.STAT)!(event(), leaf, options)).rejects.toThrow(/selected worktree root/);
    await expect(handlers.get(IPC.FILE.WRITE)!(event(), leaf, 'outside', options)).rejects.toThrow(/selected worktree root/);
    const dangling = path.join(worktree, 'dangling.txt');
    await fs.symlink(path.join(otherProject, 'created.txt'), dangling);
    await expect(handlers.get(IPC.FILE.WRITE)!(event(), dangling, 'outside', options)).rejects.toThrow();
    await expect(fs.stat(path.join(otherProject, 'created.txt'))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('requires withinRoot to be a registered path and rejects malformed option values', async () => {
    const inside = path.join(worktree, 'src', 'inside.txt');
    await expect(handlers.get(IPC.FILE.READ)!(event(), inside, { withinRoot: directory })).rejects.toThrow(/outside allowed project directories/);
    for (const channel of [IPC.FILE.READ, IPC.FILE.STAT, IPC.FILE.READ_TREE]) {
      expect(() => handlers.get(channel)!(event(), inside, { withinRoot: 42 })).toThrow(/withinRoot must be a string/);
    }
    expect(() => handlers.get(IPC.FILE.WRITE)!(event(), inside, 'text', { withinRoot: null })).toThrow(/withinRoot must be a string/);
  });
});
