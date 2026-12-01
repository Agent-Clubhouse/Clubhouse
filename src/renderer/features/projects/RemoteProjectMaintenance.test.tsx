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
