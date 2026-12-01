import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { MobileHelperRequest } from '../../../shared/mobile-control';
import { useAnnexClientStore } from '../../stores/annexClientStore';
import { RemoteHelperRequests } from './RemoteHelperRequests';

const start: MobileHelperRequest = { requestId: 'start-1', kind: 'start', projectId: 'p', requester: { agentId: 'lead', name: 'Host lead' }, helper: { agentId: null, name: 'New helper' }, requestedAt: '2026-12-01T00:00:00Z', expiresAt: null, summary: 'Start New helper', start: { task: 'Review the patch', persona: null, model: null, access: null, branchFrom: null } };
function setup(request = start, connected = true) {
  useAnnexClientStore.setState({ satellites: [{ id: 'host', alias: 'Office Mac', state: connected ? 'connected' : 'disconnected', snapshot: { helperRequests: [request] } } as never] });
  return render(<RemoteHelperRequests satelliteId="host" requesterId="lead" />);
}

describe('remote helper human answers', () => {
  beforeEach(() => { window.clubhouse.annexClient.helperAnswer = vi.fn(); window.clubhouse.annexClient.chatCommand = vi.fn(); });
  it('keeps the request until the host confirms approval', async () => {
    let resolve!: (value: unknown) => void;
    vi.mocked(window.clubhouse.annexClient.helperAnswer).mockImplementation(() => new Promise((done) => { resolve = done; }));
    setup();
    fireEvent.click(screen.getByRole('button', { name: 'Approve start' }));
    expect(screen.getByText('Start New helper')).toBeInTheDocument();
    await act(async () => resolve({ status: 'completed', result: { approved: true } }));
    await waitFor(() => expect(screen.queryByText('Start New helper')).not.toBeInTheDocument());
    expect(window.clubhouse.annexClient.helperAnswer).toHaveBeenCalledWith('host', 'start-1', 'approve', undefined);
    expect(window.clubhouse.annexClient.chatCommand).not.toHaveBeenCalled();
  });
  it.each(['failed', 'rejected', 'transport'])('preserves a request and shows a %s refusal', async (status) => {
    if (status === 'transport') vi.mocked(window.clubhouse.annexClient.helperAnswer).mockRejectedValue(new Error('Disconnected'));
    else vi.mocked(window.clubhouse.annexClient.helperAnswer).mockResolvedValue({ status, error: { message: 'Request already answered' } });
    setup();
    fireEvent.click(screen.getByRole('button', { name: 'Approve start' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(status === 'transport' ? 'Disconnected' : 'Request already answered');
    expect(screen.getByText('Start New helper')).toBeInTheDocument();
  });
  it('declines through the selected host and waits for its receipt', async () => {
    vi.mocked(window.clubhouse.annexClient.helperAnswer).mockResolvedValue({ status: 'completed' });
    setup();
    fireEvent.click(screen.getByRole('button', { name: 'Decline' }));
    await waitFor(() => expect(screen.queryByText('Start New helper')).not.toBeInTheDocument());
    expect(window.clubhouse.annexClient.helperAnswer).toHaveBeenCalledWith('host', 'start-1', 'decline', undefined);
  });
  it('requires the explicit Dispose anyway click before sending force', async () => {
    vi.mocked(window.clubhouse.annexClient.helperAnswer).mockResolvedValue({ status: 'completed' });
    setup({ ...start, kind: 'dispose', summary: 'Dispose New helper', dispose: { uncommittedFiles: 1, unpushedCommits: 0, unmergedCommits: 0, checkError: null, forceRequested: false, workAtRisk: true, canDispose: true } });
    fireEvent.click(screen.getByRole('button', { name: 'Approve disposal' }));
    expect(window.clubhouse.annexClient.helperAnswer).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Dispose anyway' }));
    await waitFor(() => expect(window.clubhouse.annexClient.helperAnswer).toHaveBeenCalledWith('host', 'start-1', 'approve', true));
  });
  it('keeps host check failures and offline answers blocked', () => {
    setup({ ...start, kind: 'dispose', dispose: { uncommittedFiles: 0, unpushedCommits: 0, unmergedCommits: null, checkError: 'Work could not be checked', forceRequested: false, workAtRisk: false, canDispose: false } }, false);
    expect(screen.getByText('Work could not be checked')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Approve disposal' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Decline' })).toBeDisabled();
    expect(window.clubhouse.annexClient.helperAnswer).not.toHaveBeenCalled();
  });
});
