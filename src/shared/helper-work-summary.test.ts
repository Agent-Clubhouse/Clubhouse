import { describe, expect, it } from 'vitest';
import { describeHelperDisposeRequest } from './helper-request-copy';
import { workSummary, worktreeHasWork, wouldLoseWork } from './helper-work-summary';

const clean = { dirty: 0, unpushed: 0, unmerged: 0 };
const status = { uncommittedFiles: [], unpushedCommits: [] };

describe('work a delete would lose', () => {
  it('counts files, commits and an unfinished Git operation, each on its own', () => {
    expect([clean, { ...clean, unmerged: 3 }].map(wouldLoseWork)).toEqual([false, false]);
    expect([{ ...clean, dirty: 1 }, { ...clean, unpushed: 1 }, { ...clean, unfinished: 'rebase' as const }].map(wouldLoseWork)).toEqual([true, true, true]);
    expect(worktreeHasWork(status)).toBe(false);
    expect(worktreeHasWork({ ...status, unfinished: 'merge' })).toBe(true);
    expect(worktreeHasWork({ ...status, uncommittedFiles: [{ path: 'a', status: 'M', staged: false }] })).toBe(true);
  });

  it('names the unfinished operation instead of calling the helper clean', () => {
    expect(workSummary({ ...clean, unfinished: 'rebase' })).toBe('unfinished rebase');
    expect(describeHelperDisposeRequest('Orch', { checks: { ...clean, unfinished: 'cherry-pick' }, forceRequested: false } as never))
      .toBe('Orch asked to delete this helper. An unfinished cherry-pick.');
  });
});
