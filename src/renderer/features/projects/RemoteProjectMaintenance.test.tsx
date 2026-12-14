import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import { RemoteProjectMaintenance } from './RemoteProjectMaintenance';

beforeEach(() => { window.clubhouse.annexClient.projectManagement = vi.fn(); window.clubhouse.agent.answerGrantRequest = vi.fn(); });
const mount = () => render(<RemoteProjectMaintenance machine="host" computer="Studio" projectId="p" disabled={false} onResetDone={vi.fn()} />);
it('saves only changed environment defaults and retries the exact human-reviewed request', async () => {
  vi.mocked(window.clubhouse.annexClient.projectManagement).mockResolvedValueOnce({ status: 'completed', computer: 'Studio', defaults: {
    agentDefaults: { instructions: 'Keep legacy instructions', sourceControlProvider: 'github' }, wrapper: null, catalog: [], defaultMcps: [], catalogSnapshot: null,
  } }).mockResolvedValueOnce({ status: 'needs_approval', computer: 'Studio', requestId: 'review' }).mockResolvedValueOnce({ status: 'completed', computer: 'Studio' });
  mount(); fireEvent.click(screen.getByRole('button', { name: 'Project defaults…' }));
  await waitFor(() => expect(screen.getByLabelText('Source control provider')).toHaveValue('github'));
  fireEvent.change(screen.getByLabelText('Command prefix'), { target: { value: 'devbox run --' } });
  fireEvent.click(screen.getByRole('button', { name: 'Save changed defaults' }));
  await screen.findByText(/Waiting for the host's human review/);
  expect(screen.queryByText('Completed on Studio.')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Retry after approval' })); await screen.findByText('Completed on Studio.');
  const calls = vi.mocked(window.clubhouse.annexClient.projectManagement).mock.calls;
  expect(calls[1]).toEqual(calls[2]);
  expect(calls[1]).toEqual(['host', 'save-defaults', { projectId: 'p', operationId: expect.any(String), patch: { agentDefaults: { commandPrefix: 'devbox run --' } } }]);
  expect(window.clubhouse.agent.answerGrantRequest).not.toHaveBeenCalled();
});
it('binds reset to the preview digest and exact typed project name', async () => {
  vi.mocked(window.clubhouse.annexClient.projectManagement).mockResolvedValueOnce({ status: 'completed', computer: 'Studio', reset: {
    projectId: 'p', projectName: 'Example', path: '/project', exists: true, files: ['agents.json'], totalFiles: 1, truncated: false, digest: 'reviewed-digest', effects: 'Permanently delete .clubhouse including agent records.',
  } }).mockResolvedValueOnce({ status: 'needs_approval', computer: 'Studio', requestId: 'review' });
  mount(); fireEvent.click(screen.getByRole('button', { name: 'Reset project…' }));
  await screen.findByText('agents.json');
  const reset = screen.getByRole('button', { name: 'Delete .clubhouse/ and close' });
  expect(reset).toBeDisabled();
  fireEvent.change(screen.getByLabelText('Project name confirmation'), { target: { value: 'Example' } }); fireEvent.click(reset);
  await screen.findByText(/Waiting for the host's human review/);
  expect(window.clubhouse.annexClient.projectManagement).toHaveBeenLastCalledWith('host', 'reset', { projectId: 'p', confirmName: 'Example', expectedDigest: 'reviewed-digest', operationId: expect.any(String) });
  expect(screen.queryByText('Completed on Studio.')).toBeNull();
});
it('shows older-host unavailability and disables effects', async () => {
  vi.mocked(window.clubhouse.annexClient.projectManagement).mockResolvedValue({ status: 'unavailable', computer: 'Studio', message: 'Not available on Studio (older version).' });
  mount(); fireEvent.click(screen.getByRole('button', { name: 'Project defaults…' }));
  await screen.findByText('Not available on Studio (older version).');
  await waitFor(() => expect(screen.getByRole('button', { name: 'Save changed defaults' })).toBeDisabled());
});

const resetPreview = { projectId: 'p', projectName: 'Example', path: '/project', exists: true, files: ['agents.json'], totalFiles: 1, truncated: false, digest: 'reviewed-digest', effects: 'Permanently delete .clubhouse.' };
const defaultsRead = { status: 'completed' as const, computer: 'Studio', defaults: { agentDefaults: { sourceControlProvider: 'github' as const }, wrapper: null, catalog: [], defaultMcps: [], catalogSnapshot: null } };
const calls = () => vi.mocked(window.clubhouse.annexClient.projectManagement).mock.calls;
it('holds a defaults save after a lost reply until reload, and then uses a new operation id', async () => {
  vi.mocked(window.clubhouse.annexClient.projectManagement).mockResolvedValueOnce(defaultsRead).mockRejectedValueOnce(new Error('lost')).mockResolvedValueOnce(defaultsRead).mockResolvedValueOnce({ status: 'completed', computer: 'Studio' });
  mount(); fireEvent.click(screen.getByRole('button', { name: 'Project defaults…' }));
  await waitFor(() => expect(screen.getByLabelText('Command prefix')).toBeInTheDocument());
  fireEvent.change(screen.getByLabelText('Command prefix'), { target: { value: 'one' } });
  fireEvent.click(screen.getByRole('button', { name: 'Save changed defaults' }));
  await screen.findByText(/No confirmed result from Studio/);
  const lostId = calls()[1][2].operationId;
  expect(screen.getByRole('button', { name: 'Save changed defaults' })).toBeDisabled();
  expect(screen.getByLabelText('Command prefix')).toBeDisabled();
  fireEvent.click(screen.getByRole('button', { name: 'Save changed defaults' }));
  expect(calls()).toHaveLength(2);
  fireEvent.click(screen.getByRole('button', { name: 'Reload defaults' }));
  await waitFor(() => expect(screen.getByLabelText('Command prefix')).not.toBeDisabled());
  fireEvent.change(screen.getByLabelText('Command prefix'), { target: { value: 'two' } });
  fireEvent.click(screen.getByRole('button', { name: 'Save changed defaults' }));
  await screen.findByText('Completed on Studio.');
  expect(calls()[3][2].operationId).not.toBe(lostId);
  expect(calls()[3][2].patch).toEqual({ agentDefaults: { commandPrefix: 'two' } });
});
it('holds a reset after a lost reply and marks the preview stale when the reload fails', async () => {
  vi.mocked(window.clubhouse.annexClient.projectManagement).mockResolvedValueOnce({ status: 'completed', computer: 'Studio', reset: resetPreview }).mockRejectedValueOnce(new Error('lost')).mockRejectedValueOnce(new Error('down'));
  mount(); fireEvent.click(screen.getByRole('button', { name: 'Reset project…' }));
  await screen.findByText('agents.json');
  fireEvent.change(screen.getByLabelText('Project name confirmation'), { target: { value: 'Example' } });
  fireEvent.click(screen.getByRole('button', { name: 'Delete .clubhouse/ and close' }));
  await screen.findByText(/No confirmed result from Studio/);
  expect(screen.getByRole('button', { name: 'Delete .clubhouse/ and close' })).toBeDisabled();
  fireEvent.click(screen.getByRole('button', { name: 'Reload preview' }));
  await screen.findByText(/Could not read reset on Studio/);
  expect(screen.queryByText('agents.json')).toBeNull();
  expect(screen.queryByLabelText('Project name confirmation')).toBeNull();
  expect(screen.getByRole('button', { name: 'Delete .clubhouse/ and close' })).toBeDisabled();
  expect(calls()).toHaveLength(3);
});
it('retries the exact submitted reset bytes after approval', async () => {
  vi.mocked(window.clubhouse.annexClient.projectManagement).mockResolvedValueOnce({ status: 'completed', computer: 'Studio', reset: resetPreview }).mockResolvedValueOnce({ status: 'needs_approval', computer: 'Studio', requestId: 'r' }).mockResolvedValueOnce({ status: 'completed', computer: 'Studio' });
  mount(); fireEvent.click(screen.getByRole('button', { name: 'Reset project…' }));
  await screen.findByText('agents.json');
  fireEvent.change(screen.getByLabelText('Project name confirmation'), { target: { value: 'Example' } });
  fireEvent.click(screen.getByRole('button', { name: 'Delete .clubhouse/ and close' }));
  await screen.findByText(/Waiting for the host's human review/);
  fireEvent.click(screen.getByRole('button', { name: 'Retry after approval' }));
  await screen.findByText('Completed on Studio.');
  expect(JSON.stringify(calls()[2])).toBe(JSON.stringify(calls()[1]));
});
it('uses one operation id for a refused save and a new one for the corrected request', async () => {
  vi.mocked(window.clubhouse.annexClient.projectManagement).mockResolvedValueOnce(defaultsRead).mockResolvedValueOnce({ status: 'refused', computer: 'Studio', message: 'No.' }).mockResolvedValueOnce({ status: 'completed', computer: 'Studio' });
  mount(); fireEvent.click(screen.getByRole('button', { name: 'Project defaults…' }));
  await waitFor(() => expect(screen.getByLabelText('Command prefix')).toBeInTheDocument());
  fireEvent.change(screen.getByLabelText('Command prefix'), { target: { value: 'one' } });
  fireEvent.click(screen.getByRole('button', { name: 'Save changed defaults' }));
  await screen.findByText('No.');
  fireEvent.change(screen.getByLabelText('Command prefix'), { target: { value: 'two' } });
  fireEvent.click(screen.getByRole('button', { name: 'Save changed defaults' }));
  await screen.findByText('Completed on Studio.');
  expect(calls()[2][2].operationId).not.toBe(calls()[1][2].operationId);
});
it('toggles helper auto-selection via switch and saves with a primary button', async () => {
  vi.mocked(window.clubhouse.annexClient.projectManagement)
    .mockResolvedValueOnce(defaultsRead)
    .mockResolvedValueOnce({ status: 'completed', computer: 'Studio' });
  mount();
  fireEvent.click(screen.getByRole('button', { name: 'Project defaults…' }));
  const toggle = await screen.findByRole('switch', { name: 'Stop automatic helper selection in this project' });
  expect(toggle).toHaveAttribute('aria-checked', 'false');
  const save = screen.getByRole('button', { name: 'Save changed defaults' });
  expect(save).toHaveAttribute('data-kind', 'primary');
  expect(save).toBeDisabled();
  fireEvent.click(toggle);
  expect(toggle).toHaveAttribute('aria-checked', 'true');
  expect(save).not.toBeDisabled();
  fireEvent.click(save);
  await screen.findByText('Completed on Studio.');
  expect(calls()[1][2].patch).toEqual({ agentDefaults: { helperAuto: 'off' } });
});
