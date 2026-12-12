import React from 'react';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MainPanel, SidebarPanel } from './main';
import { gitStateFor } from './state';
import { createMockAPI } from '../../testing';
import type { GitCommitDetail, GitInfo, GitLogEntry } from '../../../../shared/types';

const gitState = gitStateFor(JSON.stringify(['p1', undefined, '/proj', undefined]));

describe('git MainPanel: a commit whose files could not be read', () => {
  beforeEach(() => gitState.reset());
  afterEach(() => gitState.reset());

  it('says so instead of showing an empty commit', () => {
    const api = createMockAPI({ context: { mode: 'project', projectId: 'p1', projectPath: '/proj' } });
    render(React.createElement(MainPanel, { api }));
    act(() => {
      gitState.setSelectedCommit('abc1234');
      gitState.setSelectedCommitFiles([], true);
    });
    expect(screen.getByRole('alert')).toHaveTextContent('Couldn’t read this commit’s files.');
    expect(screen.queryByText('0 files')).not.toBeInTheDocument();
  });

  it('shows the file count for a commit that was read', () => {
    const api = createMockAPI({ context: { mode: 'project', projectId: 'p1', projectPath: '/proj' } });
    render(React.createElement(MainPanel, { api }));
    act(() => {
      gitState.setSelectedCommit('abc1234');
      gitState.setSelectedCommitFiles([{ status: 'M', path: 'a.txt' }]);
    });
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(screen.getByText('1 files')).toBeInTheDocument();
  });

  it('clears the unreadable mark with the next file list and on reset', () => {
    gitState.setSelectedCommitFiles([], true);
    expect(gitState.selectedCommitUnreadable).toBe(true);
    gitState.setSelectedCommitFiles([]);
    expect(gitState.selectedCommitUnreadable).toBe(false);
    gitState.setSelectedCommitFiles([], true);
    gitState.reset();
    expect(gitState.selectedCommitUnreadable).toBe(false);
  });

  it.each([
    ['fails', 'reject'],
    ['comes back unreadable', 'unreadable'],
    ['comes back with its files', 'files'],
  ] as const)('drops a late reply for a commit that is no longer selected when it %s', async (_label, late) => {
    const api = createMockAPI({ context: { mode: 'project', projectId: 'p1', projectPath: '/proj' } });
    const info: GitInfo = { branch: 'main', branches: ['main'], status: [], log: [], hasGit: true, ahead: 0, behind: 0, remote: 'origin', stashCount: 0, hasConflicts: false };
    const log: GitLogEntry[] = [
      { hash: 'a'.repeat(40), shortHash: 'aaaaaaa', subject: 'Commit A', author: 'T', date: 'today' },
      { hash: 'b'.repeat(40), shortHash: 'bbbbbbb', subject: 'Commit B', author: 'T', date: 'today' },
    ];
    const replies = new Map<string, { resolve(detail: GitCommitDetail): void; reject(err: Error): void }>();
    vi.spyOn(window.clubhouse.git, 'info').mockResolvedValue(info);
    vi.spyOn(window.clubhouse.git, 'log').mockResolvedValue(log);
    vi.spyOn(window.clubhouse.git, 'showCommit').mockImplementation((_dir: string, hash: string) =>
      new Promise<GitCommitDetail>((resolve, reject) => { replies.set(hash, { resolve, reject }); }));
    render(<><SidebarPanel api={api} /><MainPanel api={api} /></>);

    fireEvent.click(await screen.findByTestId('git-log-aaaaaaa'));
    fireEvent.click(screen.getByTestId('git-log-bbbbbbb'));
    await act(async () => { replies.get('b'.repeat(40))!.resolve({ hash: 'b'.repeat(40), files: [{ status: 'M', path: 'b.txt' }] }); });
    await act(async () => {
      const a = replies.get('a'.repeat(40))!;
      if (late === 'reject') a.reject(new Error('slow failure'));
      else if (late === 'unreadable') a.resolve({ hash: 'a'.repeat(40), files: [], unreadable: true });
      else a.resolve({ hash: 'a'.repeat(40), files: [{ status: 'A', path: 'a.txt' }] });
    });

    expect(gitState.selectedCommit).toBe('b'.repeat(40));
    expect(gitState.selectedCommitUnreadable).toBe(false);
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(screen.getByText('b.txt')).toBeInTheDocument();
    expect(screen.queryByText('a.txt')).not.toBeInTheDocument();
  });
});
