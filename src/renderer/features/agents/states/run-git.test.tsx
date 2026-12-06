import { act, render, renderHook, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useRemoteProjectStore } from '../../../stores/remoteProjectStore';
import { createRunGit, runTargetAgentId } from './run-git';
import { FileDiffInset } from './RunInsets';
import { useDiffStats } from './useDiffStats';

const projectId = 'remote||host||proj';
const parent = 'remote||host||parent';
const sha = 'a'.repeat(40);

describe('git for a run in a remote project (#4669)', () => {
  const gitOperation = vi.fn();
  const diffNumstat = vi.fn(async () => []);
  const diff = vi.fn(async () => ({ original: '', modified: '' }));
  beforeEach(() => {
    gitOperation.mockReset();
    diffNumstat.mockClear();
    diff.mockClear();
    window.clubhouse.annexClient.gitOperation = gitOperation as never;
    window.clubhouse.git.diffNumstat = diffNumstat as never;
    window.clubhouse.git.diff = diff as never;
    useRemoteProjectStore.setState({ satelliteProjects: { host: [{ id: projectId, path: '/host/repo' }] } } as never);
  });
  afterEach(() => { vi.useRealTimers(); useRemoteProjectStore.setState({ satelliteProjects: {} }); });

  it('picks the worktree owner: a quick run’s parent, otherwise the agent itself', () => {
    expect(runTargetAgentId({ id: 'q', kind: 'quick', parentAgentId: 'p' })).toBe('p');
    expect(runTargetAgentId({ id: 'q', parentAgentId: 'p' })).toBe('p');
    expect(runTargetAgentId({ id: 'q', kind: 'quick' })).toBe('q');
    expect(runTargetAgentId({ id: 'd', kind: 'durable', parentAgentId: 'p' })).toBe('d');
  });

  it('asks the host, naming an agent only for a folder other than the project’s', async () => {
    gitOperation.mockResolvedValue(null);
    await createRunGit('/host/repo', projectId, parent).diffNumstat(sha);
    await createRunGit('/host/wt', projectId, parent).diff('a.ts', false, sha);
    await createRunGit('/host/wt', projectId, parent).diff('a.ts', false);
    await createRunGit('/host/wt', projectId, parent).headSha();
    const target = { agentId: 'parent', expectedWorktreePath: '/host/wt' };
    expect(gitOperation.mock.calls).toEqual([
      ['host', 'proj', { operation: 'diff-numstat', base: sha }],
      ['host', 'proj', { operation: 'diff', ...target, file: 'a.ts', staged: false, base: sha, pathScope: 'cwd' }],
      ['host', 'proj', { operation: 'diff', ...target, file: 'a.ts', staged: false, base: undefined, pathScope: 'cwd' }],
      ['host', 'proj', { operation: 'head-sha', ...target }],
    ]);
    expect(diffNumstat).not.toHaveBeenCalled();
    expect(diff).not.toHaveBeenCalled();
  });

  it('keeps a local run on this computer', async () => {
    await createRunGit('/wt', 'proj', 'q').diffNumstat(sha);
    await createRunGit('/wt', 'proj', 'q').diff('a.ts', false, sha);
    await createRunGit('/wt', 'proj', 'q').diff('a.ts', false);
    expect(diffNumstat).toHaveBeenCalledWith('/wt', sha);
    expect(diff).toHaveBeenNthCalledWith(1, '/wt', 'a.ts', false, sha);
    expect(diff).toHaveBeenNthCalledWith(2, '/wt', 'a.ts', false, undefined, 'cwd');
    expect(gitOperation).not.toHaveBeenCalled();
  });

  it('shows the host’s line counts (both bounded { entries, truncated } and legacy array shapes)', async () => {
    vi.useFakeTimers();
    gitOperation.mockResolvedValue({ entries: [{ path: 'a.ts', added: 3, removed: 1, binary: false }], truncated: true });
    const { result } = renderHook(() => useDiffStats('/host/repo', sha, 0, { projectId, agentId: parent }));
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(result.current).toEqual([{ path: 'a.ts', added: 3, removed: 1, binary: false }]);
    expect(diffNumstat).not.toHaveBeenCalled();
  });

  it('shows the host’s diff, and says so when the host can’t give it', async () => {
    gitOperation.mockRejectedValueOnce(new Error('HTTP 404'));
    render(<FileDiffInset cwd="/host/repo" path="a.ts" base={sha} target={{ projectId, agentId: parent }} onClose={() => {}} />);
    expect(await screen.findByText(/read the changes for a\.ts/)).toBeInTheDocument();
    expect(gitOperation).toHaveBeenCalledWith('host', 'proj', { operation: 'diff', file: 'a.ts', staged: false, base: sha, pathScope: 'cwd' });
    expect(diff).not.toHaveBeenCalled();
  });
});
