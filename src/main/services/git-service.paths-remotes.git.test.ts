// Real git in scratch folders, seeded once: names git would quote (#4458) and the remote Push and Pull use (#4459).
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { removeTestTempDirSync } from '../../../test/temp-dir';
import { discardFile, getFileDiff, getGitInfo, pull, push, stage, unstage } from './git-service';

vi.mock('electron', () => ({ app: { isPackaged: false, getPath: () => 'test-user-data' } }));
vi.mock('./log-service', () => ({ appLog: vi.fn() }));

let root: string;
let ceiling: string | undefined;
const folder = (name: string) => path.join(root, name);
const git = (dir: string, ...args: string[]) => execFileSync('git', [
  '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false', ...args,
], { cwd: dir, encoding: 'utf-8', stdio: 'pipe' }).trim();
const write = (dir: string, file: string, text: string) => {
  fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
  fs.writeFileSync(path.join(dir, file), text);
};

const NON_ASCII = 'docs/日本.md';
// A double quote and '>' aren't allowed in a Windows file name.
const QUOTED = process.platform === 'win32' ? null : 'a"b.txt';
const ARROW = process.platform === 'win32' ? null : 'x -> y.txt';

/** A repository on `feature` with the given empty bare remotes. */
function repoWithRemotes(name: string, remotes: string[]): string {
  const dir = folder(name);
  fs.mkdirSync(dir);
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'commit', '-q', '--allow-empty', '-m', 'first');
  for (const remote of remotes) {
    const bare = folder(`${name}-${remote}.git`);
    git(root, 'init', '-q', '--bare', '-b', 'main', bare);
    git(dir, 'remote', 'add', remote, bare);
  }
  git(dir, 'checkout', '-q', '-b', 'feature');
  return dir;
}
const branchesIn = (name: string, remote: string) => git(root, '--git-dir', folder(`${name}-${remote}.git`), 'branch', '--list', '--format=%(refname:short)');

describe('Git panel paths and remotes (real git)', () => {
  beforeAll(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'git-panel-')));
    ceiling = process.env.GIT_CEILING_DIRECTORIES;
    process.env.GIT_CEILING_DIRECTORIES = root;

    const names = folder('names');
    fs.mkdirSync(names);
    git(names, 'init', '-q', '-b', 'main');
    // git-service's own commands read the repository's config: no line-ending conversion here.
    git(names, 'config', 'core.autocrlf', 'false');
    write(names, NON_ASCII, 'one\n');
    write(names, 'old name.ts', 'export {};\n');
    git(names, 'add', '-A');
    git(names, 'commit', '-q', '-m', 'first');
    write(names, NON_ASCII, 'two\n');
    git(names, 'mv', 'old name.ts', 'new name.ts');
    write(names, 'my notes.md', 'notes\n');
    if (ARROW) write(names, ARROW, 'arrow\n');
    if (QUOTED) write(names, QUOTED, 'quote\n');

    repoWithRemotes('two', ['fork', 'origin']);
    repoWithRemotes('upstream', ['fork', 'origin']);
    git(folder('upstream'), 'config', 'branch.feature.remote', 'fork');
    repoWithRemotes('neither', ['a', 'b']);
    repoWithRemotes('detached', ['origin']);
    git(folder('detached'), 'checkout', '-q', '--detach');
  });

  afterAll(() => {
    if (ceiling === undefined) delete process.env.GIT_CEILING_DIRECTORIES;
    else process.env.GIT_CEILING_DIRECTORIES = ceiling;
    removeTestTempDirSync(root);
  });

  it('lists every name exactly as it is on disk, and a rename with both names', async () => {
    const { status } = await getGitInfo(folder('names'));
    const byPath = Object.fromEntries(status.map((f) => [f.path, f]));
    expect(Object.keys(byPath).sort()).toEqual(['my notes.md', NON_ASCII, 'new name.ts', ...(ARROW ? [ARROW] : []), ...(QUOTED ? [QUOTED] : [])].sort());
    expect(byPath['new name.ts']).toEqual({ path: 'new name.ts', origPath: 'old name.ts', status: 'R', staged: true });
    expect(byPath[NON_ASCII]).toMatchObject({ status: 'M', staged: false });
    expect(byPath['my notes.md']).toMatchObject({ status: '??', staged: false });
  });

  it('stages, diffs, unstages and discards a listed name', async () => {
    const dir = folder('names');
    const paths = (await getGitInfo(dir)).status.map((f) => f.path);
    for (const file of ['my notes.md', NON_ASCII, ...(QUOTED ? [QUOTED] : [])]) {
      expect(paths).toContain(file);
      expect(await stage(dir, file)).toMatchObject({ ok: true });
    }
    const staged = (await getGitInfo(dir)).status.filter((f) => f.staged).map((f) => f.path);
    expect(staged).toEqual(expect.arrayContaining(['my notes.md', NON_ASCII]));

    expect(await getFileDiff(dir, NON_ASCII, true)).toMatchObject({ original: 'one\n', modified: 'two\n' });

    expect(await unstage(dir, NON_ASCII)).toMatchObject({ ok: true });
    expect(await discardFile(dir, NON_ASCII, false)).toMatchObject({ ok: true });
    expect(fs.readFileSync(path.join(dir, NON_ASCII), 'utf-8')).toBe('one\n');

    expect(await unstage(dir, 'my notes.md')).toMatchObject({ ok: true });
    expect(await discardFile(dir, 'my notes.md', true)).toMatchObject({ ok: true });
    expect(fs.existsSync(path.join(dir, 'my notes.md'))).toBe(false);
    if (ARROW) {
      expect(await discardFile(dir, ARROW, true)).toMatchObject({ ok: true });
      expect(fs.existsSync(path.join(dir, ARROW))).toBe(false);
    }
  });

  it('pushes to origin, not the first remote by name, and reports origin', async () => {
    expect((await getGitInfo(folder('two'))).remote).toBe('origin');
    expect(await push(folder('two'))).toMatchObject({ ok: true });
    expect(branchesIn('two', 'origin')).toBe('feature');
    expect(branchesIn('two', 'fork')).toBe('');
  });

  it('pushes to and pulls from the branch\'s upstream remote', async () => {
    expect((await getGitInfo(folder('upstream'))).remote).toBe('fork');
    expect(await push(folder('upstream'))).toMatchObject({ ok: true });
    expect(branchesIn('upstream', 'fork')).toBe('feature');
    expect(branchesIn('upstream', 'origin')).toBe('');
    expect(await pull(folder('upstream'))).toMatchObject({ ok: true });
  });

  it('says there is no remote when several exist, none is origin and none is the upstream', async () => {
    expect((await getGitInfo(folder('neither'))).remote).toBe('');
    expect(await push(folder('neither'))).toMatchObject({ ok: false, message: 'No remote configured' });
    expect(await pull(folder('neither'))).toMatchObject({ ok: false, message: 'No remote configured' });
    expect(branchesIn('neither', 'a')).toBe('');
  });

  it('refuses to push or pull a detached HEAD', async () => {
    expect(await push(folder('detached'))).toMatchObject({ ok: false, message: expect.stringContaining('detached') });
    expect(await pull(folder('detached'))).toMatchObject({ ok: false, message: expect.stringContaining('detached') });
    expect(branchesIn('detached', 'origin')).toBe('');
  });
});
