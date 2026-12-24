import { beforeEach, describe, expect, it, vi } from 'vitest';
import { gitCalls, type GitOperationParams } from './annex-git-client';

const send = vi.fn(async (..._sent: unknown[]): Promise<unknown> => undefined);
const change = vi.fn(async (..._sent: unknown[]): Promise<unknown> => 'changed');
const { requestGitOperation } = gitCalls(send, change);
const ask = (params: GitOperationParams, answer?: unknown) => {
  send.mockResolvedValue(answer);
  return requestGitOperation('m', 'p 1', params);
};
const WT = `wt_${'0'.repeat(24)}`;

beforeEach(() => { vi.clearAllMocks(); });

describe('git on another computer', () => {
  it.each(['info', 'log', 'show-commit', 'commit-diff', 'branch-changes', 'branch-log', 'branch-file-patch', 'pull-request-info', 'diff'])('passes on what %s gives', async (operation) => {
    const answer = { any: 'thing' };
    expect(await ask({ operation }, answer)).toBe(answer);
    expect(send.mock.calls).toEqual([['m', 'GET', `/api/v1/projects/p%201/git/${operation}`]]);
    expect(change).not.toHaveBeenCalled();
  });

  it('names every given parameter of a read, and none that only a change has', async () => {
    await ask({ operation: 'log', agentId: 'a', expectedWorktreePath: '/w x', limit: 0, offset: 2, file: 'f', staged: false, hash: 'h', pathScope: 'cwd', counts: true, path: 'no', message: 'no', url: 'no' });
    expect(send.mock.calls[0][2]).toBe('/api/v1/projects/p%201/git/log?agentId=a&expectedWorktreePath=%2Fw+x&limit=0&offset=2&file=f&staged=false&hash=h&pathScope=cwd&counts=true');
  });

  it('sends anything else as a change, over the client that can look its outcome up', async () => {
    expect(await ask({ operation: 'commit', message: 'why', agentId: 'a', expectedWorktreePath: '/w', limit: 3 })).toBe('changed');
    expect(change.mock.calls).toEqual([['m', '/api/v1/projects/p%201/git/commit', { path: undefined, message: 'why', branch: undefined, agentId: 'a', expectedWorktreePath: '/w', isUntracked: undefined, url: undefined }]]);
    expect(await ask({ operation: 'discard', path: 'f', worktreeId: WT, isUntracked: true })).toBe('changed');
    expect(change.mock.calls[1][2]).toEqual({ path: 'f', worktreeId: WT, isUntracked: true });
    expect(send).not.toHaveBeenCalled();
  });

  it.each<[string, Partial<GitOperationParams>, string]>([
    ['a worktree and an agent', { worktreeId: WT, agentId: 'a' }, 'git_target_conflict'],
    ['a worktree and a folder', { worktreeId: WT, expectedWorktreePath: '/w' }, 'git_target_conflict'],
    ['no worktree id', { worktreeId: '/w' }, 'invalid_worktree_id'],
  ])('refuses %s before asking', async (_what, target, error) => {
    await expect(ask({ operation: 'info', ...target })).rejects.toThrow(error);
    await expect(ask({ operation: 'push', ...target })).rejects.toThrow(error);
    expect(send).not.toHaveBeenCalled();
    expect(change).not.toHaveBeenCalled();
  });

  it.each<[string, unknown, unknown]>([
    ['head-sha', { sha: 'abc1234' }, 'abc1234'], ['head-sha', { sha: 'abc123' }, null], ['head-sha', { sha: 'nothex!' }, null], ['head-sha', { sha: 1234567 }, null], ['head-sha', null, null], ['head-sha', 'abc1234', null],
    ['github-repo', { repo: 'a-b/c.d' }, 'a-b/c.d'], ['github-repo', { repo: 'a/b/c' }, null], ['github-repo', { repo: 'https://x/y' }, null], ['github-repo', {}, null],
  ])('%s of %j is %j', async (operation, answer, value) => {
    expect(await ask({ operation }, answer)).toBe(value);
  });

  const used = (base: unknown) => ({ original: '', modified: '', base });
  it('takes changes since a commit only from a host that used it', async () => {
    expect(await ask({ operation: 'diff', base: 'BEEF' }, used('beef0123'))).toEqual(used('beef0123'));
    expect(await ask({ operation: 'diff', base: 'beef' }, used('BEEF0123'))).toEqual(used('BEEF0123'));
    for (const answer of [used('dead0123'), used(undefined), used(7), null, 'text']) {
      await expect(ask({ operation: 'diff', base: 'beef' }, answer)).rejects.toThrow('can’t show changes since a run started');
    }
    expect(await ask({ operation: 'commit-diff', base: 'beef' }, used('dead'))).toEqual(used('dead'));
  });

  const COUNTS = { path: 'a', added: 1, removed: 0, binary: false };
  const TREE = { path: '~/w', label: 'w', branch: 'b', isBare: false };
  it.each<[string, object, Array<Record<string, unknown>>, string]>([
    ['diff-numstat', COUNTS, [{ path: 1 }, { added: -1 }, { added: 1.5 }, { removed: '0' }, { removed: -1 }, { binary: 0 }], 'Invalid git diff-numstat response'],
    ['list-worktrees', TREE, [{ path: 1 }, { label: null }, { branch: undefined }, { isBare: 0 }, { worktreeId: 'x' }, { displayPath: 1 }, { isMain: 1 }, { agentId: null }, { agentRoot: 1 }], 'Invalid git worktrees response'],
  ])('%s takes only whole lists', async (operation, entry, wrong, error) => {
    expect(await ask({ operation }, [entry])).toEqual({ entries: [entry], truncated: false });
    expect(await ask({ operation }, { entries: [entry, entry] })).toEqual({ entries: [entry, entry], truncated: false });
    expect(await ask({ operation }, { entries: [], truncated: true })).toEqual({ entries: [], truncated: true });
    for (const answer of [null, 'text', {}, { entries: entry }, { entries: [entry], truncated: 1 }, [entry, null], ...wrong.flatMap((part) => [[{ ...entry, ...part }], { entries: [entry, { ...entry, ...part }] }])]) {
      await expect(ask({ operation }, answer)).rejects.toThrow(error);
    }
  });

  it('keeps everything a worktree says about itself', async () => {
    const whole = { ...TREE, worktreeId: WT, displayPath: '~/w', isMain: true, agentId: 'a', agentRoot: '/w', extra: 1 };
    expect(await ask({ operation: 'list-worktrees' }, [whole])).toEqual({ entries: [whole], truncated: false });
  });
});
