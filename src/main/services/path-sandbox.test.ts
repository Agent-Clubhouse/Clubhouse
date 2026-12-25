import { removeTestTempDirSync } from '../../../test/temp-dir';
import { describe, it, expect, beforeEach, afterEach, afterAll, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

vi.mock('electron', () => ({
  app: {
    isPackaged: false,
    getPath: vi.fn((name: string) => {
      if (name === 'home') return '/Users/testuser';
      return '/tmp';
    }),
  },
}));

vi.mock('./project-store', () => ({
  list: vi.fn(async () => []),
}));

vi.mock('./log-service', () => ({
  appLog: vi.fn(),
}));

import { isPathAllowed, getAllowedRoots, assertAllowedPath, resolveRealPath, resolveLocation } from './path-sandbox';
import * as projectStore from './project-store';
import { app } from 'electron';
import { appLog } from './log-service';
import { tel } from '../telemetry/facade';

describe('path-sandbox', () => {
  beforeEach(() => {
    vi.mocked(projectStore.list).mockResolvedValue([
      { id: 'proj_1', name: 'my-app', path: '/Users/testuser/projects/my-app' },
      { id: 'proj_2', name: 'other', path: '/Users/testuser/projects/other' },
    ] as any);
    vi.mocked(app.getPath).mockReturnValue('/Users/testuser');
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('isPathAllowed', () => {
    const roots = ['/Users/testuser/projects/my-app', '/Users/testuser/.clubhouse-dev'];

    it('allows exact root match', () => {
      expect(isPathAllowed('/Users/testuser/projects/my-app', roots)).toBe(true);
    });

    it('allows direct, nested, and app-data paths under allowed roots', () => {
      expect(isPathAllowed('/Users/testuser/projects/my-app/src/index.ts', roots)).toBe(true);
      expect(isPathAllowed('/Users/testuser/projects/my-app/src/deep/nested/file.ts', roots)).toBe(true);
      expect(isPathAllowed('/Users/testuser/.clubhouse-dev/projects.json', roots)).toBe(true);
    });

    it('rejects paths outside all roots (system and sensitive home paths)', () => {
      expect(isPathAllowed('/etc/passwd', roots)).toBe(false);
      expect(isPathAllowed('/Users/testuser/.ssh/id_rsa', roots)).toBe(false);
      expect(isPathAllowed('/Users/testuser/.aws/credentials', roots)).toBe(false);
    });

    it('blocks path traversal with ..', () => {
      expect(isPathAllowed('/Users/testuser/projects/my-app/../../.ssh/id_rsa', roots)).toBe(false);
    });

    it('blocks prefix attacks (e.g. /my-app-evil when /my-app is allowed)', () => {
      expect(isPathAllowed('/Users/testuser/projects/my-app-evil/file.ts', roots)).toBe(false);
    });

    it('rejects the parent of a root and filesystem root', () => {
      expect(isPathAllowed('/Users/testuser/projects', roots)).toBe(false);
      expect(isPathAllowed('/', roots)).toBe(false);
    });

    it('returns false when no roots are provided', () => {
      expect(isPathAllowed('/any/path', [])).toBe(false);
    });
  });

  describe('getAllowedRoots', () => {
    it('includes all project paths', async () => {
      const roots = await getAllowedRoots();
      expect(roots).toContain(path.resolve('/Users/testuser/projects/my-app'));
      expect(roots).toContain(path.resolve('/Users/testuser/projects/other'));
    });

    it('includes app data directory (dev mode)', async () => {
      const roots = await getAllowedRoots();
      expect(roots).toContain(path.resolve('/Users/testuser/.clubhouse-dev'));
    });

    it('includes app data directory (packaged mode)', async () => {
      Object.defineProperty(app, 'isPackaged', { value: true, configurable: true });
      try {
        const roots = await getAllowedRoots();
        expect(roots).toContain(path.resolve('/Users/testuser/.clubhouse'));
      } finally {
        Object.defineProperty(app, 'isPackaged', { value: false, configurable: true });
      }
    });

    it('returns only app data dir when no projects exist', async () => {
      vi.mocked(projectStore.list).mockResolvedValue([]);
      const roots = await getAllowedRoots();
      expect(roots).toHaveLength(1);
      expect(roots[0]).toBe(path.resolve('/Users/testuser/.clubhouse-dev'));
    });
  });

  describe('assertAllowedPath', () => {
    it('does not throw for paths within project or app data directories and emits no denial metric', async () => {
      const countSpy = vi.spyOn(tel, 'count');
      await expect(assertAllowedPath('/Users/testuser/projects/my-app/src/file.ts')).resolves.toBeUndefined();
      await expect(assertAllowedPath('/Users/testuser/.clubhouse-dev/projects.json')).resolves.toBeUndefined();
      expect(countSpy).not.toHaveBeenCalled();
    });

    it('throws for paths outside allowed directories and records denial telemetry', async () => {
      const countSpy = vi.spyOn(tel, 'count');
      await expect(assertAllowedPath('/etc/passwd')).rejects.toThrow('Access denied');
      await expect(assertAllowedPath('/Users/testuser/.ssh/id_rsa')).rejects.toThrow('Access denied');
      expect(countSpy).toHaveBeenCalledTimes(2);
      expect(countSpy).toHaveBeenCalledWith('clubhouse.file.path_denied');
    });

    it('throws for path traversal attempts and includes resolved path in error message', async () => {
      await expect(
        assertAllowedPath('/Users/testuser/projects/my-app/../../.ssh/id_rsa'),
      ).rejects.toThrow(path.resolve('/Users/testuser/.ssh/id_rsa'));
    });

    it('logs blocked attempts', async () => {
      try {
        await assertAllowedPath('/etc/passwd');
      } catch {
        // expected
      }
      expect(appLog).toHaveBeenCalledWith(
        'core:file',
        'error',
        'Path access denied: outside allowed directories',
        expect.objectContaining({
          meta: expect.objectContaining({ targetPath: '/etc/passwd' }),
        }),
      );
    });
  });
});

describe('a write can\'t escape through a symlink (#3177)', () => {
  // Real folders: a project, and a place outside every root.
  const tmp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'path-sandbox-')));
  const project = path.join(tmp, 'project');
  const outside = path.join(tmp, 'outside');
  fs.mkdirSync(path.join(project, 'src'), { recursive: true });
  fs.mkdirSync(path.join(project, 'a', 'b', 'c'), { recursive: true });
  fs.mkdirSync(path.join(outside, 'deep'), { recursive: true });
  /** A link, or false where this platform won't make one without privileges. */
  const link = (target: string, at: string, type?: 'junction') => { try { fs.symlinkSync(target, at, type); return true; } catch { return false; } };
  // File links need a privilege on Windows: those cases are skipped there, and show as skipped.
  const fileLinks = link(path.join(outside, 'planted.txt'), path.join(project, 'innocent.txt'));
  link(path.join(outside, 'not', 'yet', 'here.txt'), path.join(project, 'deep.txt'));
  link(path.join(project, 'innocent.txt'), path.join(project, 'chain.txt'));
  link(path.join(project, 'src', 'later.ts'), path.join(project, 'inward.ts'));
  link('loop-b', path.join(project, 'loop-a'));
  link('loop-a', path.join(project, 'loop-b'));
  // Folder links work as junctions on Windows, with no privilege.
  const dirLink = link(outside, path.join(project, 'docs'), 'junction');
  link(path.join(outside, 'deep'), path.join(project, 'L'), 'junction');
  const projectLink = path.join(tmp, 'project-link');
  const linkedProject = link(project, projectLink, 'junction');
  // Relative links, as a repository would carry them.
  const relative = link('../../..', path.join(project, 'a', 'b', 'c', 's'));
  link('../escaped.txt', path.join(project, 'x'));
  // Relative link pointing strictly inside the project.
  link(path.join('..', 'src', 'later.ts'), path.join(project, 'a', 'rel-inward.ts'));
  // The target as written, not normalised: L/.. must be left for the OS to follow.
  link(`L${path.sep}..${path.sep}b.txt`, path.join(project, 'B'));
  // Exact 32-hop chain (allowed) and 33-hop chain (refused) on POSIX.
  if (fileLinks && process.platform !== 'win32') {
    fs.mkdirSync(path.join(project, 'hops'), { recursive: true });
    link(path.join(project, 'src', 'later.ts'), path.join(project, 'hops', 'h1'));
    for (let i = 2; i <= 33; i++) {
      link(`h${i - 1}`, path.join(project, 'hops', `h${i}`));
    }
  }

  afterAll(() => { removeTestTempDirSync(tmp); });

  beforeEach(() => {
    vi.mocked(projectStore.list).mockResolvedValue([{ id: 'p', name: 'project', path: project }] as Awaited<ReturnType<typeof projectStore.list>>);
    vi.mocked(app.getPath).mockReturnValue(path.join(tmp, 'home'));
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  const refused = (p: string, options?: { linkItself?: boolean }) => expect(assertAllowedPath(p, options)).rejects.toThrow(/outside allowed project directories/);
  const allowed = (p: string, options?: { linkItself?: boolean }) => expect(assertAllowedPath(p, options)).resolves.toBeUndefined();

  it.skipIf(!fileLinks)('refuses a dangling link inside the project that points outside it, into folders that don\'t exist yet, or through a chain', async () => {
    await refused(path.join(project, 'innocent.txt'));
    await refused(path.join(project, 'deep.txt'));
    await refused(path.join(project, 'chain.txt'));
  });

  it.skipIf(!dirLink)('refuses a new file under a folder that links outside the project', async () => {
    await refused(path.join(project, 'docs', 'new-file.txt'));
    await refused(path.join(project, 'docs', 'a', 'b', 'c.txt'));
  });

  it.skipIf(!dirLink || process.platform === 'win32')('follows a link before the `..` after it, as the OS does (both writes and linkItself)', async () => {
    // project/L is outside/deep, so L/.. is outside, not the project.
    await refused(`${project}/L/../a.txt`);
    await refused(`${project}/L/../a.txt`, { linkItself: true });
  });

  it.skipIf(!fileLinks || !relative)('takes a link\'s relative target from where the link really is, allowing inward links and refusing escapes', async () => {
    // a/b/c/s is the project itself, so s/x is project/x, whose target ../escaped.txt is beside the project.
    await refused(path.join(project, 'a', 'b', 'c', 's', 'x'));
    // B points at L/../b.txt: L is outside/deep, so that is outside/b.txt.
    await refused(path.join(project, 'B'));
    // Relative symlink staying inside the project resolves relative to its own folder, not filesystem root.
    await expect(resolveRealPath(path.join(project, 'a', 'rel-inward.ts'))).resolves.toBe(path.join(project, 'src', 'later.ts'));
    await allowed(path.join(project, 'a', 'rel-inward.ts'));
  });

  it.skipIf(!fileLinks)('refuses a loop of links rather than guessing', async () => {
    await refused(path.join(project, 'loop-a'));
  });

  it.skipIf(!fileLinks || process.platform === 'win32')('allows exactly 32 symlink hops and refuses the 33rd hop', async () => {
    await expect(resolveRealPath(path.join(project, 'hops', 'h32'))).resolves.toBe(path.join(project, 'src', 'later.ts'));
    await allowed(path.join(project, 'hops', 'h32'));
    await expect(resolveRealPath(path.join(project, 'hops', 'h33'))).rejects.toThrow(/too many symbolic links/);
    await refused(path.join(project, 'hops', 'h33'));
  });

  it.skipIf(process.platform === 'win32')('refuses `..` stepping back out of a missing directory segment instead of guessing', async () => {
    const missingTraversal = `${project}/does-not-exist/../src/new.ts`;
    await expect(resolveRealPath(missingTraversal)).rejects.toThrow(/steps back out of a folder that doesn't exist/);
    await refused(missingTraversal);
  });

  it('resolves relative paths against cwd for both resolveRealPath and resolveLocation', async () => {
    const relInside = path.relative(process.cwd(), path.join(project, 'src', 'new.ts'));
    const relOutside = path.relative(process.cwd(), path.join(outside, 'secret.txt'));
    await expect(resolveRealPath(relInside)).resolves.toBe(path.join(project, 'src', 'new.ts'));
    await allowed(relInside);
    await refused(relOutside);
    if (fileLinks) {
      const relLink = path.relative(process.cwd(), path.join(project, 'innocent.txt'));
      await expect(resolveLocation(relLink)).resolves.toBe(path.join(project, 'innocent.txt'));
      await allowed(relLink, { linkItself: true });
    }
  });

  it.skipIf(!fileLinks)('a delete or rename acts on the link itself, so a dangling one inside the project may go', async () => {
    await allowed(path.join(project, 'innocent.txt'), { linkItself: true });
    await refused(path.join(project, 'innocent.txt'));
  });

  it('allows new files in the project, and a project registered through a link', async () => {
    await allowed(path.join(project, 'src', 'new.ts'));
    await allowed(path.join(project, 'new-dir', 'x', 'y.ts'));
    if (fileLinks) await allowed(path.join(project, 'inward.ts'));
    if (linkedProject) {
      vi.mocked(projectStore.list).mockResolvedValue([{ id: 'p', name: 'project', path: projectLink }] as Awaited<ReturnType<typeof projectStore.list>>);
      await allowed(path.join(projectLink, 'src', 'new.ts'));
      await allowed(path.join(project, 'src', 'new.ts'));
    }
  });
});

describe('native separator confinement', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it.skipIf(process.platform === 'win32')('does not reinterpret a POSIX sibling with literal backslashes as an allowed root', async () => {
    const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'sandbox-backslash-')));
    try {
      const allowed = path.join(root, 'allowed'); fs.mkdirSync(allowed); fs.mkdirSync(path.join(root, 'existing'));
      const sibling = path.join(root, 'existing\\..\\allowed'); fs.mkdirSync(sibling);
      const source = path.join(sibling, 'notes.txt'); fs.writeFileSync(source, 'Outside allowed');
      vi.mocked(projectStore.list).mockResolvedValue([{ id: 'safe', name: 'Safe', path: allowed }] as any);
      await expect(assertAllowedPath(source)).rejects.toThrow('Access denied');
    } finally { removeTestTempDirSync(root); }
  });
  it('redacts caller paths from denial diagnostics when requested', async () => {
    const token = 'glpat-' + 'SyntheticDiagnosticToken123456'; vi.mocked(appLog).mockClear();
    vi.mocked(projectStore.list).mockResolvedValue([]);
    await expect(assertAllowedPath(path.join(os.tmpdir(), token, 'outside.txt'), { redactPath: true })).rejects.toThrow('Access denied');
    expect(JSON.stringify(vi.mocked(appLog).mock.calls)).not.toContain(token);
    expect(appLog).toHaveBeenCalledWith('core:file', 'error', 'Path access denied: outside allowed directories', { meta: { reason: 'outside_allowed_directories' } });
  });
});
