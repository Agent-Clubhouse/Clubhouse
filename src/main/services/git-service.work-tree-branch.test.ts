// Real git in a scratch folder: readWorkTreeBranch must answer as getGitInfo did (#4443).
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { removeTestTempDirSync } from '../../../test/temp-dir';
import { readWorkTreeBranch } from './git-service';

vi.mock('electron', () => ({ app: { isPackaged: false, getPath: () => 'test-user-data' } }));
vi.mock('./log-service', () => ({ appLog: vi.fn() }));

let root: string;
let ceiling: string | undefined;
const folder = (name: string) => path.join(root, name);
const git = (dir: string, ...args: string[]) => execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', ...args], { cwd: dir, stdio: 'pipe' });

describe('readWorkTreeBranch', () => {
  beforeAll(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'work-tree-branch-')));
    // The scratch folder may sit inside a repository; stop git looking above it.
    ceiling = process.env.GIT_CEILING_DIRECTORIES;
    process.env.GIT_CEILING_DIRECTORIES = root;
    for (const name of ['plain', 'unborn', 'normal', 'detached']) fs.mkdirSync(folder(name));
    git(folder('unborn'), 'init', '-q');
    for (const name of ['normal', 'detached']) {
      git(folder(name), 'init', '-q');
      git(folder(name), 'checkout', '-q', '-b', 'feature/one');
      git(folder(name), 'commit', '-q', '--allow-empty', '-m', 'first');
    }
    git(folder('detached'), 'checkout', '-q', '--detach');
  });

  afterAll(() => {
    if (ceiling === undefined) delete process.env.GIT_CEILING_DIRECTORIES;
    else process.env.GIT_CEILING_DIRECTORIES = ceiling;
    removeTestTempDirSync(root);
  });

  it('reads the checked-out branch, and HEAD when detached', async () => {
    expect(await readWorkTreeBranch(folder('normal'))).toBe('feature/one');
    expect(await readWorkTreeBranch(folder('detached'))).toBe('HEAD');
  });

  it('answers null outside a work tree', async () => {
    expect(await readWorkTreeBranch(folder('plain'))).toBeNull();
    expect(await readWorkTreeBranch(path.join(folder('normal'), '.git'))).toBeNull();
  });

  it('throws when git cannot say', async () => {
    await expect(readWorkTreeBranch(folder('unborn'))).rejects.toThrow();
    await expect(readWorkTreeBranch(folder('missing'))).rejects.toThrow();
  });
});
