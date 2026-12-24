import { describe, it, expect, vi, beforeEach } from 'vitest';
import { computeDataDir, computeWorkspaceRoot, createFilesAPI, resolvePath } from './plugin-api-files';
import { rendererLog } from './renderer-logger';

// Mock dependencies
vi.mock('../stores/remoteProjectStore', () => ({
  isRemoteProjectId: (id: string) => id.startsWith('remote||'),
  parseNamespacedId: (id: string) => {
    if (!id.startsWith('remote||')) return null;
    const rest = id.slice('remote||'.length);
    const sep = rest.indexOf('||');
    if (sep === -1) return null;
    return { satelliteId: rest.slice(0, sep), agentId: rest.slice(sep + 2) };
  },
}));

vi.mock('./plugin-api-shared', () => ({
  hasPermission: () => true,
  requirePermission: () => {},
}));

vi.mock('./renderer-logger', () => ({
  rendererLog: vi.fn(),
}));

vi.mock('./plugin-store', () => ({
  usePluginStore: { getState: () => ({ pluginSettings: {} }) },
}));

describe('plugin-api-files', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    window.clubhouse.file = {
      readTree: vi.fn(async () => []),
      read: vi.fn(async () => ''),
      readBinary: vi.fn(async () => ''),
      write: vi.fn(async () => {}),
      stat: vi.fn(async () => ({ size: 0, isFile: true, isDirectory: false })),
      rename: vi.fn(async () => {}),
      copy: vi.fn(async () => {}),
      mkdir: vi.fn(async () => {}),
      delete: vi.fn(async () => {}),
      showInFolder: vi.fn(async () => {}),
      search: vi.fn(async () => ({ results: [] })),
      watchStart: vi.fn(async () => {}),
      watchStop: vi.fn(async () => {}),
      onWatchEvent: vi.fn(),
      offWatchEvent: vi.fn(),
      openInEditor: vi.fn(async () => {}),
    } as any;
    window.clubhouse.annexClient = {
      ...window.clubhouse.annexClient,
      fileTree: vi.fn(async () => []),
      fileRead: vi.fn(async () => ''),
    } as any;
  });

  // ── resolvePath utility ────────────────────────────────────────────────

  describe('resolvePath', () => {
    it('resolves relative path against project path', () => {
      expect(resolvePath('/project', 'src/index.ts')).toBe('/project/src/index.ts');
    });

    it('passes through absolute paths', () => {
      expect(resolvePath('/project', '/project/src/index.ts')).toBe('/project/src/index.ts');
    });

    it('throws on path traversal via ../', () => {
      expect(() => resolvePath('/project', '../etc/passwd')).toThrow('Path traversal');
    });

    it('throws on path traversal via /..', () => {
      expect(() => resolvePath('/project', 'foo/../../etc')).toThrow('Path traversal');
    });

    it('throws when resolved path escapes project root', () => {
      expect(() => resolvePath('/project', '/etc/passwd')).toThrow('Path traversal');
    });

    it('resolves Windows paths using Windows separators on every host', () => {
      expect(resolvePath('C:\\Users\\name\\project', 'src/index.ts')).toBe(
        'C:\\Users\\name\\project\\src\\index.ts',
      );
    });

    it('rejects traversal outside a Windows project root', () => {
      expect(() => resolvePath('C:\\project', 'C:\\other\\file.txt')).toThrow('Path traversal');
    });
  });

  describe('computeDataDir', () => {
    it('uses the platform separator for Windows-style home paths', () => {
      vi.stubEnv('HOME', 'C:\\Users\\name');

      try {
        expect(computeDataDir('my-plugin', 'project-1')).toBe(
          'C:\\Users\\name\\.clubhouse\\plugin-data\\my-plugin\\files\\project-1',
        );
        expect(computeWorkspaceRoot('my-plugin')).toBe(
          'C:\\Users\\name\\.clubhouse\\plugin-data\\my-plugin\\workspace',
        );
      } finally {
        vi.unstubAllEnvs();
      }
    });
  });

  // ── Local project ─────────────────────────────────────────────────────

  describe('local project', () => {
    const localCtx = {
      pluginId: 'files',
      pluginPath: '/tmp',
      scope: 'project' as const,
      projectId: 'proj-1',
      projectPath: '/project',
      subscriptions: [],
      settings: {},
    };

    it('readTree() calls window.clubhouse.file.readTree with resolved path', async () => {
      const api = createFilesAPI(localCtx);
      await api.readTree('src');
      expect(window.clubhouse.file.readTree).toHaveBeenCalledWith('/project/src', undefined);
    });

    it('readTree() defaults to project root when no path specified', async () => {
      const api = createFilesAPI(localCtx);
      await api.readTree();
      expect(window.clubhouse.file.readTree).toHaveBeenCalledWith('/project/.', undefined);
    });

    it('readTree() passes options through', async () => {
      const api = createFilesAPI(localCtx);
      await api.readTree('.', { includeHidden: true, depth: 3 });
      expect(window.clubhouse.file.readTree).toHaveBeenCalledWith('/project/.', { includeHidden: true, depth: 3 });
    });

    it('readFile() calls window.clubhouse.file.read with resolved path', async () => {
      const api = createFilesAPI(localCtx);
      await api.readFile('src/index.ts');
      expect(window.clubhouse.file.read).toHaveBeenCalledWith('/project/src/index.ts');
    });

    it('readBinary() calls window.clubhouse.file.readBinary', async () => {
      const api = createFilesAPI(localCtx);
      await api.readBinary('image.png');
      expect(window.clubhouse.file.readBinary).toHaveBeenCalledWith('/project/image.png');
    });

    it('writeFile() calls window.clubhouse.file.write', async () => {
      const api = createFilesAPI(localCtx);
      await api.writeFile('src/index.ts', 'content');
      expect(window.clubhouse.file.write).toHaveBeenCalledWith('/project/src/index.ts', 'content');
    });

    it('stat() calls window.clubhouse.file.stat', async () => {
      const api = createFilesAPI(localCtx);
      await api.stat('src/index.ts');
      expect(window.clubhouse.file.stat).toHaveBeenCalledWith('/project/src/index.ts');
    });

    it('rename() calls window.clubhouse.file.rename with both paths', async () => {
      const api = createFilesAPI(localCtx);
      await api.rename('old.ts', 'new.ts');
      expect(window.clubhouse.file.rename).toHaveBeenCalledWith('/project/old.ts', '/project/new.ts');
    });

    it('copy() calls window.clubhouse.file.copy with both paths', async () => {
      const api = createFilesAPI(localCtx);
      await api.copy('src.ts', 'dest.ts');
      expect(window.clubhouse.file.copy).toHaveBeenCalledWith('/project/src.ts', '/project/dest.ts');
    });

    it('mkdir() calls window.clubhouse.file.mkdir', async () => {
      const api = createFilesAPI(localCtx);
      await api.mkdir('new-dir');
      expect(window.clubhouse.file.mkdir).toHaveBeenCalledWith('/project/new-dir');
    });

    it('delete() calls window.clubhouse.file.delete', async () => {
      const api = createFilesAPI(localCtx);
      await api.delete('old-file.ts');
      expect(window.clubhouse.file.delete).toHaveBeenCalledWith('/project/old-file.ts');
    });

    it('showInFolder() calls window.clubhouse.file.showInFolder', async () => {
      const api = createFilesAPI(localCtx);
      await api.showInFolder('src/index.ts');
      expect(window.clubhouse.file.showInFolder).toHaveBeenCalledWith('/project/src/index.ts');
    });

    it('search() calls window.clubhouse.file.search', async () => {
      const api = createFilesAPI(localCtx);
      await api.search('TODO', { caseSensitive: true });
      expect(window.clubhouse.file.search).toHaveBeenCalledWith('/project', 'TODO', { caseSensitive: true });
    });

    it('deduplicates identical project-root watches and keeps them alive until all subscribers dispose', () => {
      const api = createFilesAPI(localCtx);
      const callbackA = vi.fn();
      const callbackB = vi.fn();
      const disposableA = api.watch('**/*', callbackA);
      const disposableB = api.watch('**/*', callbackB);

      expect(window.clubhouse.file.watchStart).toHaveBeenCalledTimes(1);
      expect(window.clubhouse.file.watchStart.mock.calls[0][0]).toMatch(/^plugin:files:/);
      expect(window.clubhouse.file.watchStart).toHaveBeenCalledWith(expect.stringMatching(/^plugin:files:/), '/project/**/*');
      expect(window.clubhouse.file.onWatchEvent).toHaveBeenCalledTimes(1);

      const handler = vi.mocked(window.clubhouse.file.onWatchEvent).mock.calls[0][0];
      const watchId = window.clubhouse.file.watchStart.mock.calls[0][0] as string;
      handler(null, { watchId, events: [{ type: 'modified', path: '/project/src/index.ts' }] });
      expect(callbackA).toHaveBeenCalledTimes(1);
      expect(callbackB).toHaveBeenCalledTimes(1);

      disposableA.dispose();
      expect(window.clubhouse.file.watchStop).not.toHaveBeenCalled();

      disposableB.dispose();
      expect(window.clubhouse.file.watchStop).toHaveBeenCalledTimes(1);
      expect(window.clubhouse.file.watchStop).toHaveBeenCalledWith(watchId);
    });

    it('logs a failed watch start under the plugin: namespace', async () => {
      vi.mocked(window.clubhouse.file.watchStart).mockRejectedValueOnce(new Error('EMFILE'));
      const api = createFilesAPI(localCtx);
      const disposable = api.watch('src/**', vi.fn());
      await vi.waitFor(() => expect(rendererLog).toHaveBeenCalled());
      expect(rendererLog).toHaveBeenCalledWith(`plugin:${localCtx.pluginId}`, 'error', 'Failed to start file watch: EMFILE');
      disposable.dispose();
    });

    it('tracks duplicate callback identity as separate subscriptions until each disposes', () => {
      const api = createFilesAPI(localCtx);
      const callback = vi.fn();
      const first = api.watch('**/*', callback);
      const second = api.watch('**/*', callback);

      expect(window.clubhouse.file.watchStart).toHaveBeenCalledTimes(1);
      expect(window.clubhouse.file.watchStop).not.toHaveBeenCalled();

      first.dispose();
      expect(window.clubhouse.file.watchStop).not.toHaveBeenCalled();

      second.dispose();
      expect(window.clubhouse.file.watchStop).toHaveBeenCalledTimes(1);
    });

    it('does not call annexClient methods', async () => {
      const api = createFilesAPI(localCtx);
      await api.readTree('src');
      await api.readFile('src/index.ts');
      expect(window.clubhouse.annexClient.fileTree).not.toHaveBeenCalled();
      expect(window.clubhouse.annexClient.fileRead).not.toHaveBeenCalled();
    });
  });

  // ── Remote project ────────────────────────────────────────────────────

  describe('remote project', () => {
    const remoteCtx = {
      pluginId: 'files',
      pluginPath: '/tmp',
      scope: 'project' as const,
      projectId: 'remote||sat-123||proj-abc',
      projectPath: '__remote__',
      subscriptions: [],
      settings: {},
    };

    beforeEach(() => {
      window.clubhouse.annexClient.fileOperation = vi.fn(async (_host, _project, req) => {
        if (req.op === 'read') return { data: btoa('hello'), offset: 0, length: 5, total: 5, eof: true, version: 'v1' };
        if (req.op === 'tree') return [{ name: 'a.txt', path: '/host/a.txt', isDirectory: false }];
        return null;
      }) as typeof window.clubhouse.annexClient.fileOperation;
    });
    it('routes reads and mutations only to the remote host', async () => {
      const api = createFilesAPI(remoteCtx);
      expect(await api.readFile('a.txt')).toBe('hello');
      expect(await api.readBinary('a.png')).toBe('data:image/png;base64,aGVsbG8=');
      expect(await api.readTree()).toEqual([{ name: 'a.txt', path: '__remote__/a.txt', isDirectory: false }]);
      await api.writeFile('a.txt', 'edit'); await api.mkdir('folder');
      await api.rename('a.txt', 'b.txt'); await api.copy('b.txt', 'c.txt');
      await api.delete('b.txt'); await api.search('hello'); await api.stat('c.txt');
      expect(window.clubhouse.annexClient.fileOperation).toHaveBeenCalledWith('sat-123', 'proj-abc', expect.objectContaining({ op: 'write', path: 'a.txt', content: 'edit', root: undefined }));
      for (const fn of Object.values(window.clubhouse.file)) if (vi.isMockFunction(fn)) expect(fn).not.toHaveBeenCalled();
    });
    it('preserves disconnect/refusal errors without local fallback', async () => {
      vi.mocked(window.clubhouse.annexClient.fileOperation).mockRejectedValue(new Error('authorization_revoked'));
      const api = createFilesAPI(remoteCtx);
      await expect(api.readFile('a.txt')).rejects.toThrow('authorization_revoked');
      await expect(api.writeFile('a.txt', 'edit')).rejects.toThrow('authorization_revoked');
      expect(window.clubhouse.file.read).not.toHaveBeenCalled();
      expect(window.clubhouse.file.write).not.toHaveBeenCalled();
    });
    it('fails explicitly when the old host lacks the capability', async () => {
      vi.mocked(window.clubhouse.annexClient.fileOperation).mockRejectedValue(new Error('not_supported'));
      await expect(createFilesAPI(remoteCtx).stat('a')).rejects.toThrow('not_supported');
    });
  });

  // ── Edge cases ────────────────────────────────────────────────────────

  describe('edge cases', () => {
    it('throws when projectPath is missing', () => {
      expect(() => createFilesAPI({
        pluginId: 'files',
        pluginPath: '/tmp',
        scope: 'project',
        projectId: 'proj-1',
        projectPath: '',
        subscriptions: [],
        settings: {},
      })).toThrow('FilesAPI requires projectPath');
    });

    it('throws when remote project ID is malformed', () => {
      expect(() => createFilesAPI({
        pluginId: 'files',
        pluginPath: '/tmp',
        scope: 'project',
        projectId: 'remote||invalid',
        projectPath: '__remote__',
        subscriptions: [],
        settings: {},
      })).toThrow('Invalid remote project ID');
    });
  });
});
