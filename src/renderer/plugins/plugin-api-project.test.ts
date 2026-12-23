import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createProjectAPI, createProjectsAPI } from './plugin-api-project';
import type { PluginContext } from '../../shared/plugin-types';
import { useProjectStore } from '../stores/projectStore';
import { useRemoteProjectStore } from '../stores/remoteProjectStore';
import { useChromeStore } from '../chrome/chromeStore';
import { useAgentStore } from '../stores/agentStore';

const mockRead = vi.fn();
const mockWrite = vi.fn();
const mockDelete = vi.fn();
const mockReadTree = vi.fn();

beforeEach(() => {
  vi.clearAllMocks();
  (window as any).clubhouse = {
    file: {
      read: mockRead,
      write: mockWrite,
      delete: mockDelete,
      readTree: mockReadTree,
    },
  };
});

describe('createProjectAPI', () => {
  const ctx: PluginContext = {
    pluginId: 'test-plugin',
    projectPath: '/project/root',
    projectId: 'proj_1',
    scope: 'project',
  };

  it('throws if projectPath is missing', () => {
    const badCtx: PluginContext = { pluginId: 'p', scope: 'app' };
    expect(() => createProjectAPI(badCtx)).toThrow('requires projectPath');
  });

  it('throws if projectId is missing', () => {
    const badCtx: PluginContext = { pluginId: 'p', projectPath: '/path', scope: 'project' };
    expect(() => createProjectAPI(badCtx)).toThrow('requires projectPath');
  });

  it('exposes projectPath and projectId', () => {
    const api = createProjectAPI(ctx);
    expect(api.projectPath).toBe('/project/root');
    expect(api.projectId).toBe('proj_1');
  });

  describe('readFile', () => {
    it('constructs full path from projectPath + relativePath', async () => {
      mockRead.mockResolvedValue('file content');
      const api = createProjectAPI(ctx);

      const result = await api.readFile('src/index.ts');
      expect(mockRead).toHaveBeenCalledWith('/project/root/src/index.ts');
      expect(result).toBe('file content');
    });

    it('propagates read errors', async () => {
      mockRead.mockRejectedValue(new Error('ENOENT'));
      const api = createProjectAPI(ctx);
      await expect(api.readFile('missing.ts')).rejects.toThrow('ENOENT');
    });
  });

  describe('writeFile', () => {
    it('constructs full path and delegates to file.write', async () => {
      mockWrite.mockResolvedValue(undefined);
      const api = createProjectAPI(ctx);

      await api.writeFile('output.txt', 'hello');
      expect(mockWrite).toHaveBeenCalledWith('/project/root/output.txt', 'hello');
    });
  });

  describe('deleteFile', () => {
    it('constructs full path and delegates to file.delete', async () => {
      mockDelete.mockResolvedValue(undefined);
      const api = createProjectAPI(ctx);

      await api.deleteFile('temp.txt');
      expect(mockDelete).toHaveBeenCalledWith('/project/root/temp.txt');
    });
  });

  describe('fileExists', () => {
    it('returns true when file can be read', async () => {
      mockRead.mockResolvedValue('content');
      const api = createProjectAPI(ctx);

      const result = await api.fileExists('exists.ts');
      expect(result).toBe(true);
    });

    it('returns false when read throws', async () => {
      mockRead.mockRejectedValue(new Error('ENOENT'));
      const api = createProjectAPI(ctx);

      const result = await api.fileExists('missing.ts');
      expect(result).toBe(false);
    });
  });

  describe('listDirectory', () => {
    it('maps readTree results to DirectoryEntry format', async () => {
      mockReadTree.mockResolvedValue([
        { name: 'src', path: '/project/root/src', isDirectory: true },
        { name: 'index.ts', path: '/project/root/index.ts', isDirectory: false },
      ]);
      const api = createProjectAPI(ctx);

      const entries = await api.listDirectory('.');
      expect(mockReadTree).toHaveBeenCalledWith('/project/root/.');
      expect(entries).toEqual([
        { name: 'src', path: '/project/root/src', isDirectory: true },
        { name: 'index.ts', path: '/project/root/index.ts', isDirectory: false },
      ]);
    });

    it('defaults to current directory when no path provided', async () => {
      mockReadTree.mockResolvedValue([]);
      const api = createProjectAPI(ctx);

      await api.listDirectory();
      expect(mockReadTree).toHaveBeenCalledWith('/project/root/.');
    });
  });

  describe('paths outside the project', () => {
    const outside = ['../other/file.txt', 'src/../../other/file.txt', '..', '/project/other/file.txt', '/project/root-2/file.txt'];
    const calls: Array<[string, (api: ReturnType<typeof createProjectAPI>, path: string) => Promise<unknown>]> = [
      ['readFile', (api, path) => api.readFile(path)],
      ['writeFile', (api, path) => api.writeFile(path, 'x')],
      ['deleteFile', (api, path) => api.deleteFile(path)],
      ['fileExists', (api, path) => api.fileExists(path)],
      ['listDirectory', (api, path) => api.listDirectory(path)],
    ];

    it.each(calls)('%s refuses them without touching a file', async (_name, call) => {
      for (const path of outside) await expect(call(createProjectAPI(ctx), path)).rejects.toThrow('Path traversal is not allowed');
      for (const mock of [mockRead, mockWrite, mockDelete, mockReadTree]) expect(mock).not.toHaveBeenCalled();
    });

    it('still takes nested paths, names that start with dots, and full paths inside the project', async () => {
      mockRead.mockResolvedValue('content');
      const api = createProjectAPI(ctx);
      for (const path of ['src/a.ts', '.clubhouse/settings.json', '..notes/a..b.md', '/project/root/src/b.ts']) await api.readFile(path);
      expect(mockRead.mock.calls.map(([path]) => path)).toEqual([
        '/project/root/src/a.ts', '/project/root/.clubhouse/settings.json', '/project/root/..notes/a..b.md', '/project/root/src/b.ts',
      ]);
    });

    it('lists the folders the canvas file tree asks for', async () => {
      mockReadTree.mockResolvedValue([]);
      const api = createProjectAPI(ctx);
      for (const path of ['.', 'src', 'src/deep']) await api.listDirectory(path);
      expect(mockReadTree.mock.calls.map(([path]) => path)).toEqual(['/project/root/.', '/project/root/src', '/project/root/src/deep']);
    });

    it('uses the separators of a Windows project', async () => {
      const api = createProjectAPI({ ...ctx, projectPath: 'C:\\work\\app' });
      await api.writeFile('src/a.ts', 'x');
      expect(mockWrite).toHaveBeenCalledWith('C:\\work\\app\\src\\a.ts', 'x');
      await expect(api.writeFile('..\\other\\a.ts', 'x')).rejects.toThrow('Path traversal is not allowed');
    });
  });
});

describe('createProjectsAPI', () => {
  beforeEach(() => {
    useProjectStore.setState({ projects: [] });
    useRemoteProjectStore.setState({
      satelliteProjects: {},
    });
  });

  describe('order (#2447)', () => {
    const chromeBefore = useChromeStore.getState();
    const agentsBefore = useAgentStore.getState().agents;
    afterEach(() => {
      useChromeStore.setState(chromeBefore, true);
      useAgentStore.setState({ agents: agentsBefore });
    });
    const seed = () => {
      const now = Date.now();
      const day = 24 * 60 * 60_000;
      useProjectStore.setState({ projects: ['a', 'b', 'c', 'd', 'e', 'f'].map((id) => ({ id, name: id, path: `/p/${id}` })) as any, activeProjectId: 'f' } as any);
      // e has a running agent; f has none.
      useAgentStore.setState({ agents: { r: { id: 'r', projectId: 'e', status: 'running' } } } as any);
      useChromeStore.setState({
        projectSort: 'recent',
        projectActivity: { a: now - 2 * day, b: now - 60 * day, c: now - day, d: now - 3 * day, e: now - 90 * day, f: now - 80 * day },
        pinnedProjectIds: ['d'], inactiveProjectIds: ['c'], idleDays: 14,
      } as any);
    };

    it('follows the new sidebar: sorted, pinned first, idle and inactive last, the store\'s selection not exempt', () => {
      seed();
      expect(createProjectsAPI().list().map((p) => p.id)).toEqual(['d', 'e', 'a', 'c', 'b', 'f']);
    });

    it('puts a project with a long-running agent first in Recent, as the sidebar does (#3558)', () => {
      seed();
      // e's agent has run for days: its project activity is 90 days old, but it is running now.
      useChromeStore.setState({ pinnedProjectIds: [], inactiveProjectIds: [], idleDays: 0 } as any);
      expect(createProjectsAPI().list().map((p) => p.id)).toEqual(['e', 'c', 'a', 'd', 'b', 'f']);
    });

  });

  it('returns local projects', () => {
    useProjectStore.setState({
      projects: [
        { id: 'proj-1', name: 'LocalProject', displayName: 'Local Project', path: '/local/path' },
      ] as any,
    });

    const api = createProjectsAPI();
    const list = api.list();
    expect(list).toEqual([
      { id: 'proj-1', name: 'Local Project', path: '/local/path' },
    ]);
  });

  it('includes remote satellite projects', () => {
    useProjectStore.setState({ projects: [] });
    useRemoteProjectStore.setState({
      satelliteProjects: {
        'sat-1': [
          {
            id: 'remote||sat-1||proj-r1',
            name: 'RemoteProject',
            displayName: 'Remote Project',
            path: '__remote__',
            remote: true,
            satelliteId: 'sat-1',
            satelliteName: 'MySatellite',
          },
        ] as any,
      },
    });

    const api = createProjectsAPI();
    const list = api.list();
    expect(list).toEqual([
      { id: 'remote||sat-1||proj-r1', name: 'Remote Project', path: '__remote__' },
    ]);
  });

  it('merges local and remote projects', () => {
    useProjectStore.setState({
      projects: [
        { id: 'proj-1', name: 'LocalA', displayName: '', path: '/local/a' },
      ] as any,
    });
    useRemoteProjectStore.setState({
      satelliteProjects: {
        'sat-1': [
          {
            id: 'remote||sat-1||proj-r1',
            name: 'RemoteB',
            displayName: 'Remote B',
            path: '__remote__',
            remote: true,
            satelliteId: 'sat-1',
            satelliteName: 'Sat1',
          },
        ] as any,
      },
    });

    const api = createProjectsAPI();
    const list = api.list();
    expect(list).toHaveLength(2);
    expect(list[0].id).toBe('proj-1');
    expect(list[0].name).toBe('LocalA');
    expect(list[1].id).toBe('remote||sat-1||proj-r1');
    expect(list[1].name).toBe('Remote B');
  });

  it('returns empty array when no projects exist', () => {
    const api = createProjectsAPI();
    const list = api.list();
    expect(list).toEqual([]);
  });

  it('includes remote projects from multiple satellites', () => {
    useRemoteProjectStore.setState({
      satelliteProjects: {
        'sat-1': [
          { id: 'remote||sat-1||p1', name: 'P1', displayName: '', path: '__remote__', remote: true, satelliteId: 'sat-1', satelliteName: 'S1' },
        ] as any,
        'sat-2': [
          { id: 'remote||sat-2||p2', name: 'P2', displayName: '', path: '__remote__', remote: true, satelliteId: 'sat-2', satelliteName: 'S2' },
        ] as any,
      },
    });

    const api = createProjectsAPI();
    const list = api.list();
    expect(list).toHaveLength(2);
    expect(list.map((p) => p.id)).toContain('remote||sat-1||p1');
    expect(list.map((p) => p.id)).toContain('remote||sat-2||p2');
  });
});
