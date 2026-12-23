// Real git in a scratch folder: a delayed branch-switch Action compares the branch as the git
// watcher names it, even when a tag shares its name (#5627).
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { removeTestTempDirSync } from '../../../test/temp-dir';
import { getCheckedOutBranch, getCurrentBranch } from './git-service';

vi.mock('electron', () => ({ app: { isPackaged: false, getPath: () => 'test-user-data' } }));
vi.mock('./log-service', () => ({ appLog: vi.fn() }));

let root: string;
let ceiling: string | undefined;
const folder = (name: string) => path.join(root, name);
const git = (dir: string, ...args: string[]) => execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', '-c', 'tag.gpgsign=false', ...args], { cwd: dir, stdio: 'pipe' });

describe('getCheckedOutBranch', () => {
  beforeAll(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'checked-out-branch-')));
    // The scratch folder may sit inside a repository; stop git looking above it.
    ceiling = process.env.GIT_CEILING_DIRECTORIES;
    process.env.GIT_CEILING_DIRECTORIES = root;
    for (const name of ['plain', 'repo']) fs.mkdirSync(folder(name));
    git(folder('repo'), 'init', '-q');
    git(folder('repo'), 'checkout', '-q', '-b', 'main');
    git(folder('repo'), 'commit', '-q', '--allow-empty', '-m', 'first');
    // A tag with the branch's name makes `rev-parse --abbrev-ref HEAD` say `heads/rel`.
    git(folder('repo'), 'tag', 'rel');
    git(folder('repo'), 'checkout', '-q', '-b', 'rel');
    git(folder('repo'), 'worktree', 'add', '-q', '-b', 'feature/one', folder('linked'));
    git(folder('repo'), 'worktree', 'add', '-q', '--detach', folder('detached'));
  });

  afterAll(() => {
    if (ceiling === undefined) delete process.env.GIT_CEILING_DIRECTORIES;
    else process.env.GIT_CEILING_DIRECTORIES = ceiling;
    removeTestTempDirSync(root);
  });

  it('names a branch that shares its name with a tag as the git watcher does', async () => {
    expect(await getCurrentBranch(folder('repo'))).toBe('heads/rel');
    // What the watcher reads, and names `rel`.
    expect(fs.readFileSync(path.join(folder('repo'), '.git', 'HEAD'), 'utf8').trim()).toBe('ref: refs/heads/rel');
    expect(await getCheckedOutBranch(folder('repo'))).toBe('rel');
  });

  it('reads a linked worktree\'s own branch', async () => {
    expect(await getCheckedOutBranch(folder('linked'))).toBe('feature/one');
  });

  it('answers null when detached or outside a repository', async () => {
    expect(await getCheckedOutBranch(folder('detached'))).toBeNull();
    expect(await getCheckedOutBranch(folder('plain'))).toBeNull();
    expect(await getCheckedOutBranch(folder('missing'))).toBeNull();
  });
});
