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

const settingsHost = { status: 'completed' as const, computer: 'Studio', project: { id: 'p', name: 'Alpha', path: '/projects/alpha' } };
const calls = () => vi.mocked(window.clubhouse.annexClient.projectManagement).mock.calls;
it('holds Save after a lost reply until the host is checked, then sends the changed form under a new id', async () => {
  vi.mocked(window.clubhouse.annexClient.projectManagement).mockResolvedValueOnce(settingsHost).mockRejectedValueOnce(new Error('socket closed'))
    .mockResolvedValueOnce({ ...settingsHost, project: { ...settingsHost.project, displayName: 'Renamed' } }).mockResolvedValueOnce({ status: 'completed', computer: 'Studio' });
  render(<RemoteProjectDialog mode="settings" computers={computers} initialMachine="host" projectId="p" onDismiss={vi.fn()} />);
  await screen.findByDisplayValue('Alpha');
  fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Renamed' } });
  fireEvent.click(screen.getByRole('button', { name: 'Save settings' }));
  await screen.findByText(/No confirmed result from Studio/);
  const lostId = calls()[1][2].operationId;
  expect(screen.getByRole('button', { name: 'Save settings' })).toBeDisabled();
  expect(screen.getByLabelText('Name')).toBeDisabled();
  fireEvent.click(screen.getByRole('button', { name: 'Save settings' }));
  expect(calls()).toHaveLength(2);
  fireEvent.click(screen.getByRole('button', { name: 'Check Studio' }));
  await waitFor(() => expect(screen.getByLabelText('Name')).not.toBeDisabled());
  expect(calls()[2]).toEqual(['host', 'settings', { projectId: 'p' }]);
  fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Another' } });
  fireEvent.click(screen.getByRole('button', { name: 'Save settings' }));
  await screen.findByText('Completed on Studio.');
  expect(calls()[3][2]).toEqual({ projectId: 'p', operationId: expect.any(String), displayName: 'Another' });
  expect(calls()[3][2].operationId).not.toBe(lostId);
});
it('keeps Save held when the check itself fails', async () => {
  vi.mocked(window.clubhouse.annexClient.projectManagement).mockResolvedValueOnce(settingsHost).mockRejectedValueOnce(new Error('lost')).mockRejectedValueOnce(new Error('still down'));
  render(<RemoteProjectDialog mode="settings" computers={computers} initialMachine="host" projectId="p" onDismiss={vi.fn()} />);
  await screen.findByDisplayValue('Alpha');
  fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Renamed' } });
  fireEvent.click(screen.getByRole('button', { name: 'Save settings' }));
  await screen.findByText(/No confirmed result from Studio/);
  fireEvent.click(screen.getByRole('button', { name: 'Check Studio' }));
  await screen.findByText(/Could not read projects on Studio/);
  expect(screen.getByLabelText('Name')).toBeDisabled();
  expect(screen.queryByLabelText('CLI')).toBeNull();
  expect(screen.getByRole('button', { name: 'Save settings' })).toBeDisabled();
  expect(screen.getByRole('button', { name: 'Check Studio' })).toBeInTheDocument();
});
it('holds an unconfirmed add and sends the next one under a new id', async () => {
  vi.mocked(window.clubhouse.annexClient.projectManagement).mockRejectedValueOnce(new Error('lost')).mockResolvedValueOnce({ status: 'completed', computer: 'Studio' });
  render(<RemoteProjectDialog mode="add" computers={computers} onDismiss={vi.fn()} />);
  fireEvent.change(screen.getByLabelText('Absolute folder path'), { target: { value: '/one' } });
  fireEvent.click(screen.getByRole('button', { name: 'Add project' }));
  await screen.findByText(/No confirmed result from Studio/);
  expect(screen.getByRole('button', { name: 'Add project' })).toBeDisabled();
  expect(screen.getByLabelText('Absolute folder path')).toBeDisabled();
  fireEvent.click(screen.getByRole('button', { name: 'Start a new request' }));
  fireEvent.change(screen.getByLabelText('Absolute folder path'), { target: { value: '/two' } });
  fireEvent.click(screen.getByRole('button', { name: 'Add project' }));
  await screen.findByText('Completed on Studio.');
  expect(calls()[1][2].path).toBe('/two');
  expect(calls()[1][2].operationId).not.toBe(calls()[0][2].operationId);
});
it('treats a host indeterminate answer like a lost reply', async () => {
  vi.mocked(window.clubhouse.annexClient.projectManagement).mockResolvedValueOnce({ status: 'indeterminate', computer: 'Studio', message: 'Unknown.' });
  render(<RemoteProjectDialog mode="add" computers={computers} onDismiss={vi.fn()} />);
  fireEvent.change(screen.getByLabelText('Absolute folder path'), { target: { value: '/one' } });
  fireEvent.click(screen.getByRole('button', { name: 'Add project' }));
  await screen.findByText('Unknown.');
  expect(screen.getByRole('button', { name: 'Add project' })).toBeDisabled();
});
it('uses a new id for corrected input after a refusal', async () => {
  vi.mocked(window.clubhouse.annexClient.projectManagement).mockResolvedValueOnce({ status: 'refused', computer: 'Studio', message: 'Not a folder.' }).mockResolvedValueOnce({ status: 'completed', computer: 'Studio' });
  render(<RemoteProjectDialog mode="add" computers={computers} onDismiss={vi.fn()} />);
  fireEvent.change(screen.getByLabelText('Absolute folder path'), { target: { value: '/one' } });
  fireEvent.click(screen.getByRole('button', { name: 'Add project' }));
  await screen.findByText('Not a folder.');
  fireEvent.change(screen.getByLabelText('Absolute folder path'), { target: { value: '/two' } });
  fireEvent.click(screen.getByRole('button', { name: 'Add project' }));
  await screen.findByText('Completed on Studio.');
  expect(calls()[1][2].path).toBe('/two');
  expect(calls()[1][2].operationId).not.toBe(calls()[0][2].operationId);
});
it('retries the exact submitted bytes after approval', async () => {
  vi.mocked(window.clubhouse.annexClient.projectManagement).mockResolvedValueOnce({ status: 'needs_approval', computer: 'Studio', requestId: 'r' }).mockResolvedValueOnce({ status: 'completed', computer: 'Studio' });
  render(<RemoteProjectDialog mode="add" computers={computers} onDismiss={vi.fn()} />);
  fireEvent.change(screen.getByLabelText('Absolute folder path'), { target: { value: '/one' } });
  fireEvent.click(screen.getByRole('button', { name: 'Add project' }));
  await screen.findByText(/Waiting for a human answer/);
  expect(screen.getByLabelText('Absolute folder path')).toBeDisabled();
  fireEvent.click(screen.getByRole('button', { name: 'Retry after approval' }));
  await screen.findByText('Completed on Studio.');
  expect(JSON.stringify(calls()[1])).toBe(JSON.stringify(calls()[0]));
});
it('closes on Escape when idle and blocks Escape while busy', async () => {
  let resolveSend!: (value: { status: 'completed'; computer: string }) => void;
  vi.mocked(window.clubhouse.annexClient.projectManagement).mockImplementationOnce(
    () => new Promise(resolve => { resolveSend = resolve; }),
  );
  const onDismiss = vi.fn();
  render(<RemoteProjectDialog mode="add" computers={computers} onDismiss={onDismiss} />);
  expect(screen.getByRole('dialog', { name: 'Add project on Studio' })).toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'Add project' })).toHaveAttribute('data-kind', 'primary');

  fireEvent.keyDown(document, { key: 'Escape' });
  expect(onDismiss).toHaveBeenCalledTimes(1);

  fireEvent.change(screen.getByLabelText('Absolute folder path'), { target: { value: '/chosen/on/host' } });
  fireEvent.click(screen.getByRole('button', { name: 'Add project' }));
  await screen.findByText('Waiting for Studio…');
  fireEvent.keyDown(document, { key: 'Escape' });
  expect(onDismiss).toHaveBeenCalledTimes(1);

  resolveSend({ status: 'completed', computer: 'Studio' });
  await screen.findByText('Completed on Studio.');
  fireEvent.keyDown(document, { key: 'Escape' });
  expect(onDismiss).toHaveBeenCalledTimes(2);
});
it('uses danger-solid for close confirmation and shared Tooltip without native title on color swatches', async () => {
  vi.mocked(window.clubhouse.annexClient.projectManagement)
    .mockResolvedValueOnce({ status: 'completed', computer: 'Studio', preview: {} })
    .mockResolvedValueOnce(settingsHost);
  const { unmount } = render(<RemoteProjectDialog mode="close" computers={computers} initialMachine="host" projectId="p" onDismiss={vi.fn()} />);
  expect(screen.getByRole('dialog', { name: 'Close project on Studio' })).toBeInTheDocument();
  await waitFor(() => expect(screen.getByRole('button', { name: 'Close project' })).not.toBeDisabled());
  expect(screen.getByRole('button', { name: 'Close project' })).toHaveAttribute('data-kind', 'danger-solid');
  unmount();

  render(<RemoteProjectDialog mode="settings" computers={computers} initialMachine="host" projectId="p" onDismiss={vi.fn()} />);
  await screen.findByDisplayValue('Alpha');
  expect(screen.getByRole('button', { name: 'Indigo' })).not.toHaveAttribute('title');
  expect(screen.getByRole('button', { name: 'Remove icon' })).toHaveAttribute('data-kind', 'quiet');
});

it('asks before Escape drops a typed path, and Keep editing keeps it', async () => {
  const onDismiss = vi.fn();
  render(<RemoteProjectDialog mode="add" computers={computers} onDismiss={onDismiss} />);
  fireEvent.change(screen.getByLabelText('Absolute folder path'), { target: { value: '/typed/on/host' } });
  fireEvent.keyDown(document, { key: 'Escape' });
  expect(onDismiss).not.toHaveBeenCalled();
  fireEvent.click(await screen.findByRole('button', { name: 'Keep editing' }));
  expect(screen.getByLabelText('Absolute folder path')).toHaveValue('/typed/on/host');
  fireEvent.click(screen.getByRole('button', { name: 'Done' }));
  fireEvent.click(await screen.findByRole('button', { name: 'Discard changes' }));
  expect(onDismiss).toHaveBeenCalledTimes(1);
});
