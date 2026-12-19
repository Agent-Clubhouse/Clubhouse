// Real git in a scratch folder, seeded once: a commit git can't read is reported, not shown as empty.
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { removeTestTempDirSync } from '../../../test/temp-dir';
import { showCommit } from './git-service';

vi.mock('electron', () => ({ app: { isPackaged: false, getPath: () => 'test-user-data' } }));
vi.mock('./log-service', () => ({ appLog: vi.fn() }));

let root: string;
let repo: string;
let commit: string;
let emptyCommit: string;
let mergeCommit: string;
// Git reads these; the developer's own config (hooks, signing, autocrlf) stays out of this repository.
const ISOLATION_ENV = ['GIT_CEILING_DIRECTORIES', 'GIT_CONFIG_GLOBAL', 'GIT_CONFIG_NOSYSTEM', 'HOME'] as const;
const savedEnv: Partial<Record<(typeof ISOLATION_ENV)[number], string>> = {};
const git = (...args: string[]) => execFileSync('git', [
  '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', ...args,
], { cwd: repo, encoding: 'utf-8', stdio: 'pipe' }).trim();

describe('showCommit (real git)', () => {
  beforeAll(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'git-show-commit-')));
    for (const key of ISOLATION_ENV) savedEnv[key] = process.env[key];
    process.env.GIT_CEILING_DIRECTORIES = root;
    const home = path.join(root, 'home');
    fs.mkdirSync(home);
    fs.writeFileSync(path.join(home, 'empty.gitconfig'), '');
    process.env.GIT_CONFIG_GLOBAL = path.join(home, 'empty.gitconfig');
    process.env.GIT_CONFIG_NOSYSTEM = '1';
    process.env.HOME = home;

    repo = path.join(root, 'repo');
    fs.mkdirSync(repo);
    git('init', '-q', '-b', 'main');
    git('config', 'core.autocrlf', 'false');
    fs.writeFileSync(path.join(repo, 'a.txt'), 'one\n');
    git('add', '-A');
    git('commit', '-q', '-m', 'first');
    commit = git('rev-parse', 'HEAD');
    git('commit', '-q', '--allow-empty', '-m', 'empty');
    emptyCommit = git('rev-parse', 'HEAD');
    git('checkout', '-q', '-b', 'side');
    fs.writeFileSync(path.join(repo, 'side.txt'), 'side\n');
    git('add', '-A');
    git('commit', '-q', '-m', 'side');
    git('checkout', '-q', 'main');
    fs.writeFileSync(path.join(repo, 'main.txt'), 'main\n');
    git('add', '-A');
    git('commit', '-q', '-m', 'main');
    git('merge', '-q', '--no-ff', '--no-edit', 'side');
    mergeCommit = git('rev-parse', 'HEAD');
  });

  afterAll(() => {
    for (const key of ISOLATION_ENV) {
      if (savedEnv[key] === undefined) delete process.env[key];
      else process.env[key] = savedEnv[key];
    }
    removeTestTempDirSync(root);
  });

  it('lists the files of a commit it can read', async () => {
    expect(await showCommit(repo, commit)).toEqual({ hash: commit, files: [{ status: 'A', path: 'a.txt' }] });
  });

  // Controls: git reads these fine and lists no files, which is not a failure.
  it('does not mark an empty commit unreadable', async () => {
    expect(await showCommit(repo, emptyCommit)).toEqual({ hash: emptyCommit, files: [] });
  });

  it('does not mark a merge commit unreadable', async () => {
    expect(git('rev-list', '--parents', '-1', mergeCommit).split(' ')).toHaveLength(3);
    expect(await showCommit(repo, mergeCommit)).toEqual({ hash: mergeCommit, files: [] });
  });

  it('reports a commit git cannot read instead of an empty file list, without git\'s text', async () => {
    const missing = 'f'.repeat(40);
    const detail = await showCommit(repo, missing);
    expect(detail).toEqual({ hash: missing, files: [], unreadable: true });
  });
});
