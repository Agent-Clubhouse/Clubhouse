import { removeTestTempDirSync } from '../../../test/temp-dir';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

// Real git (#2226 review M1): deleteAgentBranch must never delete a branch
// someone has checked out, nor unpushed work, nor one Clubhouse did not make.
vi.mock('./log-service', () => ({ appLog: vi.fn() }));

vi.mock('./read-only-repository-changes', async original => ({
  ...await original<typeof import('./read-only-repository-changes')>(),
  readOnlyGit: vi.fn((await original<typeof import('./read-only-repository-changes')>()).readOnlyGit),
}));
vi.mock('./delete-patch-native-effects', async original => ({
  ...await original<typeof import('./delete-patch-native-effects')>(),
  runPatchBranchDeletion: vi.fn(),
}));

import { deleteAgentBranch } from './agent-config';
import { readOnlyGit } from './read-only-repository-changes';
import { runPatchBranchDeletion } from './delete-patch-native-effects';

let repo: string;
const temps: string[] = [];

function git(...args: string[]): string {
  return execFileSync('git', args, { cwd: repo, encoding: 'utf-8' }).trim();
}
function tmp(prefix: string): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  temps.push(d);
  return d;
}
function commit(message: string): void {
  fs.writeFileSync(path.join(repo, `${message}.txt`), message);
  git('add', '-A');
  git('commit', '-q', '-m', message);
}
function branchExists(branch: string): boolean {
  try {
    git('rev-parse', '--verify', '--quiet', `refs/heads/${branch}`);
    return true;
  } catch {
    return false;
  }
}

beforeEach(() => {
  repo = tmp('agent-branch-');
  git('init', '-q', '-b', 'main');
  git('config', 'core.autocrlf', 'false');
  git('config', 'user.email', 'dev@example.com');
  git('config', 'user.name', 'Dev');
  commit('init');
});

afterEach(() => {
  for (const d of temps.splice(0)) removeTestTempDirSync(d);
});

const agentFor = (branch: string, sha: string) => ({
  id: 'durable_1_x', branch, branchOwned: true, branchStartSha: sha, worktreePath: path.join(repo, '.clubhouse', 'agents', 'helper'),
});

describe('deleteAgentBranch with real git (#2226)', () => {
  it('deletes an owned branch that has not moved and is not checked out', async () => {
    const sha = git('rev-parse', 'HEAD');
    git('branch', '--no-track', '--', 'helper/standby', sha);
    const report = vi.fn();
    expect(await deleteAgentBranch(repo, agentFor('helper/standby', sha), report)).toBe(true);
    expect(report).toHaveBeenCalledWith({ status: 'removed' });
    expect(branchExists('helper/standby')).toBe(false);
  });

  it('keeps an unmoved owned branch the user has checked out, leaving their HEAD intact', async () => {
    const sha = git('rev-parse', 'HEAD');
    git('branch', '--no-track', '--', 'helper/standby', sha);
    git('checkout', '-q', 'helper/standby');
    expect(await deleteAgentBranch(repo, agentFor('helper/standby', sha))).toBe(false);
    expect(branchExists('helper/standby')).toBe(true);
    expect(git('symbolic-ref', '--short', 'HEAD')).toBe('helper/standby');
    expect(git('rev-parse', 'HEAD')).toBe(sha);
  });

  it('keeps an owned branch checked out in another worktree', async () => {
    const sha = git('rev-parse', 'HEAD');
    git('branch', '--no-track', '--', 'helper/standby', sha);
    const wt = path.join(tmp('agent-wt-'), 'helper');
    git('worktree', 'add', '-q', '--', wt, 'helper/standby');
    expect(await deleteAgentBranch(repo, agentFor('helper/standby', sha))).toBe(false);
    expect(branchExists('helper/standby')).toBe(true);
  });

  it('keeps an owned branch that has moved since creation', async () => {
    const sha = git('rev-parse', 'HEAD');
    git('branch', '--no-track', '--', 'helper/standby', sha);
    git('checkout', '-q', 'helper/standby');
    commit('agent-work');
    git('checkout', '-q', 'main');
    const report = vi.fn();
    expect(await deleteAgentBranch(repo, agentFor('helper/standby', sha), report)).toBe(false);
    expect(report).toHaveBeenCalledWith({ status: 'kept', reason: 'it has moved since the agent was created' });
    expect(branchExists('helper/standby')).toBe(true);
  });

  it('keeps a pre-#2226 standby branch with unmerged work (branch -d refuses)', async () => {
    git('checkout', '-q', '-b', 'helper/standby');
    commit('legacy-work');
    git('checkout', '-q', 'main');
    const legacy = { id: 'durable_1_x', branch: 'helper/standby', worktreePath: path.join(repo, '.clubhouse', 'agents', 'helper') };
    expect(await deleteAgentBranch(repo, legacy)).toBe(false);
    expect(branchExists('helper/standby')).toBe(true);
  });
});

function pushedBranch(): { branch: string; sha: string; tip: string } {
  const branch = 'helper/standby';
  const sha = git('rev-parse', 'HEAD');
  const remote = tmp('agent-remote-');
  git('init', '-q', '--bare', remote);
  git('remote', 'add', 'origin', remote);
  git('checkout', '-q', '-b', branch);
  commit('pushed-work');
  const tip = git('rev-parse', 'HEAD');
  git('push', '-q', '-u', 'origin', branch);
  git('checkout', '-q', 'main');
  return { branch, sha, tip };
}

describe('pushed agent branch cleanup (#2247)', () => {
  it.each([false, true])('deletes a pushed tip, including when its upstream has advanced: %s', async advance => {
    const { branch, sha, tip } = pushedBranch();
    if (advance) {
      git('checkout', '-q', branch);
      commit('remote-work');
      git('push', '-q', 'origin', branch);
      git('reset', '--hard', tip);
      git('checkout', '-q', 'main');
    }
    expect(await deleteAgentBranch(repo, agentFor(branch, sha))).toBe(true);
    expect(branchExists(branch)).toBe(false);
    expect(git('rev-parse', 'main')).toBe(sha); // never merged into local HEAD
  });

  it('keeps an unpushed commit ahead of upstream', async () => {
    const { branch, sha } = pushedBranch();
    git('checkout', '-q', branch);
    commit('unpushed-work');
    git('checkout', '-q', 'main');
    expect(await deleteAgentBranch(repo, agentFor(branch, sha))).toBe(false);
    expect(branchExists(branch)).toBe(true);
  });

  it.each(['missing-upstream', 'local-upstream', 'self-upstream', 'missing-remote-ref'])('keeps moved work with %s', async mode => {
    const { branch, sha } = pushedBranch();
    if (mode === 'missing-upstream') git('branch', '--unset-upstream', branch);
    if (mode === 'missing-remote-ref') git('update-ref', '-d', `refs/remotes/origin/${branch}`);
    if (mode === 'local-upstream' || mode === 'self-upstream') {
      git('branch', 'local-copy', branch);
      git('config', `branch.${branch}.remote`, '.');
      git('config', `branch.${branch}.merge`, `refs/heads/${mode === 'self-upstream' ? branch : 'local-copy'}`);
    }
    expect(await deleteAgentBranch(repo, agentFor(branch, sha))).toBe(false);
    expect(branchExists(branch)).toBe(true);
  });

  it('keeps a pushed branch checked out elsewhere', async () => {
    const { branch, sha } = pushedBranch();
    git('worktree', 'add', '-q', path.join(tmp('agent-wt-'), 'helper'), branch);
    expect(await deleteAgentBranch(repo, agentFor(branch, sha))).toBe(false);
    expect(branchExists(branch)).toBe(true);
  });

  it('keeps pushed work on a branch Clubhouse does not own', async () => {
    const { branch, sha } = pushedBranch();
    expect(await deleteAgentBranch(repo, { ...agentFor(branch, sha), branchOwned: false })).toBe(false);
    expect(branchExists(branch)).toBe(true);
  });

  it('keeps a branch with an invalid recorded SHA even when pushed', async () => {
    const { branch } = pushedBranch();
    expect(await deleteAgentBranch(repo, agentFor(branch, 'HEAD'))).toBe(false);
    expect(branchExists(branch)).toBe(true);
  });

  it('rechecks the tip after proving ancestry', async () => {
    const { branch, sha } = pushedBranch();
    let checks = 0;
    const current = () => {
      if (++checks === 3) git('update-ref', `refs/heads/${branch}`, sha);
    };
    expect(await deleteAgentBranch(repo, agentFor(branch, sha), undefined, current)).toBe(false);
    expect(branchExists(branch)).toBe(true);
    expect(runPatchBranchDeletion).not.toHaveBeenCalled();
  });

  it('propagates authority retirement after ancestry proof', async () => {
    const { branch, sha } = pushedBranch();
    let checks = 0;
    const current = () => { if (++checks === 3) throw new Error('authority retired'); };
    await expect(deleteAgentBranch(repo, agentFor(branch, sha), undefined, current)).rejects.toThrow('authority retired');
    expect(branchExists(branch)).toBe(true);
    expect(runPatchBranchDeletion).not.toHaveBeenCalled();
  });

  it('stops when the last check throws undefined, too', async () => {
    const { branch, sha } = pushedBranch();
    const report = vi.fn();
    await expect(deleteAgentBranch(repo, agentFor(branch, sha), report, () => { throw undefined; }).then(() => 'deleted', () => 'refused')).resolves.toBe('refused');
    expect(report).toHaveBeenCalledWith({ status: 'kept', reason: 'original authority changed before branch deletion' });
    expect(runPatchBranchDeletion).not.toHaveBeenCalled();
  });

  it('uses read-only no-replace checks for retained tips and the fenced deletion runner', async () => {
    const { branch, sha } = pushedBranch();
    const current = vi.fn();
    vi.mocked(runPatchBranchDeletion).mockImplementation(async (_project, _args, check) => { check(); });
    expect(await deleteAgentBranch(repo, agentFor(branch, sha), undefined, current, true)).toBe(true);
    const calls = vi.mocked(readOnlyGit).mock.calls;
    expect(calls).toHaveLength(5);
    expect(calls.every(([, args]) => args[0] === '--no-replace-objects')).toBe(true);
    expect(calls.some(([, args]) => args.includes('merge-base'))).toBe(true);
    expect(current.mock.calls.length).toBeGreaterThanOrEqual(6);
    expect(runPatchBranchDeletion).toHaveBeenCalledWith(repo, ['branch', '-D', '--', branch], expect.any(Function));
  });

  it('rechecks retained authority immediately before launching deletion', async () => {
    const { branch, sha } = pushedBranch();
    let checks = 0;
    const current = () => { if (++checks === 6) throw new Error('retained authority retired'); };
    await expect(deleteAgentBranch(repo, agentFor(branch, sha), undefined, current, true)).rejects.toThrow('retained authority retired');
    expect(branchExists(branch)).toBe(true);
    expect(runPatchBranchDeletion).not.toHaveBeenCalled();
  });
});
