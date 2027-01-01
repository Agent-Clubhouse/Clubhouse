import { render, screen, fireEvent, waitFor, act } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { ProjectSettings } from './ProjectSettings';
import { showConfirmDialog } from '../../plugins/PluginDialog';
import { useProjectStore } from '../../stores/projectStore';
import { useUIStore } from '../../stores/uiStore';
import { useAgentStore } from '../../stores/agentStore';
import { useToastStore } from '../../stores/toastStore';
import { pluginCommandRegistry } from '../../plugins/plugin-commands';
import type {
  AgentFolderInventory,
  Project,
  LaunchWrapperConfig,
  McpCatalogEntry,
  WrapperCatalogSnapshot,
} from '../../../shared/types';

vi.mock('../../plugins/PluginDialog', () => ({
  showConfirmDialog: vi.fn(() => ({ promise: Promise.resolve(true), cleanup: vi.fn() })),
}));

vi.mock('./ResetProjectDialog', () => ({
  ResetProjectDialog: ({ projectName, onConfirm, onCancel }: any) => (
    <div data-testid="reset-dialog">
      <span data-testid="reset-project-name">{projectName}</span>
      <button data-testid="reset-confirm" onClick={onConfirm}>Confirm Reset</button>
      <button data-testid="reset-cancel" onClick={onCancel}>Cancel Reset</button>
    </div>
  ),
}));

vi.mock('../../components/ImageCropDialog', () => ({
  ImageCropDialog: ({ onConfirm, onCancel }: any) => (
    <div data-testid="image-crop-dialog">
      <button data-testid="crop-confirm" onClick={() => onConfirm('cropped-data-url')}>Confirm Crop</button>
      <button data-testid="crop-cancel" onClick={onCancel}>Cancel Crop</button>
    </div>
  ),
}));

const baseProject: Project = {
  id: 'proj-1',
  name: 'my-project',
  path: '/home/user/my-project',
  color: 'indigo',
};

const mockUpdateProject = vi.fn();
const mockRemoveProject = vi.fn();
const mockPickProjectImage = vi.fn();
const mockSaveCroppedProjectIcon = vi.fn();
const mockToggleSettings = vi.fn();

function resetStores(projectOverrides: Partial<Project> = {}) {
  const project = { ...baseProject, ...projectOverrides };
  useProjectStore.setState({
    projects: [project],
    activeProjectId: project.id,
    projectIcons: {},
    updateProject: mockUpdateProject,
    removeProject: mockRemoveProject,
    pickProjectImage: mockPickProjectImage,
    saveCroppedProjectIcon: mockSaveCroppedProjectIcon,
  });
  useUIStore.setState({
    toggleSettings: mockToggleSettings,
  });
}

describe('ProjectSettings', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockPickProjectImage.mockResolvedValue(null);
    mockSaveCroppedProjectIcon.mockResolvedValue(undefined);
    window.clubhouse.project.resetProject = vi.fn().mockResolvedValue(true);
  });

  it('reviews agent folders on demand using only the selected project id', async () => {
    resetStores();
    const folder = 'long-folder-name-'.repeat(10);
    window.clubhouse.project.reviewAgentFolders = vi.fn().mockResolvedValue({
      rows: [
        { name: folder, bytes: 17 },
        { name: 'large-clone', bytes: 42, partial: true },
        { name: 'unknown-size', bytes: null },
        { name: 'show\u202Ehidden\u200B\nfolder', bytes: 7 },
        { name: 'プロジェクト-🌱', bytes: 8 },
      ], complete: false,
    });
    await renderSettled(<ProjectSettings />);
    expect(window.clubhouse.project.reviewAgentFolders).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Review folders' }));
    expect(window.clubhouse.project.reviewAgentFolders).toHaveBeenCalledWith(baseProject.id);
    expect(await screen.findByRole('list', { name: 'Leftover agent folders' })).toHaveTextContent(folder);
    expect(screen.getByText('17 bytes')).toBeInTheDocument();
    expect(screen.getByText('show\uFFFDhidden\uFFFD\uFFFDfolder').tagName).toBe('BDI');
    expect(screen.getByText('プロジェクト-🌱')).toBeInTheDocument();
    expect(screen.getByText('42 bytes (partial)')).toBeInTheDocument();
    expect(screen.getByText('Size unavailable')).toBeInTheDocument();
    expect(screen.getByText(/Review incomplete/)).toHaveAttribute('role', 'status');
  });

  it('shows loading, empty and retryable error messages for folder review', async () => {
    resetStores();
    let finish!: (result: AgentFolderInventory) => void;
    const pending = new Promise<AgentFolderInventory>(resolve => { finish = resolve; });
    window.clubhouse.project.reviewAgentFolders = vi.fn()
      .mockReturnValueOnce(pending).mockRejectedValueOnce(new Error('private failure details'));
    await renderSettled(<ProjectSettings />);
    const button = screen.getByRole('button', { name: 'Review folders' });
    fireEvent.click(button);
    expect(button).toBeDisabled();
    expect(screen.getByText('Checking agent folders…')).toHaveAttribute('role', 'status');
    await act(async () => finish({ rows: [], complete: true }));
    expect(screen.getByText('No leftover agent folders found.')).toBeInTheDocument();
    fireEvent.click(button);
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not review agent folders');
    expect(screen.queryByText('private failure details')).toBeNull();
  });

  const leftover = { rows: [{ name: 'old-agent', bytes: 9, changed: Date.UTC(2026, 11, 1), changedPartial: true as const }], complete: true };

  async function askToDelete(deleteAgentFolder: ReturnType<typeof vi.fn>) {
    resetStores();
    window.clubhouse.project.reviewAgentFolders = vi.fn().mockResolvedValueOnce(leftover).mockResolvedValue({ rows: [], complete: true });
    window.clubhouse.project.deleteAgentFolder = deleteAgentFolder as never;
    await renderSettled(<ProjectSettings />);
    fireEvent.click(screen.getByRole('button', { name: 'Review folders' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Delete old-agent…' }));
    expect(screen.getByText(/Last changed .* or later/)).toBeInTheDocument();
    expect(deleteAgentFolder).not.toHaveBeenCalled();
  }

  it('deletes a leftover folder to the Trash only after confirmation, then reviews again', async () => {
    const remove = vi.fn().mockResolvedValue({ ok: true, message: 'The folder is in the Trash.' });
    await askToDelete(remove);
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Delete everything, including unsaved work' })); });
    expect(remove).toHaveBeenCalledWith(baseProject.id, 'old-agent', false);
    expect(screen.getByText('The folder is in the Trash.')).toBeInTheDocument();
    expect(screen.getByText('No leftover agent folders found.')).toBeInTheDocument();
  });

  it('erases a leftover folder only after the Trash refuses and a second confirmation', async () => {
    const remove = vi.fn()
      .mockResolvedValueOnce({ ok: false, message: 'Not moved to the Trash.', trashFailed: true })
      .mockResolvedValueOnce({ ok: true, message: 'The folder was permanently deleted.' });
    await askToDelete(remove);
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Delete everything, including unsaved work' })); });
    expect(screen.getByRole('alert')).toHaveTextContent('Not moved to the Trash.');
    fireEvent.click(screen.getByRole('button', { name: 'Delete permanently…' }));
    expect(screen.getByText(/This can't be undone/)).toBeInTheDocument();
    expect(remove).toHaveBeenCalledTimes(1);
    const final = screen.getByRole('button', { name: 'Delete permanently' });
    fireEvent.click(final);
    expect(final).toBeDisabled();
    expect(remove).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(final).toBeEnabled(), { timeout: 3000 });
    await act(async () => { fireEvent.click(final); });
    expect(remove).toHaveBeenLastCalledWith(baseProject.id, 'old-agent', true);
    expect(screen.getByText('The folder was permanently deleted.')).toBeInTheDocument();
  });

  it('keeps keyboard focus with the question, its answer and the row it came from', async () => {
    const remove = vi.fn().mockResolvedValue({ ok: true, message: 'The folder is in the Trash.' });
    await askToDelete(remove);
    expect(screen.getByRole('group', { name: 'Delete old-agent' })).toHaveFocus();

    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    const again = screen.getByRole('button', { name: 'Delete old-agent…' });
    expect(again).toHaveFocus();

    fireEvent.click(again);
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Delete everything, including unsaved work' })); });
    expect(screen.getByText('The folder is in the Trash.')).toHaveFocus();
  });

  it('offers to remove only the link where a folder was swapped for one', async () => {
    resetStores();
    window.clubhouse.project.reviewAgentFolders = vi.fn().mockResolvedValue({ rows: [{ name: 'swapped', bytes: null, link: true }], complete: true });
    const remove = vi.fn().mockResolvedValue({ ok: true, message: 'Only the link was removed.' });
    window.clubhouse.project.deleteAgentFolder = remove as never;
    await renderSettled(<ProjectSettings />);
    fireEvent.click(screen.getByRole('button', { name: 'Review folders' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Delete swapped…' }));
    expect(screen.getByText('A link in place of a folder')).toBeInTheDocument();
    expect(screen.getByText(/What it points to is not touched/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /including unsaved work/ })).toBeNull();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Remove the link' })); });
    expect(remove).toHaveBeenCalledWith(baseProject.id, 'swapped', false);
  });

  describe('no project selected', () => {
    it('shows fallback message when no project found', async () => {
      await act(async () => { useProjectStore.setState({ projects: [], activeProjectId: null }); });
      await renderSettled(<ProjectSettings />);
      expect(screen.getByText('Select a project')).toBeInTheDocument();
    });

    it('shows fallback when projectId does not match', async () => {
      resetStores();
      await renderSettled(<ProjectSettings projectId="nonexistent" />);
      expect(screen.getByText('Select a project')).toBeInTheDocument();
    });

    it('does not crash when project is removed mid-lifecycle (hooks ordering)', async () => {
      // Verifies that useState/useEffect run before the conditional return,
      // so removing the project doesn't violate Rules of Hooks.
      resetStores();
      const { rerender } = await renderSettled(<ProjectSettings />);
      expect(screen.getByRole('heading', { level: 2, name: 'my-project' })).toBeInTheDocument();

      // Remove the project from the store
      await act(async () => { useProjectStore.setState({ projects: [], activeProjectId: null }); });
      // Re-render — must not throw due to hooks ordering
      await act(async () => { rerender(<ProjectSettings />); });
      expect(screen.getByText('Select a project')).toBeInTheDocument();
    });
  });

  describe('rendering', () => {
    it('renders the project name as the page title', async () => {
      resetStores();
      await renderSettled(<ProjectSettings />);
      expect(screen.getByRole('heading', { level: 2, name: 'my-project' })).toBeInTheDocument();
      expect(screen.getByText(/Project settings ·/)).toBeInTheDocument();
    });

    it('uses displayName for the page title when set', async () => {
      resetStores({ displayName: 'My Project' });
      await renderSettled(<ProjectSettings />);
      expect(screen.getByRole('heading', { level: 2, name: 'My Project' })).toBeInTheDocument();
    });

    it('renders the project path', async () => {
      resetStores();
      await renderSettled(<ProjectSettings />);
      expect(screen.getByText('/home/user/my-project')).toBeInTheDocument();
    });

    it('renders color picker with all colors', async () => {
      resetStores();
      await renderSettled(<ProjectSettings />);

      expect(screen.getByTitle('Indigo')).toBeInTheDocument();
      expect(screen.getByTitle('Emerald')).toBeInTheDocument();
      expect(screen.getByTitle('Amber')).toBeInTheDocument();
      expect(screen.getByTitle('Rose')).toBeInTheDocument();
      expect(screen.getByTitle('Cyan')).toBeInTheDocument();
      expect(screen.getByTitle('Violet')).toBeInTheDocument();
      expect(screen.getByTitle('Orange')).toBeInTheDocument();
      expect(screen.getByTitle('Teal')).toBeInTheDocument();
    });

    it('uses activeProjectId when projectId prop is not provided', async () => {
      resetStores();
      await renderSettled(<ProjectSettings />);
      // The project path should be rendered, confirming the correct project was found
      expect(screen.getByText('/home/user/my-project')).toBeInTheDocument();
    });

    it('uses provided projectId over activeProjectId', async () => {
      const secondProject: Project = { id: 'proj-2', name: 'other-project', path: '/other' };
      await act(async () => { useProjectStore.setState({
        projects: [baseProject, secondProject],
        activeProjectId: 'proj-1',
        projectIcons: {},
        updateProject: mockUpdateProject,
        removeProject: mockRemoveProject,
        pickProjectImage: mockPickProjectImage,
        saveCroppedProjectIcon: mockSaveCroppedProjectIcon,
      }); });
      await act(async () => { useUIStore.setState({ toggleSettings: mockToggleSettings }); });

      await renderSettled(<ProjectSettings projectId="proj-2" />);
      expect(screen.getByText('/other')).toBeInTheDocument();
    });
  });

  describe('name editing', () => {
    it('renders name input with current name', async () => {
      resetStores();
      await renderSettled(<ProjectSettings />);
      const input = screen.getByPlaceholderText('my-project') as HTMLInputElement;
      expect(input.value).toBe('my-project');
    });

    it('shows Save button when name is changed', async () => {
      resetStores();
      await renderSettled(<ProjectSettings />);
      const input = screen.getByPlaceholderText('my-project');
      await act(async () => { fireEvent.change(input, { target: { value: 'new-name' } }); });
      expect(screen.getByText('Save')).toBeInTheDocument();
    });

    it('does not show Save button when name matches', async () => {
      resetStores();
      await renderSettled(<ProjectSettings />);
      expect(screen.queryByText('Save')).toBeNull();
    });

    it('calls updateProject when Save is clicked', async () => {
      resetStores();
      await renderSettled(<ProjectSettings />);
      const input = screen.getByPlaceholderText('my-project');
      await act(async () => { fireEvent.change(input, { target: { value: 'new-name' } }); });
      await act(async () => { fireEvent.click(screen.getByText('Save')); });

      expect(mockUpdateProject).toHaveBeenCalledWith('proj-1', { displayName: 'new-name' });
    });

    it('clears displayName when name matches original', async () => {
      resetStores({ displayName: 'custom-name' });
      await renderSettled(<ProjectSettings />);
      const input = screen.getByDisplayValue('custom-name');
      await act(async () => { fireEvent.change(input, { target: { value: 'my-project' } }); });
      await act(async () => { fireEvent.click(screen.getByText('Save')); });

      expect(mockUpdateProject).toHaveBeenCalledWith('proj-1', { displayName: '' });
    });

    it('saves on Enter key', async () => {
      resetStores();
      await renderSettled(<ProjectSettings />);
      const input = screen.getByPlaceholderText('my-project');
      await act(async () => { fireEvent.change(input, { target: { value: 'enter-name' } }); });
      await act(async () => { fireEvent.keyDown(input, { key: 'Enter' }); });

      expect(mockUpdateProject).toHaveBeenCalledWith('proj-1', { displayName: 'enter-name' });
    });

    it('clears displayName for blank input', async () => {
      resetStores();
      await renderSettled(<ProjectSettings />);
      const input = screen.getByPlaceholderText('my-project');
      await act(async () => { fireEvent.change(input, { target: { value: '   ' } }); });
      await act(async () => { fireEvent.click(screen.getByText('Save')); });

      expect(mockUpdateProject).toHaveBeenCalledWith('proj-1', { displayName: '' });
    });
  });

  describe('color picker', () => {
    it('clicking a color calls updateProject', async () => {
      resetStores();
      await renderSettled(<ProjectSettings />);
      await act(async () => { fireEvent.click(screen.getByTitle('Emerald')); });
      expect(mockUpdateProject).toHaveBeenCalledWith('proj-1', { color: 'emerald' });
    });

    it('marks the selected color', async () => {
      resetStores({ color: 'indigo' });
      await renderSettled(<ProjectSettings />);
      expect(screen.getByTitle('Indigo')).toHaveAttribute('aria-pressed', 'true');
      expect(screen.getByTitle('Indigo').className).toContain('outline-ctp-text');
      expect(screen.getByTitle('Emerald')).toHaveAttribute('aria-pressed', 'false');
    });

    it('defaults to indigo when no color is set', async () => {
      resetStores({ color: undefined });
      const _indigoBtn = await renderSettled(<ProjectSettings />);
      // Indigo should be selected when no color set
      expect(screen.getByTitle('Indigo')).toHaveAttribute('aria-pressed', 'true');
    });
  });

  describe('icon management', () => {
    it('renders Choose image button', async () => {
      resetStores();
      await renderSettled(<ProjectSettings />);
      expect(screen.getByText('Choose image…')).toBeInTheDocument();
    });

    it('opens image crop dialog when image is picked', async () => {
      mockPickProjectImage.mockResolvedValue('data:image/png;base64,abc');
      resetStores();
      await renderSettled(<ProjectSettings />);

      await act(async () => { fireEvent.click(screen.getByText('Choose image…')); });

      expect(await screen.findByTestId('image-crop-dialog')).toBeInTheDocument();
    });

    it('does not open crop dialog when no image selected', async () => {
      mockPickProjectImage.mockResolvedValue(null);
      resetStores();
      await renderSettled(<ProjectSettings />);

      await act(async () => { fireEvent.click(screen.getByText('Choose image…')); });

      await waitFor(() => {
        expect(screen.queryByTestId('image-crop-dialog')).toBeNull();
      });
    });

    it('saves cropped icon on confirm', async () => {
      mockPickProjectImage.mockResolvedValue('data:image/png;base64,abc');
      resetStores();
      await renderSettled(<ProjectSettings />);

      await act(async () => { fireEvent.click(screen.getByText('Choose image…')); });
      const confirmBtn = await screen.findByTestId('crop-confirm');
      await act(async () => { fireEvent.click(confirmBtn); });

      await waitFor(() => {
        expect(mockSaveCroppedProjectIcon).toHaveBeenCalledWith('proj-1', 'cropped-data-url');
      });
    });

    it('shows Remove button when icon exists', async () => {
      resetStores({ icon: 'icon.png' });
      await act(async () => { useProjectStore.setState({
        projectIcons: { 'proj-1': 'data:image/png;base64,xyz' },
      }); });
      await renderSettled(<ProjectSettings />);
      expect(screen.getByText('Remove')).toBeInTheDocument();
    });

    it('clicking Remove clears the icon', async () => {
      resetStores({ icon: 'icon.png' });
      await act(async () => { useProjectStore.setState({
        projectIcons: { 'proj-1': 'data:image/png;base64,xyz' },
      }); });
      await renderSettled(<ProjectSettings />);
      await act(async () => { fireEvent.click(screen.getByText('Remove')); });
      expect(mockUpdateProject).toHaveBeenCalledWith('proj-1', { icon: '' });
    });

    it('shows initial letter when no icon exists', async () => {
      resetStores();
      await renderSettled(<ProjectSettings />);
      expect(screen.getByText('M')).toBeInTheDocument();
    });
  });

  describe('remove project', () => {
    it('says Reset also deletes agent worktrees and saved connections', async () => {
      resetStores();
      await renderSettled(<ProjectSettings />);
      expect(screen.getByText('Also deletes the .clubhouse folder, including agents and their worktrees, canvases, saved connections and settings.')).toBeInTheDocument();
    });

    it('gives each project section its own React key', async () => {
      const errors = vi.spyOn(console, 'error');
      try {
        resetStores();
        await renderSettled(<ProjectSettings />);
        expect(errors.mock.calls.filter((call) => String(call[0]).includes('two children with the same key'))).toEqual([]);
      } finally {
        errors.mockRestore();
      }
    });

    it('renders Close project and Reset project rows', async () => {
      resetStores();
      await renderSettled(<ProjectSettings />);
      expect(screen.getByText('Remove project')).toBeInTheDocument();
      expect(screen.getByText('Close project')).toBeInTheDocument();
      expect(screen.getByText('Reset project')).toBeInTheDocument();
      expect(screen.getByText('Close…')).toBeInTheDocument();
      expect(screen.getByText('Reset…')).toBeInTheDocument();
    });

    it('clicking Close removes project and closes settings', async () => {
      resetStores();
      await act(async () => { useUIStore.setState({ explorerTab: 'settings', previousExplorerTab: 'agents', settingsContext: 'proj-1', settingsSubPage: 'project' }); });
      await renderSettled(<ProjectSettings />);
      await act(async () => { fireEvent.click(screen.getByText('Close…')); });

      await waitFor(() => {
        expect(showConfirmDialog).toHaveBeenCalled();
        expect(useUIStore.getState().explorerTab).toBe('agents');
        expect(mockToggleSettings).not.toHaveBeenCalled();
        expect(mockRemoveProject).toHaveBeenCalledWith('proj-1');
      });
    });

    it('clicking Reset shows confirmation dialog', async () => {
      resetStores();
      await renderSettled(<ProjectSettings />);
      await act(async () => { fireEvent.click(screen.getByText('Reset…')); });
      expect(screen.getByTestId('reset-dialog')).toBeInTheDocument();
    });

    it('confirming reset calls resetProject API', async () => {
      resetStores();
      await renderSettled(<ProjectSettings />);
      await act(async () => { fireEvent.click(screen.getByText('Reset…')); });
      await act(async () => { fireEvent.click(screen.getByTestId('reset-confirm')); });

      await waitFor(() => {
        expect(window.clubhouse.project.resetProject).toHaveBeenCalledWith('/home/user/my-project');
      });
      expect(mockToggleSettings).toHaveBeenCalled();
      expect(mockRemoveProject).toHaveBeenCalledWith('proj-1');
    });

    it('canceling reset closes dialog', async () => {
      resetStores();
      await renderSettled(<ProjectSettings />);
      await act(async () => { fireEvent.click(screen.getByText('Reset…')); });
      expect(screen.getByTestId('reset-dialog')).toBeInTheDocument();

      await act(async () => { fireEvent.click(screen.getByTestId('reset-cancel')); });
      expect(screen.queryByTestId('reset-dialog')).toBeNull();
    });

    it('shows close and reset help text', async () => {
      resetStores();
      await renderSettled(<ProjectSettings />);
      expect(screen.getByText('Removes my-project from the sidebar. Files on disk stay.')).toBeInTheDocument();
      expect(screen.getByText(/Also deletes the \.clubhouse folder/)).toBeInTheDocument();
    });
  });

  describe('LaunchWrapperSection', () => {
    const wrapperWithRefresh: LaunchWrapperConfig = {
      binary: 'mywrapper',
      separator: '--',
      orchestratorMap: { 'claude-code': { subcommand: 'claude' } },
      refreshCommandId: 'mywrapper.refresh',
      contributingPluginId: 'mywrapper',
    };

    const wrapperNoRefresh: LaunchWrapperConfig = {
      binary: 'mywrapper',
      separator: '--',
      orchestratorMap: { 'claude-code': { subcommand: 'claude' } },
    };

    function setupWrapperState(opts: {
      wrapper?: LaunchWrapperConfig;
      catalog?: McpCatalogEntry[];
      defaultMcps?: string[];
      snapshot?: WrapperCatalogSnapshot;
      agentMcpIds?: string[];
    }) {
      const reads = {
        readLaunchWrapper: vi.fn().mockResolvedValue(opts.wrapper),
        readMcpCatalog: vi.fn().mockResolvedValue(opts.catalog ?? []),
        readDefaultMcps: vi.fn().mockResolvedValue(opts.defaultMcps ?? []),
        readWrapperCatalogSnapshot: vi.fn().mockResolvedValue(opts.snapshot),
      };
      window.clubhouse.project.readLaunchWrapper = reads.readLaunchWrapper;
      window.clubhouse.project.readMcpCatalog = reads.readMcpCatalog;
      window.clubhouse.project.readDefaultMcps = reads.readDefaultMcps;
      window.clubhouse.project.readWrapperCatalogSnapshot = reads.readWrapperCatalogSnapshot;
      window.clubhouse.project.writeLaunchWrapper = vi.fn().mockResolvedValue(undefined);
      window.clubhouse.project.writeMcpCatalog = vi.fn().mockResolvedValue(undefined);
      window.clubhouse.project.writeDefaultMcps = vi.fn().mockResolvedValue(undefined);
      window.clubhouse.project.writeWrapperCatalogSnapshot = vi.fn().mockResolvedValue(undefined);

      // Seed a single durable agent that contributes mcpIds (when provided).
      const agents: Record<string, any> = {};
      if (opts.agentMcpIds) {
        agents['agent-1'] = {
          id: 'agent-1',
          projectId: 'proj-1',
          name: 'a1',
          kind: 'durable',
          status: 'idle',
          color: 'indigo',
          mcpIds: opts.agentMcpIds,
        };
      }
      useAgentStore.setState({ agents });
      useToastStore.setState({ toasts: [] });

      return reads;
    }

    beforeEach(() => {
      pluginCommandRegistry.clear();
    });

    it('renders no-wrapper message when no wrapper is configured', async () => {
      setupWrapperState({});
      resetStores();
      await renderSettled(<ProjectSettings />);
      expect(
        await screen.findByText(/No launch wrapper\. A wrapper is a program/i),
      ).toBeInTheDocument();
    });

    it('renders binary name and default MCP servers when wrapper is configured', async () => {
      setupWrapperState({
        wrapper: wrapperNoRefresh,
        catalog: [
          { id: 'fs', name: 'Filesystem', description: 'Filesystem MCP' },
        ],
        defaultMcps: ['fs'],
        // Snapshot equals catalog so no diff.
        snapshot: {
          lastSeenCatalog: [
            { id: 'fs', name: 'Filesystem', description: 'Filesystem MCP' },
          ],
          lastSeenAt: '2026-05-07T00:00:00Z',
        },
      });
      resetStores();
      await renderSettled(<ProjectSettings />);
      expect(await screen.findByText('mywrapper')).toBeInTheDocument();
      expect(await screen.findByText('Default MCP servers for new agents')).toBeInTheDocument();
      expect(screen.getByText('Filesystem')).toBeInTheDocument();
      expect(screen.queryByText('Refresh')).toBeNull();
    });

    it('does not render Refresh button when refreshCommandId is unset', async () => {
      setupWrapperState({
        wrapper: wrapperNoRefresh,
        catalog: [{ id: 'a', name: 'A', description: 'A' }],
      });
      resetStores();
      await renderSettled(<ProjectSettings />);
      await screen.findByText('mywrapper');
      expect(screen.queryByText(/Refresh/)).toBeNull();
    });

    it('renders Refresh button when refreshCommandId is set', async () => {
      setupWrapperState({
        wrapper: wrapperWithRefresh,
        catalog: [{ id: 'a', name: 'A', description: 'A' }],
        snapshot: {
          lastSeenCatalog: [{ id: 'a', name: 'A', description: 'A' }],
          lastSeenAt: '2026-05-07T00:00:00Z',
        },
      });
      resetStores();
      await renderSettled(<ProjectSettings />);
      expect(await screen.findByTitle('Refresh catalog')).toBeInTheDocument();
    });

    it('shows New on entries that are not in snapshot', async () => {
      setupWrapperState({
        wrapper: wrapperWithRefresh,
        catalog: [
          { id: 'fs', name: 'Filesystem', description: 'old' },
          { id: 'newone', name: 'New One', description: 'new' },
        ],
        defaultMcps: ['fs'],
        snapshot: {
          lastSeenCatalog: [
            { id: 'fs', name: 'Filesystem', description: 'old' },
          ],
          lastSeenAt: '2026-05-07T00:00:00Z',
        },
      });
      resetStores();
      await renderSettled(<ProjectSettings />);
      await screen.findByText('New One');
      // "New" state word appears
      expect(screen.getByText('New')).toBeInTheDocument();
    });

    it('renders diff banner with correct count text when entries differ', async () => {
      setupWrapperState({
        wrapper: wrapperWithRefresh,
        catalog: [
          { id: 'a', name: 'A', description: 'A-new-desc' },
          { id: 'b', name: 'B', description: 'B' },
        ],
        defaultMcps: ['a'],
        snapshot: {
          lastSeenCatalog: [
            { id: 'a', name: 'A', description: 'A-old-desc' },
          ],
          lastSeenAt: '2026-05-07T00:00:00Z',
        },
      });
      resetStores();
      await renderSettled(<ProjectSettings />);
      // 1 changed (a) + 1 new (b)
      expect(await screen.findByText('1 new and 1 changed since you last looked.')).toBeInTheDocument();
      expect(screen.getByText('Mark as seen')).toBeInTheDocument();
    });

    it('shows REMOVED entry only when in selection', async () => {
      setupWrapperState({
        wrapper: wrapperWithRefresh,
        catalog: [{ id: 'kept', name: 'Kept', description: 'k' }],
        defaultMcps: ['gone'],
        snapshot: {
          lastSeenCatalog: [
            { id: 'kept', name: 'Kept', description: 'k' },
            { id: 'gone', name: 'Gone', description: 'g' },
          ],
          lastSeenAt: '2026-05-07T00:00:00Z',
        },
      });
      resetStores();
      await renderSettled(<ProjectSettings />);
      await screen.findByText('Kept');
      expect(screen.getByText('Gone')).toBeInTheDocument();
      expect(screen.getByText('Removed from the catalog')).toBeInTheDocument();
    });

    it('hides banner when no diff exists', async () => {
      const catalog = [{ id: 'a', name: 'A', description: 'a' }];
      setupWrapperState({
        wrapper: wrapperWithRefresh,
        catalog,
        defaultMcps: ['a'],
        snapshot: { lastSeenCatalog: catalog, lastSeenAt: '2026-05-07T00:00:00Z' },
      });
      resetStores();
      await renderSettled(<ProjectSettings />);
      await screen.findByText('A');
      expect(screen.queryByText('Mark as seen')).toBeNull();
      expect(screen.getByText('No changes since you last looked.')).toBeInTheDocument();
    });

    it('clicking Mark as seen writes snapshot and reloads', async () => {
      const catalog = [{ id: 'a', name: 'A', description: 'a' }];
      setupWrapperState({
        wrapper: wrapperWithRefresh,
        catalog,
        defaultMcps: ['a'],
        snapshot: undefined, // no snapshot — everything is "new"
      });
      resetStores();
      await renderSettled(<ProjectSettings />);
      const button = await screen.findByText('Mark as seen');
      await act(async () => { fireEvent.click(button); });
      await waitFor(() => {
        expect(window.clubhouse.project.writeWrapperCatalogSnapshot).toHaveBeenCalledWith(
          '/home/user/my-project',
          expect.objectContaining({ lastSeenCatalog: catalog }),
        );
      });
    });

    it('Refresh invokes the registered command and reloads', async () => {
      const reads = setupWrapperState({
        wrapper: wrapperWithRefresh,
        catalog: [{ id: 'a', name: 'A', description: 'a' }],
        snapshot: {
          lastSeenCatalog: [{ id: 'a', name: 'A', description: 'a' }],
          lastSeenAt: '2026-05-07T00:00:00Z',
        },
      });
      const handler = vi.fn().mockResolvedValue(undefined);
      pluginCommandRegistry.register('mywrapper.refresh', handler);

      resetStores();
      await renderSettled(<ProjectSettings />);
      const refreshBtn = await screen.findByTitle('Refresh catalog');
      await act(async () => {
        fireEvent.click(refreshBtn);
      });
      expect(handler).toHaveBeenCalled();
      // load() called once on mount, then again after refresh.
      await waitFor(() => {
        expect(reads.readLaunchWrapper.mock.calls.length).toBeGreaterThanOrEqual(2);
      });
    });

    it('Refresh resolves prefixed command id when raw id misses', async () => {
      // Real plugins register commands as `${pluginId}:${commandId}` (see plugin-api-ui.ts),
      // so the renderer must fall back to the prefixed form when the raw id isn't found.
      const reads = setupWrapperState({
        wrapper: wrapperWithRefresh,
        catalog: [{ id: 'a', name: 'A', description: 'a' }],
        snapshot: {
          lastSeenCatalog: [{ id: 'a', name: 'A', description: 'a' }],
          lastSeenAt: '2026-05-07T00:00:00Z',
        },
      });
      const handler = vi.fn().mockResolvedValue(undefined);
      // Register ONLY under the prefixed name — the raw id 'mywrapper.refresh'
      // must not resolve directly.
      pluginCommandRegistry.register('mywrapper:mywrapper.refresh', handler);

      resetStores();
      await renderSettled(<ProjectSettings />);
      const refreshBtn = await screen.findByTitle('Refresh catalog');
      await act(async () => {
        fireEvent.click(refreshBtn);
      });
      expect(handler).toHaveBeenCalled();
      // load() called once on mount, then again after refresh — confirms the
      // fallback path completed successfully and triggered a catalog re-read.
      await waitFor(() => {
        expect(reads.readLaunchWrapper.mock.calls.length).toBeGreaterThanOrEqual(2);
      });
    });

    it('Refresh shows toast on failure', async () => {
      setupWrapperState({
        wrapper: wrapperWithRefresh,
        catalog: [{ id: 'a', name: 'A', description: 'a' }],
        snapshot: {
          lastSeenCatalog: [{ id: 'a', name: 'A', description: 'a' }],
          lastSeenAt: '2026-05-07T00:00:00Z',
        },
      });
      const handler = vi.fn().mockRejectedValue(new Error('boom'));
      pluginCommandRegistry.register('mywrapper.refresh', handler);

      resetStores();
      await renderSettled(<ProjectSettings />);
      const refreshBtn = await screen.findByTitle('Refresh catalog');
      await act(async () => {
        fireEvent.click(refreshBtn);
      });
      await waitFor(() => {
        const toasts = useToastStore.getState().toasts;
        expect(toasts.some((t) => t.message.includes('boom') && t.type === 'error')).toBe(true);
      });
    });

    it('Refresh fails gracefully when command not registered', async () => {
      setupWrapperState({
        wrapper: wrapperWithRefresh,
        catalog: [],
      });

      resetStores();
      await renderSettled(<ProjectSettings />);
      const refreshBtn = await screen.findByTitle('Refresh catalog');
      await act(async () => {
        fireEvent.click(refreshBtn);
      });
      await waitFor(() => {
        const toasts = useToastStore.getState().toasts;
        expect(toasts.some((t) => /not registered/i.test(t.message))).toBe(true);
      });
    });

    it('clicking the Remove wrapper button shows confirm dialog without firing delete', async () => {
      setupWrapperState({
        wrapper: wrapperNoRefresh,
        catalog: [],
      });
      resetStores();
      await renderSettled(<ProjectSettings />);
      const removeBtn = await screen.findByTestId('remove-wrapper-button');
      await act(async () => { fireEvent.click(removeBtn); });
      expect(screen.getByText('Remove launch wrapper?')).toBeInTheDocument();
      expect(window.clubhouse.project.writeLaunchWrapper).not.toHaveBeenCalled();
    });

    it('cancelling the confirm dialog does not remove wrapper', async () => {
      setupWrapperState({
        wrapper: wrapperNoRefresh,
        catalog: [],
      });
      resetStores();
      await renderSettled(<ProjectSettings />);
      const removeBtn = await screen.findByTestId('remove-wrapper-button');
      await act(async () => { fireEvent.click(removeBtn); });
      await act(async () => { fireEvent.click(screen.getByTestId('confirm-destructive-cancel')); });
      expect(window.clubhouse.project.writeLaunchWrapper).not.toHaveBeenCalled();
    });

    it('confirming remove dialog clears wrapper, catalog, defaults, and snapshot', async () => {
      setupWrapperState({
        wrapper: wrapperNoRefresh,
        catalog: [{ id: 'a', name: 'A', description: 'a' }],
        defaultMcps: ['a'],
      });
      resetStores();
      await renderSettled(<ProjectSettings />);
      const removeBtn = await screen.findByTestId('remove-wrapper-button');
      await act(async () => { fireEvent.click(removeBtn); });
      await act(async () => {
        fireEvent.click(screen.getByTestId('confirm-destructive-confirm'));
      });
      await waitFor(() => {
        expect(window.clubhouse.project.writeLaunchWrapper).toHaveBeenCalledWith(
          '/home/user/my-project',
          undefined,
        );
        expect(window.clubhouse.project.writeMcpCatalog).toHaveBeenCalledWith(
          '/home/user/my-project',
          [],
        );
        expect(window.clubhouse.project.writeDefaultMcps).toHaveBeenCalledWith(
          '/home/user/my-project',
          [],
        );
        expect(window.clubhouse.project.writeWrapperCatalogSnapshot).toHaveBeenCalledWith(
          '/home/user/my-project',
          undefined,
        );
      });
    });
  });
});

// Settle bridge reads triggered by mount before asserting on the resulting UI.
async function renderSettled(...args: Parameters<typeof render>) {
  let view!: ReturnType<typeof render>;
  await act(async () => { view = render(...args); });
  return view;
}
