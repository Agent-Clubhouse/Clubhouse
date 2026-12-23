/**
 * What a paired controller can't reach through git (#4709): a project folder below a repository's root, in the
 * checkout and in an agent's worktree, with links out of it and folders that change while a read is running.
 */
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { removeTestTempDir } from '../../../test/temp-dir';

/** Runs `then` once, before or after a git step of the read under test. */
const during = vi.hoisted(() => ({ step: '', at: 'before', then: (): void => undefined }));
const patchText = vi.hoisted(() => ({ value: null as string | null }));
vi.mock('./git-service', async (original) => {
  const real = await original<Record<string, unknown>>();
  const steps = ['probeRepoTopLevel', 'resolveTreeCommit', 'getFileDiff', 'getCommitFileDiff', 'getBranchFilePatch'];
  const wrapped = steps.map((name) => [name, async (...args: unknown[]) => {
    const run = (at: string) => {
      if (during.step !== name || during.at !== at) return;
      during.step = '';
      during.then();
    };
    run('before');
    const result = name === 'getBranchFilePatch' && patchText.value !== null
      ? { patch: patchText.value }
      : await (real[name] as (...a: unknown[]) => Promise<unknown>)(...args);
    run('after');
    return result;
  }]);
  return { ...real, ...Object.fromEntries(wrapped) };
});
/** What reading a project's own file gives, or how it fails. */
const fileRead = vi.hoisted(() => ({ value: null as null | (() => unknown) }));
vi.mock('./read-only-worktree-file', async (original) => {
  const real = await original<typeof import('./read-only-worktree-file')>();
  return { ...real, readOnlyWorktreeFile: async (...args: Parameters<typeof real.readOnlyWorktreeFile>) => (fileRead.value ? fileRead.value() : real.readOnlyWorktreeFile(...args)) };
});
import * as gitRead from './annex-git-read';

const SECRET = 'NOT-IN-THIS-PROJECT';
const git = (cwd: string, ...args: string[]) => execFileSync(
  'git',
  ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'core.autocrlf=false', ...args],
  { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
).trim();

// Links need rights on Windows that a test run doesn't have.
describe.skipIf(process.platform === 'win32')('what stays out of reach of a git read', () => {
  let root: string, repo: string, sub: string, worktree: string, worktreeWithout: string;
  let first: string, linked: string, unlinked: string;
  const write = (folder: string, name: string, content: string | Buffer = `${name}\n`) => {
    fs.mkdirSync(path.dirname(path.join(folder, name)), { recursive: true });
    fs.writeFileSync(path.join(folder, name), content);
  };
  const link = (target: string, folder: string, name: string) => fs.symlinkSync(target, path.join(folder, name));
  const commit = (message: string) => {
    git(repo, 'add', '-A');
    git(repo, 'commit', '-m', message);
    return git(repo, 'rev-parse', 'HEAD');
  };

  beforeAll(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'annex-git-confinement-')));
    [repo, sub, worktree, worktreeWithout] = ['repo', 'repo/sub', 'agent', 'agent-without'].map((name) => path.join(root, name));
    write(root, 'outside/secret.txt', `${SECRET}\n`);
    write(repo, 'top.txt', `${SECRET}\n`);
    git(repo, 'init', '-b', 'main', '.');
    first = commit('without the project');
    git(repo, 'branch', 'without');

    for (const name of ['kept.txt', 'staged.txt', 'deep/file.txt', 'was-link.txt', 'gone.txt']) write(sub, name);
    commit('the project');
    git(repo, 'checkout', '-b', 'work');
    fs.rmSync(path.join(sub, 'was-link.txt'));
    link('../top.txt', sub, 'was-link.txt');
    link('../../outside/secret.txt', sub, 'out');
    link('kept.txt', sub, 'in');
    link('../.git/config', sub, 'to-git');
    link('.git/config', repo, 'to-git');
    link('../sub2/x', sub, 'sibling');
    link('../top.txt', sub, 'head-link.txt');
    linked = commit('links');
    git(repo, 'branch', 'with-links');
    for (const name of ['was-link.txt', 'out']) {
      fs.rmSync(path.join(sub, name));
      write(sub, name);
    }
    unlinked = commit('files again');
    git(repo, 'worktree', 'add', '-b', 'agent', worktree);
    git(repo, 'worktree', 'add', worktreeWithout, 'without');

    // Only the commit has this link: the file on disk is fine, and so is the index.
    fs.rmSync(path.join(sub, 'head-link.txt'));
    write(sub, 'head-link.txt');
    git(repo, 'add', 'sub/head-link.txt');
    // Only the index has the link: the committed file and the one on disk are both fine.
    fs.rmSync(path.join(sub, 'staged.txt'));
    link('../top.txt', sub, 'staged.txt');
    git(repo, 'add', 'sub/staged.txt');
    fs.rmSync(path.join(sub, 'staged.txt'));
    write(sub, 'staged.txt', 'changed\n');
    write(sub, 'kept.txt', 'changed\n');
    fs.rmSync(path.join(sub, 'gone.txt'));
    write(sub, 'new.txt', 'new\n');
    write(sub, 'new.bin', Buffer.from([1, 0, 2]));
    write(sub, 'new-big.txt', 'x'.repeat(1024 * 1024 + 1));
    write(sub, 'locked.txt', 'x\n');
    fs.chmodSync(path.join(sub, 'locked.txt'), 0);
    link('../../outside/secret.txt', sub, 'new-out');
    link('../../outside', sub, 'new-folder-out');
    link('kept.txt', sub, 'new-in');
    link('nowhere', sub, 'new-dangling');
    link('.git/config', repo, 'new-to-git');
    link(sub, root, 'alias');
  }, 60_000);

  afterAll(async () => {
    fs.chmodSync(path.join(sub, 'locked.txt'), 0o600);
    await removeTestTempDir(root);
  });

  beforeEach(() => {
    during.step = '';
    patchText.value = null;
    fileRead.value = null;
  });

  type Reply = Awaited<ReturnType<typeof gitRead.readDiff>>;
  const answerOf = ({ status, body }: Reply) => (status === 200 ? body : `${status} ${(body as { error: string }).error}`);
  const OUTSIDE = '403 path_traversal';

  const reads: Array<[string, () => Promise<Reply>, unknown]> = [
    ['a changed file', () => gitRead.readDiff(sub, 'sub/kept.txt', false), { original: 'kept.txt\n', modified: 'changed\n' }],
    ['a deleted file', () => gitRead.readDiff(sub, 'gone.txt', false, 'cwd'), { original: 'gone.txt\n', modified: '' }],
    ['a link that stays inside', () => gitRead.readDiff(sub, 'sub/in', false), { original: 'kept.txt', modified: 'changed\n' }],
    ['a folder', () => gitRead.readDiff(sub, 'sub/deep', false), { original: expect.any(String), modified: '' }],
    ['the project folder itself', () => gitRead.readDiff(sub, 'sub', false), OUTSIDE],
    ['a file above the project', () => gitRead.readDiff(sub, 'top.txt', false), OUTSIDE],
    ['a new link out', () => gitRead.readDiff(sub, 'sub/new-out', false), OUTSIDE],
    ['a file behind a new link out', () => gitRead.readDiff(sub, 'sub/new-folder-out/secret.txt', false), OUTSIDE],
    ['a missing file behind a new link out', () => gitRead.readDiff(sub, 'sub/new-folder-out/none.txt', false), OUTSIDE],
    ['a link to nothing', () => gitRead.readDiff(sub, 'sub/new-dangling', false), OUTSIDE],
    ['a file that can’t be read', () => gitRead.readDiff(sub, 'sub/locked.txt', false), OUTSIDE],
    ['git’s own settings through a new link', () => gitRead.readDiff(repo, 'new-to-git', false), OUTSIDE],
    ['git’s own settings through a committed link', () => gitRead.readDiff(repo, 'to-git', false), OUTSIDE],
    ['a committed link to a sibling folder', () => gitRead.readDiff(sub, 'sub/sibling', false), OUTSIDE],
    ['the last commit’s link', () => gitRead.readDiff(sub, 'sub/head-link.txt', false), OUTSIDE],
    ['the last commit’s link, against the index', () => gitRead.readDiff(sub, 'sub/head-link.txt', true), OUTSIDE],
    ['the last commit’s link, against no branch', () => gitRead.readBranchFilePatch(sub, 'sub/head-link.txt', 'no-such-branch'), OUTSIDE],
    ['a file whose link is only in the index', () => gitRead.readDiff(sub, 'sub/staged.txt', false), { original: 'staged.txt\n', modified: 'changed\n' }],
    ['the index’s link', () => gitRead.readDiff(sub, 'sub/staged.txt', true), OUTSIDE],
    ['the index’s link for the whole repository', () => gitRead.readDiff(repo, 'sub/staged.txt', true), { original: 'staged.txt\n', modified: '../top.txt' }],
    ['a file that was a link before, now', () => gitRead.readDiff(sub, 'sub/was-link.txt', false), { original: 'was-link.txt\n', modified: 'was-link.txt\n' }],
    ['a file since it was a link', () => gitRead.readDiffSinceCommit(sub, 'was-link.txt', false, linked), OUTSIDE],
    ['the index’s link since a commit', () => gitRead.readDiffSinceCommit(sub, 'staged.txt', true, unlinked), OUTSIDE],
    ['a file since before the project', () => gitRead.readDiffSinceCommit(sub, 'kept.txt', false, first), { original: '', modified: 'changed\n', base: '' }],
    ['the commit that made a link', () => gitRead.readCommitDiff(sub, linked, 'sub/was-link.txt'), OUTSIDE],
    ['the commit that ended a link', () => gitRead.readCommitDiff(sub, unlinked, 'sub/was-link.txt'), OUTSIDE],
    ['a commit for the whole repository', () => gitRead.readCommitDiff(repo, unlinked, 'sub/was-link.txt'), { original: '../top.txt', modified: 'was-link.txt\n' }],
    ['a new file on the branch', () => gitRead.readBranchFilePatch(sub, 'sub/new.txt', 'main'), { newText: 'new\n' }],
    ['a new binary file', () => gitRead.readBranchFilePatch(sub, 'sub/new.bin', 'main'), { binary: true }],
    ['a new file too big for a patch', () => gitRead.readBranchFilePatch(sub, 'sub/new-big.txt', 'main'), { tooLarge: true }],
    ['a new link inside', () => gitRead.readBranchFilePatch(sub, 'sub/new-in', 'main'), { link: 'kept.txt' }],
    ['a new link out, on the branch', () => gitRead.readBranchFilePatch(sub, 'sub/new-out', 'main'), OUTSIDE],
    ['a new link to nothing, on the branch', () => gitRead.readBranchFilePatch(sub, 'sub/new-dangling', 'main'), OUTSIDE],
    ['a file behind a new link out, on the branch', () => gitRead.readBranchFilePatch(sub, 'sub/new-folder-out/secret.txt', 'main'), OUTSIDE],
    ['a link the branch started from', () => gitRead.readBranchFilePatch(sub, 'sub/was-link.txt', 'with-links'), OUTSIDE],
    ['a branch name that is an option', () => gitRead.readBranchFilePatch(sub, 'sub/new.txt', '-x'), '400 invalid_base'],
    ['a range as a branch name', () => gitRead.readBranchFilePatch(sub, 'sub/new.txt', 'main..work'), '400 invalid_base'],
    ['no branch name', () => gitRead.readBranchFilePatch(sub, 'sub/new.txt', ''), '400 invalid_base'],
  ];
  it.each(reads)('%s', async (_what, read, expected) => {
    const answer = answerOf(await read());
    if (typeof expected === 'string') expect(answer).toBe(expected);
    else expect(answer).toEqual({ ...expected as object, ...((expected as { base?: string }).base === '' && { base: first }) });
    if (expected === OUTSIDE) expect(JSON.stringify(answer)).not.toContain(SECRET);
  });

  it('outside a repository, a list is empty and a file is refused', async () => {
    const empty = path.join(root, 'no-repository');
    fs.mkdirSync(empty, { recursive: true });
    const nothing = { branch: '', branches: [], status: [], log: [], hasGit: false, ahead: 0, behind: 0, remote: '', stashCount: 0, hasConflicts: false };
    const answers = await Promise.all([
      gitRead.readInfo(empty), gitRead.readLog(empty, 5, 0), gitRead.readBranchChanges(empty), gitRead.readBranchLog(empty), gitRead.readPullRequestInfo(empty), gitRead.readHeadSha(empty),
      gitRead.readNumstat(empty, null), gitRead.readNumstat(empty, first), gitRead.readNumstat(empty, 'main'),
      gitRead.readShowCommit(empty, first), gitRead.readCommitDiff(empty, first, 'a'), gitRead.readDiff(empty, 'a', false), gitRead.readDiffSinceCommit(empty, 'a', false, first), gitRead.readBranchFilePatch(empty, 'a'),
    ]);
    expect(answers.map(answerOf)).toEqual([
      nothing, [], { available: false, files: [] }, [], { available: false }, { sha: null },
      { entries: [] }, { entries: [] }, '400 invalid_commit', ...Array.from({ length: 5 }, () => '409 not_git_repo'),
    ]);
  });

  it.each<[string, () => unknown, string]>([
    ['one that changes', () => ({ state: 'changed' }), '409 file_changed'],
    ['one that isn’t safe', () => ({ state: 'unsafe' }), OUTSIDE],
    ['one too large to send', () => ({ state: 'too-large' }), '413 file_too_large'],
  ])('a file on disk: %s', async (_what, value, expected) => {
    fileRead.value = value;
    expect(answerOf(await gitRead.readDiff(sub, 'sub/kept.txt', false))).toBe(expected);
  });

  it('a read that breaks isn’t taken for a refusal', async () => {
    fileRead.value = () => { throw new Error('disk trouble'); };
    await expect(gitRead.readDiff(sub, 'sub/kept.txt', false)).rejects.toThrow('disk trouble');
  });

  it('there are more worktrees than are sent', async () => {
    const answer = await gitRead.readWorktrees(sub, [], {
      listConfined: async (_folder, { maxEntries = 0 } = {}) => ({
        ok: true, commonDirReal: '', projectTopReal: '', prefix: '',
        entries: Array.from({ length: maxEntries }, (_, at) => ({ worktreeId: `${at}`, realPath: `/${at}`, displayPath: `/${at}`, label: '', branch: '', isBare: false, isMain: false })),
      }),
    });
    expect(answer.body).toMatchObject({ truncated: true });
    expect((answer.body as { entries: unknown[] }).entries).toHaveLength(gitRead.MAX_REMOTE_WORKTREES);
  });

  describe('the project’s folder in an agent’s worktree', () => {
    const below = (name: string) => path.join(worktree, name);

    it('is the folder read there, also through another name of the project', async () => {
      expect(await gitRead.resolveGitScope(worktree, sub)).toEqual({ cwdReal: below('sub'), topReal: worktree, prefix: 'sub' });
      expect(await gitRead.resolveGitScope(worktree, path.join(root, 'alias'))).toEqual({ cwdReal: below('sub'), topReal: worktree, prefix: 'sub' });
      expect(await gitRead.resolveGitScope(path.join(sub, 'deep'), sub)).toEqual({ cwdReal: path.join(sub, 'deep'), topReal: repo, prefix: 'sub/deep' });
      expect(answerOf(await gitRead.readDiff(worktree, 'top.txt', false, 'repo', sub))).toBe(OUTSIDE);
    });

    it('is empty, and not the whole worktree, on a branch without it', async () => {
      expect(answerOf(await gitRead.readDiff(worktreeWithout, 'kept.txt', false, 'cwd', sub))).toEqual({ original: '', modified: '' });
      expect(answerOf(await gitRead.readBranchFilePatch(worktreeWithout, 'sub/kept.txt', 'main', sub))).toEqual({ patch: '' });
      expect(answerOf(await gitRead.readCommitDiff(worktreeWithout, first, 'sub/kept.txt', sub))).toEqual({ original: '', modified: '' });
      expect(answerOf(await gitRead.readDiff(worktreeWithout, 'top.txt', false, 'repo', sub))).toBe(OUTSIDE);
    });

    it.each<[string, () => void]>([
      ['a link', () => link('../outside', worktreeWithout, 'sub')],
      ['a file', () => write(worktreeWithout, 'sub', 'x')],
    ])('is refused when %s stands in its place', async (_what, put) => {
      put();
      try {
        for (const read of [gitRead.readDiff(worktreeWithout, 'secret.txt', false, 'cwd', sub), gitRead.readInfo(worktreeWithout, sub), gitRead.readBranchFilePatch(worktreeWithout, 'sub/secret.txt', 'main', sub)]) {
          expect(answerOf(await read)).toBe(OUTSIDE);
        }
      } finally {
        fs.rmSync(path.join(worktreeWithout, 'sub'));
      }
    });

    it('is refused for a project that isn’t there, or a folder in another part of the repository', async () => {
      expect(answerOf(await gitRead.readHeadSha(worktree, path.join(root, 'none')))).toBe(OUTSIDE);
      expect(answerOf(await gitRead.readHeadSha(path.join(sub, 'deep'), path.join(repo, 'sub')))).toEqual({ sha: unlinked });
      write(repo, 'sub2/x');
      expect(answerOf(await gitRead.readHeadSha(path.join(repo, 'sub2'), sub))).toBe(OUTSIDE);
    });

    it('is only read in a repository inside a project that has none', async () => {
      const plain = path.join(root, 'plain'), nested = path.join(plain, 'nested');
      fs.mkdirSync(nested, { recursive: true });
      git(nested, 'init', '-b', 'main', '.');
      expect(await gitRead.resolveGitScope(nested, plain)).toEqual({ cwdReal: nested, topReal: nested, prefix: '' });
      expect(answerOf(await gitRead.readDiff(repo, 'top.txt', false, 'repo', plain))).toBe('409 not_git_repo');
    });

    it('is refused when a folder on the way is named like a path', async () => {
      const odd = path.join(repo, 'a\\b');
      fs.mkdirSync(odd);
      expect(answerOf(await gitRead.readHeadSha(odd))).toBe(OUTSIDE);
      fs.rmdirSync(odd);
    });
  });

  describe('a change while the read is running', () => {
    const file = () => path.join(sub, 'kept.txt');
    const aside = (target: string) => `${target}.aside`;
    /** Something else in the place of a path, until the end of the test. */
    const swapped = (target: string, put: () => void) => {
      fs.renameSync(target, aside(target));
      put();
    };
    const back = (target: string) => {
      if (!fs.existsSync(aside(target))) return;
      fs.rmSync(target, { recursive: true, force: true });
      fs.renameSync(aside(target), target);
    };
    const swaps: Record<string, () => void> = {
      'the file is a link out': () => swapped(file(), () => fs.symlinkSync('../../outside/secret.txt', file())),
      'the folder is a link out': () => swapped(sub, () => fs.symlinkSync(path.join(root, 'outside'), sub)),
      'the folder is another one': () => swapped(sub, () => fs.cpSync(aside(sub), sub, { recursive: true, verbatimSymlinks: true, filter: (from) => !from.endsWith('locked.txt') })),
    };

    it.each<[string, string, 'before' | 'after', () => Promise<Reply>]>([
      ['the file is a link out', 'getFileDiff', 'before', () => gitRead.readDiff(sub, 'sub/kept.txt', false)],
      ['the folder is a link out', 'getFileDiff', 'before', () => gitRead.readDiff(sub, 'sub/kept.txt', false)],
      ['the folder is another one', 'getFileDiff', 'before', () => gitRead.readDiff(sub, 'sub/kept.txt', false)],
      ['the folder is another one', 'getFileDiff', 'after', () => gitRead.readDiff(sub, 'sub/kept.txt', false)],
      ['the folder is another one', 'getFileDiff', 'after', () => gitRead.readDiff(sub, 'sub/kept.txt', true)],
      ['the folder is another one', 'getFileDiff', 'after', () => gitRead.readDiff(sub, 'sub/gone.txt', false)],
      ['the folder is another one', 'getCommitFileDiff', 'before', () => gitRead.readCommitDiff(sub, unlinked, 'sub/kept.txt')],
      ['the folder is another one', 'getCommitFileDiff', 'after', () => gitRead.readCommitDiff(sub, unlinked, 'sub/kept.txt')],
      ['the folder is another one', 'getBranchFilePatch', 'before', () => gitRead.readBranchFilePatch(sub, 'sub/new.txt', 'main')],
      ['the folder is another one', 'getBranchFilePatch', 'before', () => gitRead.readBranchFilePatch(sub, 'sub/new-in', 'main')],
      ['the folder is another one', 'getBranchFilePatch', 'after', () => gitRead.readBranchFilePatch(sub, 'sub/kept.txt', 'main')],
      ['the file is a link out', 'getBranchFilePatch', 'after', () => gitRead.readBranchFilePatch(sub, 'sub/kept.txt', 'main')],
    ])('%s (%s, %s)', async (swap, step, at, read) => {
      Object.assign(during, { step, at, then: swaps[swap] });
      try {
        const answer = answerOf(await read());
        expect(during.step).toBe('');
        expect(answer).toBe(OUTSIDE);
      } finally {
        back(file());
        back(sub);
      }
    });

    it.each<[string, () => void, () => Promise<Reply>]>([
      ['a new link', () => link('../outside', worktreeWithout, 'sub'), () => gitRead.readDiff(worktreeWithout, 'kept.txt', false, 'cwd', sub)],
      ['a new link', () => link('../outside', worktreeWithout, 'sub'), () => gitRead.readDiff(worktreeWithout, 'kept.txt', true, 'cwd', sub)],
    ])('the missing folder is %s', async (_what, then, read) => {
      Object.assign(during, { step: 'getFileDiff', at: 'after', then });
      try {
        expect(answerOf(await read())).toBe(OUTSIDE);
      } finally {
        fs.rmSync(path.join(worktreeWithout, 'sub'), { force: true });
      }
    });

    it('the link is staged, or committed, only then', async () => {
      const index = path.join(repo, '.git/index'), head = git(repo, 'rev-parse', 'HEAD');
      const stageLink = () => {
        const blob = execFileSync('git', ['hash-object', '-w', '--stdin'], { cwd: repo, encoding: 'utf8', input: '../top.txt' }).trim();
        git(repo, 'update-index', '--cacheinfo', `120000,${blob},sub/kept.txt`);
      };
      fs.copyFileSync(index, aside(index));
      try {
        Object.assign(during, { step: 'getFileDiff', at: 'after', then: stageLink });
        expect(answerOf(await gitRead.readDiff(sub, 'sub/kept.txt', true))).toBe(OUTSIDE);
        const tree = git(repo, 'write-tree');
        const linkCommit = git(repo, 'commit-tree', tree, '-p', head, '-m', 'link');
        fs.copyFileSync(aside(index), index);
        Object.assign(during, { step: 'getFileDiff', at: 'after', then: () => git(repo, 'update-ref', 'HEAD', linkCommit) });
        expect(answerOf(await gitRead.readDiff(sub, 'sub/kept.txt', false))).toBe(OUTSIDE);
        git(repo, 'update-ref', 'HEAD', head);
        Object.assign(during, { step: 'getBranchFilePatch', at: 'after', then: () => git(repo, 'update-ref', 'HEAD', linkCommit) });
        expect(answerOf(await gitRead.readBranchFilePatch(sub, 'sub/kept.txt', 'no-such-branch'))).toBe(OUTSIDE);
        git(repo, 'update-ref', 'HEAD', head);
        // A commit can't change: a read since one is answered whatever HEAD has become.
        Object.assign(during, { step: 'getFileDiff', at: 'after', then: () => git(repo, 'update-ref', 'HEAD', linkCommit) });
        expect(answerOf(await gitRead.readDiffSinceCommit(sub, 'kept.txt', false, unlinked))).toEqual({ original: 'kept.txt\n', modified: 'changed\n', base: unlinked });
      } finally {
        git(repo, 'update-ref', 'HEAD', head);
        fs.renameSync(aside(index), index);
      }
    });
  });

  describe('links inside a patch', () => {
    const FILE = 'diff --git a/sub/kept.txt b/sub/kept.txt';
    const patched = async (...lines: string[]) => {
      patchText.value = lines.join('\n');
      return answerOf(await gitRead.readBranchFilePatch(sub, 'sub/kept.txt', 'main'));
    };

    it.each<[string, string[]]>([
      ['a new link', ['new file mode 120000', '@@ -0,0 +1 @@', '+../top.txt']],
      ['a deleted link', ['deleted file mode 120000', '@@ -1 +0,0 @@', '-../top.txt']],
      ['a file turned link', ['old mode 100644', 'new mode 120000', '@@ -1 +1 @@', '-text', '+../top.txt']],
      ['a link turned file', ['old mode 120000', 'new mode 100644', '@@ -1 +1 @@', '-../top.txt', '+text']],
      ['a link that led out', ['index 1234567..89abcde 120000', '@@ -1 +1 @@', '-../top.txt', '+deep']],
      ['a link that leads out', ['index 1234567..89abcde 120000', '@@ -1 +1 @@', '-deep', '+../top.txt']],
      ['a link that leads far out', ['new file mode 120000', '@@ -0,0 +1 @@', '+../../../x']],
      ['a link to the folder above', ['new file mode 120000', '@@ -0,0 +1 @@', '+..']],
      ['a link above the repository', ['new file mode 120000', '@@ -0,0 +1 @@', '+../..']],
      ['an absolute link', ['new file mode 120000', '@@ -0,0 +1 @@', '+/etc/hosts']],
      ['a link to a drive', ['new file mode 120000', '@@ -0,0 +1 @@', '+C:/x']],
      ['a link with a backslash', ['new file mode 120000', '@@ -0,0 +1 @@', '+a\\b']],
      ['a link to git’s folder', ['new file mode 120000', '@@ -0,0 +1 @@', '+deep/.GIT/config']],
      ['an empty link', ['new file mode 120000', '@@ -0,0 +1 @@', '+']],
      ['a link to a folder with a like name', ['new file mode 120000', '@@ -0,0 +1 @@', '+../sub2/x']],
    ])('%s is refused', async (_what, lines) => { expect(await patched(FILE, ...lines)).toBe(OUTSIDE); });

    it.each<[string, string[]]>([
      ['a link that stays inside', ['new file mode 120000', '@@ -0,0 +1 @@', '+deep/file.txt', '\\ No newline at end of file']],
      ['a link to the project folder', ['new file mode 120000', '@@ -0,0 +1 @@', '+../sub/']],
      ['a file with text like a link’s', ['index 1234567..89abcde 100644', '@@ -1 +1 @@', '-../top.txt', '+/etc/hosts']],
      ['a file with text like a header', ['index 1234567..89abcde 100644', '@@ -1,2 +1,2 @@', ' x', 'new file mode 120000', '+../top.txt']],
      ['a file turned link, by its old text', ['old mode 100644', 'new mode 120000', '@@ -1 +1 @@', '-../top.txt', '+deep']],
      ['a link turned file, by its new text', ['old mode 120000', 'new mode 100644', '@@ -1 +1 @@', '-deep', '+../top.txt']],
      ['a file after a link', ['new file mode 120000', '@@ -0,0 +1 @@', '+deep', FILE, 'new file mode 100644', '@@ -0,0 +1 @@', '+../top.txt', '-../top.txt']],
      ['a file after a deleted link', ['deleted file mode 120000', '@@ -1 +0,0 @@', '-deep', FILE, 'deleted file mode 100644', '@@ -1 +0,0 @@', '-../top.txt']],
    ])('%s is shown', async (_what, lines) => { expect(await patched(FILE, ...lines)).toEqual({ patch: [FILE, ...lines].join('\n') }); });

    it('a second file’s link is refused after an ordinary one', async () => {
      expect(await patched(FILE, 'index 1234567..89abcde 100644', '@@ -1 +1 @@', '-a', '+b', FILE, 'new file mode 120000', '@@ -0,0 +1 @@', '+../top.txt')).toBe(OUTSIDE);
    });
  });
});
