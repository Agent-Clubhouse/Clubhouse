import React from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
const selected = vi.hoisted(() => ({ scope: { cwd: '/same', agentId: 'remote||a||agent', blocked: false } }));
vi.mock('./useGitScope', () => ({ useGitScope: () => selected.scope }));
import { SidebarPanel } from './main';
import { createMockAPI } from '../../testing';
import { gitStateFor, gitWorktreeSelection } from './state';

const status = { branch: 'agent', hasGit: true, status: [{ path: 'old.txt', status: 'M', staged: false }], branches: [], log: [], ahead: 0, behind: 0, stashCount: 0 };
describe('full Git target identity', () => {
  beforeEach(() => {
    gitWorktreeSelection.reset();
    selected.scope = { cwd: '/same', agentId: 'remote||a||agent', blocked: false };
  });
  it('does not share status or selection between identical paths on different hosts, including late old writes', () => {
    const a = gitStateFor(JSON.stringify(['remote||a||project', 'remote||a||agent', '/same']));
    a.setGitInfo(status as never); a.setSelectedFile('old.txt');
    const b = gitStateFor(JSON.stringify(['remote||b||project', 'remote||b||agent', '/same']));
    expect(b.gitInfo).toBeNull(); expect(b.selectedFile).toBeNull();
    a.setSelectedFile('late.txt'); a.setGitInfo(status as never);
    expect(b.gitInfo).toBeNull(); expect(b.selectedFile).toBeNull();
  });
  it.each([
    ['remote||a||other-project', 'remote||a||agent'],
    ['remote||a||project', 'remote||a||other-agent'],
  ])('does not reuse rows for project/agent changes at one host and cwd: %s %s', (projectId, agentId) => {
    const original = gitStateFor(JSON.stringify(['remote||a||project', 'remote||a||agent', '/same']));
    original.setGitInfo(status as never);
    const next = gitStateFor(JSON.stringify([projectId, agentId, '/same']));
    expect(next.gitInfo).toBeNull();
    original.setGitInfo(status as never);
    expect(next.gitInfo).toBeNull();
  });
  it('synchronously removes old actionable rows when host changes at the same cwd and new reads fail', async () => {
    let finishOldLog!: (value: unknown) => void;
    window.clubhouse.annexClient.gitOperation = vi.fn((host, _project, p) => {
      if (host === 'a') return p.operation === 'info' ? Promise.resolve(status) : new Promise((resolve) => { finishOldLog = resolve; });
      return Promise.reject(new Error('host b offline'));
    });
    const api = (host: string) => createMockAPI({ context: { mode: 'project', projectId: `remote||${host}||project`, projectPath: '/same' } });
    const view = render(<SidebarPanel api={api('a')} />);
    await screen.findByText('old.txt');
    selected.scope = { ...selected.scope, agentId: 'remote||b||agent' };
    view.rerender(<SidebarPanel api={api('b')} />);
    expect(screen.queryByText('old.txt')).toBeNull();
    expect(screen.queryByTitle('Stage')).toBeNull();
    await act(async () => { finishOldLog([{ hash: 'old', subject: 'Old host commit' }]); });
    await waitFor(() => expect(screen.queryByText('Old host commit')).toBeNull());
    expect(screen.queryByText('old.txt')).toBeNull();
  });  it('REST-20 normal Stage checks the original receipt without a second mutation', async () => {
    const pending = { ok: false, message: 'Original Git pending', operationReceipt: { id: 'git-intent', host: 'a', state: 'pending', lookup: 'available' } };
    window.clubhouse.annexClient.gitOperation = vi.fn(async (_host, _project, p) => p.operation === 'stage' ? pending : p.operation === 'info' ? status : []);
    window.clubhouse.annexClient.operationReceipt = vi.fn().mockResolvedValue({ ok: true });
    render(<SidebarPanel api={createMockAPI({ context: { mode: 'project', projectId: 'remote||a||receipt-project', projectPath: '/same' } })} />);
    fireEvent.click(await screen.findByTitle('Stage'));
    await screen.findByText('Original Git pending');
    expect(screen.getByTitle('Stage')).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'Check outcome' }));
    await waitFor(() => expect(screen.queryByText('Original Git pending')).toBeNull());
    expect(window.clubhouse.annexClient.operationReceipt).toHaveBeenCalledExactlyOnceWith('a', 'git-intent');
    const writes = vi.mocked(window.clubhouse.annexClient.gitOperation).mock.calls.filter(c => c[2].operation === 'stage');
    expect(writes).toEqual([['a', 'receipt-project', { operation: 'stage', agentId: 'agent', expectedWorktreePath: '/same', path: 'old.txt' }]]);
  });

  it('offers the host worktree selector for unowned worktrees and targets reads/writes by opaque worktreeId (#4669)', async () => {
    const mainWtId = `wt_${'1'.repeat(24)}`;
    const unownedWtId = `wt_${'2'.repeat(24)}`;
    const unownedStatus = { ...status, branch: 'unowned-branch', status: [{ path: 'loose.txt', status: 'M', staged: false }] };
    window.clubhouse.annexClient.gitOperation = vi.fn(async (_host, _project, p) => {
      if (p.operation === 'list-worktrees') {
        return {
          entries: [
            { path: '~/repo', displayPath: '~/repo', label: 'repo', branch: 'main', isBare: false, isMain: true, worktreeId: mainWtId },
            { path: '~/loose', displayPath: '~/loose', label: 'loose', branch: 'unowned-branch', isBare: false, isMain: false, worktreeId: unownedWtId },
          ],
          truncated: false,
        };
      }
      if (p.operation === 'info') return p.worktreeId === unownedWtId ? unownedStatus : status;
      if (p.operation === 'stage') return { ok: true };
      return [];
    });
    render(<SidebarPanel api={createMockAPI({ context: { mode: 'project', projectId: 'remote||a||wt-project', projectPath: '__remote__' } })} />);
    const selector = await screen.findByTestId('git-worktree-selector');
    expect(Array.from(selector.querySelectorAll('option'), (o) => o.textContent)).toEqual([
      'Project root',
      '/ (main) [main]',
      'loose [unowned-branch]',
    ]);
    // Switch to the unowned host worktree by stable worktreeId.
    fireEvent.change(selector, { target: { value: unownedWtId } });
    await screen.findByText('loose.txt');
    expect(screen.getByText('unowned-branch')).toBeInTheDocument();
    fireEvent.click(screen.getByTitle('Stage'));
    await waitFor(() => {
      expect(window.clubhouse.annexClient.gitOperation).toHaveBeenCalledWith(
        'a',
        'wt-project',
        { operation: 'stage', worktreeId: unownedWtId, path: 'loose.txt' },
      );
    });
  });

});
