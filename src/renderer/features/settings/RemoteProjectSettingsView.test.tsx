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

  it('stays open and reloads files when remote reset returns false', async () => {
    window.clubhouse.annexClient.projectReset = vi.fn(async () => false);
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
