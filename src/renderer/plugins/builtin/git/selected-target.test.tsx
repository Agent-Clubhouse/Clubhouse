import React from 'react';
import { act, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
const selected = vi.hoisted(() => ({ scope: { cwd: '/same', agentId: 'remote||a||agent', blocked: false } }));
vi.mock('./useGitScope', () => ({ useGitScope: () => selected.scope }));
import { SidebarPanel } from './main';
import { createMockAPI } from '../../testing';
import { gitStateFor } from './state';

const status = { branch: 'agent', hasGit: true, status: [{ path: 'old.txt', status: 'M', staged: false }], branches: [], log: [], ahead: 0, behind: 0, stashCount: 0 };
describe('full Git target identity', () => {
  beforeEach(() => { selected.scope = { cwd: '/same', agentId: 'remote||a||agent', blocked: false }; });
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
  });
});
