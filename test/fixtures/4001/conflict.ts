import { execFileSync } from 'node:child_process';
import { mkdtemp, realpath, writeFile, readFile, rm, appendFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/** Local only: no remote, provider, external browser, push or user repository. */
export async function conflictFixture(inside = false) {
  const temp = await realpath(await mkdtemp(join(tmpdir(), 'annex-conflict-')));
  const root = join(temp, 'root'), selected = inside ? join(root, '.clubhouse', 'agents', 'selected') : join(temp, 'selected');
  const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  git(temp, 'init', '-b', 'main', root);
  if (inside) await appendFile(join(root, '.git', 'info', 'exclude'), '\n.clubhouse/\n');
  git(root, 'config', 'user.name', 'Conflict Fixture');
  git(root, 'config', 'user.email', 'fixture@example.invalid');
  git(root, 'config', 'commit.gpgsign', 'false');
  git(root, 'config', 'core.hooksPath', join(temp, 'no-hooks'));
  await writeFile(join(root, 'conflict.txt'), 'base\n');
  git(root, 'add', 'conflict.txt'); git(root, 'commit', '-m', 'base');
  git(root, 'worktree', 'add', '-b', 'selected', selected);
  await writeFile(join(selected, 'conflict.txt'), 'selected branch\n');
  git(selected, 'commit', '-am', 'selected change');
  const selectedParent = git(selected, 'rev-parse', 'HEAD');
  await writeFile(join(root, 'conflict.txt'), 'root branch\n');
  git(root, 'commit', '-am', 'root change');
  const rootParent = git(root, 'rev-parse', 'HEAD');
  try { git(selected, 'merge', 'main'); throw Error('Expected conflicting merge'); }
  catch (err) { if (!(err as { status?: number }).status) throw err; }
  await writeFile(join(root, 'root-only.txt'), 'root dirty sentinel\n');
  const rootStatus = git(root, 'status', '--porcelain');
  const rootIndex = git(root, 'write-tree');
  const rootContent = await readFile(join(root, 'conflict.txt'), 'utf8');
  return { temp, root, selected, git, selectedParent, rootParent, rootStatus, rootIndex, rootContent,
    resolved: 'resolved: selected and root\n', close: () => rm(temp, { recursive: true, force: true }) };
}
