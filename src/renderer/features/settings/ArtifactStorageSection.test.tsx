import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { AgentArtifactApi, AgentArtifactStorageRow } from '../../../shared/agent-artifact-types';
import { ArtifactStorageSection, storedSize } from './ArtifactStorageSection';
const row: AgentArtifactStorageRow = { hostId: 'host', pairingIncarnation: 'local', projectId: 'project', agentId: 'agent', artifactId: 'report', snapshotBytes: 200, dataBytes: 30, commentBytes: 10, draftBytes: 18, versions: [1, 2], clearGeneration: 0 };
let api: AgentArtifactApi;
let original: AgentArtifactApi;
beforeEach(() => {
  original = window.clubhouse.agentArtifact;
  api = { ...original, list: vi.fn<AgentArtifactApi['list']>().mockResolvedValue([]), storage: vi.fn<AgentArtifactApi['storage']>().mockResolvedValue([row]), clear: vi.fn<AgentArtifactApi['clear']>().mockResolvedValue(undefined), deleteSnapshots: vi.fn<AgentArtifactApi['deleteSnapshots']>().mockResolvedValue(undefined) };
  window.clubhouse.agentArtifact = api;
});
afterEach(() => { cleanup(); window.clubhouse.agentArtifact = original; });
describe('artifact retention controls', () => {
  it('lists all byte categories and never clears without explicit confirmation', async () => {
    render(<ArtifactStorageSection />);
    expect(await screen.findByTestId('artifact-sizes')).toHaveTextContent('Saved dataUnder 1 KBPublished versionsUnder 1 KBCommentsUnder 1 KBDraftsUnder 1 KB');
    fireEvent.click(screen.getByRole('button', { name: 'Clear data' }));
    expect(api.clear).not.toHaveBeenCalled();
    expect(screen.getByRole('dialog')).toHaveTextContent('comments and unsent drafts');
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(api.clear).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Clear data' }));
    vi.mocked(api.storage).mockResolvedValue([]);
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Clear data' }));
    await waitFor(() => expect(api.clear).toHaveBeenCalledExactlyOnceWith('report'));
    expect(await screen.findByText('No stored artifacts.')).toBeInTheDocument();
    expect(api.deleteSnapshots).not.toHaveBeenCalled();
  });
  it('requires separate review for deleting snapshots and disables duplicate confirmation while busy', async () => {
    let finish: (() => void) | undefined;
    vi.mocked(api.deleteSnapshots).mockImplementation(() => new Promise<void>(resolve => { finish = resolve; }));
    render(<ArtifactStorageSection />); await screen.findByRole('button', { name: 'Delete snapshots' });
    fireEvent.click(screen.getByRole('button', { name: 'Delete snapshots' }));
    expect(api.deleteSnapshots).not.toHaveBeenCalled();
    expect(screen.getByRole('dialog')).toHaveTextContent('snapshots, saved data, comments and unsent drafts');
    fireEvent.click(screen.getByRole('button', { name: 'Delete everything' }));
    expect(screen.getByRole('button', { name: 'Removing…' })).toBeDisabled();
    finish!();
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(api.deleteSnapshots).toHaveBeenCalledExactlyOnceWith('report'); expect(api.clear).not.toHaveBeenCalled();
  });
  it('still lists storage from a host with no draft size', async () => {
    vi.mocked(api.storage).mockResolvedValue([{ ...row, draftBytes: undefined }]);
    render(<ArtifactStorageSection />);
    expect(await screen.findByTestId('artifact-sizes')).not.toHaveTextContent('Drafts');
  });
  it('shows sizes a person can read', () => {
    expect([0, 2, 1023, 1024, 1234, 20 * 1024, 1024 * 1024 - 1, 5 * 1024 * 1024, 3 * 1024 ** 3].map(storedSize))
      .toEqual(['None', 'Under 1 KB', 'Under 1 KB', '1 KB', '1.2 KB', '20 KB', '1 MB', '5 MB', '3 GB']);
  });
  it('reports refusal without losing storage rows or retrying the mutation', async () => {
    vi.mocked(api.clear).mockRejectedValue(new Error('stale'));
    render(<ArtifactStorageSection />); await screen.findByRole('button', { name: 'Clear data' });
    fireEvent.click(screen.getByRole('button', { name: 'Clear data' })); fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Clear data' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Unable to update artifact storage');
    expect(api.clear).toHaveBeenCalledTimes(1);
    expect(screen.getByText('Untitled artifact', { selector: 'li > p' })).toBeInTheDocument();
  });
  it('names the artifact and keeps raw IDs under Details', async () => {
    vi.mocked(api.list).mockResolvedValue([{ hostId: 'host', pairingIncarnation: 'local', projectId: 'project', agentId: 'agent', artifactId: 'report', title: 'Weekly report', versions: [1], latestVersion: 1 }]);
    render(<ArtifactStorageSection />);
    expect(await screen.findByText('Weekly report')).toBeInTheDocument();
    expect(screen.getByText('Artifact report · Agent agent · Project project').closest('details')).not.toHaveAttribute('open');
  });
});
