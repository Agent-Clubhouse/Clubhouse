import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { ProjectSettings } from './ProjectSettings';
import { installUnsavedFilesGuard } from '../files/unsavedFilesGuard';
import { fileState } from '../../plugins/builtin/files/state';
import { useProjectStore } from '../../stores/projectStore';
import { useUIStore } from '../../stores/uiStore';
import { useToastStore } from '../../stores/toastStore';

const projects = [
  { id: 'p1', name: 'Alpha', path: '/synthetic/alpha' },
  { id: 'p2', name: 'Beta', path: '/synthetic/beta' },
];
const realRemoveProject = useProjectStore.getState().removeProject;

beforeEach(() => {
  useProjectStore.setState({ projects, activeProjectId: 'p2', projectIcons: {}, gitStatus: {}, removeProject: realRemoveProject });
  useUIStore.setState({ explorerTab: 'settings', previousExplorerTab: 'agents', settingsContext: 'p2', settingsSubPage: 'project' });
  useToastStore.setState({ toasts: [] });
  vi.spyOn(window.clubhouse.project, 'remove').mockResolvedValue(undefined);
  vi.spyOn(window.clubhouse.project, 'resetProject').mockResolvedValue(true);
  vi.spyOn(window.clubhouse.project, 'listClubhouseFiles').mockResolvedValue(['agents.json', 'agents/']);
});

async function confirmReset() {
  await act(async () => { render(<ProjectSettings projectId="p2" />); });
  await act(async () => { fireEvent.click(screen.getByText('Reset…')); });
  fireEvent.change(screen.getByLabelText('Type Beta to confirm'), { target: { value: 'Beta' } });
  await act(async () => { fireEvent.click(screen.getByText('Delete .clubhouse/ and close')); });
}

describe('Reset project result', () => {
  it('names everything Reset deletes', async () => {
    await act(async () => { render(<ProjectSettings projectId="p2" />); });
    await act(async () => { fireEvent.click(screen.getByText('Reset…')); });
    expect(screen.getByRole('dialog', { name: 'Reset project' })).toBeInTheDocument();
    const effects = screen.getByText(/Permanently delete \.clubhouse/).textContent;
    for (const part of ['agents', 'worktrees', 'uncommitted work', 'canvases', 'saved connections', 'settings']) {
      expect(effects).toContain(part);
    }
    expect(window.clubhouse.project.listClubhouseFiles).toHaveBeenCalledWith('/synthetic/beta');
  });

  const failures = {
    'resolves false': () => vi.spyOn(window.clubhouse.project, 'resetProject').mockResolvedValue(false),
    rejects: () => vi.spyOn(window.clubhouse.project, 'resetProject').mockRejectedValue(new Error('private path')),
  };

  it.each(['resolves false', 'rejects'] as const)('keeps the project and says so when the delete %s', async (failure) => {
    failures[failure]();
    vi.spyOn(window.clubhouse.project, 'listClubhouseFiles')
      .mockResolvedValueOnce(['agents.json', 'agents/'])
      .mockResolvedValue(['agents/']);
    await confirmReset();
    expect(screen.getByRole('alert')).toHaveTextContent("Couldn't delete .clubhouse, so the project was not closed. Some files may already be deleted.");
    expect(screen.getByText('Files left in .clubhouse/')).toBeInTheDocument();
    expect(screen.getByText('agents/')).toBeInTheDocument();
    expect(screen.queryByText('agents.json')).toBeNull();
    expect(window.clubhouse.project.remove).not.toHaveBeenCalled();
    expect(useProjectStore.getState().projects).toEqual(projects);
    expect(useUIStore.getState().explorerTab).toBe('settings');
  });

  it('asks about unsaved files before deleting anything, and only once', async () => {
    const remove = installUnsavedFilesGuard();
    try {
      fileState.setTabDirty(fileState.openTab('draft.ts').id, true);
      await confirmReset();
      await act(async () => { fireEvent.click(screen.getByTestId('plugin-dialog-cancel')); });
      expect(window.clubhouse.project.resetProject).not.toHaveBeenCalled();
      expect(window.clubhouse.project.remove).not.toHaveBeenCalled();

      await act(async () => { fireEvent.click(screen.getByText('Delete .clubhouse/ and close')); });
      await act(async () => { fireEvent.click(screen.getByTestId('plugin-dialog-confirm')); });
      await waitFor(() => expect(window.clubhouse.project.remove).toHaveBeenCalledWith('p2'));
      expect(window.clubhouse.project.resetProject).toHaveBeenCalledOnce();
      expect(screen.queryByTestId('plugin-dialog')).toBeNull();
    } finally {
      remove();
      fileState.reset();
    }
  });

  it('closes the project once the delete succeeds', async () => {
    await confirmReset();
    expect(window.clubhouse.project.resetProject).toHaveBeenCalledWith('/synthetic/beta');
    await waitFor(() => expect(useProjectStore.getState().projects.map((p) => p.id)).toEqual(['p1']));
    expect(screen.queryByText('Delete .clubhouse/ and close')).toBeNull();
    expect(useToastStore.getState().toasts).toEqual([]);
  });

  it('shows the close error when the project cannot be removed after the delete', async () => {
    vi.spyOn(window.clubhouse.project, 'remove').mockRejectedValue(new Error('private path'));
    await confirmReset();
    await waitFor(() => expect(useToastStore.getState().toasts.at(-1)?.message).toBe('Could not close the project. Try again.'));
    expect(useProjectStore.getState().projects).toEqual(projects);
    expect(screen.queryByText('Delete .clubhouse/ and close')).toBeNull();
  });
});
