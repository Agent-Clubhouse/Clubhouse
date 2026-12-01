import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createReviewGit } from './review-git';

describe('remote Changes Git selection', () => {
  const project = 'remote||host-a||project';
  const agent = 'remote||host-a||agent';
  beforeEach(() => { window.clubhouse.annexClient.gitOperation = vi.fn(async () => ({ ok: true })); });
  it('routes diffs, staging, commit and PR operations with one immutable host and target', async () => {
    const git = createReviewGit('/repo/agent', project, agent);
    await git.diff('src/a.ts', false);
    await git.stage('src/a.ts');
    await git.commit('agent only');
    await git.pushBranch();
    await git.openPullRequest('https://github.com/o/r/compare/main...agent');
    const calls = vi.mocked(window.clubhouse.annexClient.gitOperation).mock.calls;
    expect(calls.map((c) => c[2].operation)).toEqual(['diff', 'stage', 'commit', 'push-branch', 'open-pull-request']);
    for (const call of calls) {
      expect(call.slice(0, 2)).toEqual(['host-a', 'project']);
      expect(call[2]).toMatchObject({ agentId: 'agent', expectedWorktreePath: '/repo/agent' });
    }
  });
  it('keeps explicit project-root requests free of agent selectors', async () => {
    await createReviewGit('/repo', project).stageAll();
    expect(window.clubhouse.annexClient.gitOperation).toHaveBeenCalledWith('host-a', 'project', { operation: 'stage-all' });
  });
  it('rejects another host before issuing a request', () => {
    expect(() => createReviewGit('/repo', project, 'remote||other||agent')).toThrow('another host');
    expect(window.clubhouse.annexClient.gitOperation).not.toHaveBeenCalled();
  });
  it('reports host failures and disconnection without synthesizing success or resubmitting', async () => {
    vi.mocked(window.clubhouse.annexClient.gitOperation).mockRejectedValueOnce(new Error('Outcome unknown; host disconnected'));
    await expect(createReviewGit('/repo/agent', project, agent).commit('once')).rejects.toThrow('Outcome unknown');
    expect(window.clubhouse.annexClient.gitOperation).toHaveBeenCalledTimes(1);
  });
});
