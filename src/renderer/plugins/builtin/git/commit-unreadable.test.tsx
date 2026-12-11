import React from 'react';
import { act, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { MainPanel } from './main';
import { gitStateFor } from './state';
import { createMockAPI } from '../../testing';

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
});
