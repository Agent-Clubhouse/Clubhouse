import React from 'react';
import { act, cleanup, fireEvent, render, renderHook, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('../canvas/MonacoDiffEditor', () => ({
  MonacoDiffEditor: ({ original, modified }: { original: string; modified: string }) => (
    <div data-testid="mock-monaco-diff">{`${original}>${modified}`}</div>
  ),
}));

import { GitDiffPane, useWorkingTreeDiff, type GitDiffData, type WorkingTreeDiffInput } from './GitDiffPane';
import { MainPanel } from './main';
import { gitStateFor } from './state';
import type { RemoteGitOps } from './remote-git';
import { createMockAPI } from '../../testing';
import type { GitInfo } from '../../../../shared/types';

afterEach(() => {
  cleanup();
});

interface Reply {
  resolve: (data: GitDiffData) => void;
  reject: (error: Error) => void;
}

function deferredGit() {
  const replies: Reply[] = [];
  const diff = vi.fn(() => new Promise<GitDiffData>((resolve, reject) => { replies.push({ resolve, reject }); }));
  return { git: { diff } as unknown as RemoteGitOps, diff, replies };
}

const data = (name: string): GitDiffData => ({ original: `${name}-old`, modified: `${name}-new` });

function renderDiff(initial: WorkingTreeDiffInput) {
  return renderHook((props: WorkingTreeDiffInput) => useWorkingTreeDiff(props), { initialProps: initial });
}

describe('useWorkingTreeDiff', () => {
  it('shows loading for a newly selected file, and re-reads a new status silently', async () => {
    const { git, diff, replies } = deferredGit();
    const input: WorkingTreeDiffInput = { git, filePath: 'a.ts', staged: false, revision: 1 };
    const { result, rerender } = renderDiff(input);
    expect(result.current).toEqual({ diff: null, loading: true });

    await act(async () => { replies[0].resolve(data('a')); });
    const first = result.current.diff;
    expect(result.current).toEqual({ diff: data('a'), loading: false });

    rerender({ ...input, revision: 2 });
    expect(diff).toHaveBeenCalledTimes(2);
    expect(result.current.loading).toBe(false);
    await act(async () => { replies[1].resolve(data('a')); });
    expect(result.current.diff).toBe(first);

    rerender({ ...input, staged: true, revision: 3 });
    expect(result.current).toEqual({ diff: null, loading: true });
  });

  it('drops the reply for a selection that has changed, and clears with no selection', async () => {
    const { git, replies } = deferredGit();
    const input: WorkingTreeDiffInput = { git, filePath: 'a.ts', staged: false, revision: 1 };
    const { result, rerender } = renderDiff(input);
    rerender({ ...input, filePath: 'b.ts' });
    await act(async () => { replies[0].resolve(data('a')); });
    expect(result.current).toEqual({ diff: null, loading: true });
    await act(async () => { replies[1].resolve(data('b')); });
    expect(result.current.diff).toEqual(data('b'));

    rerender({ ...input, filePath: null });
    expect(result.current).toEqual({ diff: null, loading: false });
  });

  it('keeps what is shown while the status does not list the file', async () => {
    const { git, diff, replies } = deferredGit();
    const input: WorkingTreeDiffInput = { git, filePath: 'a.ts', staged: false, revision: 1 };
    const { result, rerender } = renderDiff(input);
    await act(async () => { replies[0].resolve(data('a')); });
    rerender({ ...input, staged: null, revision: 2 });
    expect(diff).toHaveBeenCalledTimes(1);
    expect(result.current).toEqual({ diff: data('a'), loading: false });
  });

  it('keeps the diff after a failed re-read, and shows none after a failed first read', async () => {
    const { git, replies } = deferredGit();
    const input: WorkingTreeDiffInput = { git, filePath: 'a.ts', staged: false, revision: 1 };
    const { result, rerender } = renderDiff(input);
    await act(async () => { replies[0].resolve(data('a')); });
    rerender({ ...input, revision: 2 });
    await act(async () => { replies[1].reject(new Error('offline')); });
    expect(result.current).toEqual({ diff: data('a'), loading: false });

    rerender({ ...input, filePath: 'b.ts', revision: 2 });
    await act(async () => { replies[2].reject(new Error('offline')); });
    expect(result.current).toEqual({ diff: null, loading: false });
  });
});

describe('GitDiffPane', () => {
  const views = { loadingView: <p>busy</p>, emptyView: <p>nothing</p> };

  it('shows the loading view, then the empty view, then the editor', async () => {
    const view = render(<GitDiffPane loading diff={data('a')} filePath="a.ts" {...views} />);
    expect(screen.getByText('busy')).toBeInTheDocument();
    view.rerender(<GitDiffPane loading={false} diff={null} filePath="a.ts" {...views} />);
    expect(screen.getByText('nothing')).toBeInTheDocument();
    view.rerender(<GitDiffPane loading={false} diff={data('a')} filePath="a.ts" {...views} />);
    expect(await screen.findByTestId('mock-monaco-diff')).toHaveTextContent('a-old>a-new');
  });
});

describe('Git tab commit file diff', () => {
  it('stays on screen when a status poll lands', async () => {
    const state = gitStateFor(JSON.stringify(['commit-diff', undefined, '/commit-diff', undefined]));
    const info: GitInfo = { hasGit: true, branch: 'main', branches: ['main'], status: [], log: [], remote: 'origin', ahead: 0, behind: 0, stashCount: 0, hasConflicts: false };
    vi.spyOn(window.clubhouse.git, 'commitDiff').mockResolvedValue(data('c') as never);
    state.reset();
    state.setGitInfo(info);
    state.setSelectedCommit('abc1234');
    state.setSelectedCommitFiles([{ path: 'src/a.ts', status: 'M' }] as never);
    const api = createMockAPI({ context: { mode: 'project', projectId: 'commit-diff', projectPath: '/commit-diff' } });
    render(<MainPanel api={api} />);

    fireEvent.click(screen.getByRole('button', { name: /a\.ts/ }));
    expect(await screen.findByTestId('mock-monaco-diff')).toHaveTextContent('c-old>c-new');
    await act(async () => { state.setGitInfo({ ...info }); });
    expect(screen.getByTestId('mock-monaco-diff')).toBeInTheDocument();
    state.reset();
  });
});
