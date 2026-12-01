import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import { RemoteProjectDialog } from './RemoteProjectDialog';
const computers = [{ id: 'host', alias: 'Studio' }];
beforeEach(() => { window.clubhouse.annexClient.projectManagement = vi.fn(); });
it('typed-path add waits for approval and retries the exact request without claiming completion', async () => {
  vi.mocked(window.clubhouse.annexClient.projectManagement).mockResolvedValueOnce({ status: 'needs_approval', computer: 'Studio', requestId: 'review', message: 'Review in Needs you.' }).mockResolvedValueOnce({ status: 'completed', computer: 'Studio' });
  render(<RemoteProjectDialog mode="add" computers={computers} onDismiss={vi.fn()} />);
  fireEvent.change(screen.getByLabelText('Absolute folder path'), { target: { value: '/chosen/on/host' } });
  fireEvent.click(screen.getByRole('button', { name: 'Add project' }));
  await screen.findByText(/Waiting for a human answer/); expect(screen.queryByText('Completed on Studio.')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Retry after approval' })); await screen.findByText('Completed on Studio.');
  const calls = vi.mocked(window.clubhouse.annexClient.projectManagement).mock.calls;
  expect(calls[0]).toEqual(calls[1]); expect(calls[0][0]).toBe('host'); expect(calls[0][2].path).toBe('/chosen/on/host');
});
it('shows older-peer unavailability rather than an inert settings form', async () => {
  vi.mocked(window.clubhouse.annexClient.projectManagement).mockResolvedValue({ status: 'unavailable', computer: 'Studio', message: 'Not available on Studio (older version).' });
  render(<RemoteProjectDialog mode="settings" computers={computers} initialMachine="host" projectId="remote-project" onDismiss={vi.fn()} />);
  await screen.findByText('Not available on Studio (older version).'); expect(screen.queryByRole('button', { name: 'Save settings' })).toBeNull();
});
it('previews close and reports a host refusal without removing a local project', async () => {
  vi.mocked(window.clubhouse.annexClient.projectManagement).mockResolvedValueOnce({ status: 'completed', computer: 'Studio', preview: { agents: [{ id: 'a', state: 'running' }] } }).mockResolvedValueOnce({ status: 'refused', computer: 'Studio', reason: 'agents_awake', message: 'Stop the running agents.' });
  render(<RemoteProjectDialog mode="close" computers={computers} initialMachine="host" projectId="p" onDismiss={vi.fn()} />);
  await waitFor(() => expect(screen.getByRole('button', { name: 'Close project' })).not.toBeDisabled());
  fireEvent.click(screen.getByRole('button', { name: 'Close project' })); await screen.findByText('Stop the running agents.');
  expect(window.clubhouse.annexClient.projectManagement).toHaveBeenLastCalledWith('host', 'close', expect.objectContaining({ projectId: 'p' }));
  expect(screen.queryByText('Completed on Studio.')).toBeNull();
});
