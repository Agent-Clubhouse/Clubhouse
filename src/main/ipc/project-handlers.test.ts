import { hydrateProjectLinks, changeProjectLinks } from '../services/project-links-store';
vi.mock('../services/project-links-store', () => ({ projectLinksStore: () => ({ onChange: vi.fn() }), hydrateProjectLinks: vi.fn(), changeProjectLinks: vi.fn() }));
import { describe, it, expect, beforeEach, vi } from 'vitest';
import * as path from 'path';
import { execSync } from 'child_process';

vi.mock('./project-import-handlers', () => ({ registerProjectImportHandlers: vi.fn() }));

vi.mock('electron', () => {
  const mockWin = {
    id: 1,
    isDestroyed: () => false,
    webContents: { getURL: () => 'http://localhost:3000' },
  };

  return {
    BrowserWindow: {
      getFocusedWindow: vi.fn(() => mockWin),
      getAllWindows: () => [mockWin],
      fromWebContents: vi.fn(() => mockWin),
    },
    dialog: {
      showOpenDialog: vi.fn(async () => ({ canceled: true, filePaths: [] as string[] })),
    },
    ipcMain: {
      handle: vi.fn(),
    },
  };
});

const folderInventory = vi.hoisted(() => ({
  projects: vi.fn(),
  review: vi.fn(),
  reserved: vi.fn(),
  saved: vi.fn(),
  cached: vi.fn(),
}));
const leftovers = vi.hoisted(() => ({ remove: vi.fn(), changed: vi.fn(async () => ({})) }));
vi.mock('../services/agent-folder-removal', () => ({ deleteLeftoverFolder: leftovers.remove, lastChanged: leftovers.changed }));
const assertNoQuickAgentsIn = vi.hoisted(() => vi.fn());
vi.mock('../services/agent-delete', () => ({ assertNoQuickAgentsIn }));
vi.mock('../services/agent-folder-review', () => ({ reviewUntrackedAgentFolders: folderInventory.review }));
vi.mock('../services/agent-durable-creation', () => ({ reservedAgentFolders: folderInventory.reserved }));
vi.mock('../services/agent-config-queries', () => ({
  peekDurableConfigsChecked: folderInventory.saved, peekCachedDurableConfigs: folderInventory.cached,
}));
vi.mock('../services/project-store', () => ({
  list: vi.fn(() => []),
  peekProjectsChecked: folderInventory.projects,
  add: vi.fn((dirPath: string) => ({ id: 'proj_1', name: 'test', path: dirPath })),
  addProject: vi.fn((dirPath: string) => ({ project: { id: 'proj_1', name: 'test', path: dirPath }, created: true })),
  canonicalProjectPath: vi.fn((dirPath: string) => dirPath),
  remove: vi.fn(),
  update: vi.fn(() => []),
  reorder: vi.fn(() => []),
  readIconData: vi.fn(() => 'data:image/png;base64,abc123'),
  saveCroppedIcon: vi.fn(() => 'icon_proj_1.png'),
  onProjectsChanged: vi.fn(),
}));

vi.mock('../services/agent-config', () => ({
  initializeDurableProjects: vi.fn(async () => {}),
  ensureGitignore: vi.fn(),
}));

vi.mock('../services/git-service', () => ({
  isInsideGitRepo: vi.fn(),
  getDefaultBranch: vi.fn(),
  getOriginUrl: vi.fn(),
}));

vi.mock('../services/log-service', () => ({
  appLog: vi.fn(),
}));

vi.mock('child_process', () => ({
  execSync: vi.fn(),
}));

vi.mock('../services/agent-settings-service', () => ({
  readLaunchWrapper: vi.fn(async () => undefined),
  writeLaunchWrapper: vi.fn(async () => undefined),
  readMcpCatalog: vi.fn(async () => []),
  writeMcpCatalog: vi.fn(async () => undefined),
  readDefaultMcps: vi.fn(async () => []),
  writeDefaultMcps: vi.fn(async () => undefined),
  readWrapperCatalogSnapshot: vi.fn(async () => undefined),
  writeWrapperCatalogSnapshot: vi.fn(async () => undefined),
}));

vi.mock('fs', async () => {
  const actual = await vi.importActual<typeof import('fs')>('fs');
  return {
    ...actual,
    existsSync: vi.fn(() => false),
    readdirSync: vi.fn(() => []),
    rmSync: vi.fn(),
    readFileSync: vi.fn(() => Buffer.from('fake-image-data')),
  };
});

vi.mock('fs/promises', () => ({
  access: vi.fn(() => Promise.reject(new Error('ENOENT'))),
  readFile: vi.fn(() => Promise.resolve(Buffer.from('fake-image-data'))),
  readdir: vi.fn(() => Promise.resolve([])),
  rm: vi.fn(() => Promise.resolve(undefined)),
}));

vi.mock('../services/project-state-store', () => ({
  hydrateProjectState: vi.fn(() => ({ pinnedProjectIds: ['p'], inactiveProjectIds: [], projectActivity: {}, idleDays: 7 })),
  applyProjectStateChange: vi.fn(() => true),
  onProjectStateChange: vi.fn(),
}));

vi.mock('../services/linked-project-state-service', () => ({ startLinkedProjectStateService: vi.fn() }));

vi.mock('../util/ipc-broadcast', () => ({ onWindowBroadcast: () => () => {}, broadcastToAllWindows: vi.fn() }));

vi.mock('../services/path-sandbox', () => ({
  assertAllowedPath: vi.fn(async () => undefined),
}));

import { BrowserWindow, dialog, ipcMain } from 'electron';
import * as fsp from 'fs/promises';
import { IPC } from '../../shared/ipc-channels';
import * as projectStore from '../services/project-store';
import { ensureGitignore } from '../services/agent-config';
import { appLog } from '../services/log-service';
import { isInsideGitRepo } from '../services/git-service';
import { assertAllowedPath } from '../services/path-sandbox';
import * as settingsService from '../services/agent-settings-service';
import { PROJECTS_CHANGE_DEBOUNCE_MS, registerProjectHandlers } from './project-handlers';
import { installTestHostEntryUrl, wrapTestHostHandler } from './__test-utils__/mock-host-event';
import * as projectStateStore from '../services/project-state-store';
import { broadcastToAllWindows } from '../util/ipc-broadcast';

describe('project-handlers', () => {
  let handlers: Map<string, (...args: any[]) => any>;

  beforeEach(() => {
    vi.clearAllMocks();
    installTestHostEntryUrl();
    handlers = new Map();
    vi.mocked(ipcMain.handle).mockImplementation((channel: string, handler: any) => {
      handlers.set(channel, wrapTestHostHandler(handler));
    });
    registerProjectHandlers();
    // Reset fsp mocks to default behavior
    vi.mocked(fsp.access).mockRejectedValue(new Error('ENOENT'));
    vi.mocked(fsp.readFile).mockResolvedValue(Buffer.from('fake-image-data'));
    vi.mocked(fsp.readdir).mockResolvedValue([]);
    vi.mocked(fsp.rm).mockResolvedValue(undefined);
  });

  // --- Registration ---

  it('hydrates legacy links and sends person edits to the shared replica', async () => {
    const legacy = { links: [['a', 'b']], keptSeparate: ['a\nb'] };
    await handlers.get(IPC.PROJECT.LINKS_HYDRATE)!({}, legacy);
    expect(hydrateProjectLinks).toHaveBeenCalledWith(legacy);
    const op = { type: 'keepSeparate', a: 'a', b: 'b' };
    await handlers.get(IPC.PROJECT.LINKS_APPLY)!({}, op);
    expect(changeProjectLinks).toHaveBeenCalledWith(op);
  });

  it('registers all expected IPC handlers', () => {
    const expectedChannels = [
      IPC.PROJECT.LIST,
      IPC.PROJECT.ADD,
      IPC.PROJECT.REMOVE,
      IPC.PROJECT.PICK_DIR,
      IPC.PROJECT.CHECK_GIT,
      IPC.PROJECT.GIT_INIT,
      IPC.PROJECT.UPDATE,
      IPC.PROJECT.REORDER,
      IPC.PROJECT.READ_ICON,
      IPC.PROJECT.PICK_IMAGE,
      IPC.PROJECT.SAVE_CROPPED_ICON,
      IPC.PROJECT.REVIEW_AGENT_FOLDERS,
      IPC.PROJECT.DELETE_AGENT_FOLDER,
      IPC.PROJECT.LIST_CLUBHOUSE_FILES,
      IPC.PROJECT.RESET_PROJECT,
      IPC.PROJECT.READ_LAUNCH_WRAPPER,
      IPC.PROJECT.WRITE_LAUNCH_WRAPPER,
      IPC.PROJECT.READ_MCP_CATALOG,
      IPC.PROJECT.WRITE_MCP_CATALOG,
      IPC.PROJECT.READ_DEFAULT_MCPS,
      IPC.PROJECT.WRITE_DEFAULT_MCPS,
      IPC.PROJECT.READ_WRAPPER_CATALOG_SNAPSHOT,
      IPC.PROJECT.WRITE_WRAPPER_CATALOG_SNAPSHOT,
    ];
    for (const channel of expectedChannels) {
      expect(handlers.has(channel)).toBe(true);
    }
  });

  // --- LIST ---

  it('LIST delegates to projectStore.list', async () => {
    const mockProjects = [{ id: 'proj_1', name: 'Test', path: '/tmp/test' }];
    vi.mocked(projectStore.list).mockReturnValueOnce(mockProjects as any);

    const handler = handlers.get(IPC.PROJECT.LIST)!;
    const result = await handler({});

    expect(projectStore.list).toHaveBeenCalled();
    expect(result).toEqual(mockProjects);
  });

  // --- ADD ---

  it('ADD delegates to projectStore.addProject and calls ensureGitignore', async () => {
    const handler = handlers.get(IPC.PROJECT.ADD)!;
    const result = await handler({}, '/tmp/my-project');

    expect(projectStore.addProject).toHaveBeenCalledWith('/tmp/my-project');
    expect(ensureGitignore).toHaveBeenCalledWith('/tmp/my-project');
    expect(result).toEqual({ id: 'proj_1', name: 'test', path: '/tmp/my-project' });
  });

  it('ADD returns project even when ensureGitignore throws', async () => {
    vi.mocked(ensureGitignore).mockImplementationOnce(() => {
      throw new Error('permission denied');
    });

    const handler = handlers.get(IPC.PROJECT.ADD)!;
    const result = await handler({}, '/tmp/readonly-project');

    expect(projectStore.addProject).toHaveBeenCalledWith('/tmp/readonly-project');
    expect(result).toEqual({ id: 'proj_1', name: 'test', path: '/tmp/readonly-project' });
  });

  it('ADD of a folder that is already a project returns it and leaves its .gitignore alone (#3236)', async () => {
    const existing = { id: 'proj_old', name: 'test', path: '/tmp/my-project' };
    vi.mocked(projectStore.addProject).mockResolvedValueOnce({ project: existing, created: false });

    const handler = handlers.get(IPC.PROJECT.ADD)!;
    const result = await handler({}, '/tmp/my-project/');

    expect(result).toEqual(existing);
    expect(ensureGitignore).not.toHaveBeenCalled();
  });

  it('rejects invalid project paths before delegating', async () => {
    const handler = handlers.get(IPC.PROJECT.ADD)!;
    expect(() => handler({}, { bad: true })).toThrow('arg1 must be a string');
    expect(projectStore.addProject).not.toHaveBeenCalled();
  });

  // --- REMOVE ---

  it('REMOVE delegates to projectStore.remove', async () => {
    const handler = handlers.get(IPC.PROJECT.REMOVE)!;
    await handler({}, 'proj_42');

    expect(projectStore.remove).toHaveBeenCalledWith('proj_42');
  });

  // --- PICK_DIR ---

  it('PICK_DIR opens dialog with createDirectory property', async () => {
    const handler = handlers.get(IPC.PROJECT.PICK_DIR)!;
    await handler({});

    expect(dialog.showOpenDialog).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        properties: expect.arrayContaining(['openDirectory', 'createDirectory']),
      }),
    );
  });

  it('PICK_DIR returns null when no focused window', async () => {
    vi.mocked(BrowserWindow.getFocusedWindow).mockReturnValueOnce(null);
    const handler = handlers.get(IPC.PROJECT.PICK_DIR)!;
    const result = await handler({});
    expect(result).toBeNull();
  });

  it('PICK_DIR returns null when dialog is canceled', async () => {
    vi.mocked(dialog.showOpenDialog).mockResolvedValueOnce({
      canceled: true,
      filePaths: [],
    });
    const handler = handlers.get(IPC.PROJECT.PICK_DIR)!;
    const result = await handler({});
    expect(result).toBeNull();
  });

  it('PICK_DIR returns selected path on success', async () => {
    vi.mocked(dialog.showOpenDialog).mockResolvedValueOnce({
      canceled: false,
      filePaths: ['/Users/me/new-project'],
    });
    const handler = handlers.get(IPC.PROJECT.PICK_DIR)!;
    const result = await handler({});
    expect(result).toBe('/Users/me/new-project');
  });

  // --- CHECK_GIT ---

  it('CHECK_GIT returns true when inside a git repo', async () => {
    vi.mocked(isInsideGitRepo).mockResolvedValueOnce(true);

    const handler = handlers.get(IPC.PROJECT.CHECK_GIT)!;
    const result = await handler({}, '/tmp/my-project');

    expect(isInsideGitRepo).toHaveBeenCalledWith('/tmp/my-project');
    expect(result).toBe(true);
  });

  it('CHECK_GIT returns false when not inside a git repo', async () => {
    vi.mocked(isInsideGitRepo).mockResolvedValueOnce(false);

    const handler = handlers.get(IPC.PROJECT.CHECK_GIT)!;
    const result = await handler({}, '/tmp/no-git-project');

    expect(isInsideGitRepo).toHaveBeenCalledWith('/tmp/no-git-project');
    expect(result).toBe(false);
  });

  // --- GIT_INIT ---

  it('GIT_INIT runs git init and returns true on success', async () => {
    const handler = handlers.get(IPC.PROJECT.GIT_INIT)!;
    const result = await handler({}, '/tmp/new-project');

    expect(execSync).toHaveBeenCalledWith('git init', {
      cwd: '/tmp/new-project',
      encoding: 'utf-8',
    });
    expect(result).toBe(true);
  });

  it('GIT_INIT returns false when execSync throws', async () => {
    vi.mocked(execSync).mockImplementationOnce(() => {
      throw new Error('git not found');
    });

    const handler = handlers.get(IPC.PROJECT.GIT_INIT)!;
    const result = await handler({}, '/tmp/bad-project');

    expect(result).toBe(false);
  });

  // --- UPDATE ---

  it('UPDATE delegates to projectStore.update with id and updates', async () => {
    const mockUpdated = [{ id: 'proj_1', name: 'Renamed', path: '/tmp/test' }];
    vi.mocked(projectStore.update).mockReturnValueOnce(mockUpdated as any);

    const handler = handlers.get(IPC.PROJECT.UPDATE)!;
    const result = await handler({}, 'proj_1', { displayName: 'Renamed' });

    expect(projectStore.update).toHaveBeenCalledWith('proj_1', { displayName: 'Renamed' });
    expect(result).toEqual(mockUpdated);
  });

  // --- REORDER ---

  it('REORDER delegates to projectStore.reorder', async () => {
    const ordered = ['proj_2', 'proj_1', 'proj_3'];
    const mockResult = [{ id: 'proj_2' }, { id: 'proj_1' }, { id: 'proj_3' }];
    vi.mocked(projectStore.reorder).mockReturnValueOnce(mockResult as any);

    const handler = handlers.get(IPC.PROJECT.REORDER)!;
    const result = await handler({}, ordered);

    expect(projectStore.reorder).toHaveBeenCalledWith(ordered);
    expect(result).toEqual(mockResult);
  });

  // --- READ_ICON ---

  it('READ_ICON delegates to projectStore.readIconData', async () => {
    const handler = handlers.get(IPC.PROJECT.READ_ICON)!;
    const result = await handler({}, 'icon_proj_1.png');

    expect(projectStore.readIconData).toHaveBeenCalledWith('icon_proj_1.png');
    expect(result).toBe('data:image/png;base64,abc123');
  });

  // --- PICK_IMAGE ---

  it('PICK_IMAGE returns null when no focused window', async () => {
    vi.mocked(BrowserWindow.getFocusedWindow).mockReturnValueOnce(null);

    const handler = handlers.get(IPC.PROJECT.PICK_IMAGE)!;
    const result = await handler({});

    expect(result).toBeNull();
  });

  it('PICK_IMAGE returns null when dialog is canceled', async () => {
    vi.mocked(dialog.showOpenDialog).mockResolvedValueOnce({
      canceled: true,
      filePaths: [],
    });

    const handler = handlers.get(IPC.PROJECT.PICK_IMAGE)!;
    const result = await handler({});

    expect(result).toBeNull();
  });

  it('PICK_IMAGE returns base64 data URL for PNG', async () => {
    vi.mocked(dialog.showOpenDialog).mockResolvedValueOnce({
      canceled: false,
      filePaths: ['/Users/me/photo.png'],
    });
    vi.mocked(fsp.readFile).mockResolvedValueOnce(Buffer.from('png-data'));

    const handler = handlers.get(IPC.PROJECT.PICK_IMAGE)!;
    const result = await handler({});

    expect(fsp.readFile).toHaveBeenCalledWith('/Users/me/photo.png');
    const expected = `data:image/png;base64,${Buffer.from('png-data').toString('base64')}`;
    expect(result).toBe(expected);
  });

  it('PICK_IMAGE returns correct MIME for JPEG', async () => {
    vi.mocked(dialog.showOpenDialog).mockResolvedValueOnce({
      canceled: false,
      filePaths: ['/Users/me/photo.jpg'],
    });
    vi.mocked(fsp.readFile).mockResolvedValueOnce(Buffer.from('jpg-data'));

    const handler = handlers.get(IPC.PROJECT.PICK_IMAGE)!;
    const result = await handler({});

    expect(result).toContain('data:image/jpeg;base64,');
  });

  it('PICK_IMAGE returns correct MIME for GIF', async () => {
    vi.mocked(dialog.showOpenDialog).mockResolvedValueOnce({
      canceled: false,
      filePaths: ['/Users/me/anim.gif'],
    });
    vi.mocked(fsp.readFile).mockResolvedValueOnce(Buffer.from('gif-data'));

    const handler = handlers.get(IPC.PROJECT.PICK_IMAGE)!;
    const result = await handler({});

    expect(result).toContain('data:image/gif;base64,');
  });

  it('PICK_IMAGE returns correct MIME for WebP', async () => {
    vi.mocked(dialog.showOpenDialog).mockResolvedValueOnce({
      canceled: false,
      filePaths: ['/Users/me/image.webp'],
    });
    vi.mocked(fsp.readFile).mockResolvedValueOnce(Buffer.from('webp-data'));

    const handler = handlers.get(IPC.PROJECT.PICK_IMAGE)!;
    const result = await handler({});

    expect(result).toContain('data:image/webp;base64,');
  });

  it('PICK_IMAGE returns correct MIME for SVG', async () => {
    vi.mocked(dialog.showOpenDialog).mockResolvedValueOnce({
      canceled: false,
      filePaths: ['/Users/me/logo.svg'],
    });
    vi.mocked(fsp.readFile).mockResolvedValueOnce(Buffer.from('<svg></svg>'));

    const handler = handlers.get(IPC.PROJECT.PICK_IMAGE)!;
    const result = await handler({});

    expect(result).toContain('data:image/svg+xml;base64,');
  });

  it('PICK_IMAGE falls back to image/png for unknown extension', async () => {
    vi.mocked(dialog.showOpenDialog).mockResolvedValueOnce({
      canceled: false,
      filePaths: ['/Users/me/image.bmp'],
    });
    vi.mocked(fsp.readFile).mockResolvedValueOnce(Buffer.from('bmp-data'));

    const handler = handlers.get(IPC.PROJECT.PICK_IMAGE)!;
    const result = await handler({});

    expect(result).toContain('data:image/png;base64,');
  });

  it('PICK_IMAGE shows dialog with image file filters', async () => {
    vi.mocked(dialog.showOpenDialog).mockResolvedValueOnce({
      canceled: true,
      filePaths: [],
    });

    const handler = handlers.get(IPC.PROJECT.PICK_IMAGE)!;
    await handler({});

    expect(dialog.showOpenDialog).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        filters: [
          {
            name: 'Images',
            extensions: ['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg'],
          },
        ],
      }),
    );
  });

  // --- SAVE_CROPPED_ICON ---

  it('SAVE_CROPPED_ICON delegates to projectStore.saveCroppedIcon', async () => {
    const handler = handlers.get(IPC.PROJECT.SAVE_CROPPED_ICON)!;
    const dataUrl = 'data:image/png;base64,abc123';
    const result = await handler({}, 'proj_1', dataUrl);

    expect(projectStore.saveCroppedIcon).toHaveBeenCalledWith('proj_1', dataUrl);
    expect(result).toBe('icon_proj_1.png');
  });

  it('reviews folders only under the registered project selected by id', async () => {
    const project = { id: 'proj-1', path: '/synthetic/project' };
    folderInventory.projects.mockResolvedValue({ readable: true, projects: [project] });
    folderInventory.saved.mockResolvedValue({ readable: true, agents: [] });
    folderInventory.cached.mockReturnValue({ state: 'unloaded', current: () => true });
    folderInventory.reserved.mockReturnValue([]);
    folderInventory.review.mockImplementation(async (_path: string, tracked: () => Promise<Set<string> | null>) => {
      expect(await tracked()).toEqual(new Set());
      return { rows: [], complete: true };
    });
    const handler = handlers.get(IPC.PROJECT.REVIEW_AGENT_FOLDERS)!;
    await expect(handler({}, '/synthetic/unregistered')).rejects.toThrow('local project could not be verified');
    expect(folderInventory.review).not.toHaveBeenCalled();
    await expect(handler({}, project.id)).resolves.toEqual({ rows: [], complete: true });
    expect(assertAllowedPath).toHaveBeenCalledWith(project.path, { redactPath: true });
  });

  it.each(['saved', 'cached'])('refuses to simplify a %s folder across a possible link during review', async source => {
    const project = { id: 'proj-1', path: path.resolve('synthetic', 'project') };
    const root = path.join(project.path, '.clubhouse', 'agents');
    const clean = path.join(root, 'tracked');
    const uncertain = [root, 'alias', '..', 'tracked'].join(path.sep);
    expect(path.resolve(uncertain)).toBe(clean);
    const row = { worktreePath: uncertain };
    folderInventory.projects.mockResolvedValue({ readable: true, projects: [project] });
    folderInventory.saved.mockResolvedValue({ readable: true, agents: source === 'saved' ? [row] : [] });
    folderInventory.cached.mockReturnValue({ state: 'loaded', agents: source === 'cached' ? [row] : [], current: () => true });
    folderInventory.reserved.mockReturnValue([clean]);
    folderInventory.review.mockImplementation(async (_path: string, tracked: () => Promise<Set<string> | null>) => {
      // A real scan treats a null snapshot as incomplete, even if another
      // row or reservation already contains the normalized spelling.
      return { rows: [], complete: (await tracked()) !== null };
    });

    const handler = handlers.get(IPC.PROJECT.REVIEW_AGENT_FOLDERS)!;
    await expect(handler({}, project.id)).resolves.toEqual({ rows: [], complete: false });
    folderInventory.saved.mockResolvedValue({ readable: true, agents: [{ worktreePath: clean }] });
    folderInventory.cached.mockReturnValue({ state: 'unloaded', current: () => true });
    await expect(handler({}, project.id)).resolves.toEqual({ rows: [], complete: true });
  });

  it('deletes a leftover folder only for a registered project, checked against the folders agents use', async () => {
    const project = { id: 'proj-1', path: path.resolve('synthetic', 'project') };
    const used = path.join(project.path, '.clubhouse', 'agents', 'used');
    folderInventory.projects.mockResolvedValue({ readable: true, projects: [project] });
    folderInventory.saved.mockResolvedValue({ readable: true, agents: [{ worktreePath: used }] });
    folderInventory.cached.mockReturnValue({ state: 'unloaded', current: () => true });
    folderInventory.reserved.mockReturnValue([]);
    leftovers.remove.mockImplementation(async (_path: string, _name: string, _permanent: boolean, tracked: () => Promise<Set<string> | null>) => {
      expect(await tracked()).toEqual(new Set([used]));
      return { ok: true, message: 'done' };
    });

    const handler = handlers.get(IPC.PROJECT.DELETE_AGENT_FOLDER)!;
    await expect(handler({}, '/synthetic/unregistered', 'old', false)).rejects.toThrow('local project could not be verified');
    expect(leftovers.remove).not.toHaveBeenCalled();
    await expect(handler({}, project.id, 'old', false)).resolves.toEqual({ ok: true, message: 'done' });
    expect(leftovers.remove).toHaveBeenCalledWith(project.path, 'old', false, expect.any(Function), assertNoQuickAgentsIn);
  });

  // --- LIST_CLUBHOUSE_FILES ---

  it('LIST_CLUBHOUSE_FILES returns empty array when .clubhouse does not exist', async () => {
    vi.mocked(fsp.access).mockRejectedValueOnce(new Error('ENOENT'));

    const handler = handlers.get(IPC.PROJECT.LIST_CLUBHOUSE_FILES)!;
    const result = await handler({}, '/tmp/project');

    expect(fsp.access).toHaveBeenCalledWith(path.join('/tmp/project', '.clubhouse'));
    expect(result).toEqual([]);
  });

  it('LIST_CLUBHOUSE_FILES walks directory tree and returns files and dirs', async () => {
    // First call: fsp.access for .clubhouse dir (succeeds)
    vi.mocked(fsp.access).mockResolvedValueOnce(undefined);

    // First call: root .clubhouse dir
    vi.mocked(fsp.readdir)
      .mockResolvedValueOnce([
        { name: 'settings.json', isDirectory: () => false, isFile: () => true },
        { name: 'agents', isDirectory: () => true, isFile: () => false },
      ] as any)
      // Second call: agents/ subdirectory
      .mockResolvedValueOnce([
        { name: 'agent1.json', isDirectory: () => false, isFile: () => true },
      ] as any);

    const handler = handlers.get(IPC.PROJECT.LIST_CLUBHOUSE_FILES)!;
    const result = await handler({}, '/tmp/project');

    expect(result).toEqual([
      'settings.json',
      'agents/',
      'agents/agent1.json',
    ]);
  });

  it('LIST_CLUBHOUSE_FILES returns empty array on readdir error', async () => {
    vi.mocked(fsp.access).mockResolvedValueOnce(undefined);
    vi.mocked(fsp.readdir).mockRejectedValueOnce(new Error('EACCES: permission denied'));

    const handler = handlers.get(IPC.PROJECT.LIST_CLUBHOUSE_FILES)!;
    const result = await handler({}, '/tmp/project');

    expect(result).toEqual([]);
  });

  // --- RESET_PROJECT ---

  it('RESET_PROJECT returns true when .clubhouse does not exist', async () => {
    vi.mocked(fsp.access).mockRejectedValueOnce(new Error('ENOENT'));

    const handler = handlers.get(IPC.PROJECT.RESET_PROJECT)!;
    const result = await handler({}, '/tmp/project');

    expect(fsp.access).toHaveBeenCalledWith(path.join('/tmp/project', '.clubhouse'));
    expect(result).toBe(true);
  });

  it('RESET_PROJECT removes .clubhouse directory and returns true', async () => {
    vi.mocked(fsp.access).mockResolvedValueOnce(undefined);

    const handler = handlers.get(IPC.PROJECT.RESET_PROJECT)!;
    const result = await handler({}, '/tmp/project');

    expect(appLog).toHaveBeenCalledWith(
      'core:project',
      'warn',
      'Resetting project .clubhouse directory',
      { meta: { projectPath: '/tmp/project' } },
    );
    expect(fsp.rm).toHaveBeenCalledWith(path.join('/tmp/project', '.clubhouse'), {
      recursive: true,
      force: true,
    });
    expect(result).toBe(true);
  });

  it('RESET_PROJECT returns false and logs error when rm fails', async () => {
    vi.mocked(fsp.access).mockResolvedValueOnce(undefined);
    vi.mocked(fsp.rm).mockRejectedValueOnce(new Error('EPERM: operation not permitted'));

    const handler = handlers.get(IPC.PROJECT.RESET_PROJECT)!;
    const result = await handler({}, '/tmp/project');

    expect(appLog).toHaveBeenCalledWith(
      'core:project',
      'error',
      'Failed to reset project directory',
      {
        meta: {
          projectPath: '/tmp/project',
          error: 'EPERM: operation not permitted',
        },
      },
    );
    expect(result).toBe(false);
  });

  it('RESET_PROJECT logs non-Error thrown values as strings', async () => {
    vi.mocked(fsp.access).mockResolvedValueOnce(undefined);
    vi.mocked(fsp.rm).mockRejectedValueOnce('string-error');

    const handler = handlers.get(IPC.PROJECT.RESET_PROJECT)!;
    const result = await handler({}, '/tmp/project');

    expect(appLog).toHaveBeenCalledWith(
      'core:project',
      'error',
      'Failed to reset project directory',
      {
        meta: {
          projectPath: '/tmp/project',
          error: 'string-error',
        },
      },
    );
    expect(result).toBe(false);
  });

  // --- Settings handlers validation ---

  it('READ_LAUNCH_WRAPPER rejects non-string projectPath', () => {
    const handler = handlers.get(IPC.PROJECT.READ_LAUNCH_WRAPPER)!;
    expect(() => handler({}, 123)).toThrow('must be a string');
  });

  it('WRITE_LAUNCH_WRAPPER rejects non-string projectPath', () => {
    const handler = handlers.get(IPC.PROJECT.WRITE_LAUNCH_WRAPPER)!;
    expect(() => handler({}, null, {})).toThrow('must be a string');
  });

  it('READ_MCP_CATALOG rejects non-string projectPath', () => {
    const handler = handlers.get(IPC.PROJECT.READ_MCP_CATALOG)!;
    expect(() => handler({}, undefined)).toThrow('must be a string');
  });

  it('WRITE_MCP_CATALOG rejects non-array catalog', () => {
    const handler = handlers.get(IPC.PROJECT.WRITE_MCP_CATALOG)!;
    expect(() => handler({}, '/tmp/project', 'not-an-array')).toThrow('must be an array');
  });

  it('READ_DEFAULT_MCPS rejects non-string projectPath', () => {
    const handler = handlers.get(IPC.PROJECT.READ_DEFAULT_MCPS)!;
    expect(() => handler({}, 42)).toThrow('must be a string');
  });

  it('WRITE_DEFAULT_MCPS rejects non-array mcpIds', () => {
    const handler = handlers.get(IPC.PROJECT.WRITE_DEFAULT_MCPS)!;
    expect(() => handler({}, '/tmp/project', 'not-an-array')).toThrow('must be an array');
  });

  it('READ_WRAPPER_CATALOG_SNAPSHOT rejects non-string projectPath', () => {
    const handler = handlers.get(IPC.PROJECT.READ_WRAPPER_CATALOG_SNAPSHOT)!;
    expect(() => handler({}, 99)).toThrow('must be a string');
  });

  it('WRITE_WRAPPER_CATALOG_SNAPSHOT rejects non-string projectPath', () => {
    const handler = handlers.get(IPC.PROJECT.WRITE_WRAPPER_CATALOG_SNAPSHOT)!;
    expect(() => handler({}, null, {})).toThrow('must be a string');
  });

  it('WRITE_WRAPPER_CATALOG_SNAPSHOT accepts undefined snapshot (clears)', async () => {
    const handler = handlers.get(IPC.PROJECT.WRITE_WRAPPER_CATALOG_SNAPSHOT)!;
    await handler({}, '/tmp/project', undefined);
    expect(settingsService.writeWrapperCatalogSnapshot).toHaveBeenCalledWith('/tmp/project', undefined);
  });

  it('round-trip: WRITE then READ wrapper catalog snapshot returns same value', async () => {
    const snapshot = {
      lastSeenCatalog: [{ id: 'fs', name: 'Filesystem', description: 'Files' }],
      lastSeenAt: '2026-05-06T00:00:00.000Z',
    };
    // Stub the read fn to return what was written (simulates persistence)
    let stored: typeof snapshot | undefined;
    vi.mocked(settingsService.writeWrapperCatalogSnapshot).mockImplementationOnce(async (_p, s) => {
      stored = s as typeof snapshot;
    });
    vi.mocked(settingsService.readWrapperCatalogSnapshot).mockImplementationOnce(async () => stored);

    const writeHandler = handlers.get(IPC.PROJECT.WRITE_WRAPPER_CATALOG_SNAPSHOT)!;
    await writeHandler({}, '/tmp/project', snapshot);

    const readHandler = handlers.get(IPC.PROJECT.READ_WRAPPER_CATALOG_SNAPSHOT)!;
    const result = await readHandler({}, '/tmp/project');

    expect(result).toEqual(snapshot);
  });

  it('READ_WRAPPER_CATALOG_SNAPSHOT returns undefined and logs error on failure', async () => {
    vi.mocked(settingsService.readWrapperCatalogSnapshot).mockRejectedValueOnce(new Error('boom'));
    const handler = handlers.get(IPC.PROJECT.READ_WRAPPER_CATALOG_SNAPSHOT)!;
    const result = await handler({}, '/tmp/project');
    expect(result).toBeUndefined();
    expect(appLog).toHaveBeenCalledWith(
      'core:project',
      'error',
      'Failed to read wrapper catalog snapshot',
      expect.objectContaining({ meta: expect.objectContaining({ projectPath: '/tmp/project' }) }),
    );
  });

  it('WRITE_WRAPPER_CATALOG_SNAPSHOT throws and logs error on failure', async () => {
    vi.mocked(settingsService.writeWrapperCatalogSnapshot).mockRejectedValueOnce(new Error('disk full'));
    const handler = handlers.get(IPC.PROJECT.WRITE_WRAPPER_CATALOG_SNAPSHOT)!;
    await expect(handler({}, '/tmp/project', { lastSeenCatalog: [], lastSeenAt: '' })).rejects.toThrow('disk full');
    expect(appLog).toHaveBeenCalledWith(
      'core:project',
      'error',
      'Failed to write wrapper catalog snapshot',
      expect.objectContaining({ meta: expect.objectContaining({ projectPath: '/tmp/project' }) }),
    );
  });

  // --- Path validation (SEC-M09) ---

  describe('assertAllowedPath enforcement', () => {
    const projectPathHandlers = [
      'LIST_CLUBHOUSE_FILES',
      'RESET_PROJECT',
      'READ_LAUNCH_WRAPPER',
      'WRITE_LAUNCH_WRAPPER',
      'READ_MCP_CATALOG',
      'WRITE_MCP_CATALOG',
      'READ_DEFAULT_MCPS',
      'WRITE_DEFAULT_MCPS',
      'READ_WRAPPER_CATALOG_SNAPSHOT',
      'WRITE_WRAPPER_CATALOG_SNAPSHOT',
    ] as const;

    it.each(projectPathHandlers)('%s calls assertAllowedPath with projectPath', async (name) => {
      vi.mocked(assertAllowedPath).mockResolvedValue(undefined);

      const channel = IPC.PROJECT[name];
      const handler = handlers.get(channel)!;
      // Provide minimal valid args for each handler
      const extraArgs: Record<string, unknown[]> = {
        WRITE_LAUNCH_WRAPPER: [undefined],
        WRITE_MCP_CATALOG: [[{}]],
        WRITE_DEFAULT_MCPS: [['mcp-1']],
      };
      try {
        await handler({}, '/tmp/allowed-project', ...(extraArgs[name] || []));
      } catch {
        // Some handlers may throw for other reasons; we just check assertAllowedPath was called
      }
      expect(assertAllowedPath).toHaveBeenCalledWith('/tmp/allowed-project');
    });

    it('RESET_PROJECT rejects paths outside allowed directories', async () => {
      vi.mocked(assertAllowedPath).mockRejectedValueOnce(new Error('Access denied: path "/etc" is outside allowed project directories'));

      const handler = handlers.get(IPC.PROJECT.RESET_PROJECT)!;
      await expect(handler({}, '/etc')).rejects.toThrow('Access denied');
      expect(fsp.rm).not.toHaveBeenCalled();
    });

    it('LIST_CLUBHOUSE_FILES rejects paths outside allowed directories', async () => {
      vi.mocked(assertAllowedPath).mockRejectedValueOnce(new Error('Access denied'));

      const handler = handlers.get(IPC.PROJECT.LIST_CLUBHOUSE_FILES)!;
      await expect(handler({}, '/etc')).rejects.toThrow('Access denied');
      expect(fsp.readdir).not.toHaveBeenCalled();
    });

    it('the wrapper catalog snapshot calls reject paths outside allowed directories', async () => {
      vi.mocked(assertAllowedPath).mockRejectedValueOnce(new Error('Access denied')).mockRejectedValueOnce(new Error('Access denied'));
      vi.mocked(settingsService.readWrapperCatalogSnapshot).mockClear();
      vi.mocked(settingsService.writeWrapperCatalogSnapshot).mockClear();

      await expect(handlers.get(IPC.PROJECT.READ_WRAPPER_CATALOG_SNAPSHOT)!({}, '/etc')).rejects.toThrow('Access denied');
      await expect(handlers.get(IPC.PROJECT.WRITE_WRAPPER_CATALOG_SNAPSHOT)!({}, '/etc', undefined)).rejects.toThrow('Access denied');
      expect(settingsService.readWrapperCatalogSnapshot).not.toHaveBeenCalled();
      expect(settingsService.writeWrapperCatalogSnapshot).not.toHaveBeenCalled();
    });
  });
});

describe('project state handlers (#2458)', () => {
  let handlers: Map<string, (...args: any[]) => any>;

  beforeEach(() => {
    vi.clearAllMocks();
    installTestHostEntryUrl();
    handlers = new Map();
    vi.mocked(ipcMain.handle).mockImplementation((channel: string, handler: any) => {
      handlers.set(channel, wrapTestHostHandler(handler));
    });
    registerProjectHandlers();
  });

  it('hands the window\'s localStorage copy to the store and returns the stored state', async () => {
    const legacy = { pinnedProjectIds: ['p'], inactiveProjectIds: [], projectActivity: {}, idleDays: 7 };
    expect(await handlers.get(IPC.PROJECT.STATE_HYDRATE)!({}, legacy)).toEqual(legacy);
    expect(projectStateStore.hydrateProjectState).toHaveBeenCalledWith(legacy);
  });

  it('applies a valid op with its window and sequence, and refuses anything else', async () => {
    const op = { type: 'setPinned', projectId: 'p', pinned: true };
    await handlers.get(IPC.PROJECT.STATE_APPLY)!({}, 'window-1', 3, op);
    expect(projectStateStore.applyProjectStateChange).toHaveBeenCalledWith(op, { clientId: 'window-1', seq: 3 });
    await expect(async () => handlers.get(IPC.PROJECT.STATE_APPLY)!({}, 'window-1', 4, { type: 'setPinned', projectId: 'p' })).rejects.toThrow();
    await expect(async () => handlers.get(IPC.PROJECT.STATE_APPLY)!({}, 'window-1', 0, op)).rejects.toThrow();
    expect(projectStateStore.applyProjectStateChange).toHaveBeenCalledTimes(1);
  });

  it('broadcasts every change to the windows', () => {
    const listener = vi.mocked(projectStateStore.onProjectStateChange).mock.calls.at(-1)![0];
    const change = { state: { pinnedProjectIds: [], inactiveProjectIds: [], projectActivity: {}, idleDays: 7 }, acked: { w: 1 } };
    listener(change);
    expect(broadcastToAllWindows).toHaveBeenCalledWith(IPC.PROJECT.STATE_CHANGED, change);
  });

  it('tells the windows once per burst of project list writes', async () => {
    vi.useFakeTimers();
    try {
      const listener = vi.mocked(projectStore.onProjectsChanged).mock.calls.at(-1)![0];
      listener();
      listener();
      expect(broadcastToAllWindows).not.toHaveBeenCalledWith(IPC.PROJECT.CHANGED);
      await vi.advanceTimersByTimeAsync(PROJECTS_CHANGE_DEBOUNCE_MS);
      expect(vi.mocked(broadcastToAllWindows).mock.calls.filter(([channel]) => channel === IPC.PROJECT.CHANGED)).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });
});
