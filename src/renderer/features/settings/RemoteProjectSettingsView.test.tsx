import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { RemoteProjectSettingsView } from './RemoteProjectSettingsView';
import { useRemoteProjectStore } from '../../stores/remoteProjectStore';
import { useAnnexClientStore } from '../../stores/annexClientStore';

describe('RemoteProjectSettingsView reset without closing (#4675)', () => {
  beforeEach(() => {
    useAnnexClientStore.setState({
      satellites: [
        { id: 'host', alias: 'Studio', fingerprint: 'host', state: 'connected', connectionGeneration: 1 } as never,
      ],
    });
    useRemoteProjectStore.setState({
      satelliteProjects: {
        host: [
          {
            id: 'remote||host||proj-1',
            name: 'Alpha',
            displayName: 'Alpha Display',
            path: '/studio/alpha',
            remote: true,
            satelliteId: 'host',
            satelliteName: 'Studio',
          } as never,
        ],
      },
    });
    window.clubhouse.annexClient.projectManagement = vi.fn(async (_machine, operation) => {
      if (operation === 'settings') {
        return {
          status: 'completed' as const,
          computer: 'Studio',
          project: { id: 'proj-1', name: 'Alpha', displayName: 'Alpha Display', path: '/studio/alpha', color: 'indigo' },
          orchestrators: [{ id: 'claude-code', name: 'Claude Code' }],
        };
      }
      return { status: 'completed' as const, computer: 'Studio' };
    });
    window.clubhouse.annexClient.handoffPolicyRead = vi.fn(async () => ({
      bounds: { totalBytes: 1024 ** 3, perFileBytes: 256 * 1024 ** 2, maxFiles: 10000 },
      notSecretPaths: [],
      historyActionIds: [],
      intent: { id: 'intent-1', projectId: 'proj-1', revision: 'rev-1' },
    }) as never);
    window.clubhouse.annexClient.projectClubhouseFiles = vi.fn(async () => ['agents.json', 'settings.json']);
    window.clubhouse.annexClient.projectReset = vi.fn(async () => true);
  });

  it('requires typing exact project name and resets .clubhouse without closing the project', async () => {
    render(
      <RemoteProjectSettingsView
        projectId="remote||host||proj-1"
        subPage="project"
        hostName="Studio"
        connected={true}
      />,
    );

    const openButton = await screen.findByRole('button', { name: 'Reset .clubhouse (keep open)…' });
    fireEvent.click(openButton);

    await screen.findByText('agents.json');
    expect(window.clubhouse.annexClient.projectClubhouseFiles).toHaveBeenCalledWith('host', 'proj-1');
    expect(screen.getByRole('dialog', { name: 'Reset .clubhouse on Studio' })).toBeInTheDocument();
    expect(screen.getByText('Permanently delete .clubhouse on Studio (including agents, their worktrees and any uncommitted work in them, canvases, saved connections and settings). The project remains open and other files stay.')).toBeInTheDocument();

    const confirmBtn = screen.getByRole('button', { name: 'Delete .clubhouse/ (keep open)' });
    expect(confirmBtn).toBeDisabled();

    // Wrong text keeps button disabled.
    const input = screen.getByLabelText(/Type Alpha Display to confirm/);
    fireEvent.change(input, { target: { value: 'Alpha' } });
    expect(confirmBtn).toBeDisabled();

    // Exact project displayName enables button and sends projectReset without closing.
    fireEvent.change(input, { target: { value: 'Alpha Display' } });
    expect(confirmBtn).toBeEnabled();
    fireEvent.click(confirmBtn);

    await waitFor(() => {
      expect(window.clubhouse.annexClient.projectReset).toHaveBeenCalledWith('host', 'proj-1', 'Alpha Display');
    });
    expect(await screen.findByText('Reset .clubhouse on Studio. The project remains open.')).toBeInTheDocument();
  });

  it.each([
    ['returns false', async () => false],
    ['rejects', async () => { throw new Error('private path'); }],
  ])('stays open and reloads files when remote reset %s', async (_result, projectReset) => {
    window.clubhouse.annexClient.projectReset = vi.fn(projectReset);
    window.clubhouse.annexClient.projectClubhouseFiles = vi.fn()
      .mockResolvedValueOnce(['agents.json', 'settings.json'])
      .mockResolvedValue(['settings.json']);

    render(
      <RemoteProjectSettingsView
        projectId="remote||host||proj-1"
        subPage="project"
        hostName="Studio"
        connected={true}
      />,
    );

    fireEvent.click(await screen.findByRole('button', { name: 'Reset .clubhouse (keep open)…' }));
    await screen.findByText('agents.json');

    fireEvent.change(screen.getByLabelText(/Type Alpha Display to confirm/), { target: { value: 'Alpha Display' } });
    fireEvent.click(screen.getByRole('button', { name: 'Delete .clubhouse/ (keep open)' }));

    expect(await screen.findByText("Couldn't delete .clubhouse on Studio. Some files may already be deleted.")).toBeInTheDocument();
    expect(screen.getByText('Files left in .clubhouse/')).toBeInTheDocument();
    expect(screen.getByText('settings.json')).toBeInTheDocument();
  });
});

describe('RemoteProjectSettingsView retry holds (#5339)', () => {
  const host = { status: 'completed' as const, computer: 'Studio', project: { id: 'proj-1', name: 'Alpha', displayName: 'Alpha Display', path: '/studio/alpha', color: 'indigo' }, orchestrators: [{ id: 'claude-code', name: 'Claude Code' }] };
  const calls = () => vi.mocked(window.clubhouse.annexClient.projectManagement).mock.calls;
  const renderView = () => render(<RemoteProjectSettingsView projectId="remote||host||proj-1" subPage="project" hostName="Studio" connected={true} />);
  const rename = (value: string) => fireEvent.change(screen.getByLabelText('Project name'), { target: { value } });
  const save = () => fireEvent.click(screen.getByRole('button', { name: 'Save settings' }));

  beforeEach(() => {
    useAnnexClientStore.setState({ satellites: [{ id: 'host', alias: 'Studio', fingerprint: 'host', state: 'connected', connectionGeneration: 1 } as never] });
    useRemoteProjectStore.setState({ satelliteProjects: { host: [{ id: 'remote||host||proj-1', name: 'Alpha', displayName: 'Alpha Display', path: '/studio/alpha', remote: true, satelliteId: 'host', satelliteName: 'Studio' } as never] } });
    window.clubhouse.annexClient.handoffPolicyRead = vi.fn(async () => ({ bounds: { totalBytes: 1024 ** 3, perFileBytes: 256 * 1024 ** 2, maxFiles: 10000 }, notSecretPaths: [], historyActionIds: [], intent: { id: 'intent-1', projectId: 'proj-1', revision: 'rev-1' } }) as never);
    // Default read answer for refreshes the test does not script; scripted Once answers take precedence.
    window.clubhouse.annexClient.projectManagement = vi.fn().mockResolvedValue(host);
  });

  it('holds Save after a lost reply until a host read checks, then sends changed input under a new id', async () => {
    vi.mocked(window.clubhouse.annexClient.projectManagement).mockResolvedValueOnce(host).mockRejectedValueOnce(new Error('socket closed'))
      .mockResolvedValueOnce({ ...host, project: { ...host.project, displayName: 'Renamed' } }).mockResolvedValueOnce({ status: 'completed', computer: 'Studio' });
    renderView();
    await screen.findByDisplayValue('Alpha Display');
    rename('Renamed');
    save();
    await screen.findByText(/No confirmed result from Studio/);
    const lostId = calls()[1][2].operationId;
    expect(screen.getByRole('button', { name: 'Save settings' })).toBeDisabled();
    expect(screen.getByLabelText('Project name')).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'Save settings' }));
    expect(calls()).toHaveLength(2);
    fireEvent.click(screen.getByRole('button', { name: 'Check Studio' }));
    await waitFor(() => expect(screen.getByLabelText('Project name')).not.toBeDisabled());
    expect(calls()[2]).toEqual(['host', 'settings', { projectId: 'proj-1' }]);
    rename('Another');
    save();
    await screen.findByText('Saved on Studio.');
    expect(calls()[3][2]).toEqual({ projectId: 'proj-1', operationId: expect.any(String), displayName: 'Another' });
    expect(calls()[3][2].operationId).not.toBe(lostId);
  });

  it('keeps Save held when the check itself fails', async () => {
    vi.mocked(window.clubhouse.annexClient.projectManagement).mockResolvedValueOnce(host).mockRejectedValueOnce(new Error('lost')).mockRejectedValueOnce(new Error('still down'));
    renderView();
    await screen.findByDisplayValue('Alpha Display');
    rename('Renamed');
    save();
    await screen.findByText(/No confirmed result from Studio/);
    fireEvent.click(screen.getByRole('button', { name: 'Check Studio' }));
    await screen.findByText(/Could not read projects on Studio/);
    expect(screen.getByRole('button', { name: 'Check Studio' })).toBeEnabled();
    expect(screen.queryByLabelText('Project name')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Save settings' })).toBeNull();
    expect(calls()).toHaveLength(3);
  });

  it('treats a host indeterminate answer like a lost reply', async () => {
    vi.mocked(window.clubhouse.annexClient.projectManagement).mockResolvedValueOnce(host).mockResolvedValueOnce({ status: 'indeterminate', computer: 'Studio', message: 'Unknown.' });
    renderView();
    await screen.findByDisplayValue('Alpha Display');
    rename('Renamed');
    save();
    await screen.findByText('Unknown.');
    expect(screen.getByRole('button', { name: 'Save settings' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Check Studio' })).toBeInTheDocument();
  });

  it('uses a new id for corrected input after a refusal', async () => {
    vi.mocked(window.clubhouse.annexClient.projectManagement).mockResolvedValueOnce(host).mockResolvedValueOnce({ status: 'refused', computer: 'Studio', message: 'Name rejected.' }).mockResolvedValueOnce({ status: 'completed', computer: 'Studio' });
    renderView();
    await screen.findByDisplayValue('Alpha Display');
    rename('Bad');
    save();
    await screen.findByText('Name rejected.');
    rename('Good');
    save();
    await screen.findByText('Saved on Studio.');
    expect(calls()[2][2].displayName).toBe('Good');
    expect(calls()[2][2].operationId).not.toBe(calls()[1][2].operationId);
  });

  it('retries the exact submitted request after approval and locks the form meanwhile', async () => {
    vi.mocked(window.clubhouse.annexClient.projectManagement).mockResolvedValueOnce(host).mockResolvedValueOnce({ status: 'needs_approval', computer: 'Studio', requestId: 'r' }).mockResolvedValueOnce({ status: 'completed', computer: 'Studio' });
    renderView();
    await screen.findByDisplayValue('Alpha Display');
    rename('Renamed');
    save();
    await screen.findByText(/Waiting for a human answer/);
    expect(screen.getByLabelText('Project name')).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'Retry after approval' }));
    await screen.findByText('Saved on Studio.');
    expect(JSON.stringify(calls()[2])).toBe(JSON.stringify(calls()[1]));
  });

  it('holds a lost reply on the approval retry too', async () => {
    vi.mocked(window.clubhouse.annexClient.projectManagement).mockResolvedValueOnce(host).mockResolvedValueOnce({ status: 'needs_approval', computer: 'Studio', requestId: 'r' }).mockRejectedValueOnce(new Error('lost'));
    renderView();
    await screen.findByDisplayValue('Alpha Display');
    rename('Renamed');
    save();
    await screen.findByText(/Waiting for a human answer/);
    fireEvent.click(screen.getByRole('button', { name: 'Retry after approval' }));
    await screen.findByText(/No confirmed result from Studio/);
    expect(screen.getByRole('button', { name: 'Save settings' })).toBeDisabled();
    expect(calls()).toHaveLength(3);
  });
});
