import { removeTestTempDirSync } from '../../../test/temp-dir';
import { execFileSync } from 'child_process';
import { createHash } from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

// Real git: a patch counts as saved only when git itself gets every file back from it.

const fsHooks = vi.hoisted(() => ({
  lstatOverride: null as null | ((...args: unknown[]) => Promise<unknown>),
  syncCount: 0,
  onStagedClose: null as null | ((filePath: string) => void),
}));
const atomicHooks = vi.hoisted(() => ({
  syncDirCalls: [] as string[],
  onSyncDir: null as null | ((dir: string) => void),
}));

vi.mock('fs/promises', async (original) => {
  const actual = await original<typeof import('fs/promises')>();
  return {
    ...actual,
    lstat: (...args: Parameters<typeof actual.lstat>) =>
      fsHooks.lstatOverride ? fsHooks.lstatOverride(...args) : actual.lstat(...args),
    open: async (...args: Parameters<typeof actual.open>) => {
      const handle = await actual.open(...args);
      const realSync = handle.sync.bind(handle);
      handle.sync = async () => {
        fsHooks.syncCount++;
        return realSync();
      };
      const realClose = handle.close.bind(handle);
      handle.close = async () => {
        await realClose();
        if (typeof args[0] === 'string') fsHooks.onStagedClose?.(args[0]);
      };
      return handle;
    },
  };
});
vi.mock('../util/atomic-file', async (original) => {
  const actual = await original<typeof import('../util/atomic-file')>();
  return {
    ...actual,
    syncRecoveryDirectory: (dir: string) => {
      atomicHooks.syncDirCalls.push(dir);
      actual.syncRecoveryDirectory(dir);
      atomicHooks.onSyncDir?.(dir);
    },
  };
});
vi.mock('./log-service', () => ({ appLog: vi.fn() }));
vi.mock('./agent-runtime/checkpoints', async (original) => {
  const actual = await original<typeof import('./agent-runtime/checkpoints')>();
  return { ...actual, git: vi.fn(actual.git), rereadTree: vi.fn(actual.rereadTree) };
});
vi.mock('../../shared/legacy-patch-export', async (original) => {
  const actual = await original<typeof import('../../shared/legacy-patch-export')>();
  return { ...actual, LEGACY_IGNORED_LIST_LIMITS: { ...actual.LEGACY_IGNORED_LIST_LIMITS, entries: 40 } };
});

import { MAX_UNTRACKED_BYTES, git as runGit, rereadTree as runRereadTree } from './agent-runtime/checkpoints';
import {
  CLUBHOUSE_BRIDGE_ENV_VARS,
  CLUBHOUSE_FALLBACK_AGENT_ID_ENV,
  CLUBHOUSE_FALLBACK_PORT_ENV,
  getBridgeScriptPath,
} from './clubhouse-mcp/injection';
import {
  listIgnored,
  patchBase,
  savePatchRefusal,
  sharedGitDir,
  snapshotWorktree,
  worktreeHead,
  writeProvenPatch,
} from './save-patch-before-delete';

const posixIt = it.skipIf(process.platform === 'win32');
const ISOLATION_ENV = ['GIT_CONFIG_GLOBAL', 'GIT_CONFIG_NOSYSTEM'];
const savedEnv: Record<string, string | undefined> = {};

let root: string;
let project: string;
let wt: string;
let base: string;
let patch: string;

function gitIn(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf-8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}
function configureGitRepo(dir: string): void {
  for (const [key, value] of [['core.autocrlf', 'false'], ['commit.gpgsign', 'false'], ['user.name', 'Dev'], ['user.email', 'dev@example.com']]) {
    gitIn(dir, 'config', key, value);
  }
}
const git = (...args: string[]) => gitIn(wt, ...args);

function write(file: string, content: string | Buffer, dir = wt): void {
  const full = path.join(dir, file);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content);
}

/** Every file and link in a worktree: what it holds, and whether it can be run. */
function contents(dir: string, relative = ''): Record<string, string> {
  const found: Record<string, string> = {};
  for (const entry of fs.readdirSync(path.join(dir, relative), { withFileTypes: true })) {
    if (entry.name === '.git') continue;
    const name = relative ? `${relative}/${entry.name}` : entry.name;
    const full = path.join(dir, name);
    if (entry.isDirectory()) Object.assign(found, contents(dir, name));
    else if (entry.isSymbolicLink()) found[name] = `link to ${fs.readlinkSync(full)}`;
    else {
      const runnable = process.platform !== 'win32' && (fs.statSync(full).mode & 0o100) !== 0;
      found[name] = `${runnable ? 'runnable ' : ''}${fs.readFileSync(full).toString('base64')}`;
    }
  }
  return found;
}

async function save(): Promise<() => void> {
  return writeProvenPatch(wt, base, await snapshotWorktree(wt, base), patch, []);
}

/** The files a person gets by applying the saved patch to a fresh checkout of its base. */
function applied(): string {
  const dir = path.join(root, 'applied');
  gitIn(project, 'worktree', 'add', '-q', '--detach', dir, base);
  gitIn(dir, 'apply', patch);
  return dir;
}

async function refusal(work: () => Promise<unknown>): Promise<{ code: string; message: string }> {
  const error = await work().then(() => { throw new Error('It was not refused'); }, (reason: unknown) => reason);
  return savePatchRefusal(error);
}
const snapshotRefusal = () => refusal(() => snapshotWorktree(wt, base));

beforeAll(() => {
  for (const key of ISOLATION_ENV) savedEnv[key] = process.env[key];
});

beforeEach(() => {
  root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'clubhouse-save-patch-')));
  // Keep the developer's own git config (hooks, filters, line endings) out of these repositories.
  process.env.GIT_CONFIG_GLOBAL = path.join(root, 'empty.gitconfig');
  process.env.GIT_CONFIG_NOSYSTEM = '1';
  fs.writeFileSync(process.env.GIT_CONFIG_GLOBAL, '');
  project = path.join(root, 'project');
  wt = path.join(root, 'worktree');
  patch = path.join(root, 'saved.patch');
  fs.mkdirSync(project);
  gitIn(project, 'init', '-q', '-b', 'main');
  configureGitRepo(project);
  write('changed.txt', 'one\ntwo\nthree\n', project);
  write('kept.txt', 'kept\n', project);
  write('deleted.txt', 'deleted\n', project);
  write('old name.txt', Array.from({ length: 40 }, (_, line) => `line ${line}\n`).join(''), project);
  write('image.bin', Buffer.from([0, 1, 2, 3, 255, 254]), project);
  gitIn(project, 'add', '-A');
  gitIn(project, 'commit', '-q', '-m', 'base');
  base = gitIn(project, 'rev-parse', 'HEAD');
  gitIn(project, 'worktree', 'add', '-q', '-b', 'agent', wt);
});

afterEach(() => {
  fsHooks.lstatOverride = null;
  fsHooks.syncCount = 0;
  fsHooks.onStagedClose = null;
  atomicHooks.syncDirCalls = [];
  atomicHooks.onSyncDir = null;
  vi.unstubAllEnvs();
  vi.mocked(runGit).mockClear();
  vi.mocked(runRereadTree).mockClear();
  removeTestTempDirSync(root);
});

afterAll(() => {
  for (const key of ISOLATION_ENV) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
});

describe('what a saved patch gives back', () => {
  it('holds new, changed, deleted, renamed, binary and empty files, committed or staged or neither, and leaves the index alone', async () => {
    write('committed.txt', 'only on the agent branch\n');
    git('add', '-A');
    git('commit', '-q', '-m', 'agent work');
    write('staged.txt', 'staged\n');
    write('changed.txt', 'one\nstaged\nthree\n');
    git('add', '-A');
    write('changed.txt', 'one\nafter staging\nthree');
    fs.rmSync(path.join(wt, 'deleted.txt'));
    fs.renameSync(path.join(wt, 'old name.txt'), path.join(wt, 'new name.txt'));
    write('image.bin', Buffer.from([0, 9, 8, 7, 255, 254, 0]));
    write('src/déjà vu.txt', 'accents and spaces\n');
    write('empty.txt', '');
    const index = path.resolve(wt, git('rev-parse', '--git-path', 'index'));
    const before = fs.readFileSync(index);

    await save();

    expect(fs.readFileSync(index)).toEqual(before);
    expect(fs.readFileSync(patch, 'utf-8')).toContain(`# Clubhouse patch: apply to ${base}\n`);
    const expected = contents(wt);
    expect(Object.keys(expected).sort()).toEqual([
      'changed.txt', 'committed.txt', 'empty.txt', 'image.bin', 'kept.txt', 'new name.txt', 'src/déjà vu.txt', 'staged.txt',
    ]);
    expect(contents(applied())).toEqual(expected);
  });

  posixIt('holds executable files, links and a folder that became a link', async () => {
    write('folder/inside.txt', 'inside\n');
    git('add', '-A');
    git('commit', '-q', '-m', 'folder');
    base = git('rev-parse', 'HEAD');
    fs.rmSync(path.join(wt, 'folder'), { recursive: true });
    fs.symlinkSync('kept.txt', path.join(wt, 'folder'));
    fs.symlinkSync('nowhere', path.join(wt, 'dangling'));
    write('run.sh', '#!/bin/sh\n');
    fs.chmodSync(path.join(wt, 'run.sh'), 0o755);
    fs.chmodSync(path.join(wt, 'kept.txt'), 0o755);

    await save();

    const result = contents(applied());
    expect(result).toEqual(contents(wt));
    expect(result).toMatchObject({ folder: 'link to kept.txt', dangling: 'link to nowhere' });
    expect(result['run.sh']).toMatch(/^runnable /);
    expect(result['kept.txt']).toMatch(/^runnable /);
  });

  it('gives Windows line endings back where core.autocrlf is on', async () => {
    git('config', 'core.autocrlf', 'true');
    write('changed.txt', 'one\r\nWindows\r\nthree\r\n');
    write('new.txt', 'first\r\nsecond\r\n');

    await save();

    const dir = applied();
    expect(fs.readFileSync(path.join(dir, 'changed.txt'), 'utf-8')).toBe('one\r\nWindows\r\nthree\r\n');
    expect(fs.readFileSync(path.join(dir, 'new.txt'), 'utf-8')).toBe('first\r\nsecond\r\n');
  });

  it('keeps Windows line endings as they are where git does not convert them', async () => {
    write('changed.txt', 'one\r\nWindows\nmixed\r\n');
    await save();
    expect(contents(applied())).toEqual(contents(wt));
  });

  it('is not shaped by the diff and apply settings of the person', async () => {
    for (const [key, value] of [['diff.noprefix', 'true'], ['diff.external', 'false'], ['color.ui', 'always'], ['apply.whitespace', 'fix']]) git('config', key, value);
    write('changed.txt', 'one \ntrailing\t\nthree\n\n\n');
    await save();
    git('config', '--unset', 'apply.whitespace');
    expect(contents(applied())).toEqual(contents(wt));
  });

  it('reads the agent worktree even when Clubhouse was started with another repository in its environment', async () => {
    const other = path.join(root, 'other');
    fs.mkdirSync(other);
    gitIn(other, 'init', '-q');
    configureGitRepo(other);
    write('changed.txt', 'work\n');
    vi.stubEnv('GIT_DIR', path.join(other, '.git'));
    vi.stubEnv('GIT_WORK_TREE', other);
    vi.stubEnv('GIT_INDEX_FILE', path.join(other, '.git', 'index'));

    await save();

    vi.unstubAllEnvs();
    expect(fs.existsSync(path.join(other, '.git', 'index'))).toBe(false);
    expect(contents(applied())).toEqual(contents(wt));
  });

  // Writing 4,200 files takes far longer on a Windows runner than the default limit allows. The files in
  // a folder share their text, so git stores 20 objects instead of 4,200.
  it('saves a worktree with more than 4,096 files', { timeout: 180_000 }, async () => {
    for (let folder = 0; folder < 20; folder++) {
      const dir = path.join(wt, 'many', `${folder}`);
      fs.mkdirSync(dir, { recursive: true });
      for (let i = 0; i < 210; i++) fs.writeFileSync(path.join(dir, `${i}.txt`), `folder ${folder}\n`);
    }
    await save();
    expect(git('apply', '--numstat', patch).split('\n')).toHaveLength(4_200);
  });

  it('holds a file that was added in spite of an ignore rule', async () => {
    write('.gitignore', '*.log\n');
    write('wanted.log', 'wanted\n');
    git('add', '-f', 'wanted.log');
    await save();
    expect(contents(applied())).toEqual(contents(wt));
  });

  it('leaves ignored files out', async () => {
    write('.gitignore', '.env\n');
    write('.env', 'ignored private\n');
    await save();
    expect(fs.readFileSync(patch, 'utf-8')).not.toContain('ignored private');
    expect(fs.existsSync(path.join(applied(), '.env'))).toBe(false);
  });
});

describe('worktrees that a patch could not hold', () => {
  it('names a new file that is too large', async () => {
    write('data/large.bin', '');
    fs.truncateSync(path.join(wt, 'data', 'large.bin'), MAX_UNTRACKED_BYTES + 1);
    const refused = await snapshotRefusal();
    expect(refused.code).toBe('would_be_incomplete');
    expect(refused.message).toBe('“data/large.bin” is over 10 MB and not in git, so the patch can\'t hold it. Commit it or move it out of the worktree first.');
  });

  it.each([true, false])('names a repository inside the worktree (with commits: %s)', async (withCommits) => {
    const nested = path.join(wt, 'nested');
    write('nested/file.txt', 'work\n');
    gitIn(nested, 'init', '-q');
    configureGitRepo(nested);
    if (withCommits) {
      gitIn(nested, 'add', '-A');
      gitIn(nested, 'commit', '-q', '-m', 'nested');
    }
    const refused = await snapshotRefusal();
    expect(refused.code).toBe('would_be_incomplete');
    expect(refused.message).toContain('nested');
    expect(refused.message).toContain('is a git repository of its own');
  });

  it.each(['--assume-unchanged', '--skip-worktree'])('names a file git is told to overlook with %s', async (flag) => {
    git('update-index', flag, 'changed.txt');
    write('changed.txt', 'unseen work\n');
    const refused = await snapshotRefusal();
    expect(refused.code).toBe('would_be_incomplete');
    expect(refused.message).toContain('Git is set to overlook changes to “changed.txt”');
  });

  it('saves a sparse checkout, whose missing files are not deletions', async () => {
    git('update-index', '--skip-worktree', 'kept.txt');
    fs.rmSync(path.join(wt, 'kept.txt'));
    write('changed.txt', 'work\n');
    await save();
    expect(contents(applied())).toMatchObject({ 'kept.txt': Buffer.from('kept\n').toString('base64') });
  });

  /** A committed file that a filter handles, as the base of the patch. */
  function commitFiltered(pattern: string, content: string): void {
    write('.gitattributes', `${pattern} filter=example\n`);
    write('filtered.txt', content);
    git('add', '-A');
    git('commit', '-q', '-m', 'filtered');
    base = git('rev-parse', 'HEAD');
  }

  it('refuses a changed file whose filter keeps its contents elsewhere, and accepts an unchanged one', async () => {
    // Like Git LFS: git stores a reference to the file, and a checkout follows it.
    git('config', 'filter.example.clean', 'git hash-object -w --stdin');
    git('config', 'filter.example.smudge', 'git cat-file blob "$(cat)"');
    commitFiltered('filtered.txt', 'pixels\n');
    write('changed.txt', 'work\n');
    await save();
    expect(fs.readFileSync(patch, 'utf-8')).not.toContain('filtered.txt');

    write('filtered.txt', 'new pixels\n');
    const refused = await snapshotRefusal();
    expect(refused.code).toBe('would_be_incomplete');
    expect(refused.message).toBe('Git\'s “example” filter changes “filtered.txt” before git stores it, so the patch would not hold the file as it is on disk. '
      + 'Save a copy elsewhere and discard the change here, or use Commit & push if what the filter stores is enough.');
  });

  it('knows an unchanged Git LFS file by its reference, without fetching it', async () => {
    const reference = `version https://git-lfs.github.com/spec/v1\noid sha256:${createHash('sha256').update('pixels\n').digest('hex')}\nsize 7\n`;
    const file = path.join(root, 'reference');
    fs.writeFileSync(file, reference);
    git('config', 'filter.example.clean', `cat "${file.replaceAll('\\', '/')}"`);
    git('config', 'filter.example.smudge', 'false');
    git('config', 'filter.example.required', 'true');
    commitFiltered('filtered.txt', 'pixels\n');
    write('changed.txt', 'work\n');
    await save();
    expect(fs.readFileSync(patch, 'utf-8')).not.toContain('filtered.txt');
  });

  it.each([false, true])('refuses when a filter drops the only change to a file (with another change next to it: %s)', async (another) => {
    // Like a filter that strips the outputs from notebooks.
    git('config', 'filter.example.clean', 'sed /output/d');
    commitFiltered('filtered.txt', 'code\n');
    expect(await snapshotWorktree(wt, base)).toBe(git('rev-parse', `${base}^{tree}`));
    write('filtered.txt', 'code\noutput\n');
    if (another) write('changed.txt', 'work\n');
    const refused = await snapshotRefusal();
    expect(refused.code).toBe('would_be_incomplete');
    expect(refused.message).toContain('filter changes “filtered.txt” before git stores it');
  });

  it('holds what a filter dropped before it was taken out of .gitattributes', async () => {
    git('config', 'filter.example.clean', 'sed /output/d');
    commitFiltered('filtered.txt', 'code\noutput\n');
    // Older than the index, so git doesn't read the file again and calls it unchanged. Files from an archive often have this date.
    fs.utimesSync(path.join(wt, 'filtered.txt'), new Date('1980-01-01'), new Date('1980-01-01'));
    write('.gitattributes', '*.txt filter=example\n');
    git('add', '-A');
    write('.gitattributes', '');
    expect(git('status', '--short')).toBe('MM .gitattributes');
    const tree = await snapshotWorktree(wt, base);
    expect(git('show', `${tree}:filtered.txt`)).toBe('code\noutput');
  });

  it('names a file whose filter fails', async () => {
    git('config', 'filter.example.clean', 'sed /output/d');
    git('config', 'filter.example.smudge', 'false');
    git('config', 'filter.example.required', 'true');
    commitFiltered('filtered.txt', 'code\noutput\n');
    expect(await snapshotRefusal()).toEqual({
      code: 'would_be_incomplete',
      message: 'Git\'s “example” filter failed for “filtered.txt”, so the patch could miss a change to it. Make sure the filter works, then try again.',
    });
  });

  it('accepts a filter that is named but not set up, whatever the line endings', async () => {
    commitFiltered('*.txt', 'one\n');
    git('config', 'core.autocrlf', 'true');
    write('filtered.txt', 'one\r\n');
    write('changed.txt', 'work\r\n');
    await save();
    expect(fs.readFileSync(path.join(applied(), 'changed.txt'), 'utf-8')).toBe('work\r\n');
  });

  it('names a settings file that cannot be read', async () => {
    write('.mcp.json', '{ "mcpServers": broken');
    expect(await snapshotRefusal()).toEqual({
      code: 'would_be_incomplete',
      message: 'Clubhouse can\'t tell its own entries in “.mcp.json” from yours, because the file or its last committed version is damaged or too large. Fix it or move it out of the worktree first.',
    });
  });

  it('refuses when git fails', async () => {
    fs.writeFileSync(path.resolve(wt, git('rev-parse', '--git-path', 'index')), 'not an index');
    write('changed.txt', 'work\n');
    expect(await snapshotRefusal()).toEqual({ code: 'git_failed', message: 'Repository evidence could not be read; export was refused.' });
  });

  it('refuses a folder that is no longer a worktree of its own, even inside a repository', async () => {
    const inside = path.join(project, 'inside');
    gitIn(project, 'worktree', 'add', '-q', '--detach', inside);
    expect(await snapshotWorktree(inside, base)).toBe(gitIn(project, 'rev-parse', `${base}^{tree}`));
    fs.rmSync(path.join(inside, '.git'));
    expect(await refusal(() => snapshotWorktree(inside, base))).toMatchObject({ code: 'worktree_replaced' });
  });

  it('maps non-SessionConfigRefusal rereadTree failures to git_failed rather than would_be_incomplete', async () => {
    const actual = await vi.importActual<typeof import('./agent-runtime/checkpoints')>('./agent-runtime/checkpoints');
    vi.mocked(runRereadTree).mockRejectedValueOnce(new Error('object db unreadable'));
    try {
      expect(await snapshotRefusal()).toEqual({
        code: 'git_failed',
        message: 'Repository evidence could not be read; export was refused.',
      });
    } finally {
      vi.mocked(runRereadTree).mockImplementation(actual.rereadTree);
    }
  });

  it('allows an unpopulated submodule (mode 160000) and refuses one with checked-out files', async () => {
    const sub = path.join(root, 'sub-origin');
    fs.mkdirSync(sub);
    gitIn(sub, 'init', '-q', '-b', 'main');
    configureGitRepo(sub);
    write('inner.txt', 'hello\n', sub);
    gitIn(sub, 'add', '-A');
    gitIn(sub, 'commit', '-q', '-m', 'sub base');
    const subSha = gitIn(sub, 'rev-parse', 'HEAD');

    // Stage gitlink with empty directory (unchecked-out submodule): must be allowed.
    git('update-index', '--add', '--cacheinfo', `160000,${subSha},submod`);
    git('commit', '-q', '-m', 'add empty submodule');
    base = git('rev-parse', 'HEAD');
    fs.mkdirSync(path.join(wt, 'submod'));
    write('changed.txt', 'work\n');
    await expect(snapshotWorktree(wt, base)).resolves.toMatch(/^[0-9a-f]{40}$/);

    // Putting even a single file inside the submodule directory must refuse.
    write('submod/only.txt', 'checked out\n');
    const refused = await snapshotRefusal();
    expect(refused.code).toBe('would_be_incomplete');
    expect(refused.message).toContain('“submod” is a git repository of its own');
  });

  posixIt('allows tracked descendants under a folder or nested folder replaced by a symlink to an existing directory', async () => {
    write('top/child.txt', 'top child\n');
    write('nest/sub/deep.txt', 'deep child\n');
    write('target-top/child.txt', 'real target\n');
    write('target-nest/deep.txt', 'real nested target\n');
    git('add', '-A');
    git('commit', '-q', '-m', 'dirs');
    base = git('rev-parse', 'HEAD');

    // Replace both depth-1 (`top`) and depth-2 (`nest/sub`) directories with symlinks to real directories
    // containing identically named files so lstat on the tracked descendant paths resolves to regular files.
    fs.rmSync(path.join(wt, 'top'), { recursive: true });
    fs.symlinkSync('target-top', path.join(wt, 'top'));
    fs.rmSync(path.join(wt, 'nest', 'sub'), { recursive: true });
    fs.symlinkSync('../target-nest', path.join(wt, 'nest', 'sub'));

    await save();
    const res = contents(applied());
    expect(res.top).toBe('link to target-top');
    expect(res['nest/sub']).toBe('link to ../target-nest');
  });

  it('refuses tracked or untracked files omitted from the snapshot unless missing on disk or wholly app-managed', async () => {
    const actual = await vi.importActual<typeof import('./agent-runtime/checkpoints')>('./agent-runtime/checkpoints');
    const clubhouseMcp = JSON.stringify({
      mcpServers: {
        clubhouse: {
          type: 'stdio',
          command: 'node',
          args: [getBridgeScriptPath()],
          env: {
            [CLUBHOUSE_FALLBACK_PORT_ENV]: '12345',
            [CLUBHOUSE_FALLBACK_AGENT_ID_ENV]: 'agent-1',
          },
          env_vars: [...CLUBHOUSE_BRIDGE_ENV_VARS],
        },
      },
    });
    write('.mcp.json', clubhouseMcp);
    write('sub/extra-tracked.txt', 'user data\n');
    git('add', 'sub/extra-tracked.txt');
    write('extra-untracked.txt', 'untracked user data\n');

    // 1. Nested tracked file omitted from tree that exists on disk and is NOT app-managed -> refused.
    vi.mocked(runGit).mockImplementation(async (cwd, args, options) => {
      const out = await actual.git(cwd, args, options);
      if (args[0] === 'ls-tree') return out.split('\0').filter((row) => !row.endsWith('\tsub/extra-tracked.txt')).join('\0');
      return out;
    });
    try {
      expect(await snapshotRefusal()).toEqual({
        code: 'would_be_incomplete',
        message: 'The patch would leave out “sub/extra-tracked.txt”.',
      });
    } finally {
      vi.mocked(runGit).mockImplementation(actual.git);
    }

    // 2. Tracked file with non-UTF-8 (\ufffd) name omitted from tree -> refused without lstat.
    vi.mocked(runGit).mockImplementation(async (cwd, args, options) => {
      const out = await actual.git(cwd, args, options);
      if (args[0] === 'ls-files' && args.includes('-v')) return `${out}H bad\ufffdname.txt\0`;
      return out;
    });
    try {
      expect(await snapshotRefusal()).toEqual({
        code: 'would_be_incomplete',
        message: 'The patch would leave out “bad\ufffdname.txt”.',
      });
    } finally {
      vi.mocked(runGit).mockImplementation(actual.git);
    }

    // 3. Tracked file omitted from tree that IS wholly app-managed (.mcp.json) -> allowed.
    git('rm', '-q', '-f', 'sub/extra-tracked.txt');
    fs.rmSync(path.join(wt, 'sub'), { recursive: true, force: true });
    fs.rmSync(path.join(wt, 'extra-untracked.txt'));
    vi.mocked(runGit).mockImplementation(async (cwd, args, options) => {
      const out = await actual.git(cwd, args, options);
      if (args[0] === 'ls-files' && args.includes('-v')) return `${out}H .mcp.json\0`;
      return out;
    });
    try {
      await expect(snapshotWorktree(wt, base)).resolves.toMatch(/^[0-9a-f]{40}$/);
    } finally {
      vi.mocked(runGit).mockImplementation(actual.git);
    }

    // 4. Untracked file omitted from tree: existing non-app-managed refuses; missing-on-disk or app-managed allowed.
    write('omitted-other.txt', 'secret\n');
    vi.mocked(runGit).mockImplementation(async (cwd, args, options) => {
      const out = await actual.git(cwd, args, options);
      if (args[0] === 'ls-files' && args.includes('--others')) return `${out}omitted-other.txt\0`;
      if (args[0] === 'ls-tree') return out.split('\0').filter((row) => !row.endsWith('\tomitted-other.txt')).join('\0');
      return out;
    });
    try {
      expect(await snapshotRefusal()).toEqual({
        code: 'would_be_incomplete',
        message: 'The patch would leave out “omitted-other.txt”.',
      });
    } finally {
      vi.mocked(runGit).mockImplementation(actual.git);
    }

    // Vanished untracked file (ENOENT) and wholly app-managed untracked file (.mcp.json) omitted from tree -> allowed.
    fs.rmSync(path.join(wt, 'omitted-other.txt'));
    vi.mocked(runGit).mockImplementation(async (cwd, args, options) => {
      const out = await actual.git(cwd, args, options);
      if (args[0] === 'ls-files' && args.includes('--others')) return `${out}vanished.txt\0.mcp.json\0`;
      return out;
    });
    try {
      await expect(snapshotWorktree(wt, base)).resolves.toMatch(/^[0-9a-f]{40}$/);
    } finally {
      vi.mocked(runGit).mockImplementation(actual.git);
    }
  });

  it('rethrows non-ENOENT lstat failures in assertNothingLeftOut instead of treating them as missing', async () => {
    const actual = await vi.importActual<typeof import('./agent-runtime/checkpoints')>('./agent-runtime/checkpoints');
    const actualFsp = await vi.importActual<typeof import('fs/promises')>('fs/promises');
    const targetPath = path.join(wt, 'unreadable.txt');
    vi.mocked(runGit).mockImplementation(async (cwd, args, options) => {
      const out = await actual.git(cwd, args, options);
      if (args[0] === 'ls-files' && args.includes('-v')) return `${out}H unreadable.txt\0`;
      return out;
    });
    fsHooks.lstatOverride = (...args: unknown[]) =>
      args[0] === targetPath
        ? Promise.reject(Object.assign(new Error('EACCES denied'), { code: 'EACCES' }))
        : actualFsp.lstat(...(args as Parameters<typeof actualFsp.lstat>));
    try {
      await expect(snapshotWorktree(wt, base)).rejects.toThrow('EACCES denied');
    } finally {
      vi.mocked(runGit).mockImplementation(actual.git);
    }
  });

  it('exempts session config files from filter checks, accepts pass-through and sparse filtered files, and refuses non-UTF-8 filtered names', async () => {
    // 1. Session config (.mcp.json) with Clubhouse's own entry (stripped in snapshot so tree blob != disk blob)
    // matching a .gitattributes filter is exempt from assertContentsHeld.
    git('config', 'filter.example.clean', 'sed /strip-me/d');
    write('.gitattributes', '.mcp.json filter=example\n');
    write('.mcp.json', JSON.stringify({
      mcpServers: {
        user: { command: 'echo', args: ['ok'] },
        clubhouse: {
          type: 'stdio',
          command: 'node',
          args: [getBridgeScriptPath()],
          env: {
            [CLUBHOUSE_FALLBACK_PORT_ENV]: '12345',
            [CLUBHOUSE_FALLBACK_AGENT_ID_ENV]: 'agent-1',
          },
          env_vars: [...CLUBHOUSE_BRIDGE_ENV_VARS],
        },
      },
    }));
    git('add', '.gitattributes');
    git('commit', '-q', '-m', 'session config with filter');
    base = git('rev-parse', 'HEAD');
    write('changed.txt', 'work\n');
    await expect(snapshotWorktree(wt, base)).resolves.toMatch(/^[0-9a-f]{40}$/);

    // 2. Pass-through filter (disk.blob === oid) on a newly added file (not in base) is accepted.
    git('config', 'filter.passthrough.clean', 'cat');
    write('.gitattributes', 'pass.txt filter=passthrough\nsparse.txt filter=example\n');
    write('sparse.txt', 'sparse content\n');
    git('add', '-A');
    git('commit', '-q', '-m', 'filters');
    base = git('rev-parse', 'HEAD');
    write('pass.txt', 'unchanged by filter\n');
    // 3. Sparse-checkout filtered file missing on disk (!disk) is skipped without error.
    git('update-index', '--skip-worktree', 'sparse.txt');
    fs.rmSync(path.join(wt, 'sparse.txt'));
    await expect(snapshotWorktree(wt, base)).resolves.toMatch(/^[0-9a-f]{40}$/);

    // 4. Filtered file with non-UTF-8 (\ufffd) name is refused.
    const actual = await vi.importActual<typeof import('./agent-runtime/checkpoints')>('./agent-runtime/checkpoints');
    vi.mocked(runGit).mockImplementation(async (cwd, args, options) => {
      const out = await actual.git(cwd, args, options);
      if (args[0] === 'check-attr') return `bad\ufffd.txt\0filter\0example\0`;
      return out;
    });
    try {
      const refused = await snapshotRefusal();
      expect(refused.code).toBe('would_be_incomplete');
      expect(refused.message).toContain("isn't UTF-8");
    } finally {
      vi.mocked(runGit).mockImplementation(actual.git);
    }
  });

  posixIt('checks executable filtered files (mode 100755) and refuses when filter modifies content', async () => {
    git('config', 'filter.example.clean', 'sed /output/d');
    write('.gitattributes', 'run.sh filter=example\n');
    write('run.sh', '#!/bin/sh\necho ok\n');
    fs.chmodSync(path.join(wt, 'run.sh'), 0o755);
    git('add', '-A');
    git('commit', '-q', '-m', 'exec filtered');
    base = git('rev-parse', 'HEAD');
    write('run.sh', '#!/bin/sh\necho output\n');
    fs.chmodSync(path.join(wt, 'run.sh'), 0o755);
    const refused = await snapshotRefusal();
    expect(refused.code).toBe('would_be_incomplete');
    expect(refused.message).toContain('filter changes “run.sh”');
  });

  it('uses sha256 blob hashing for filtered files in a SHA-256 repository', async () => {
    const sha256Repo = path.join(root, 'sha256-repo');
    fs.mkdirSync(sha256Repo);
    gitIn(sha256Repo, 'init', '-q', '--object-format=sha256', '-b', 'main');
    configureGitRepo(sha256Repo);
    gitIn(sha256Repo, 'config', 'filter.passthrough.clean', 'cat');
    write('.gitattributes', 'data.txt filter=passthrough\n', sha256Repo);
    write('data.txt', 'hello sha256\n', sha256Repo);
    gitIn(sha256Repo, 'add', '-A');
    gitIn(sha256Repo, 'commit', '-q', '-m', 'init');
    const sha256Base = gitIn(sha256Repo, 'rev-parse', 'HEAD');
    // Modify data.txt with pass-through filter: only succeeds if idsOnDisk uses sha256 to match 64-char oid.
    write('data.txt', 'updated sha256\n', sha256Repo);
    const tree = await snapshotWorktree(sha256Repo, sha256Base);
    expect(tree).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe('writing the patch', () => {
  const leftovers = () => fs.readdirSync(root).filter((name) => name.includes('saved.patch'));

  it('replaces the chosen file only with a proven patch, fsyncs file and parent dir, and notices size, mtime, inode, or immediate post-rename tampering', async () => {
    fs.writeFileSync(patch, 'an earlier patch\n');
    write('changed.txt', 'work\n');
    // Pin the staged file's mtime to an exact whole second so restoring mtime on replacement matches to the nanosecond.
    const exactSecond = new Date('2026-01-01T00:00:00.000Z');
    fsHooks.onStagedClose = (stagedPath) => { fs.utimesSync(stagedPath, exactSecond, exactSecond); };
    const assertSaved = await save();
    fsHooks.onStagedClose = null;
    const savedBytes = fs.readFileSync(patch);
    const savedStat = fs.lstatSync(patch, { bigint: true });
    expect(savedBytes.toString('utf-8')).toContain('diff --git');
    expect(leftovers()).toEqual(['saved.patch']);
    expect(fsHooks.syncCount).toBe(1);
    expect(atomicHooks.syncDirCalls).toContain(path.dirname(patch));
    expect(assertSaved).not.toThrow();

    // 1. Equal-size overwrite in place (same inode, same size) with a different mtime -> detected via mtimeNs.
    const equalSizeEdited = Buffer.from(savedBytes);
    equalSizeEdited[0] = equalSizeEdited[0] === 0x23 ? 0x21 : 0x23;
    fs.writeFileSync(patch, equalSizeEdited);
    const shiftedTime = new Date(exactSecond.getTime() + 5_000);
    fs.utimesSync(patch, shiftedTime, shiftedTime);
    expect(assertSaved).toThrow('patch_changed');

    // 2. Equal-size replacement with a distinct inode AND exact same mtimeNs restored -> detected via ino.
    // Keep the original file alive under another name so Linux ext4 cannot reuse its inode number.
    const preservedOrig = `${patch}.orig`;
    fs.renameSync(patch, preservedOrig);
    fs.writeFileSync(patch, equalSizeEdited);
    fs.utimesSync(patch, exactSecond, exactSecond);
    const replacedStat = fs.lstatSync(patch, { bigint: true });
    expect(replacedStat.size).toBe(savedStat.size);
    expect(replacedStat.mtimeNs).toBe(savedStat.mtimeNs);
    expect(replacedStat.ino).not.toBe(savedStat.ino);
    expect(assertSaved).toThrow('patch_changed');
    fs.rmSync(preservedOrig);

    // 3. Size change and deletion are also detected.
    fs.appendFileSync(patch, 'edited\n');
    expect(assertSaved).toThrow('patch_changed');
    fs.rmSync(patch);
    expect(assertSaved).toThrow();

    // 4. If the file is modified after rename before writeProvenPatch returns, writeProvenPatch itself rejects with patch_changed.
    atomicHooks.onSyncDir = () => { fs.appendFileSync(patch, 'tampered\n'); };
    expect(await refusal(save)).toMatchObject({ code: 'patch_changed' });
  });

  it('keeps what was at the chosen name when the patch does not give the same files back', async () => {
    fs.writeFileSync(patch, 'an earlier patch\n');
    write('changed.txt', 'work\n');
    const tree = await snapshotWorktree(wt, base);
    const actual = await vi.importActual<typeof import('./agent-runtime/checkpoints')>('./agent-runtime/checkpoints');
    // As if applying the patch had left out the change.
    vi.mocked(runGit).mockImplementation((cwd, args, options) => actual.git(cwd, args[0] === 'write-tree' ? ['rev-parse', `${base}^{tree}`] : args, options));
    try {
      expect(await refusal(() => writeProvenPatch(wt, base, tree, patch, []))).toEqual({
        code: 'proof_failed',
        message: 'The complete working-file contents could not be independently verified and saved as a plain patch.',
      });
    } finally {
      vi.mocked(runGit).mockImplementation(actual.git);
    }
    expect(fs.readFileSync(patch, 'utf-8')).toBe('an earlier patch\n');
    expect(leftovers()).toEqual(['saved.patch']);
  });

  it('leaves nothing behind when git cannot write the difference and skips proof application', async () => {
    vi.mocked(runGit).mockClear();
    expect(await refusal(() => writeProvenPatch(wt, base, '1'.repeat(40), patch, []))).toMatchObject({ code: 'git_failed' });
    expect(leftovers()).toEqual([]);
    const calledSubcommands = vi.mocked(runGit).mock.calls.map(([, args]) => args[0]);
    expect(calledSubcommands).not.toContain('read-tree');
    expect(calledSubcommands).not.toContain('apply');
  });

  it('refuses when there is nothing to save, even with something staged', async () => {
    write('changed.txt', 'staged\n');
    git('add', '-A');
    write('changed.txt', 'one\ntwo\nthree\n');
    expect(await refusal(save)).toEqual({ code: 'no_changes', message: 'There are no working-file changes to export.' });
    expect(leftovers()).toEqual([]);
  });

  it('refuses to save where the delete would take the patch along', async () => {
    write('changed.txt', 'work\n');
    const tree = await snapshotWorktree(wt, base);
    const registered = path.join(root, 'registered');
    fs.mkdirSync(registered);
    for (const dir of [wt, path.join(project, '.git'), git('rev-parse', '--absolute-git-dir'), registered]) {
      const file = path.join(dir, 'saved.patch');
      expect(await refusal(() => writeProvenPatch(wt, base, tree, file, [registered, path.join(root, 'moved-away')]))).toMatchObject({ code: 'destination_inside_source' });
      expect(fs.existsSync(file)).toBe(false);
    }
  });

  it('refuses a relative name, a NUL-containing path, an existing folder with destination_unsupported, and a missing parent folder', async () => {
    write('changed.txt', 'work\n');
    const tree = await snapshotWorktree(wt, base);
    fs.mkdirSync(patch);
    for (const file of ['saved.patch', path.join(root, 'bad\0.patch'), patch]) {
      expect(await refusal(() => writeProvenPatch(wt, base, tree, file, []))).toMatchObject({ code: 'destination_unsupported' });
    }
    expect(await refusal(() => writeProvenPatch(wt, base, tree, path.join(root, 'missing', 'saved.patch'), []))).toMatchObject({ code: 'export_or_save_failed' });
    expect(fs.readdirSync(patch)).toEqual([]);
  });

  it('maps unknown non-SavePatchError errors to export_or_save_failed in savePatchRefusal', () => {
    expect(savePatchRefusal(new Error('unexpected failure'))).toEqual({
      code: 'export_or_save_failed',
      message: 'The complete working-file contents could not be independently verified and saved as a plain patch.',
    });
    expect(savePatchRefusal('raw string')).toEqual({
      code: 'export_or_save_failed',
      message: 'The complete working-file contents could not be independently verified and saved as a plain patch.',
    });
  });

  it('reports worktreeHead (branch and detached) and sharedGitDir', async () => {
    expect(await worktreeHead(wt)).toEqual({ commit: base, ref: 'refs/heads/agent' });
    expect(await sharedGitDir(wt)).toBe(fs.realpathSync.native(path.join(project, '.git')));
    git('checkout', '-q', '--detach', base);
    expect(await worktreeHead(wt)).toEqual({ commit: base, ref: 'HEAD' });
  });
});

describe('the ignored files the dialog lists', () => {
  it('names small settings and keys up to the exact 64 KiB boundary, counts a wholly ignored folder once and never looks inside it', async () => {
    write('.gitignore', 'node_modules/\n*.pem\n*.cache\n.env\n*.local.bin\n');
    write('node_modules/deep/.env', 'not named\n');
    write('.env', 'secret\n');
    write('nested/readme.txt', 'not ignored\n');
    write('nested/server.pem', 'key\n');
    write('nested/build.cache', 'cache\n');
    write('exact.local.bin', Buffer.alloc(64 * 1024));
    write('big.local.bin', Buffer.alloc(64 * 1024 + 1));
    expect((await listIgnored(wt)).summary).toEqual({
      files: 5, folders: 1, namedFiles: ['.env', 'exact.local.bin', 'nested/server.pem'], moreNamedFiles: 0, folderNames: ['node_modules/'], moreFolders: 0, otherFiles: 2,
    });
  });

  it('is empty when nothing is ignored', async () => {
    write('new.txt', 'new\n');
    expect((await listIgnored(wt)).summary).toEqual({ files: 0, folders: 0, namedFiles: [], moreNamedFiles: 0, folderNames: [], moreFolders: 0, otherFiles: 0 });
  });

  it('names at most 20 files and 10 folders, accepts the exact entry limit, and refuses one past it', async () => {
    write('.gitignore', '*.out\n');
    for (let i = 0; i < 25; i++) write(`${i}.out`, 'x');
    for (let i = 0; i < 12; i++) write(`folder${i}.out/file`, 'x');
    const { summary } = await listIgnored(wt);
    expect(summary).toMatchObject({ files: 25, folders: 12, moreNamedFiles: 5, moreFolders: 2, otherFiles: 0 });
    expect(summary.namedFiles).toHaveLength(20);
    expect(summary.folderNames).toHaveLength(10);
    // Exact limit (40 entries: 28 files + 12 folders) must still succeed.
    for (let i = 25; i < 28; i++) write(`${i}.out`, 'x');
    expect((await listIgnored(wt)).summary.files).toBe(28);
    // 41st entry exceeds limit and must refuse.
    write('28.out', 'x');
    expect(await refusal(() => listIgnored(wt))).toEqual({ code: 'ignored_list', message: 'too many ignored files to list; nothing was deleted' });
  });

  posixIt('shows characters that could hide or reorder a name', async () => {
    write('.gitignore', '*.pem\n');
    write('evil\u202egnp.pem', 'x');
    write('two\nlines.pem', 'x');
    write('ключ.pem', 'x');
    expect((await listIgnored(wt)).summary.namedFiles.sort()).toEqual(['evil\\u202egnp.pem', 'two\\nlines.pem', 'ключ.pem']);
  });

  it('gives another digest when an ignored file or folder comes, changes or goes', async () => {
    write('.gitignore', '*.out\n');
    write('a.out', 'one');
    const digests = [(await listIgnored(wt)).digest];
    expect((await listIgnored(wt)).digest).toBe(digests[0]);
    write('a.out', 'longer');
    digests.push((await listIgnored(wt)).digest);
    write('folder.out/file', 'x');
    digests.push((await listIgnored(wt)).digest);
    fs.rmSync(path.join(wt, 'a.out'));
    digests.push((await listIgnored(wt)).digest);
    // The rule itself changed: the folder is no longer ignored.
    write('.gitignore', 'other\n');
    digests.push((await listIgnored(wt)).digest);
    expect(new Set(digests).size).toBe(digests.length);
  });
});

describe('the commit a patch applies to', () => {
  it('is where the branch left the main branch, however far that moved on', async () => {
    git('commit', '-q', '--allow-empty', '-m', 'agent work');
    gitIn(project, 'commit', '-q', '--allow-empty', '-m', 'main moved on');
    expect(await patchBase(wt, 'agent', undefined)).toBe(base);
  });

  it('is the recorded start of the branch', async () => {
    git('commit', '-q', '--allow-empty', '-m', 'start');
    const start = git('rev-parse', 'HEAD');
    git('commit', '-q', '--allow-empty', '-m', 'agent work');
    expect(await patchBase(wt, 'agent', start)).toBe(start);
  });

  it('falls back to master when main does not exist and refuses criss-cross merges with multiple merge bases', async () => {
    gitIn(project, 'branch', '-q', '-m', 'main', 'master');
    expect(await patchBase(wt, 'agent', undefined)).toBe(base);

    // Create a criss-cross merge between master and agent so `git merge-base --all` yields two bases.
    write('master-1.txt', 'm1\n', project);
    gitIn(project, 'add', '-A');
    gitIn(project, 'commit', '-q', '-m', 'm1');
    const m1 = gitIn(project, 'rev-parse', 'HEAD');

    write('agent-1.txt', 'a1\n');
    git('add', '-A');
    git('commit', '-q', '-m', 'a1');
    const a1 = git('rev-parse', 'HEAD');

    gitIn(project, 'merge', '-q', '--no-edit', a1);
    git('merge', '-q', '--no-edit', m1);

    expect(await refusal(() => patchBase(wt, 'agent', undefined))).toMatchObject({ code: 'base_unprovable' });
  });

  it('refuses instead of guessing', async () => {
    // Valid ancestor ref names (HEAD, agent) that are not 40/64-char SHAs must be rejected by format validation.
    for (const nonShaAncestor of ['HEAD', 'agent', base.toUpperCase()]) {
      expect(await refusal(() => patchBase(wt, 'agent', nonShaAncestor))).toMatchObject({ code: 'base_unprovable' });
    }
    gitIn(project, 'commit', '-q', '--allow-empty', '-m', 'not on the agent branch');
    const elsewhere = gitIn(project, 'rev-parse', 'HEAD');
    for (const recorded of ['main', 'b'.repeat(40), elsewhere]) {
      expect(await refusal(() => patchBase(wt, 'agent', recorded))).toMatchObject({ code: 'base_unprovable' });
    }
    expect(await refusal(() => patchBase(wt, undefined, undefined))).toMatchObject({ code: 'base_unprovable' });
    gitIn(project, 'branch', '-q', '-m', 'main', 'trunk');
    expect(await refusal(() => patchBase(wt, 'agent', undefined))).toMatchObject({ code: 'base_unprovable' });
  });
});
