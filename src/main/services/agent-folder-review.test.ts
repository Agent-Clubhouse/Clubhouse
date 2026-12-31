import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { removeTestTempDirSync } from '../../../test/temp-dir';
import { agentFolderKind, isNetworkPath, plainFolderReviewMessage, removeEmptyAgentFolder, removeReviewedPlainAgentFolder, reviewPlainAgentFolder, reviewUntrackedAgentFolders } from './agent-folder-review';
import { creationInsideGitRepo } from './agent-git';

const fixtures = vi.hoisted(() => ({ baseDir: '' }));
vi.mock('node:fs', async original => ({ ...await original<typeof import('node:fs')>() }));
vi.mock('./base-dir', () => ({ getBaseDirPath: () => fixtures.baseDir }));
vi.mock('./log-service', () => ({ appLog: vi.fn() }));
vi.mock('./clubhouse-delivered-files', async original => ({
  ...await original<typeof import('./clubhouse-delivered-files')>(),
  readDeliveredFiles: vi.fn(async () => new Map()),
}));
import { readDeliveredFiles, sha256 } from './clubhouse-delivered-files';

let root = '';
let project = '';
let folders = '';
function git(cwd: string, ...args: string[]) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

beforeEach(() => {
  vi.mocked(readDeliveredFiles).mockResolvedValue(new Map());
  root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'agent-folder-review-')));
  fixtures.baseDir = path.join(root, 'profile');
  project = path.join(root, 'project');
  folders = path.join(project, '.clubhouse', 'agents');
  fs.mkdirSync(folders, { recursive: true });
});

afterEach(() => {
  vi.unstubAllEnvs();
  removeTestTempDirSync(root);
});

describe('plain agent folder review', () => {
  it('includes loose and ignored files and preserves nested Git metadata without interpreting it', async () => {
    const wt = path.join(folders, 'legacy');
    const inner = path.join(wt, 'nested');
    fs.mkdirSync(inner, { recursive: true });
    git(project, 'init', '-b', 'main');
    fs.writeFileSync(path.join(project, '.gitignore'), '.clubhouse/\n');
    fs.writeFileSync(path.join(wt, '.mcp.json'), 'user config');
    fs.writeFileSync(path.join(inner, '.git'), 'gitdir: /not-an-admitted-git-directory\n');
    fs.writeFileSync(path.join(inner, 'loose.txt'), 'contents');
    const config = { id: 'legacy', name: 'legacy', createdAt: '', color: '', branch: 'legacy/standby', worktreePath: wt };
    expect(await agentFolderKind(project, config)).toBe('plain');
    const review = await reviewPlainAgentFolder(wt);
    expect(review.complete).toBe(true);
    expect(review.entries).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: '.mcp.json', kind: 'file' }),
      expect.objectContaining({ name: 'nested/.git', kind: 'checkout' }),
      expect.objectContaining({ name: 'nested/loose.txt', kind: 'file' }),
    ]));
    expect(() => removeEmptyAgentFolder(wt, () => {})).toThrow();
    expect(fs.readFileSync(path.join(inner, 'loose.txt'), 'utf8')).toBe('contents');
  });

  it('refuses a new file added at the removal boundary and permits retry when empty', () => {
    const wt = path.join(folders, 'empty');
    const newFile = path.join(wt, 'new-file');
    fs.mkdirSync(wt);
    expect(() => removeEmptyAgentFolder(wt, () => fs.writeFileSync(newFile, 'keep'))).toThrow();
    expect(fs.readFileSync(newFile, 'utf8')).toBe('keep');
    fs.unlinkSync(newFile);
    removeEmptyAgentFolder(wt, () => {});
    expect(fs.existsSync(wt)).toBe(false);
  });

  it('puts checkout metadata, unsafe items and unverified files ahead of directories in the examples', async () => {
    const wt = path.join(folders, 'crowded');
    fs.mkdirSync(path.join(wt, 'checkout', '.git'), { recursive: true });
    for (let n = 0; n < 14; n++) fs.mkdirSync(path.join(wt, `empty-${n}`));
    fs.writeFileSync(path.join(wt, 'user-notes'), 'contents');
    fs.symlinkSync(path.join(wt, 'checkout'), path.join(wt, 'unverified-link'), 'dir');
    const review = await reviewPlainAgentFolder(wt);
    // Exercise the display ordering independently of the filesystem's enumeration order.
    const directories = review.entries.filter(entry => entry.kind === 'folder');
    const contents = review.entries.filter(entry => entry.kind !== 'folder');
    const message = plainFolderReviewMessage({ ...review, entries: [...directories, ...contents] });
    expect(message).toContain('Untrusted file and folder names: "checkout/.git" (Git checkout metadata), "unverified-link" (item could not be verified), "user-notes"');
    expect(message?.match(/"[^"]+"/g)).toHaveLength(12);
  });

  it('bounds untrusted names and hides control and direction marks in messages only', () => {
    const stat = fs.lstatSync(folders, { bigint: true });
    const name = 'notes\r\n\t\u0000\u009F\u2028\u2029\u202E\u2066\u{E0001}📁' + 'x'.repeat(90) + 'tail';
    const entry = { name, kind: 'file' as const, stat };
    const message = plainFolderReviewMessage({ complete: true, entries: [entry], bytes: 0 });
    expect(message).toContain('Untrusted file and folder names: "notes');
    expect(message).toContain('📁');
    expect(message).toContain('…"');
    expect(message).not.toContain('tail');
    expect(message).not.toMatch(/[\p{C}\p{Zl}\p{Zp}]|\\[rntu]/u);
    expect(entry.name).toBe(name);
  });

  it('removes empty subdirectories and sends only exact, unchanged deliveries to a mocked Trash', async () => {
    const wt = path.join(folders, 'generated');
    const file = path.join(wt, 'AGENTS.md');
    fs.mkdirSync(path.join(wt, 'empty', 'child'), { recursive: true });
    fs.writeFileSync(file, 'original');
    vi.mocked(readDeliveredFiles).mockResolvedValue(new Map([['AGENTS.md', { kind: 'exact', sha256: sha256('original') }]]));
    const trash = vi.fn(async (source: string) => fs.renameSync(source, path.join(root, 'mock-trash')));
    const reviewed = await reviewPlainAgentFolder(wt);
    const check = vi.fn();
    await removeReviewedPlainAgentFolder(wt, reviewed, check, trash);
    expect(trash).toHaveBeenCalledExactlyOnceWith(file);
    expect(fs.readFileSync(path.join(root, 'mock-trash'), 'utf8')).toBe('original');
    expect(fs.existsSync(wt)).toBe(false);
  });

  it.each([0, 1])('retains the remaining deliveries when Trash fails after %i moves', async moved => {
    const wt = path.join(folders, 'busy');
    fs.mkdirSync(wt);
    const names = ['AGENTS.md', 'CLAUDE.md'];
    for (const name of names) fs.writeFileSync(path.join(wt, name), name);
    vi.mocked(readDeliveredFiles).mockResolvedValue(new Map(names.map(name =>
      [name, { kind: 'exact' as const, sha256: sha256(name) }] as const)));
    const review = await reviewPlainAgentFolder(wt);
    const trashed: string[] = [];
    const trash = vi.fn(async (file: string) => {
      if (trashed.length === moved) throw new Error('Trash unavailable');
      fs.renameSync(file, path.join(root, path.basename(file)));
      trashed.push(path.basename(file));
    });
    await expect(removeReviewedPlainAgentFolder(wt, review, () => {}, trash)).rejects.toThrow('Trash unavailable');
    expect(trash).toHaveBeenCalledTimes(moved + 1);
    expect(trashed).toHaveLength(moved);
    for (const name of names) {
      expect(fs.readFileSync(path.join(trashed.includes(name) ? root : wt, name), 'utf8')).toBe(name);
    }
  });

  it('leaves new work intact when a file arrives just before the final rmdir', async () => {
    const wt = path.join(folders, 'late');
    fs.mkdirSync(wt);
    const review = await reviewPlainAgentFolder(wt);
    const late = path.join(wt, 'new.txt');
    const trash = vi.fn();
    await expect(removeReviewedPlainAgentFolder(wt, review, () => fs.writeFileSync(late, 'keep'), trash))
      .rejects.toMatchObject({ code: expect.stringMatching(/^(?:ENOTEMPTY|EEXIST)$/) });
    expect(fs.readFileSync(late, 'utf8')).toBe('keep');
    expect(trash).not.toHaveBeenCalled();
  });

  it('keeps changed delivery bytes and new files away from Trash', async () => {
    const wt = path.join(folders, 'edited');
    const file = path.join(wt, 'AGENTS.md');
    fs.mkdirSync(wt);
    fs.writeFileSync(file, 'original');
    vi.mocked(readDeliveredFiles).mockResolvedValue(new Map([['AGENTS.md', { kind: 'exact', sha256: sha256('original') }]]));
    const reviewed = await reviewPlainAgentFolder(wt);
    const trash = vi.fn();
    fs.writeFileSync(file, 'changed');
    await expect(removeReviewedPlainAgentFolder(wt, reviewed, () => {}, trash)).rejects.toThrow('changed');
    const changed = await reviewPlainAgentFolder(wt);
    await expect(removeReviewedPlainAgentFolder(wt, changed, () => {}, trash)).rejects.toThrow('AGENTS.md');
    expect(trash).not.toHaveBeenCalled();
    expect(fs.readFileSync(file, 'utf8')).toBe('changed');
  });

  it('refuses removal after a directory-only change beneath the reviewed root', async () => {
    const wt = path.join(folders, 'empty-tree');
    const nested = path.join(wt, 'nested');
    fs.mkdirSync(nested, { recursive: true });
    const review = await reviewPlainAgentFolder(wt);
    expect(review.complete).toBe(true);
    const late = path.join(nested, 'late-empty');
    fs.mkdirSync(late);
    const authorize = vi.fn();
    const trash = vi.fn();
    await expect(removeReviewedPlainAgentFolder(wt, review, authorize, trash)).rejects.toThrow('changed');
    expect(authorize).not.toHaveBeenCalled();
    expect(trash).not.toHaveBeenCalled();
    expect(fs.existsSync(late)).toBe(true);
  });

  it('preserves candidates when the first folder exhausts its per-folder size allowance', async () => {
    for (const name of ['a-large', 'b-small', 'c-small']) fs.mkdirSync(path.join(folders, name));
    for (const name of ['one', 'two', 'three']) fs.writeFileSync(path.join(folders, 'a-large', name), '123');
    fs.writeFileSync(path.join(folders, 'b-small', 'notes'), 'data');
    expect(await reviewUntrackedAgentFolders(project, async () => new Set(), { folderSizeEntries: 2 })).toEqual({
      complete: false, rows: [{ name: 'a-large', bytes: 6, partial: true }, { name: 'b-small', bytes: 4 }, { name: 'c-small', bytes: 0 }],
    });
    expect(await reviewUntrackedAgentFolders(project, async () => new Set(), { totalSizeEntries: 2 })).toEqual({
      complete: false, rows: [{ name: 'a-large', bytes: 6, partial: true }, { name: 'b-small', bytes: null }, { name: 'c-small', bytes: null }],
    });
  });

  it('does not attach a partial zero total when the cap is reached before any files are measured', async () => {
    fs.mkdirSync(path.join(folders, 'directory-only', 'first', 'second'), { recursive: true });
    expect(await reviewUntrackedAgentFolders(project, async () => new Set(), { folderSizeEntries: 1 })).toEqual({
      complete: false, rows: [{ name: 'directory-only', bytes: null }],
    });
  });

  it('invalidates a measured size after an observed nested directory changes, even if the root does not', async () => {
    const nested = path.join(folders, 'changed', 'nested');
    fs.mkdirSync(nested, { recursive: true });
    fs.writeFileSync(path.join(nested, 'notes'), 'data');
    const tracked = vi.fn(async () => new Set<string>())
      .mockResolvedValueOnce(new Set())
      .mockImplementationOnce(async () => {
        fs.mkdirSync(path.join(nested, 'late-empty'));
        return new Set();
      });
    expect(await reviewUntrackedAgentFolders(project, tracked)).toEqual({
      complete: false, rows: [{ name: 'changed', bytes: null }],
    });
  });

  it('uses a selected project alias for status, tracked-path filtering, and empty removal', async () => {
    const alias = path.join(root, 'chosen-project');
    fs.symlinkSync(project, alias, 'junction');
    const tracked = path.join(folders, 'tracked');
    const trackedAlias = path.join(alias, '.clubhouse', 'agents', 'tracked');
    const wt = path.join(alias, '.clubhouse', 'agents', 'plain');
    fs.mkdirSync(tracked);
    fs.mkdirSync(wt);
    const config = { id: 'plain', name: 'plain', worktreePath: wt, color: '', createdAt: '' };
    expect(await agentFolderKind(alias, config)).toBe('plain');
    for (const folder of [tracked, trackedAlias]) {
      expect(await reviewUntrackedAgentFolders(alias, async () => new Set([folder]))).toEqual({
        complete: true, rows: [{ name: 'plain', bytes: 0 }],
      });
    }
    await removeReviewedPlainAgentFolder(wt, await reviewPlainAgentFolder(wt), () => {}, vi.fn());
    expect(await agentFolderKind(alias, config)).toBe('missing');
  });

  it.each(['project', 'folder'] as const)('withholds candidates for a tracked path through an unverified %s alias', async kind => {
    const tracked = path.join(folders, 'tracked');
    fs.mkdirSync(tracked);
    fs.mkdirSync(path.join(folders, 'stray'));
    const alias = kind === 'project' ? path.join(root, 'alternate-project') : path.join(folders, 'alternate-folder');
    fs.symlinkSync(kind === 'project' ? project : tracked, alias, 'junction');
    const recorded = kind === 'project' ? path.join(alias, '.clubhouse', 'agents', 'tracked') : alias;
    expect(fs.realpathSync.native(recorded)).toBe(tracked);
    expect(await reviewUntrackedAgentFolders(project, async () => new Set([recorded]))).toEqual({ complete: false, rows: [] });
  });

  it('lists a link no agent uses by name only, whatever it points to', async () => {
    fs.mkdirSync(path.join(folders, 'stray'));
    fs.writeFileSync(path.join(root, 'outside.txt'), 'data');
    fs.symlinkSync(root, path.join(folders, 'swapped'), 'junction');
    fs.symlinkSync(path.join(root, 'gone'), path.join(folders, 'broken'), 'junction');

    const { complete, rows } = await reviewUntrackedAgentFolders(project, async () => new Set());

    expect(complete).toBe(true);
    expect(rows).toHaveLength(3);
    expect(rows).toEqual(expect.arrayContaining([
      { name: 'stray', bytes: 0 }, { name: 'swapped', bytes: null, link: true }, { name: 'broken', bytes: null, link: true },
    ]));
  });

  it('takes only Windows paths with two leading slashes for another computer\'s', () => {
    for (const file of ['\\\\server\\share', '//server/share', '\\/server/share', '\\\\?\\UNC\\server\\share']) {
      expect(isNetworkPath(file, 'win32')).toBe(true);
      expect(isNetworkPath(file, 'darwin')).toBe(false);
    }
    for (const file of ['C:\\project', '\\project', '/project', 'server\\\\share']) expect(isNetworkPath(file, 'win32')).toBe(false);
  });

  it('uses filesystem identity for case variants and allows an ordinary missing direct record', async () => {
    const observed = path.join(folders, 'Tracked');
    const recorded = path.join(folders, 'tracked');
    const stray = path.join(folders, 'stray');
    fs.mkdirSync(observed);
    fs.mkdirSync(stray);
    fs.writeFileSync(path.join(stray, 'notes'), 'data');
    const sameFolder = fs.existsSync(recorded);
    if (!sameFolder) fs.mkdirSync(recorded);
    const tracked = async () => new Set([recorded, path.join(folders, 'missing')]);
    const expected = [{ name: 'stray', bytes: 4 }];
    if (!sameFolder) expected.push({ name: 'Tracked', bytes: 0 });
    expect(await reviewUntrackedAgentFolders(project, tracked)).toEqual({ complete: true, rows: expected });
  });

  it('withholds candidates if a saved direct path cannot be looked up', async () => {
    const tracked = path.join(folders, 'tracked');
    fs.mkdirSync(tracked);
    fs.mkdirSync(path.join(folders, 'stray'));
    const recorded = path.toNamespacedPath(tracked);
    const lstat = fs.lstatSync;
    const probe = vi.spyOn(fs, 'lstatSync').mockImplementation((file, options) => {
      if (file === recorded) throw Object.assign(new Error('Cannot access folder'), { code: 'EACCES' });
      return lstat(file, options);
    });
    try {
      expect(await reviewUntrackedAgentFolders(project, async () => new Set([tracked]))).toEqual({ complete: false, rows: [] });
    } finally {
      probe.mockRestore();
    }
  });

  it('excludes a newly tracked folder and a replaced candidate after the final records read', async () => {
    const registered = path.join(folders, 'registered');
    const replaced = path.join(folders, 'replaced');
    fs.mkdirSync(registered);
    fs.mkdirSync(replaced);
    fs.mkdirSync(path.join(folders, 'stray'));
    const tracked = vi.fn(async () => {
      fs.renameSync(replaced, path.join(root, 'moved'));
      fs.mkdirSync(replaced);
      return new Set([registered]);
    }).mockResolvedValueOnce(new Set()).mockResolvedValueOnce(new Set());
    expect(await reviewUntrackedAgentFolders(project, tracked)).toEqual({
      complete: false, rows: [{ name: 'stray', bytes: 0 }],
    });
  });

  it('rechecks the identity of a previously missing saved path even when its spelling stays fixed', async () => {
    const candidate = path.join(folders, 'candidate');
    fs.mkdirSync(candidate);
    const alias = path.join(folders, 'recorded');
    const paths = new Set([alias]);
    const tracked = vi.fn(async () => {
      fs.symlinkSync(candidate, alias, 'junction');
      return paths;
    }).mockResolvedValueOnce(paths).mockResolvedValueOnce(paths);
    expect(await reviewUntrackedAgentFolders(project, tracked)).toEqual({ complete: false, rows: [] });
  });

  it('rejects a replaced storage component even if its new link reaches the reviewed folder', async () => {
    const wt = path.join(folders, 'plain');
    fs.mkdirSync(wt);
    const review = await reviewPlainAgentFolder(wt);
    const saved = path.join(project, 'saved');
    fs.renameSync(path.dirname(folders), saved);
    fs.symlinkSync(saved, path.dirname(folders), 'junction');
    const tracked = vi.fn(async () => new Set<string>());
    expect(await reviewUntrackedAgentFolders(project, tracked)).toEqual({ complete: false, rows: [] });
    expect(tracked).not.toHaveBeenCalled();
    const trash = vi.fn();
    await expect(removeReviewedPlainAgentFolder(wt, review, () => {}, trash)).rejects.toThrow();
    expect(trash).not.toHaveBeenCalled();
    expect(fs.existsSync(wt)).toBe(true);
  });

  it('invalidates both deletion and inventory when the selected alias retargets', async () => {
    const alias = path.join(root, 'chosen-project');
    const replacement = path.join(root, 'replacement');
    fs.symlinkSync(project, alias, 'junction');
    const wt = path.join(alias, '.clubhouse', 'agents', 'plain');
    fs.mkdirSync(wt);
    fs.mkdirSync(path.join(replacement, '.clubhouse', 'agents', 'plain'), { recursive: true });
    const review = await reviewPlainAgentFolder(wt);
    const tracked = async () => {
      fs.unlinkSync(alias);
      fs.symlinkSync(replacement, alias, 'junction');
      return new Set<string>();
    };
    expect(await reviewUntrackedAgentFolders(alias, tracked)).toEqual({ complete: false, rows: [] });
    await expect(removeReviewedPlainAgentFolder(wt, review, () => {}, vi.fn())).rejects.toThrow();
    expect(fs.existsSync(path.join(folders, 'plain'))).toBe(true);
    expect(fs.existsSync(wt)).toBe(true);
  });

  it('accepts an alternate case for the selected root on a case-insensitive volume', async ({ skip }) => {
    const alias = path.join(root, 'PROJECT');
    if (!fs.existsSync(alias) || fs.realpathSync.native(alias) === alias) skip();
    const wt = path.join(alias, '.clubhouse', 'agents', 'plain');
    fs.mkdirSync(wt);
    const config = { id: 'plain', name: 'plain', worktreePath: wt, color: '', createdAt: '' };
    expect(await agentFolderKind(alias, config)).toBe('plain');
    expect((await reviewPlainAgentFolder(wt)).complete).toBe(true);
    removeEmptyAgentFolder(wt, () => {});
    expect(fs.existsSync(wt)).toBe(false);
  });

  it.runIf(process.platform === 'win32')('accepts a Windows short name for the selected root where available', async ({ skip }) => {
    const long = path.join(root, 'long project folder');
    fs.mkdirSync(path.join(long, '.clubhouse', 'agents', 'plain'), { recursive: true });
    const alias = execFileSync('cmd.exe', ['/d', '/c', 'for %I in ("long project folder") do @echo %~sI'], {
      cwd: root, encoding: 'utf8',
    }).trim();
    const selected = path.resolve(root, alias);
    if (selected === long || !fs.existsSync(selected)) skip();
    const wt = path.join(selected, '.clubhouse', 'agents', 'plain');
    expect((await reviewPlainAgentFolder(wt)).complete).toBe(true);
    removeEmptyAgentFolder(wt, () => {});
    expect(fs.existsSync(wt)).toBe(false);
  });

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('fails closed when storage is unreadable', async () => {
    const wt = path.join(folders, 'plain');
    fs.mkdirSync(wt);
    fs.chmodSync(folders, 0);
    try {
      const config = { id: 'plain', name: 'plain', worktreePath: wt, color: '', createdAt: '' };
      await expect(agentFolderKind(project, config)).rejects.toThrow();
      expect((await reviewPlainAgentFolder(wt)).complete).toBe(false);
      expect(await reviewUntrackedAgentFolders(project, async () => new Set())).toEqual({ complete: false, rows: [] });
    } finally {
      fs.chmodSync(folders, 0o700);
    }
  });

  it('lists only untracked directory names and sizes with links marked incomplete', async () => {
    const tracked = path.join(folders, 'tracked');
    const stray = path.join(folders, 'stray');
    const linked = path.join(folders, 'redirected');
    fs.mkdirSync(tracked);
    fs.mkdirSync(stray);
    fs.mkdirSync(linked);
    fs.writeFileSync(path.join(stray, 'notes'), 'word');
    fs.symlinkSync(tracked, path.join(linked, 'nested'), 'dir');
    expect(await reviewUntrackedAgentFolders(project, async () => new Set([tracked]))).toEqual({
      complete: false, rows: [{ name: 'redirected', bytes: null }, { name: 'stray', bytes: 4 }],
    });
    expect(await reviewUntrackedAgentFolders(project, async () => null)).toEqual({ complete: false, rows: [] });
  });
});

describe('creation discovery with synthetic repositories', () => {
  it('distinguishes a plain directory, an unborn repository and a bare setting', async () => {
    expect(await creationInsideGitRepo(project)).toBe(false);
    git(project, 'init', '-b', 'main');
    expect(await creationInsideGitRepo(project)).toBe(true);
    expect(await creationInsideGitRepo(folders)).toBe(true);
    git(project, 'config', 'core.bare', 'true');
    await expect(creationInsideGitRepo(project)).rejects.toThrow('outside its worktree');
  });

  it('does not fall back when an ancestor Git file is invalid or the known checkout is gone', async () => {
    const marker = path.join(project, '.git');
    fs.writeFileSync(marker, 'broken Git link');
    await expect(creationInsideGitRepo(folders)).rejects.toThrow('Could not create the agent worktree');
    fs.unlinkSync(marker);
    await expect(creationInsideGitRepo(project, true)).rejects.toThrow('expected checkout');
  });

  it('ignores inherited repository targeting and command-scoped Git config', async () => {
    const foreign = path.join(root, 'foreign');
    fs.mkdirSync(foreign);
    git(foreign, 'init', '-b', 'foreign');
    vi.stubEnv('GIT_DIR', path.join(foreign, '.git'));
    vi.stubEnv('GIT_WORK_TREE', foreign);
    vi.stubEnv('GIT_CONFIG_COUNT', '1');
    vi.stubEnv('GIT_CONFIG_KEY_0', 'core.worktree');
    vi.stubEnv('GIT_CONFIG_VALUE_0', foreign);
    expect(await creationInsideGitRepo(project)).toBe(false);
  });

  it('requires the original common directory and an unlocked registration on each inspection', async () => {
    git(project, 'init', '-b', 'main');
    git(project, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '--allow-empty', '-m', 'Seed');
    const wt = path.join(folders, 'checked');
    const config = { id: 'checked', name: 'checked', color: '', createdAt: '', branch: 'checked/standby', worktreePath: wt };
    git(project, 'worktree', 'add', '-b', config.branch, wt);
    const admin = git(wt, 'rev-parse', '--absolute-git-dir');
    const common = path.join(admin, 'commondir');
    const original = fs.readFileSync(common);
    fs.writeFileSync(common, '../../../somewhere-else\n');
    await expect(agentFolderKind(project, config)).rejects.toThrow('Git link could not be verified');
    await expect(agentFolderKind(project, config, 'inspect-linked')).rejects.toThrow('Git link could not be verified');
    fs.unlinkSync(common);
    await expect(agentFolderKind(project, config)).rejects.toThrow('Git link could not be verified');
    fs.writeFileSync(common, original);
    git(project, 'worktree', 'lock', '--reason', 'test', '--', wt);
    await expect(agentFolderKind(project, config)).rejects.toThrow('worktree is locked in Git');
    git(project, 'worktree', 'unlock', '--', wt);
    expect(await agentFolderKind(project, config)).toBe('git');
  });

  it('accepts a linked checkout and subdirectory through a parent Git file', async () => {
    git(project, 'init', '-b', 'main');
    git(project, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '--allow-empty', '-m', 'Seed');
    const linked = path.join(folders, 'linked');
    git(project, 'worktree', 'add', '-b', 'linked/standby', linked);
    const child = path.join(linked, 'child');
    fs.mkdirSync(child);
    expect(await creationInsideGitRepo(child)).toBe(true);
    const config = { id: 'linked', name: 'linked', color: '', createdAt: '', branch: 'linked/standby', worktreePath: linked };
    expect(await agentFolderKind(project, config)).toBe('git');
    const outside = path.join(project, 'another-checkout');
    git(project, 'worktree', 'add', '-b', 'outside', outside);
    fs.writeFileSync(path.join(outside, 'user-notes'), 'keep');
    const outsideRecord = { ...config, branch: 'outside', worktreePath: outside };
    expect(await agentFolderKind(project, outsideRecord, 'inspect-linked')).toBe('git');
    await expect(agentFolderKind(project, outsideRecord))
      .rejects.toThrow('outside this project’s agent folders');
    expect(fs.readFileSync(path.join(outside, 'user-notes'), 'utf8')).toBe('keep');

    const alias = path.join(root, 'alias');
    fs.symlinkSync(project, alias, 'junction');
    expect(await agentFolderKind(alias, config)).toBe('git');
    expect(await agentFolderKind(alias, { ...config, worktreePath: path.join(alias, '.clubhouse', 'agents', 'linked') })).toBe('git');

    // Configure the alias itself as the data directory.
    const physicalProfile = fixtures.baseDir;
    fs.mkdirSync(physicalProfile);
    fixtures.baseDir = path.join(root, 'chosen-profile');
    fs.symlinkSync(physicalProfile, fixtures.baseDir, 'junction');

    const controllerRoot = path.join(fixtures.baseDir, 'dispatcher-helpers');
    const controllerWorktree = path.join(controllerRoot, 'durable_controller', 'worktree');
    fs.mkdirSync(path.dirname(controllerWorktree), { recursive: true });
    git(project, 'worktree', 'add', '-b', 'controller/standby', fs.realpathSync.native(path.dirname(controllerWorktree)) + path.sep + 'worktree');
    expect(await agentFolderKind(controllerRoot, {
      ...config, id: 'durable_controller', branch: 'controller/standby', controllerHelper: true,
      targetProjectPath: alias, worktreePath: controllerWorktree,
    })).toBe('git');
    const scratch = path.join(controllerRoot, 'scratch');
    fs.mkdirSync(scratch);
    const scratchConfig = { ...config, id: 'scratch', branch: undefined, controllerHelper: true as const, worktreePath: scratch };
    expect(await agentFolderKind(controllerRoot, scratchConfig)).toBe('plain');
    await removeReviewedPlainAgentFolder(scratch, await reviewPlainAgentFolder(scratch), () => {}, vi.fn());
    expect(await agentFolderKind(controllerRoot, scratchConfig)).toBe('missing');

    const sibling = path.join(folders, 'copied');
    fs.mkdirSync(sibling);
    fs.copyFileSync(path.join(linked, '.git'), path.join(sibling, '.git'));
    await expect(agentFolderKind(project, { ...config, worktreePath: sibling }))
      .rejects.toThrow('The folder’s Git link could not be verified');
    fs.writeFileSync(path.join(sibling, 'notes.txt'), 'preserve');
    expect(fs.readFileSync(path.join(sibling, 'notes.txt'), 'utf8')).toBe('preserve');
  });
});
