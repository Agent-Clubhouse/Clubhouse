import { act, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { DeleteAgentsReview } from './DeleteAgentsReview';
import type { DeleteAgentsReview as Review } from '../../../shared/delete-agents';
const review: Review = { items: [{ index: 0, requestedProject: 'Host project', requestedAgent: 'Original', status: 'ready', mode: 'save-patch', worktree: 'delete', helpers: 'keep', force: true,
  target: { project: '/host/registered', agentId: 'original', name: 'Original', worktreePath: '/host/worktree', branch: 'original' }, helperTargets: [] }] };
afterEach(() => { vi.useRealTimers(); });
it('explains that quick agents keep running and offers no automatic answer or submission controls', () => {
  const { container, rerender } = render(<DeleteAgentsReview review={review} />);
  const paragraphs = Array.from(container.querySelectorAll(':scope > div > p')).map(value => value.textContent);
  expect(paragraphs).toEqual([
    'Allow approves all ready targets together. Refused targets stay. Clubhouse stops running agents selected for deletion. Quick agents keep running. Stop them before removing a worktree they use. This approval expires after 24 hours.',
    'Ignored files and work inside untracked nested repositories are not checked, so they can go to the Trash with the folder even without force. Git can also omit edits hidden by skip-worktree or assume-unchanged flags from the work list. Their flags and contents are fingerprinted to detect later changes, but existing hidden edits are not listed.',
  ]);
  const html = container.innerHTML; rerender(<DeleteAgentsReview review={structuredClone(review)} />); expect(container.innerHTML).toBe(html);
  expect(screen.queryByRole('button')).toBeNull(); expect(container.querySelector('time')).toBeNull();
});
it('shows the original host expiry unchanged across rerenders and time advancement, separately from original artifact retention', () => {
  vi.useFakeTimers(); vi.setSystemTime(new Date('2026-12-01T20:00:00Z'));
  const expiresAt = Date.now() + 5 * 60_000;
  const { container, rerender } = render(<DeleteAgentsReview review={review} preparedPatch={{ expiresAt }} />);
  const time = container.querySelector('time')!; expect(time).toHaveAttribute('dateTime', '2026-12-01T20:05:00.000Z'); const label = time.textContent;
  act(() => { vi.advanceTimersByTime(6 * 60_000); }); rerender(<DeleteAgentsReview review={structuredClone(review)} preparedPatch={{ expiresAt }} />);
  expect(container.querySelector('time')).toHaveAttribute('dateTime', '2026-12-01T20:05:00.000Z'); expect(container.querySelector('time')!.textContent).toBe(label);
  expect(screen.getByText(/Refreshing this view does not extend/)).toBeInTheDocument();
  expect(screen.getByText(/within 24 hours of their original host admission/)).toBeInTheDocument();
  expect(screen.queryByText(/This approval expires after 24 hours/)).toBeNull(); expect(screen.queryByText(/Ignored files and work inside untracked nested repositories/)).toBeNull();
  expect(screen.getByText(/Empty or incomplete exports/)).toBeInTheDocument(); expect(screen.getByText(/failed checks refuse even with force/)).toBeInTheDocument();
  expect(screen.queryByRole('button')).toBeNull();
});
it('does not guess a new deadline or fall back to legacy expiry if the prepared deadline is invalid', () => {
  const { container } = render(<DeleteAgentsReview review={review} preparedPatch={{ expiresAt: Number.NaN }} />);
  expect(screen.getByText(/host deadline is unavailable/)).toBeInTheDocument(); expect(container.querySelector('time')).toBeNull(); expect(screen.queryByText(/This approval expires after 24 hours/)).toBeNull();
});
it('labels uncommitted files hidden by Git skip-worktree or assume-unchanged in the work review list', () => {
  const withHidden: Review = {
    items: [{
      ...review.items[0],
      target: {
        ...review.items[0].target!,
        work: {
          isValid: true,
          branch: 'original',
          hasRemote: true,
          unpushedCommits: [],
          uncommittedFiles: [
            { path: 'local.env', status: 'M', staged: false, hiddenByGit: 'skip-worktree' },
            { path: 'dev.cfg', status: 'M', staged: false, hiddenByGit: 'assume-unchanged' },
          ],
        },
      },
    }],
  };
  render(<DeleteAgentsReview review={withHidden} />);
  expect(screen.getByText('local.env (M, hidden by Git: skip-worktree)')).toBeInTheDocument();
  expect(screen.getByText('dev.cfg (M, hidden by Git: assume-unchanged)')).toBeInTheDocument();
});
it('lists work in another Git worktree inside the folder', () => {
  render(<DeleteAgentsReview review={{ items: [{ ...review.items[0], target: { ...review.items[0].target!, work: {
    isValid: true, branch: 'original', hasRemote: true, unpushedCommits: [], uncommittedFiles: [], nested: [{ path: '.clubhouse/tmp', dirty: 0, unpushed: 1 }],
  } } }] }} />);
  expect(screen.getByText('The Git worktree inside it, .clubhouse/tmp, has 1 commit on no branch.')).toBeInTheDocument();
});
