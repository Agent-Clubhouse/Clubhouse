import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import { RemoteProjectDialog } from './RemoteProjectDialog';
import { REMOTE_PROJECT_ICON_MAX_BYTES } from '../../../shared/remote-project-management';
const computers = [{ id: 'host', alias: 'Studio' }];
beforeEach(() => { window.clubhouse.annexClient.projectManagement = vi.fn(); });
it('states the actual icon cap before uploading a file that cannot fit the host body limit', async () => {
  vi.mocked(window.clubhouse.annexClient.projectManagement).mockResolvedValueOnce({ status: 'completed', computer: 'Studio', project: { id: 'p', name: 'Alpha', path: '/projects/alpha' } });
  render(<RemoteProjectDialog mode="settings" computers={computers} initialMachine="host" projectId="p" onDismiss={vi.fn()} />);
  await screen.findByDisplayValue('Alpha');
  fireEvent.change(screen.getByLabelText('Icon'), { target: { files: [new File([new Uint8Array(REMOTE_PROJECT_ICON_MAX_BYTES + 1)], 'large.png', { type: 'image/png' })] } });
  await screen.findByText('Choose an image up to 700 KiB.');
  expect(window.clubhouse.annexClient.projectManagement).toHaveBeenCalledOnce();
});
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

it.each(['name', 'CLI', 'color'] as const)('sends only the changed %s setting and preserves an unset color', async changed => {
  vi.mocked(window.clubhouse.annexClient.projectManagement).mockResolvedValueOnce({
    status: 'completed', computer: 'Studio', project: { id: 'p', name: 'Alpha', path: '/projects/alpha' },
    orchestrators: [{ id: 'claude-code', name: 'Claude Code' }],
  }).mockResolvedValueOnce({ status: 'completed', computer: 'Studio' });
  render(<RemoteProjectDialog mode="settings" computers={computers} initialMachine="host" projectId="p" onDismiss={vi.fn()} />);
  await screen.findByDisplayValue('Alpha');
  let expected: Record<string, string>;
  if (changed === 'name') {
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Renamed' } }); expected = { displayName: 'Renamed' };
  } else if (changed === 'CLI') {
    fireEvent.change(screen.getByLabelText('CLI'), { target: { value: 'claude-code' } }); expected = { orchestrator: 'claude-code' };
  } else {
    expect(screen.getByRole('button', { name: 'Indigo' })).toHaveAttribute('aria-pressed', 'true');
    fireEvent.click(screen.getByRole('button', { name: 'Emerald' })); expected = { color: 'emerald' };
  }
  fireEvent.click(screen.getByRole('button', { name: 'Save settings' }));
  await screen.findByText('Completed on Studio.');
  expect(window.clubhouse.annexClient.projectManagement).toHaveBeenLastCalledWith('host', 'update', { projectId: 'p', operationId: expect.any(String), ...expected });
});
