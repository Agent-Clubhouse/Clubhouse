import { removeTestTempDir } from '../../../test/temp-dir';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdir, mkdtemp, symlink, writeFile, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import {
  computeWorktreeId,
  listConfinedWorktrees,
  redactHomePath,
  resolveConfinedWorktreeById,
  resolveGitTarget,
} from './annex-git-target';
import { isValidRemoteWorktreeId } from '../../shared/remote-worktree';

describe('registered selected Git worktree', () => {
  let root: string, project: string, worktree: string, unownedWorktree: string, otherRepo: string;
  const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  // One repository and worktree for the file: three git processes per test hit the 30s hook
  // timeout on hosted Windows (#4086). Only the first test writes, and the others read paths only.
  beforeAll(async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), 'annex-git-target-')));
    project = join(root, 'repo');
    worktree = join(root, 'agent');
    unownedWorktree = join(root, 'unowned');
    otherRepo = join(root, 'other-repo');
    git(root, 'init', project);
    await mkdir(join(project, 'sub'), { recursive: true });
    await writeFile(join(project, 'sub', 'keep.txt'), 'sub\n');
    git(project, 'add', 'sub/keep.txt');
    git(project, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '--allow-empty', '-m', 'fixture');
    git(project, 'worktree', 'add', '-b', 'agent', worktree);
    git(project, 'worktree', 'add', '-b', 'unowned', unownedWorktree);
    git(root, 'init', otherRepo);
    git(otherRepo, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '--allow-empty', '-m', 'other');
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
  it('answers each refusal with its own status', async () => {
    const id = computeWorktreeId(join(project, '.git'), worktree);
    const none = async (): Promise<string | null> => null;
    const moved = () => { let asked = 0; return async () => (++asked <= 3 ? join(project, '.git') : join(otherRepo, '.git')); };
    const cases: Array<[number, string, Promise<unknown>]> = [
      [400, 'git_target_conflict', resolveGitTarget(project, { worktreeId: id, agentId: 'agent' }, agents(worktree), trees(worktree))],
      [400, 'git_target_required', resolveGitTarget(project, { agentId: 7, expectedWorktreePath: worktree }, agents(worktree), trees(worktree))],
      [400, 'git_target_required', resolveGitTarget(project, { agentId: '', expectedWorktreePath: worktree }, agents(worktree), trees(worktree))],
      [400, 'git_target_required', resolveGitTarget(project, { agentId: 'agent', expectedWorktreePath: '' }, agents(worktree), trees(worktree))],
      [400, 'git_target_required', resolveGitTarget(project, { agentId: 'agent', expectedWorktreePath: 7 }, agents(worktree), trees(worktree))],
      [400, 'git_target_required', resolveGitTarget(project, { expectedWorktreePath: worktree }, agents(worktree), trees(worktree))],
      [404, 'agent_not_found', resolveGitTarget(project, { agentId: 'other', expectedWorktreePath: worktree }, agents(worktree), trees(worktree))],
      [409, 'git_target_changed', resolveGitTarget(project, { agentId: 'agent', expectedWorktreePath: project }, agents(worktree), trees(worktree))],
      [409, 'git_worktree_unavailable', resolveGitTarget(project, { agentId: 'agent', expectedWorktreePath: worktree }, agents(worktree), trees(project))],
      [400, 'invalid_worktree_id', resolveConfinedWorktreeById(project, worktree)],
      [404, 'worktree_not_found', resolveConfinedWorktreeById(project, computeWorktreeId(project, worktree))],
      [409, 'git_worktree_unavailable', resolveConfinedWorktreeById(project, id, { findGitCommonDir: moved(), maxEntries: 2 })],
      [403, 'path_traversal', resolveConfinedWorktreeById(join(root, 'none'), id)],
      [403, 'path_traversal', resolveConfinedWorktreeById(join(project, 'sub', 'keep.txt'), id)],
      [409, 'not_git_repo', resolveConfinedWorktreeById(root, id)],
      [409, 'not_git_repo', resolveConfinedWorktreeById(project, id, { findGitCommonDir: none })],
      [500, 'git_scope_failed', resolveConfinedWorktreeById(project, id, { probeRepoTopLevel: async () => ({ error: { errorType: 'timeout', exitCode: undefined, timedOut: true } }) })],
      [403, 'path_traversal', resolveConfinedWorktreeById(project, id, { probeRepoTopLevel: async () => ({ top: otherRepo }) })],
      [403, 'path_traversal', resolveConfinedWorktreeById(project, id, { probeRepoTopLevel: async () => ({ top: join(root, 'none') }) })],
    ];
    const answers = await Promise.all(cases.map(([, , asked]) => asked.catch((error: { status?: number; message: string }) => [error.status, error.message])));
    expect(answers).toEqual(cases.map(([status, error]) => [status, error]));
  });
  it('lists no more worktrees than asked for, and each only once', async () => {
    const twice = async () => [project, worktree, worktree, unownedWorktree].map((path) => ({ path, label: path, branch: 'b', isBare: false }));
    const listed = async (maxEntries?: number) => {
      const answer = await listConfinedWorktrees(project, { listWorktrees: twice, ...(maxEntries !== undefined && { maxEntries }) });
      return 'entries' in answer && answer.entries.map((entry) => entry.realPath);
    };
    expect(await listed()).toEqual([project, worktree, unownedWorktree]);
    expect(await listed(2)).toEqual([project, worktree]);
    expect(await listed(0)).toEqual([]);
  });
  it('refuses a registration that changes during worktree discovery', async () => {
    let path = worktree;
    await expect(resolveGitTarget(project, { agentId: 'agent', expectedWorktreePath: worktree }, async () => [{ id: 'agent', worktreePath: path }], async () => { path = project; return [{ path: worktree }]; })).rejects.toThrow('git_target_changed');
  });

  it('lists confined worktrees with stable opaque ids and home-redacted display paths (#4669)', async () => {
    const listed = await listConfinedWorktrees(project, { homeDir: () => root });
    expect(listed.ok).toBe(true);
    if (!listed.ok) return;
    expect(listed.entries.map((e) => e.label).sort()).toEqual(['agent', 'repo', 'unowned']);
    const main = listed.entries.find((e) => e.label === 'repo')!;
    const unowned = listed.entries.find((e) => e.label === 'unowned')!;
    expect(main.isMain).toBe(true);
    expect(unowned.isMain).toBe(false);
    expect(isValidRemoteWorktreeId(unowned.worktreeId)).toBe(true);
    expect(unowned.worktreeId).toBe(computeWorktreeId(listed.commonDirReal, unownedWorktree));
    expect(unowned.displayPath).toBe('~/unowned');
    expect(unowned.displayPath).not.toContain(root);
  });

  it('excludes missing, bare, and foreign-repository paths from confined worktree listing (#4669)', async () => {
    const listed = await listConfinedWorktrees(project, {
      listWorktrees: async () => [
        { path: project, label: 'repo', branch: 'main', isBare: false },
        { path: unownedWorktree, label: 'unowned', branch: 'unowned', isBare: false },
        { path: otherRepo, label: 'foreign', branch: 'main', isBare: false },
        { path: join(root, 'missing-wt'), label: 'missing', branch: 'gone', isBare: false },
        { path: worktree, label: 'bare-entry', branch: '', isBare: true },
      ],
    });
    expect(listed.ok).toBe(true);
    if (!listed.ok) return;
    expect(listed.entries.map((e) => e.label)).toEqual(['repo', 'unowned']);
  });

  it('resolves an unowned worktree by opaque worktreeId and rejects invalid, foreign, or conflicting selectors (#4669)', async () => {
    const listed = await listConfinedWorktrees(project);
    expect(listed.ok).toBe(true);
    if (!listed.ok) return;
    const unowned = listed.entries.find((e) => e.label === 'unowned')!;

    const cwd = await resolveGitTarget(project, { worktreeId: unowned.worktreeId }, async () => [], async () => []);
    expect(cwd).toBe(unownedWorktree);

    // Rejects invalid format, unknown id, foreign repo id, and conflict with agentId/expectedWorktreePath.
    await expect(resolveGitTarget(project, { worktreeId: unownedWorktree }, async () => [], async () => [])).rejects.toThrow('invalid_worktree_id');
    await expect(resolveGitTarget(project, { worktreeId: 'wt_' + '0'.repeat(24) }, async () => [], async () => [])).rejects.toThrow('worktree_not_found');
    await expect(resolveGitTarget(project, { worktreeId: unowned.worktreeId, agentId: 'agent' }, agents(worktree), trees(worktree))).rejects.toThrow('git_target_conflict');
    await expect(resolveGitTarget(project, { worktreeId: unowned.worktreeId, expectedWorktreePath: unownedWorktree }, agents(worktree), trees(worktree))).rejects.toThrow('git_target_conflict');

    // A worktreeId from project cannot resolve against another registered repository.
    await expect(resolveConfinedWorktreeById(otherRepo, unowned.worktreeId)).rejects.toThrow('worktree_not_found');
  });

  it('carries subfolder project prefix onto linked worktrees and refuses symlink escapes (#4669)', async () => {
    const subProject = join(project, 'sub');
    const listed = await listConfinedWorktrees(subProject);
    expect(listed.ok).toBe(true);
    if (!listed.ok) return;
    const unowned = listed.entries.find((e) => e.label === 'unowned')!;
    const carried = await resolveConfinedWorktreeById(subProject, unowned.worktreeId, { carryPrefix: true, requireExistingPrefix: true });
    expect(carried).toBe(join(unownedWorktree, 'sub'));

    // A symlinked prefix inside a worktree must be refused.
    const linkWt = join(root, 'link-wt');
    git(project, 'worktree', 'add', '-b', 'link-wt', linkWt);
    const linkSub = join(linkWt, 'sub');
    await removeTestTempDir(linkSub);
    await symlink(otherRepo, linkSub, 'junction');
    const listedWithLink = await listConfinedWorktrees(subProject);
    expect(listedWithLink.ok).toBe(true);
    if (!listedWithLink.ok) return;
    const linkEntry = listedWithLink.entries.find((e) => e.label === 'link-wt')!;
    await expect(resolveConfinedWorktreeById(subProject, linkEntry.worktreeId, { carryPrefix: true, requireExistingPrefix: true }))
      .rejects.toMatchObject({ status: 403, message: 'path_traversal' });

    // A worktree without the project's folder can't be worked in, and a file there isn't one either.
    await removeTestTempDir(linkSub);
    const target = (requireExistingPrefix: boolean) => resolveConfinedWorktreeById(subProject, linkEntry.worktreeId, { carryPrefix: true, requireExistingPrefix });
    expect(await target(false)).toBe(linkSub);
    await expect(target(true)).rejects.toMatchObject({ status: 409, message: 'git_worktree_unavailable' });
    await writeFile(linkSub, 'x');
    await expect(target(true)).rejects.toMatchObject({ status: 403, message: 'path_traversal' });
  });

  it('redacts host home directory prefixes at path boundaries only (#4669)', () => {
    expect(redactHomePath('/Users/placeholder/projects/app', '/Users/placeholder')).toBe('~/projects/app');
    expect(redactHomePath('/Users/placeholder', '/Users/placeholder')).toBe('~');
    expect(redactHomePath('/Users/placeholder2/projects/app', '/Users/placeholder')).toBe('/Users/placeholder2/projects/app');
    expect(redactHomePath('C:\\Users\\Placeholder\\repo', 'C:\\Users\\placeholder')).toBe('~/repo');
    expect(redactHomePath('/var/tmp/repo', '/Users/placeholder')).toBe('/var/tmp/repo');
  });
});
