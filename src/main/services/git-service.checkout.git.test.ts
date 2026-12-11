// Real git in a scratch folder, seeded once: the Git panel's branch switch can't touch files.
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { removeTestTempDirSync } from '../../../test/temp-dir';
import { checkout } from './git-service';

vi.mock('electron', () => ({ app: { isPackaged: false, getPath: () => 'test-user-data' } }));
vi.mock('./log-service', () => ({ appLog: vi.fn() }));

let root: string;
let repo: string;
// Git reads these; the developer's own config (hooks, signing, autocrlf) stays out of this repository,
// and LC_ALL=C keeps git's messages in English so the checkout error can be recognised.
const ISOLATION_ENV = ['GIT_CEILING_DIRECTORIES', 'GIT_CONFIG_GLOBAL', 'GIT_CONFIG_NOSYSTEM', 'HOME', 'LC_ALL'] as const;
const savedEnv: Partial<Record<(typeof ISOLATION_ENV)[number], string>> = {};
const git = (...args: string[]) => execFileSync('git', [
  '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', ...args,
], { cwd: repo, encoding: 'utf-8', stdio: 'pipe' }).trim();
const read = (file: string) => fs.readFileSync(path.join(repo, file), 'utf-8');

describe('checkout (real git)', () => {
  beforeAll(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'git-checkout-')));
    for (const key of ISOLATION_ENV) savedEnv[key] = process.env[key];
    process.env.GIT_CEILING_DIRECTORIES = root;
    const home = path.join(root, 'home');
    fs.mkdirSync(home);
    fs.writeFileSync(path.join(home, 'empty.gitconfig'), '');
    process.env.GIT_CONFIG_GLOBAL = path.join(home, 'empty.gitconfig');
    process.env.GIT_CONFIG_NOSYSTEM = '1';
    process.env.HOME = home;
    process.env.LC_ALL = 'C';

    repo = path.join(root, 'repo');
    fs.mkdirSync(repo);
    git('init', '-q', '-b', 'main');
    git('config', 'core.autocrlf', 'false');
    fs.writeFileSync(path.join(repo, 'notes'), 'committed\n');
    git('add', '-A');
    git('commit', '-q', '-m', 'first');
    git('branch', 'feature');
    // An uncommitted change to a file named like a branch that doesn't exist.
    fs.writeFileSync(path.join(repo, 'notes'), 'my unsaved work\n');
  });

  afterAll(() => {
    for (const key of ISOLATION_ENV) {
      if (savedEnv[key] === undefined) delete process.env[key];
      else process.env[key] = savedEnv[key];
    }
    removeTestTempDirSync(root);
  });

  it('refuses a name that matches a file but no branch, and leaves the file alone', async () => {
    expect(await checkout(repo, 'notes')).toEqual({ ok: false, message: "There's no branch named notes." });
    expect(read('notes')).toBe('my unsaved work\n');
    expect(git('rev-parse', '--abbrev-ref', 'HEAD')).toBe('main');
  });

  it('still switches to a branch, keeping the change', async () => {
    expect(await checkout(repo, 'feature')).toMatchObject({ ok: true });
    expect(git('rev-parse', '--abbrev-ref', 'HEAD')).toBe('feature');
    expect(read('notes')).toBe('my unsaved work\n');
  });
});
