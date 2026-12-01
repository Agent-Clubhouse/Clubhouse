import React from 'react';
import { act, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
vi.mock('../chat/ToolBlocks', () => ({ DiffCard: () => null }));
vi.mock('../details/ChangesCard', () => ({ totals: () => ({ added: 0, removed: 0 }) }));
import { ChangesReview } from './ChangesReview';

describe('Changes review target isolation', () => {
  it.each([false, true])('drops old actionable rows at identical cwd on host change (root=%s), rejecting late/failed reads', async (root) => {
    let finishOldLog!: (value: unknown) => void;
    window.clubhouse.annexClient.gitOperation = vi.fn((host, _project, p) => {
      if (host === 'a') {
        if (p.operation === 'info') return Promise.resolve({ status: [{ path: 'old.txt', status: 'M', staged: true }] });
        if (p.operation === 'branch-log') return new Promise((resolve) => { finishOldLog = resolve; });
        return Promise.resolve(null);
      }
      return Promise.reject(new Error('host b disconnected'));
    });
    const props = (host: string) => ({ agentName: 'Same', cwd: '/same', projectId: `remote||${host}||project`, ...(root ? { root: { aside: <span>Branches</span> } } : { agentId: `remote||${host}||agent` }), branch: null, onChanged: vi.fn() });
    const view = render(<ChangesReview {...props('a')} />);
    await screen.findAllByText('old.txt');
    view.rerender(<ChangesReview {...props('b')} />);
    expect(screen.queryByText('old.txt')).toBeNull();
    expect(screen.queryByTestId('review-stage')).toBeNull();
    await act(async () => { if (finishOldLog) finishOldLog([{ hash: 'old', shortHash: 'old', subject: 'Old host commit' }]); });
    expect(screen.queryByText('Old host commit')).toBeNull();
    expect(screen.queryByText('old.txt')).toBeNull();
  });
});
