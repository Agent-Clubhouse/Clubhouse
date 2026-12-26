import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { removeTestTempDirSync } from '../../../test/temp-dir';
import { ensureGitignore, initializeDurableProjects } from './agent-config';
import { getBaseDirPath } from './base-dir';
import { getDefaultBranch, getOriginUrl, isInsideGitRepo } from './git-service';
import { logFailure } from './log-failure';
import { checkProjectFolder, describeFolderGit, registerProjectFolder } from './project-add';
import { addProject } from './project-store';

// Use the real canonical path/key functions and gitignore writer. Isolate the
// registry, agent initialization and git probes from the user's projects.
vi.mock('./project-store', async (original) => ({
  ...await original<typeof import('./project-store')>(), addProject: vi.fn(),
}));
vi.mock('./agent-config', async () => ({
  ensureGitignore: vi.fn((await import('./project-gitignore')).ensureGitignore),
  initializeDurableProjects: vi.fn(),
}));
vi.mock('./base-dir', () => ({ getBaseDirPath: vi.fn() }));
vi.mock('./log-failure', () => ({ logFailure: vi.fn() }));
vi.mock('./git-service', () => ({ isInsideGitRepo: vi.fn(), getDefaultBranch: vi.fn(), getOriginUrl: vi.fn() }));

afterEach(() => {
  vi.restoreAllMocks();
  vi.resetAllMocks();
});

describe('project folders', () => {
  let root: string;
  beforeEach(() => {
    root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'project-add-')));
    vi.mocked(getBaseDirPath).mockReturnValue(path.join(root, 'app-data'));
  });
  afterEach(() => removeTestTempDirSync(root));

  function folder(...parts: string[]) {
    const dir = path.join(root, ...parts);
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  }

  function link(target: string, ...parts: string[]) {
    const alias = path.join(root, ...parts);
    fs.symlinkSync(target, alias, process.platform === 'win32' ? 'junction' : 'dir');
    return alias;
  }

  describe('checkProjectFolder', () => {
    it('distinguishes relative paths, missing paths and regular files', async () => {
      const file = path.join(root, 'file');
      fs.writeFileSync(file, 'text');
      for (const [input, reason] of [
        ['.', 'not_absolute'], [path.join(root, 'missing'), 'not_found'], [file, 'not_directory'],
      ]) {
        expect(await checkProjectFolder(input)).toEqual({ ok: false, reason, message: expect.stringMatching(/\S/) });
      }
    });

    it.each([
      ['.ClubHouse', 'clubhouse_internal'],
      ['.CLUBHOUSE-dev/cache', 'clubhouse_internal'],
      ['.clubhouse/agents', 'clubhouse_internal'],
      ['.clubhouse\\Agents\\a', 'agent_worktree'],
      ['.clubhouse/agents/a/src', 'agent_worktree'],
      ['.clubhouse-dev/agents/a', 'clubhouse_internal'],
      ['.clubhouse/other/agents/a', 'clubhouse_internal'],
      ['app-data', 'clubhouse_internal'],
      ['app-data/.cache', 'clubhouse_internal'],
    ])('classifies %s', async (relative, reason) => {
      expect(await checkProjectFolder(folder(relative))).toMatchObject({ ok: false, reason });
    });

    it('normalizes the requested path while retaining the canonical target separately', async () => {
      const target = folder('app-data-copy', '.clubhouse-tools');
      const alias = link(target, 'alias');
      const input = [root, 'unused', '..', 'alias', ''].join(path.sep);
      expect(await checkProjectFolder(input)).toEqual({ ok: true, path: alias, canonicalPath: target });
    });

    it('checks both sides of a link, even when only one side names a worktree', async () => {
      const worktree = folder('project', '.clubhouse', 'agents', 'a');
      const incoming = link(worktree, 'ordinary');
      const outgoing = link(folder('outside'), 'project', '.clubhouse', 'agents', 'b');
      for (const alias of [incoming, outgoing]) {
        expect(await checkProjectFolder(alias)).toMatchObject({ ok: false, reason: 'agent_worktree' });
      }
    });

    it('protects both the real data tree and a link leading out of the configured tree', async () => {
      const data = folder('storage');
      vi.mocked(getBaseDirPath).mockReturnValue(link(data, 'app'));
      const outgoing = link(folder('elsewhere'), 'app', 'out');
      for (const candidate of [folder('storage', 'db'), outgoing]) {
        expect(await checkProjectFolder(candidate)).toMatchObject({ ok: false, reason: 'clubhouse_internal' });
      }
    });

    it('refuses both parents when the app data directory links to another .clubhouse', async () => {
      const home = folder('home');
      const storage = folder('storage');
      vi.mocked(getBaseDirPath).mockReturnValue(link(folder('storage', '.clubhouse'), 'home', '.clubhouse'));
      for (const candidate of [home, storage]) {
        expect(await checkProjectFolder(candidate)).toMatchObject({ ok: false, reason: 'clubhouse_internal' });
      }
    });
  });

  describe('registerProjectFolder', () => {
    const project = () => ({ id: 'p1', name: 'demo', path: root });
    const guard = () => ({ beforeGitignore: vi.fn(async () => {}), assertSafe: vi.fn() });
    const ignore = () => path.join(root, '.gitignore');

    beforeEach(() => {
      vi.mocked(addProject).mockResolvedValue({ project: project(), created: true });
    });

    it('initializes an ordinary project before updating its ignore file', async () => {
      fs.writeFileSync(ignore(), 'existing\n');
      expect(await registerProjectFolder(root)).toStrictEqual({ project: project(), created: true, gitignore: 'updated' });
      expect(addProject).toHaveBeenCalledExactlyOnceWith(root);
      expect(initializeDurableProjects).toHaveBeenCalledExactlyOnceWith([project()]);
      expect(initializeDurableProjects).toHaveBeenCalledBefore(vi.mocked(ensureGitignore));
      expect(fs.readFileSync(ignore(), 'utf8')).toMatch(/^existing\n[\s\S]*\.clubhouse\/agents\//);
    });

    it('reports unchanged when the ignore rules already exist', async () => {
      await ensureGitignore(root);
      expect((await registerProjectFolder(root)).gitignore).toBe('unchanged');
    });

    it.each([true, false])('leaves existing projects untouched (guarded = %s)', async (guarded) => {
      const existing = { project: project(), created: false };
      vi.mocked(addProject).mockResolvedValue(existing);
      const checks = guard();
      expect(await registerProjectFolder(root, guarded ? checks : undefined)).toStrictEqual(existing);
      expect(initializeDurableProjects).toHaveBeenCalledTimes(guarded ? 0 : 1);
      expect(checks.beforeGitignore).not.toHaveBeenCalled();
      expect(ensureGitignore).not.toHaveBeenCalled();
    });

    it('leaves guarded initialization to the importer and passes its live check to the writer', async () => {
      const checks = guard();
      expect((await registerProjectFolder(root, checks)).gitignore).toBe('updated');
      expect(initializeDurableProjects).not.toHaveBeenCalled();
      expect(checks.beforeGitignore).toHaveBeenCalledBefore(vi.mocked(ensureGitignore));
      expect(ensureGitignore).toHaveBeenCalledExactlyOnceWith(root, checks.assertSafe);
    });

    it.each(['beforeGitignore', 'assertSafe'] as const)('preserves the file on revocation at %s', async (stage) => {
      fs.writeFileSync(ignore(), 'original');
      const checks = guard();
      const revoked = new Error('revoked');
      if (stage === 'beforeGitignore') checks.beforeGitignore.mockRejectedValue(revoked);
      else checks.assertSafe.mockImplementation(() => { throw revoked; });
      expect(await registerProjectFolder(root, checks)).toStrictEqual({ project: project(), created: true, gitignore: 'failed' });
      if (stage === 'beforeGitignore') expect(ensureGitignore).not.toHaveBeenCalled();
      expect(fs.readFileSync(ignore(), 'utf8')).toBe('original');
      expect(logFailure).toHaveBeenCalledWith('core:project', expect.stringContaining('ensureGitignore'), revoked, { dirPath: root });
    });

    it('keeps a successful registration when the ordinary writer fails', async () => {
      vi.mocked(ensureGitignore).mockRejectedValue(new Error('disk full'));
      expect(await registerProjectFolder(root)).toStrictEqual({ project: project(), created: true, gitignore: 'failed' });
    });

    it('propagates a registry failure without attempting either side effect', async () => {
      vi.mocked(addProject).mockRejectedValue(new Error('registry unavailable'));
      await expect(registerProjectFolder(root)).rejects.toThrow('registry unavailable');
      expect(initializeDurableProjects).not.toHaveBeenCalled();
      expect(ensureGitignore).not.toHaveBeenCalled();
    });
  });
});

describe('describeFolderGit', () => {
  const dir = path.resolve('demo');

  it('skips branch and origin probes outside a repository', async () => {
    vi.mocked(isInsideGitRepo).mockResolvedValue(false);
    expect(await describeFolderGit(dir)).toEqual({ git: false, defaultBranch: null, origin: null });
    expect(getDefaultBranch).not.toHaveBeenCalled();
    expect(getOriginUrl).not.toHaveBeenCalled();
  });

  it.each([
    { defaultBranch: 'trunk', origin: null },
    { defaultBranch: null, origin: 'git@github.com:Org/Repo.git' },
  ])('preserves independent Git facts %j', async ({ defaultBranch, origin }) => {
    vi.mocked(isInsideGitRepo).mockResolvedValue(true);
    vi.mocked(getDefaultBranch).mockResolvedValue(defaultBranch);
    vi.mocked(getOriginUrl).mockResolvedValue(origin);
    expect(await describeFolderGit(dir)).toEqual({ git: true, defaultBranch, origin });
    for (const probe of [isInsideGitRepo, getDefaultBranch, getOriginUrl]) {
      expect(probe).toHaveBeenCalledExactlyOnceWith(dir);
    }
  });
});
