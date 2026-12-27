/**
 * Mission 70 — Regression tests for the "Loading diff..." flash bug.
 *
 * Bug: when a file was selected in the Git diff view and the user (or anything
 * else) caused git status to refresh, the diff pane would briefly flash
 * "Loading diff..." on every poll, even when the selected file was unchanged.
 *
 * Root cause: the diff-fetch useEffect listed `gitInfo` in its dependency
 * array, so every git status poll re-ran the effect, set loading=true, and
 * cleared the existing diff data — producing a visible flash.
 *
 * Fix: track a "fetch key" of (selectedFile, staged) in a ref. The loading
 * state and diff clear only happen when the fetch key actually changes
 * (i.e. the user really did switch files). Background refreshes silently
 * update diffData when the fetch resolves.
 */

import React from 'react';
import { render, screen, waitFor, act } from '@testing-library/react';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { GitCanvasWidget } from './GitCanvasWidget';
import * as pane from './GitStatusPane';
import * as status from './status-info';
import { GIT_POLL_INTERVAL_MS } from './git-status-poll';
import { createMockAPI } from '../../testing';
import type { GitInfo, GitStatusFile } from '../../../../shared/types';
import type { CanvasWidgetComponentProps } from '../../../../shared/plugin-types';

// Mock the lazy Monaco editor — we don't need real Monaco to verify the
// flash behavior. The component renders <MonacoDiffEditor> when diffData is
// non-null, so we replace it with a marker we can assert against.
vi.mock('../canvas/MonacoDiffEditor', () => ({
  MonacoDiffEditor: ({ original, modified }: { original: string; modified: string }) =>
    React.createElement('div', {
      'data-testid': 'mock-monaco-diff',
      'data-original': original,
      'data-modified': modified,
    }, 'monaco-diff'),
}));

function makeGitInfo(overrides: Partial<GitInfo> = {}, status: GitStatusFile[] = []): GitInfo {
  return {
    branch: 'main',
    branches: ['main'],
    status,
    log: [],
    hasGit: true,
    ahead: 0,
    behind: 0,
    remote: 'origin',
    stashCount: 0,
    hasConflicts: false,
    ...overrides,
  };
}

describe('Mission 70 — GitCanvasWidget diff flash', () => {
  beforeEach(() => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  function makeProps(): CanvasWidgetComponentProps {
    const api = createMockAPI({
      context: { mode: 'project', projectId: 'p1', projectPath: '/proj' },
      projects: {
        list: () => [{ id: 'p1', name: 'proj', path: '/proj' }],
        getActive: () => ({ id: 'p1', name: 'proj', path: '/proj' }),
      },
    });
    return {
      widgetId: 'w1',
      api,
      metadata: { projectId: 'p1' },
      onUpdateMetadata: vi.fn(),
      size: { width: 800, height: 600 },
    } as unknown as CanvasWidgetComponentProps;
  }

  it('does NOT flash "Loading diff…" when poll fires with unchanged selected file', async () => {
    const props = makeProps();
    const baseStatus: GitStatusFile[] = [
      { path: 'src/foo.ts', status: 'M', staged: false },
    ];
    // Return a fresh gitInfo (new object reference) on every poll, to mimic
    // real polling. Also bump an unrelated field to make sure the change
    // wouldn't be deduped by reference equality.
    let pollIndex = 0;
    vi.spyOn(window.clubhouse.git, 'info').mockImplementation((async () => {
      pollIndex++;
      return makeGitInfo({ behind: pollIndex }, baseStatus.map((f) => ({ ...f })));
    }) as never);
    const diff = vi.spyOn(window.clubhouse.git, 'diff').mockResolvedValue({
      original: 'A',
      modified: 'B',
    } as unknown as string);

    render(React.createElement(GitCanvasWidget, props));

    // Wait for initial git info to populate the file list
    await waitFor(() => {
      expect(screen.getByTestId('file-src/foo.ts')).toBeInTheDocument();
    });

    // Click the file
    act(() => {
      screen.getByTestId('file-src/foo.ts').click();
    });

    // Wait for the initial diff to render
    await waitFor(() => {
      expect(screen.getByTestId('mock-monaco-diff')).toBeInTheDocument();
    });
    expect(screen.queryByText('Loading diff…')).not.toBeInTheDocument();

    const pollCountBefore = pollIndex;
    const readsBefore = diff.mock.calls.length;
    const partition = vi.spyOn(pane, 'partitionGitStatus');
    const row = vi.spyOn(status, 'statusInfo');

    // Advance the polling timer (GIT_POLL_INTERVAL_MS = 3000) — this triggers
    // git.info() → setGitInfo with a fresh object → diff effect re-runs.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3500);
    });

    // Confirm the poll actually fired
    expect(pollIndex).toBeGreaterThan(pollCountBefore);
    expect(screen.getByTestId('git-ahead-behind')).toHaveTextContent(`${pollIndex} behind`);
    expect(diff.mock.calls.length).toBeGreaterThan(readsBefore);
    expect(partition).not.toHaveBeenCalled();
    expect(row).not.toHaveBeenCalled();

    // CRITICAL: the diff must still be rendered, NOT "Loading diff…"
    expect(screen.queryByText('Loading diff…')).not.toBeInTheDocument();
    expect(screen.getByTestId('mock-monaco-diff')).toBeInTheDocument();

    // Advance again to be sure
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3500);
    });
    expect(screen.queryByText('Loading diff…')).not.toBeInTheDocument();
    expect(screen.getByTestId('mock-monaco-diff')).toBeInTheDocument();
  });

  it('updates only changed rows, keeps selection live, and counts two matching reads without the selected file', async () => {
    let files = ['a', 'b', 'c'].map(path => ({ path, status: 'M', staged: false }));
    vi.spyOn(window.clubhouse.git, 'info').mockImplementation(async () => makeGitInfo({}, files.map(file => ({ ...file }))));
    vi.spyOn(window.clubhouse.git, 'diff').mockResolvedValue({ original: 'A', modified: 'B' });
    const tick = () => act(async () => { await vi.advanceTimersByTimeAsync(GIT_POLL_INTERVAL_MS); });
    render(<GitCanvasWidget {...makeProps()} />);
    const a = await screen.findByTestId('file-a');
    const b = screen.getByTestId('file-b');
    await act(async () => { a.click(); });
    expect(a).toHaveAttribute('aria-current', 'true');
    const row = vi.spyOn(status, 'statusInfo');
    files[2].status = 'D';
    await tick();
    expect(screen.getByTestId('file-c')).toHaveTextContent('Deleted');
    expect(row).toHaveBeenCalledExactlyOnceWith('D');
    await act(async () => { b.click(); });
    expect(a).not.toHaveAttribute('aria-current');
    expect(b).toHaveAttribute('aria-current', 'true');

    files = files.filter(file => file.path !== 'b');
    await tick();
    expect(screen.getByTestId('mock-monaco-diff')).toBeInTheDocument();
    await tick();
    expect(screen.getByText('Select a file to see its diff')).toBeInTheDocument();
    await act(async () => { screen.getByTestId('section-changes').click(); });
    await tick();
    expect(screen.getByTestId('section-changes')).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByTestId('file-a')).not.toBeInTheDocument();
  });
});
