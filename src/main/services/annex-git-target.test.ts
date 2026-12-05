import { removeTestTempDir } from '../../../test/temp-dir';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdtemp, writeFile, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { resolveGitTarget } from './annex-git-target';

describe('registered selected Git worktree', () => {
  let root: string, project: string, worktree: string;
  const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  // One repository and worktree for the file: three git processes per test hit the 30s hook
  // timeout on hosted Windows (#4086). Only the first test writes, and the others read paths only.
  beforeAll(async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), 'annex-git-target-')));
    project = join(root, 'repo'); worktree = join(root, 'agent');
    git(root, 'init', project);
    git(project, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '--allow-empty', '-m', 'fixture');
    git(project, 'worktree', 'add', '-b', 'agent', worktree);
  }, 60_000);
  afterAll(async () => { await removeTestTempDir(root); });
  const agents = (path: string) => async () => [{ id: 'agent', worktreePath: path }];
  const trees = (path: string) => async () => [{ path }];
  it('stages and commits only the selected registered worktree in a temporary repository', async () => {
    await writeFile(join(project, 'root.txt'), 'root');
    await writeFile(join(worktree, 'agent.txt'), 'agent');
    const cwd = await resolveGitTarget(project, { agentId: 'agent', expectedWorktreePath: worktree }, agents(worktree), async () => git(project, 'worktree', 'list', '--porcelain').split('\n').filter((l) => l.startsWith('worktree ')).map((l) => ({ path: l.slice(9) })));
    git(cwd, 'add', 'agent.txt');
    git(cwd, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-m', 'agent only');
    expect(git(project, 'status', '--porcelain')).toContain('?? root.txt');
    expect(git(project, 'log', '-1', '--format=%s').trim()).toBe('fixture');
    expect(git(worktree, 'log', '-1', '--format=%s').trim()).toBe('agent only');
  });
  it('allows explicit root without resolving an agent', async () => {
    expect(await resolveGitTarget(project, {}, async () => { throw Error('unexpected'); }, trees(worktree))).toBe(project);
  });
  it('refuses stale, missing, different project and unregistered worktrees without falling back', async () => {
    await expect(resolveGitTarget(project, { agentId: 'agent' }, agents(worktree), trees(worktree))).rejects.toThrow('git_target_required');
    await expect(resolveGitTarget(project, { agentId: 'other', expectedWorktreePath: worktree }, agents(worktree), trees(worktree))).rejects.toThrow('agent_not_found');
    await expect(resolveGitTarget(project, { agentId: 'agent', expectedWorktreePath: project }, agents(worktree), trees(worktree))).rejects.toThrow('git_target_changed');
    await expect(resolveGitTarget(project, { agentId: 'agent', expectedWorktreePath: worktree }, agents(worktree), trees(project))).rejects.toThrow('git_worktree_unavailable');
  });
  it('refuses a registration that changes during worktree discovery', async () => {
    let path = worktree;
    await expect(resolveGitTarget(project, { agentId: 'agent', expectedWorktreePath: worktree }, async () => [{ id: 'agent', worktreePath: path }], async () => { path = project; return [{ path: worktree }]; })).rejects.toThrow('git_target_changed');
  });
});
