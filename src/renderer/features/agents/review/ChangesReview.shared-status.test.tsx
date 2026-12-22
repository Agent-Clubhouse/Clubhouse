import React from 'react';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
vi.mock('../chat/ToolBlocks', () => ({ DiffCard: () => null }));
vi.mock('../details/ChangesCard', () => ({ totals: () => ({ added: 0, removed: 0 }) }));
import { ChangesReview } from './ChangesReview';
import { SidebarPanel } from '../../../plugins/builtin/git/main';
import { resetScopedGitState } from '../../../plugins/builtin/git/state';
import { GIT_POLL_INTERVAL_MS, resetGitStatusPolls } from '../../../plugins/builtin/git/git-status-poll';
import { createMockAPI } from '../../../plugins/testing';
import type { GitInfo, GitStatusFile } from '../../../../shared/types';

const cwd = '/shared-review';
let status: GitStatusFile[];
const info = vi.fn(async (): Promise<GitInfo> => ({
  hasGit: true, branch: 'work', branches: ['work'], status: status.map((f) => ({ ...f })), log: [],
  remote: 'origin', ahead: 0, behind: 0, stashCount: 0, hasConflicts: false,
}));

const flush = () => act(async () => { await vi.advanceTimersByTimeAsync(0); });
const tick = () => act(async () => { await vi.advanceTimersByTimeAsync(GIT_POLL_INTERVAL_MS); });

beforeEach(() => {
  vi.useFakeTimers();
  resetScopedGitState();
  status = [{ path: 'a.ts', status: 'M', staged: false }];
  info.mockClear();
  const git = window.clubhouse.git;
  git.info = info;
  git.log = vi.fn(async () => []);
  git.branchLog = vi.fn(async () => []);
  git.pullRequestInfo = vi.fn(async () => ({ available: true, hasRemote: false }));
  git.diff = vi.fn(async () => ({ original: 'a', modified: 'b' })) as never;
  git.stage = vi.fn(async () => { status = [{ path: 'a.ts', status: 'M', staged: true }]; return { ok: true, message: '' }; });
  git.commit = vi.fn(async () => { status = [{ path: 'b.ts', status: 'M', staged: false }]; return { ok: true, message: '' }; });
  git.discard = vi.fn(async () => { status = []; return { ok: true, message: '' }; });
});

afterEach(() => {
  cleanup();
  resetGitStatusPolls();
  vi.useRealTimers();
});

function renderReview(refreshKey?: number) {
  return <ChangesReview agentName="Agent" cwd={cwd} branch={null} onChanged={() => {}} refreshKey={refreshKey} />;
}

function renderBoth() {
  const api = createMockAPI({
    context: { mode: 'project', projectId: 'shared-review', projectPath: cwd },
    projects: { list: () => [{ id: 'shared-review', name: 'Project', path: cwd }], getActive: () => null },
  });
  const tab = render(<SidebarPanel api={api} />);
  const review = render(renderReview());
  return { tab, review };
}

describe('Changes review and Git tab on one folder', () => {
  it('read status once per interval between them, until both are gone', async () => {
    const { tab, review } = renderBoth();
    await flush();
    info.mockClear();
    await tick();
    expect(info).toHaveBeenCalledTimes(1);
    tab.unmount();
    await tick();
    expect(info).toHaveBeenCalledTimes(2);
    review.unmount();
    await tick();
    expect(info).toHaveBeenCalledTimes(2);
  });

  it('show each other the result of a stage, a commit and a discard at once', async () => {
    const { tab, review } = renderBoth();
    await flush();
    const inReview = within(review.container);
    const inTab = within(tab.container);

    fireEvent.click(inReview.getByTestId('review-stage'));
    await flush();
    expect(inTab.getByTitle('Unstage')).toBeInTheDocument();

    fireEvent.change(inReview.getByTestId('review-commit-message'), { target: { value: 'fix' } });
    fireEvent.click(inReview.getByTestId('review-commit'));
    await flush();
    expect(inTab.getByText('b.ts')).toBeInTheDocument();
    expect(inTab.queryByText('a.ts')).not.toBeInTheDocument();

    fireEvent.click(inReview.getByRole('button', { name: 'Uncommitted' }));
    fireEvent.click(inReview.getByTestId('review-discard'));
    fireEvent.click(inReview.getByRole('button', { name: 'Discard' }));
    await flush();
    expect(inTab.queryByText('b.ts')).not.toBeInTheDocument();
  });

  it('shows a stage made in the Git tab in the review', async () => {
    const { tab, review } = renderBoth();
    await flush();
    fireEvent.click(within(tab.container).getByTitle('Stage'));
    await flush();
    expect(within(review.container).getByTestId('review-stage')).toBeChecked();
  });
});

describe('Changes review status reads', () => {
  it('reads once on mount and once more when the refresh key moves', async () => {
    const view = render(renderReview(1));
    await flush();
    expect(info).toHaveBeenCalledTimes(1);
    view.rerender(renderReview(2));
    await flush();
    expect(info).toHaveBeenCalledTimes(2);
  });

  it('does not reload an open diff on a poll, even when another file appears', async () => {
    render(renderReview());
    await flush();
    fireEvent.click(screen.getByRole('button', { name: 'Uncommitted' }));
    await flush();
    expect(window.clubhouse.git.diff).toHaveBeenCalledTimes(1);
    await tick();
    expect(window.clubhouse.git.diff).toHaveBeenCalledTimes(1);

    status = [...status, { path: 'new.ts', status: '??', staged: false }];
    await tick();
    // Only the new file's own diff is read.
    expect(window.clubhouse.git.diff).toHaveBeenCalledTimes(2);
    expect(screen.queryAllByText('Loading…')).toHaveLength(0);
  });

  it('reloads an open uncommitted diff when its file is staged or its status code changes', async () => {
    render(renderReview());
    await flush();
    fireEvent.click(screen.getByRole('button', { name: 'Uncommitted' }));
    await flush();
    expect(window.clubhouse.git.diff).toHaveBeenCalledTimes(1);

    status = [{ path: 'a.ts', status: 'M', staged: true }];
    await tick();
    expect(window.clubhouse.git.diff).toHaveBeenCalledTimes(2);
    expect(window.clubhouse.git.diff).toHaveBeenLastCalledWith(cwd, 'a.ts', true);

    status = [{ path: 'a.ts', status: 'D', staged: true }];
    await tick();
    expect(window.clubhouse.git.diff).toHaveBeenCalledTimes(3);
  });

  it('keeps the last list visible when a status re-read is rejected', async () => {
    render(renderReview());
    await flush();
    info.mockClear();

    status = [{ path: 'b.ts', status: 'M', staged: false }];
    info.mockRejectedValueOnce(new Error('offline'));
    await tick();
    expect(info).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('checkbox', { name: 'Stage a.ts' })).toBeInTheDocument();
    expect(screen.queryByRole('checkbox', { name: 'Stage b.ts' })).not.toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();

    await tick();
    expect(screen.getByRole('checkbox', { name: 'Stage b.ts' })).toBeInTheDocument();
  });
});
