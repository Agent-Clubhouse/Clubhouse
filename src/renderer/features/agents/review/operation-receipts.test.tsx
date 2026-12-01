import React from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
vi.mock('../chat/ToolBlocks', () => ({ DiffCard: () => null }));
vi.mock('../details/ChangesCard', () => ({ totals: () => ({ added: 0, removed: 0 }) }));
import { ChangesReview } from './ChangesReview';
import { DeleteAgentDialog } from '../DeleteAgentDialog';
import { useAgentStore } from '../../../stores/agentStore';
import { useProjectStore } from '../../../stores/projectStore';
import { useRemoteProjectStore } from '../../../stores/remoteProjectStore';
import { useAnnexClientStore } from '../../../stores/annexClientStore';
import type { OperationOutcome } from '../../../../shared/operation-receipt';
const pending: OperationOutcome = { ok: false, message: 'Original operation pending', operationReceipt: { id: 'intent', host: 'a', state: 'pending', lookup: 'available' } };
const props = (host: string) => ({ agentName: 'Same', cwd: '/same', projectId: `remote||${host}||project`, agentId: `remote||${host}||agent`, branch: null, onChanged: vi.fn() });
function gitMock(mutation: unknown = pending) {
  window.clubhouse.annexClient.gitOperation = vi.fn(async (_host, _project, params) => {
    if (params.operation === 'info') return { hasGit: true, branch: 'selected', status: [{ path: 'same.txt', status: ' M', staged: false }] };
    if (params.operation === 'branch-log') return [];
    if (params.operation === 'pull-request-info') return { available: true, github: true, hasRemote: true, pushed: false, branch: 'selected', compareUrl: 'https://github.com/example/project/compare/selected' };
    return mutation;
  });
}

describe('normal Changes receipt controls (mock terminal effects and transport)', () => {
  beforeEach(() => { gitMock(); window.clubhouse.annexClient.operationReceipt = vi.fn().mockResolvedValue({ ok: true, message: 'Done' }); });
  it('stages only the selected worktree, blocks another mutation, and Check outcome only refreshes reads', async () => {
    const p = props('a');
    render(<ChangesReview {...p} />);
    const row = await screen.findByTestId('review-stage');
    fireEvent.click(row);
    await screen.findByText('Original operation pending');
    expect(row).toBeDisabled();
    fireEvent.click(row);
    fireEvent.click(screen.getByRole('button', { name: 'Check outcome' }));
    await waitFor(() => expect(p.onChanged).toHaveBeenCalledOnce());
    expect(window.clubhouse.annexClient.operationReceipt).toHaveBeenCalledExactlyOnceWith('a', 'intent');
    const writes = vi.mocked(window.clubhouse.annexClient.gitOperation).mock.calls.filter(c => c[2].operation === 'stage');
    expect(writes).toEqual([['a', 'project', { operation: 'stage', agentId: 'agent', expectedWorktreePath: '/same', path: 'same.txt' }]]);
    expect(screen.queryByText('Original operation pending')).toBeNull();
    expect(row).not.toBeDisabled();
  });
  it('does not open a browser or continue a push workflow from status reconciliation', async () => {
    render(<ChangesReview {...props('a')} />);
    fireEvent.click(await screen.findByTestId('review-open-pr'));
    await screen.findByText('Original operation pending');
    expect(vi.mocked(window.clubhouse.annexClient.gitOperation).mock.calls.some(c => c[2].operation === 'open-pull-request')).toBe(false);
    fireEvent.click(screen.getByRole('button', { name: 'Check outcome' }));
    await waitFor(() => expect(screen.queryByText('Original operation pending')).toBeNull());
    expect(vi.mocked(window.clubhouse.annexClient.gitOperation).mock.calls.filter(c => ['push-branch', 'open-pull-request'].includes(c[2].operation))).toHaveLength(1);
  });
  it('keeps an unknown lookup blocked and a confirmed not-sent result retryable without a lookup', async () => {
    window.clubhouse.annexClient.operationReceipt = vi.fn().mockResolvedValue({ ...pending, message: 'Outcome unknown. Do not submit again.', operationReceipt: { ...pending.operationReceipt, state: 'unknown' } });
    const view = render(<ChangesReview {...props('a')} />);
    fireEvent.click(await screen.findByTestId('review-stage'));
    await screen.findByText('Original operation pending');
    fireEvent.click(screen.getByRole('button', { name: 'Check outcome' }));
    await screen.findByText('Outcome unknown. Do not submit again.');
    expect(screen.getByTestId('review-stage')).toBeDisabled();
    expect(vi.mocked(window.clubhouse.annexClient.gitOperation).mock.calls.filter(c => c[2].operation === 'stage')).toHaveLength(1);
    view.unmount();
    gitMock({ ...pending, message: 'Not sent.', operationReceipt: { ...pending.operationReceipt, state: 'not-sent', lookup: 'unavailable' } });
    render(<ChangesReview {...props('b')} />);
    fireEvent.click(await screen.findByTestId('review-stage'));
    await screen.findByText('Not sent.');
    expect(screen.getByTestId('review-stage')).not.toBeDisabled();
    expect(screen.queryByRole('button', { name: 'Check outcome' })).toBeNull();
    expect(window.clubhouse.annexClient.operationReceipt).toHaveBeenCalledOnce();
  });
  it('rejects a late lookup completion when the host changes at identical cwd', async () => {
    let finish!: (value: unknown) => void;
    window.clubhouse.annexClient.operationReceipt = vi.fn(() => new Promise(resolve => { finish = resolve; }));
    const a = props('a'), b = props('b');
    const view = render(<ChangesReview {...a} />);
    fireEvent.click(await screen.findByTestId('review-stage'));
    await screen.findByText('Original operation pending');
    fireEvent.click(screen.getByRole('button', { name: 'Check outcome' }));
    view.rerender(<ChangesReview {...b} />);
    await screen.findByTestId('review-stage');
    await act(async () => { finish({ ok: true }); });
    expect(a.onChanged).not.toHaveBeenCalled(); expect(b.onChanged).not.toHaveBeenCalled();
    expect(screen.queryByRole('button', { name: 'Check outcome' })).toBeNull();
    expect(window.clubhouse.annexClient.operationReceipt).toHaveBeenCalledExactlyOnceWith('a', 'intent');
  });
});

describe('normal deletion receipt controls (no real deletion)', () => {
  const close = vi.fn(), localDelete = vi.fn(), send = vi.fn();
  const remoteAgent = (host: string) => ({ id: `remote||${host}||agent`, projectId: `remote||${host}||project`, name: `Agent ${host}`, kind: 'durable', status: 'sleeping', color: 'blue', worktreePath: '/same' });
  beforeEach(() => {
    send.mockReset().mockResolvedValue(pending); close.mockReset(); localDelete.mockReset();
    useAnnexClientStore.setState({ sendAgentDeleteDurable: send, requestWorktreeStatus: vi.fn().mockResolvedValue({ isValid: true, uncommittedFiles: [], unpushedCommits: [], hasRemote: true }), satellites: [{ id: 'a', alias: 'Original host' }, { id: 'b', alias: 'New host' }] as never });
    useRemoteProjectStore.setState({ remoteAgents: { 'remote||a||agent': remoteAgent('a'), 'remote||b||agent': remoteAgent('b') } as never });
    useProjectStore.setState({ activeProjectId: null, projects: [] });
    useAgentStore.setState({ deleteDialogAgent: 'remote||a||agent', closeDeleteDialog: close, executeDelete: localDelete, agents: {} });
    window.clubhouse.annexClient.operationReceipt = vi.fn().mockResolvedValue({ ok: true, deleted: true, message: 'Deleted' });
  });
  it('keeps a deleted snapshot row queryable, then applies confirmed deletion to the original agent only', async () => {
    render(<DeleteAgentDialog />);
    fireEvent.click(await screen.findByRole('button', { name: 'Delete' }));
    await screen.findByText('Original operation pending');
    expect(screen.getByRole('button', { name: 'Delete' })).toBeDisabled();
    act(() => useRemoteProjectStore.getState().removeRemoteAgent('a', 'agent'));
    expect(screen.getByRole('button', { name: 'Check outcome' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Check outcome' }));
    await waitFor(() => expect(close).toHaveBeenCalledOnce());
    expect(send).toHaveBeenCalledExactlyOnceWith('a', 'project', 'agent', 'force', undefined);
    expect(window.clubhouse.annexClient.operationReceipt).toHaveBeenCalledExactlyOnceWith('a', 'intent');
    expect(useRemoteProjectStore.getState().remoteAgents['remote||b||agent']).toBeDefined();
    expect(localDelete).not.toHaveBeenCalled();
  });
  it('ignores a late successful deletion after the selected host changes', async () => {
    let finish!: (value: unknown) => void;
    send.mockImplementation(() => new Promise(resolve => { finish = resolve; }));
    render(<DeleteAgentDialog />);
    fireEvent.click(await screen.findByRole('button', { name: 'Delete' }));
    act(() => useAgentStore.setState({ deleteDialogAgent: 'remote||b||agent' }));
    await screen.findByText('Delete Agent b on New host?');
    await act(async () => { finish({ ok: true, deleted: true, message: 'Deleted' }); });
    expect(close).not.toHaveBeenCalled();
    expect(useRemoteProjectStore.getState().remoteAgents['remote||b||agent']).toBeDefined();
    expect(window.clubhouse.annexClient.operationReceipt).not.toHaveBeenCalled();
    expect(send).toHaveBeenCalledOnce();
  });
});
