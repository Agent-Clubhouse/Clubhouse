import { removeTestTempDirSync } from '../../../test/temp-dir';
import { execFileSync } from 'child_process';
import { createHash } from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// Real git: a patch counts as saved only when git itself gets every file back from it.

vi.mock('./log-service', () => ({ appLog: vi.fn() }));
vi.mock('./agent-runtime/checkpoints', async (original) => {
  const actual = await original<typeof import('./agent-runtime/checkpoints')>();
  return { ...actual, git: vi.fn(actual.git) };
});
vi.mock('../../shared/legacy-patch-export', async (original) => {
  const actual = await original<typeof import('../../shared/legacy-patch-export')>();
  return { ...actual, LEGACY_IGNORED_LIST_LIMITS: { ...actual.LEGACY_IGNORED_LIST_LIMITS, entries: 40 } };
});

import { MAX_UNTRACKED_BYTES, git as runGit } from './agent-runtime/checkpoints';
import { listIgnored, patchBase, savePatchRefusal, snapshotWorktree, writeProvenPatch } from './save-patch-before-delete';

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
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'clubhouse-save-patch-')));
  // Keep the developer's own git config (hooks, filters, line endings) out of these repositories.
  process.env.GIT_CONFIG_GLOBAL = path.join(root, 'empty.gitconfig');
  process.env.GIT_CONFIG_NOSYSTEM = '1';
  fs.writeFileSync(process.env.GIT_CONFIG_GLOBAL, '');
  project = path.join(root, 'project');
  wt = path.join(root, 'worktree');
  patch = path.join(root, 'saved.patch');
  fs.mkdirSync(project);
  gitIn(project, 'init', '-q', '-b', 'main');
  for (const [key, value] of [['core.autocrlf', 'false'], ['commit.gpgsign', 'false'], ['user.name', 'Dev'], ['user.email', 'dev@example.com']]) {
    gitIn(project, 'config', key, value);
  }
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
  vi.unstubAllEnvs();
  vi.mocked(runGit).mockClear();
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
    if (withCommits) {
      gitIn(nested, 'add', '-A');
      gitIn(nested, '-c', 'user.name=Dev', '-c', 'user.email=dev@example.com', 'commit', '-q', '-m', 'nested');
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
});

describe('writing the patch', () => {
  const leftovers = () => fs.readdirSync(root).filter((name) => name.includes('saved.patch'));

  it('replaces the chosen file only with a proven patch, and notices when that file changes later', async () => {
    fs.writeFileSync(patch, 'an earlier patch\n');
    write('changed.txt', 'work\n');
    const assertSaved = await save();
    expect(fs.readFileSync(patch, 'utf-8')).toContain('diff --git');
    expect(leftovers()).toEqual(['saved.patch']);
    expect(assertSaved).not.toThrow();
    fs.appendFileSync(patch, 'edited\n');
    expect(assertSaved).toThrow('patch_changed');
    fs.rmSync(patch);
    expect(assertSaved).toThrow();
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

  it('leaves nothing behind when git cannot write the difference', async () => {
    expect(await refusal(() => writeProvenPatch(wt, base, '1'.repeat(40), patch, []))).toMatchObject({ code: 'git_failed' });
    expect(leftovers()).toEqual([]);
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

  it('refuses a relative name, a folder and a missing folder', async () => {
    write('changed.txt', 'work\n');
    const tree = await snapshotWorktree(wt, base);
    fs.mkdirSync(patch);
    for (const file of ['saved.patch', patch, path.join(root, 'missing', 'saved.patch')]) {
      await expect(writeProvenPatch(wt, base, tree, file, [])).rejects.toThrow();
    }
    expect(fs.readdirSync(patch)).toEqual([]);
  });
});

describe('the ignored files the dialog lists', () => {
  it('names small settings and keys, counts a wholly ignored folder once and never looks inside it', async () => {
    write('.gitignore', 'node_modules/\n*.pem\n*.cache\n.env\nbig.local.bin\n');
    write('node_modules/deep/.env', 'not named\n');
    write('.env', 'secret\n');
    write('nested/readme.txt', 'not ignored\n');
    write('nested/server.pem', 'key\n');
    write('nested/build.cache', 'cache\n');
    write('big.local.bin', Buffer.alloc(64 * 1024 + 1));
    expect((await listIgnored(wt)).summary).toEqual({
      files: 4, folders: 1, namedFiles: ['.env', 'nested/server.pem'], moreNamedFiles: 0, folderNames: ['node_modules/'], moreFolders: 0, otherFiles: 2,
    });
  });

  it('is empty when nothing is ignored', async () => {
    write('new.txt', 'new\n');
    expect((await listIgnored(wt)).summary).toEqual({ files: 0, folders: 0, namedFiles: [], moreNamedFiles: 0, folderNames: [], moreFolders: 0, otherFiles: 0 });
  });

  it('names at most 20 files and 10 folders, and refuses a list that is too long', async () => {
    write('.gitignore', '*.out\n');
    for (let i = 0; i < 25; i++) write(`${i}.out`, 'x');
    for (let i = 0; i < 12; i++) write(`folder${i}.out/file`, 'x');
    const { summary } = await listIgnored(wt);
    expect(summary).toMatchObject({ files: 25, folders: 12, moreNamedFiles: 5, moreFolders: 2, otherFiles: 0 });
    expect(summary.namedFiles).toHaveLength(20);
    expect(summary.folderNames).toHaveLength(10);
    for (let i = 25; i < 29; i++) write(`${i}.out`, 'x');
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

  it('refuses instead of guessing', async () => {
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
