import { act, render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import { DeleteAgentDialog } from './DeleteAgentDialog';
import { useAgentStore } from '../../stores/agentStore';
import { useProjectStore } from '../../stores/projectStore';

const mockCloseDeleteDialog = vi.fn();
const mockExecuteDelete = vi.fn().mockResolvedValue({ ok: true });

function resetStores(overrides: Record<string, any> = {}) {
  useAgentStore.setState({
    deleteDialogAgent: 'agent-1',
    closeDeleteDialog: mockCloseDeleteDialog,
    executeDelete: mockExecuteDelete,
    agents: {
      'agent-1': {
        id: 'agent-1',
        projectId: 'proj-1',
        name: 'bold-falcon',
        kind: 'durable',
        status: 'sleeping',
        color: 'indigo',
        worktreePath: '/worktrees/bold-falcon',
      },
    },
    ...overrides,
  });

  useProjectStore.setState({
    projects: [{ id: 'proj-1', name: 'my-project', path: '/home/user/project', color: 'indigo' }],
    activeProjectId: 'proj-1',
  });
}

describe('DeleteAgentDialog', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetStores();
    window.clubhouse.agent.previewDeletePatchExport = vi.fn().mockResolvedValue({ reference: 'original-preview', ignored: { files: 0, folders: 0, namedFiles: [], moreNamedFiles: 0, folderNames: [], moreFolders: 0, otherFiles: 0 } });
    window.clubhouse.agent.getWorktreeStatus = vi.fn().mockResolvedValue({
      isValid: true,
      uncommittedFiles: [],
      unpushedCommits: [],
      hasRemote: true,
    });
  });

  it('renders nothing when no agent selected', () => {
    resetStores({ deleteDialogAgent: null });
    const { container } = render(<DeleteAgentDialog />);
    expect(container.innerHTML).toBe('');
  });

  it('renders loading spinner initially', () => {
    render(<DeleteAgentDialog />);
    expect(document.body.querySelector('.animate-spin')).toBeInTheDocument();
  });

  it('shows clean state confirmation for clean worktree', async () => {
    render(<DeleteAgentDialog />);
    await waitFor(() => {
      expect(screen.getByText(/Delete bold-falcon/)).toBeInTheDocument();
    });
    expect(screen.getByText(/No unsaved changes were found/)).toBeInTheDocument();
  });

  it('shows an unfinished Git operation as unsaved work, also when no file is listed', async () => {
    window.clubhouse.agent.getWorktreeStatus = vi.fn().mockResolvedValue({
      isValid: true, branch: 'b', uncommittedFiles: [], unpushedCommits: [], hasRemote: true, trashOnDelete: true, unfinished: 'rebase',
    });
    render(<DeleteAgentDialog />);
    expect(await screen.findByTestId('delete-unfinished-note')).toHaveTextContent('This worktree has an unfinished rebase.');
    expect(screen.queryByText(/No unsaved changes were found/)).not.toBeInTheDocument();
    expect(screen.getByText('Delete all (unsaved work lost)')).toBeInTheDocument();
  });

  it.each([
    ['rebase', 'Cleanup branch commits the', true],
    ['bisect', '', true],
    ['git am', 'Commit & push and Cleanup branch commit the', true],
    ['merge', 'Commit & push and Cleanup branch commit the', false],
    ['cherry-pick', 'Commit & push and Cleanup branch commit the', false],
    ['revert', 'Commit & push and Cleanup branch commit the', false],
  ] as const)('says what saving does with an unfinished %s', async (unfinished, commits, notSaved) => {
    window.clubhouse.agent.getWorktreeStatus = vi.fn().mockResolvedValue({
      isValid: true, branch: 'b', uncommittedFiles: [{ path: 'a.ts', status: 'UU', staged: false }], unpushedCommits: [], hasRemote: true, trashOnDelete: true, unfinished,
    });
    render(<DeleteAgentDialog />);
    const note = (await screen.findByTestId('delete-unfinished-note')).textContent!;
    expect(note).toContain(`This worktree has an unfinished ${unfinished}.`);
    expect(note.match(/[^.]* listed files as they are now, including any conflict markers\./)?.[0].trim() ?? '')
      .toBe(commits && `${commits} listed files as they are now, including any conflict markers.`);
    expect(note.includes('saving below does not include them')).toBe(notSaved);
  });

  it.each([
    ['rebase', 'Not possible during a rebase, because no branch is checked out. Cleanup branch can save instead.'],
    ['bisect', 'Not possible during a bisect, because Git may have a commit checked out instead of a branch. Cleanup branch can save instead.'],
    ['git am', undefined],
    ['merge', undefined],
  ] as const)('turns Commit & push off with a reason that can be read and reached only when it has no branch to commit to: %s', async (unfinished, reason) => {
    window.clubhouse.agent.getWorktreeStatus = vi.fn().mockResolvedValue({
      isValid: true, branch: 'b', uncommittedFiles: [{ path: 'a.ts', status: 'M', staged: false }], unpushedCommits: [], hasRemote: true, trashOnDelete: true, unfinished,
    });
    render(<DeleteAgentDialog />);
    const commit = (await screen.findByText('Commit & push')).closest('button')!;
    expect(screen.getByText('Cleanup branch').closest('button')).not.toHaveAttribute('aria-disabled');
    // Never the disabled attribute: it would take the reason out of reach of the keyboard.
    expect(commit).toBeEnabled();
    commit.focus();
    expect(commit).toHaveFocus();
    fireEvent.click(commit);
    if (!reason) {
      expect(commit).not.toHaveAttribute('aria-disabled');
      await waitFor(() => expect(mockExecuteDelete).toHaveBeenCalled());
      return;
    }
    expect(commit).toHaveAttribute('aria-disabled', 'true');
    for (let node: HTMLElement | null = screen.getByText(reason); node && node !== document.body; node = node.parentElement) expect(node.className).not.toMatch(/(^| )(disabled:)?opacity-/);
    expect(mockExecuteDelete).not.toHaveBeenCalled();
  });

  it('shows work in another Git worktree inside the folder as unsaved work', async () => {
    window.clubhouse.agent.getWorktreeStatus = vi.fn().mockResolvedValue({
      isValid: true, branch: 'b', uncommittedFiles: [], unpushedCommits: [], hasRemote: true, trashOnDelete: true,
      nested: [{ path: '.clubhouse/tmp', dirty: 2, unpushed: 1 }],
    });
    render(<DeleteAgentDialog />);
    expect(await screen.findByTestId('delete-nested-note')).toHaveTextContent('The Git worktree inside it, .clubhouse/tmp, has 2 uncommitted files and 1 commit on no branch. Saving below does not include that.');
    expect(screen.queryByText(/No unsaved changes were found/)).not.toBeInTheDocument();
    expect(screen.getByText('Delete all (unsaved work lost)')).toBeInTheDocument();
  });

  it('says some files could not be listed and still allows deleting everything', async () => {
    window.clubhouse.agent.getWorktreeStatus = vi.fn().mockResolvedValue({
      isValid: true,
      uncommittedFiles: [],
      unpushedCommits: [],
      hasRemote: true,
      checkError: "couldn't read its uncommitted files: fatal: not a git repository",
    });
    render(<DeleteAgentDialog />);
    await waitFor(() => {
      expect(screen.getByTestId('delete-check-note')).toHaveTextContent('Some files could not be listed. Everything in this folder will be deleted.');
    });
    expect(screen.queryByText(/No unsaved changes were found/)).not.toBeInTheDocument();
    // Git's own output is in the tooltip, not the sentence.
    const note = screen.getByTestId('delete-check-note');
    expect(note).not.toHaveTextContent('fatal');
    expect(note).toHaveAttribute('title', "couldn't read its uncommitted files: fatal: not a git repository");
    fireEvent.click(screen.getByRole('button', { name: 'Delete all (unsaved work lost)' }));
    await waitFor(() => expect(mockExecuteDelete).toHaveBeenCalledWith('agent-1', 'trash', '/home/user/project'));
  });

  it('blocks deleting when the branch of a missing worktree folder could not be checked', async () => {
    window.clubhouse.agent.getWorktreeStatus = vi.fn().mockResolvedValue({
      isValid: false,
      branch: 'bold-falcon/standby',
      uncommittedFiles: [],
      unpushedCommits: [],
      hasRemote: false,
      worktreeMissing: true,
      checkError: "couldn't list the commits deleting it would lose: fatal: bad ref",
    });
    render(<DeleteAgentDialog />);
    await waitFor(() => {
      expect(screen.getByText(/Its worktree folder is missing\. Check the branch and worktree registration in Git/)).toBeInTheDocument();
    });
    expect(screen.queryByText(/may have already been removed/)).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Delete/ })).not.toBeInTheDocument();
    expect(screen.getByTestId('delete-check-note')).toHaveAttribute('title', "couldn't list the commits deleting it would lose: fatal: bad ref");
  });

  it('allows deleting everything when the status could not be fetched', async () => {
    window.clubhouse.agent.getWorktreeStatus = vi.fn().mockRejectedValue(new Error('IPC timed out'));
    render(<DeleteAgentDialog />);
    expect(await screen.findByText(/Some files could not be listed/)).toHaveAttribute('title', "couldn't get its status: IPC timed out");
    expect(screen.getByRole('button', { name: 'Delete all (unsaved work lost)' })).toBeEnabled();
  });

  it('stops a running agent before listing anything', async () => {
    const killAgent = vi.fn().mockImplementation(async (id: string) => {
      const agents = useAgentStore.getState().agents;
      useAgentStore.setState({ agents: { ...agents, [id]: { ...agents[id], status: 'sleeping' } } });
    });
    resetStores({ killAgent });
    useAgentStore.setState({ agents: { 'agent-1': { ...useAgentStore.getState().agents['agent-1'], status: 'running' } } });
    render(<DeleteAgentDialog />);
    expect(screen.getByTestId('delete-agent-stop-step')).toHaveTextContent('bold-falcon is still running. Stop it first to see what is unsaved.');
    expect(screen.queryByRole('button', { name: 'Delete' })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Stop and continue' }));
    expect(await screen.findByRole('button', { name: 'Delete' })).toBeInTheDocument();
    expect(killAgent).toHaveBeenCalledWith('agent-1', '/home/user/project', { waitForExit: true });
    expect(window.clubhouse.agent.getWorktreeStatus).toHaveBeenCalledTimes(2);
    expect(mockExecuteDelete).not.toHaveBeenCalled();
  });

  it('says it is a quick agent that is running, not its parent', () => {
    useAgentStore.setState({ agents: { ...useAgentStore.getState().agents,
      quick: { id: 'quick', name: 'helper-run', kind: 'quick', status: 'running', parentAgentId: 'agent-1' } as never } });
    render(<DeleteAgentDialog />);
    expect(screen.getByTestId('delete-agent-stop-step')).toHaveTextContent('A quick agent of bold-falcon is still running. Stop it first to see what is unsaved.');
  });

  it('asks about helpers before the stop step, so Leave files sends a choice', async () => {
    window.clubhouse.agent.listHelpers = vi.fn().mockResolvedValue([{ id: 'h1', name: 'scout', color: 'blue', createdAt: 'x', parentAgentId: 'agent-1' }]);
    useAgentStore.setState({ agents: { 'agent-1': { ...useAgentStore.getState().agents['agent-1'], status: 'running' } } });
    render(<DeleteAgentDialog />);
    fireEvent.click(await screen.findByTestId('delete-agent-helpers-keep'));
    fireEvent.click(within(screen.getByTestId('delete-agent-stop-step')).getByRole('button', { name: 'Leave files' }));
    await waitFor(() => expect(mockExecuteDelete).toHaveBeenCalledWith('agent-1', 'unregister', '/home/user/project', 'keep'));
    window.clubhouse.agent.listHelpers = vi.fn().mockResolvedValue([]);
  });

  it('offers only Leave files when the delete would be refused', async () => {
    window.clubhouse.agent.getWorktreeStatus = vi.fn().mockResolvedValue({
      isValid: true, uncommittedFiles: [], unpushedCommits: [], hasRemote: false, checkError: 'Its target needs review.', blocked: true,
    });
    render(<DeleteAgentDialog />);
    expect(await screen.findByRole('button', { name: 'Leave files' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Delete/ })).not.toBeInTheDocument();
  });

  it('offers a permanent delete, confirmed a second time, when the Trash will not take the folder', async () => {
    mockExecuteDelete.mockResolvedValueOnce({ ok: false, trashFailed: true, message: "Clubhouse couldn't move this folder to the Trash, so it was not deleted." }).mockResolvedValueOnce({ ok: true });
    render(<DeleteAgentDialog />);
    fireEvent.click(await screen.findByRole('button', { name: 'Delete' }));
    expect(await screen.findByText(/couldn't move this folder to the Trash/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Delete permanently\u2026' }));
    expect(mockExecuteDelete).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('delete-check-note')).toHaveTextContent("Permanently delete /worktrees/bold-falcon? Everything in it is erased, including unsaved work. This can't be undone.");
    const final = screen.getByRole('button', { name: 'Delete permanently' });
    fireEvent.click(final);
    expect(final).toBeDisabled();
    expect(mockExecuteDelete).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(final).toBeEnabled(), { timeout: 3000 });
    fireEvent.click(final);
    await waitFor(() => expect(mockExecuteDelete).toHaveBeenLastCalledWith('agent-1', 'erase', '/home/user/project'));
    await waitFor(() => expect(mockCloseDeleteDialog).toHaveBeenCalledOnce());
  });

  it('says that only the link is removed when the folder was replaced by one', async () => {
    window.clubhouse.agent.getWorktreeStatus = vi.fn().mockResolvedValue({
      isValid: true, uncommittedFiles: [], unpushedCommits: [], hasRemote: false,
      folderIsLink: true,
    });
    render(<DeleteAgentDialog />);
    expect(await screen.findByText(/Deleting removes only the link\. What it points to is not touched/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
    await waitFor(() => expect(mockExecuteDelete).toHaveBeenCalledWith('agent-1', 'trash', '/home/user/project'));
  });

  it('lists a plain folder’s files and offers to delete them, without the Git saving choices', async () => {
    window.clubhouse.agent.getWorktreeStatus = vi.fn().mockResolvedValue({
      isValid: true, plainFolder: true, hasRemote: false, unpushedCommits: [],
      uncommittedFiles: [{ path: 'notes.md', status: '??' }],
      checkError: 'The agent folder contains items that would be lost.',
    });
    render(<DeleteAgentDialog />);
    expect(await screen.findByText('notes.md')).toBeInTheDocument();
    expect(screen.queryByText('Commit & push')).not.toBeInTheDocument();
    fireEvent.click(screen.getByText('Delete all (unsaved work lost)'));
    await waitFor(() => expect(mockExecuteDelete).toHaveBeenCalledWith('agent-1', 'trash', '/home/user/project'));
  });

  it('offers only Leave files when a missing worktree folder leaves unpushed commits on the branch', async () => {
    window.clubhouse.agent.getWorktreeStatus = vi.fn().mockResolvedValue({
      isValid: true,
      branch: 'bold-falcon/standby',
      uncommittedFiles: [],
      unpushedCommits: [{ hash: 'abc123', shortHash: 'abc1', subject: 'Add feature' }],
      hasRemote: false,
      worktreeMissing: true,
    });
    render(<DeleteAgentDialog />);
    await waitFor(() => {
      expect(screen.getByTestId('delete-dirty-note')).toHaveTextContent(
        'Its worktree folder is missing, but its branch bold-falcon/standby has commits that deleting it would lose.',
      );
    });
    expect(screen.getByText('Add feature')).toBeInTheDocument();
    expect(screen.queryByText('Delete all (unsaved work lost)')).not.toBeInTheDocument();
    expect(screen.queryByText('Commit & push')).not.toBeInTheDocument();
    expect(screen.queryByText('Cleanup branch')).not.toBeInTheDocument();
    expect(screen.queryByText('Save as patch')).not.toBeInTheDocument();
    fireEvent.click(screen.getByText('Leave files'));
    await waitFor(() => expect(mockExecuteDelete).toHaveBeenCalledWith('agent-1', 'unregister', '/home/user/project'));
    expect(mockExecuteDelete).not.toHaveBeenCalledWith('agent-1', 'trash', expect.anything());
  });

  it('offers a plain delete when a missing worktree folder leaves nothing at risk', async () => {
    window.clubhouse.agent.getWorktreeStatus = vi.fn().mockResolvedValue({
      isValid: true,
      branch: 'bold-falcon/standby',
      uncommittedFiles: [],
      unpushedCommits: [],
      hasRemote: true,
      worktreeMissing: true,
    });
    render(<DeleteAgentDialog />);
    await waitFor(() => {
      expect(screen.getByText(/Its worktree folder is already gone\. Clubhouse removes the branch only if it can verify/)).toBeInTheDocument();
    });
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
    await waitFor(() => expect(mockExecuteDelete).toHaveBeenCalledWith('agent-1', 'trash', '/home/user/project'));
  });

  it('closes the local dialog only after deletion succeeds', async () => {
    let finish!: (value: { ok: boolean; message?: string }) => void;
    mockExecuteDelete.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    render(<DeleteAgentDialog />);
    fireEvent.click(await screen.findByRole('button', { name: 'Delete' }));
    expect(mockExecuteDelete).toHaveBeenCalledWith('agent-1', 'trash', '/home/user/project');
    expect(mockCloseDeleteDialog).not.toHaveBeenCalled();
    await act(async () => { finish({ ok: true }); });
    expect(mockCloseDeleteDialog).toHaveBeenCalledOnce();
  });

  it('keeps the local dialog open when deletion is refused', async () => {
    mockExecuteDelete.mockResolvedValueOnce({ ok: false, message: 'Push rejected' });
    render(<DeleteAgentDialog />);
    fireEvent.click(await screen.findByRole('button', { name: 'Delete' }));
    expect(await screen.findByText('Push rejected')).toBeInTheDocument();
    expect(mockCloseDeleteDialog).not.toHaveBeenCalled();
  });

  it('shows simple dialog for non-worktree agent', async () => {
    resetStores({
      agents: {
        'agent-1': {
          id: 'agent-1',
          projectId: 'proj-1',
          name: 'bold-falcon',
          kind: 'durable',
          status: 'sleeping',
          color: 'indigo',
          worktreePath: undefined,
        },
      },
    });

    render(<DeleteAgentDialog />);
    expect(screen.getByText(/Remove bold-falcon/)).toBeInTheDocument();
    expect(screen.getByText('This agent has no worktree. It will be removed from the sidebar.')).toBeInTheDocument();
  });

  it('shows dirty state with options when there are uncommitted changes', async () => {
    window.clubhouse.agent.getWorktreeStatus = vi.fn().mockResolvedValue({
      isValid: true,
      uncommittedFiles: [{ path: 'src/index.ts', status: 'M' }],
      unpushedCommits: [],
      hasRemote: true,
    });

    render(<DeleteAgentDialog />);
    await waitFor(() => {
      expect(screen.getByTestId('delete-dirty-note')).toHaveTextContent('This agent has unsaved work.');
    });
    expect(screen.getByText('Commit & push')).toBeInTheDocument();
    expect(screen.getByText('Cleanup branch')).toBeInTheDocument();
    expect(screen.getByText('Save as patch')).toBeInTheDocument();
    expect(screen.getByText('Save working file contents to a .patch file, then delete. Commit history and staging are not preserved.')).toBeInTheDocument();
    expect(screen.queryByText('Export all changes to a .patch file, then delete.')).not.toBeInTheDocument();
    expect(screen.getByText('Delete all (unsaved work lost)')).toBeInTheDocument();
    expect(screen.getByText('Leave files')).toBeInTheDocument();
  });

  it('shows uncommitted files list', async () => {
    window.clubhouse.agent.getWorktreeStatus = vi.fn().mockResolvedValue({
      isValid: true,
      uncommittedFiles: [{ path: 'src/index.ts', status: 'M' }],
      unpushedCommits: [],
      hasRemote: true,
    });

    render(<DeleteAgentDialog />);
    await waitFor(() => {
      expect(screen.getByText('src/index.ts')).toBeInTheDocument();
    });
    expect(screen.queryByTestId('delete-hidden-git-note')).not.toBeInTheDocument();
  });

  it('names files hidden by Git skip-worktree or assume-unchanged and explains why Git hides them (#6412)', async () => {
    window.clubhouse.agent.getWorktreeStatus = vi.fn().mockResolvedValue({
      isValid: true,
      uncommittedFiles: [
        { path: 'config/local.json', status: 'M', staged: false, hiddenByGit: 'skip-worktree' },
        { path: 'scripts/dev.sh', status: 'M', staged: false, hiddenByGit: 'assume-unchanged' },
      ],
      unpushedCommits: [],
      hasRemote: true,
    });

    render(<DeleteAgentDialog />);
    await waitFor(() => {
      expect(screen.getByText('config/local.json')).toBeInTheDocument();
    });
    expect(screen.queryByText(/No unsaved changes were found/)).not.toBeInTheDocument();
    expect(screen.getByText('scripts/dev.sh')).toBeInTheDocument();
    expect(screen.getByText('skip-worktree')).toBeInTheDocument();
    expect(screen.getByText('assume-unchanged')).toBeInTheDocument();
    const note = screen.getByTestId('delete-hidden-git-note');
    expect(note).toHaveTextContent('Git is set to hide changes to 2 files (skip-worktree / assume-unchanged)');
    expect(note).toHaveTextContent('Clear the flags with git update-index');
  });

  it('uses singular wording when a single hidden Git flag is present (#6412)', async () => {
    window.clubhouse.agent.getWorktreeStatus = vi.fn().mockResolvedValue({
      isValid: true,
      uncommittedFiles: [
        { path: 'config/local.json', status: 'D', staged: false, hiddenByGit: 'assume-unchanged' },
      ],
      unpushedCommits: [],
      hasRemote: true,
    });

    render(<DeleteAgentDialog />);
    const note = await screen.findByTestId('delete-hidden-git-note');
    expect(note).toHaveTextContent('Git is set to hide changes to 1 file (assume-unchanged)');
    expect(note).toHaveTextContent('Clear the flag with git update-index');
  });

  it('shows unpushed commits list', async () => {
    window.clubhouse.agent.getWorktreeStatus = vi.fn().mockResolvedValue({
      isValid: true,
      uncommittedFiles: [],
      unpushedCommits: [{ hash: 'abc123', shortHash: 'abc1', subject: 'Add feature' }],
      hasRemote: true,
    });

    render(<DeleteAgentDialog />);
    await waitFor(() => {
      expect(screen.getByText('abc1')).toBeInTheDocument();
      expect(screen.getByText('Add feature')).toBeInTheDocument();
    });
  });

  it('closes dialog when Cancel clicked', async () => {
    render(<DeleteAgentDialog />);
    await waitFor(() => screen.getByText(/Delete bold-falcon/));
    fireEvent.click(screen.getByText('Cancel'));
    expect(mockCloseDeleteDialog).toHaveBeenCalled();
  });

  it('closes dialog on Escape key', () => {
    render(<DeleteAgentDialog />);
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(mockCloseDeleteDialog).toHaveBeenCalled();
  });

  it('closes dialog when backdrop clicked', async () => {
    render(<DeleteAgentDialog />);
    const backdrop = document.body.querySelector('.fixed.inset-0');
    fireEvent.click(backdrop!);
    expect(mockCloseDeleteDialog).toHaveBeenCalled();
  });

  it('blocks dismissal via Escape, backdrop, Close and Cancel while delete is busy', async () => {
    let finishDelete!: (result: { ok: boolean; message?: string }) => void;
    mockExecuteDelete.mockImplementationOnce(
      () => new Promise((resolve) => { finishDelete = resolve; }),
    );
    render(<DeleteAgentDialog />);
    await waitFor(() => screen.getByText(/Delete bold-falcon/));

    fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
    expect(mockExecuteDelete).toHaveBeenCalledTimes(1);

    fireEvent.keyDown(document, { key: 'Escape' });
    fireEvent.click(document.body.querySelector('.fixed.inset-0')!);
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(mockCloseDeleteDialog).not.toHaveBeenCalled();

    await act(async () => {
      finishDelete({ ok: false, message: 'cancelled' });
    });
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(mockCloseDeleteDialog).toHaveBeenCalledTimes(1);
  });

  describe('an orchestrator with helpers (#2224)', () => {
    const helpers = [
      { id: 'h1', name: 'scout', color: 'blue', createdAt: 'x', parentAgentId: 'agent-1' },
      { id: 'h2', name: 'fixer', color: 'red', createdAt: 'x', parentAgentId: 'agent-1' },
    ];

    beforeEach(() => {
      window.clubhouse.agent.listHelpers = vi.fn().mockResolvedValue(helpers);
    });

    afterEach(() => {
      window.clubhouse.agent.listHelpers = vi.fn().mockResolvedValue([]);
    });

    it('asks what happens to the helpers before the usual confirmation', async () => {
      render(<DeleteAgentDialog />);
      await waitFor(() => screen.getByTestId('delete-agent-helpers-step'));
      // The count is of direct helpers, the ones Keep releases.
      expect(window.clubhouse.agent.listHelpers).toHaveBeenCalledWith('/home/user/project', 'agent-1', false);
      expect(screen.getByText(/bold-falcon has 2 helpers/)).toBeInTheDocument();
      expect(screen.getByTestId('delete-agent-helpers-dispose')).toHaveTextContent('Their folders move to the Trash.');
      expect(screen.queryByText(/No unsaved changes were found/)).not.toBeInTheDocument();
    });

    it.each(['keep', 'dispose'] as const)('passes the %s choice to the delete', async (choice) => {
      render(<DeleteAgentDialog />);
      await waitFor(() => screen.getByTestId('delete-agent-helpers-step'));
      fireEvent.click(screen.getByTestId(`delete-agent-helpers-${choice}`));
      await waitFor(() => screen.getByText(/No unsaved changes were found/));
      fireEvent.click(screen.getByText('Delete'));
      await waitFor(() => expect(mockExecuteDelete).toHaveBeenCalledWith('agent-1', 'trash', '/home/user/project', choice));
    });

    it('returns to the helper choice with the error when helpers block the delete', async () => {
      mockExecuteDelete.mockResolvedValueOnce({ ok: false, message: 'Nothing was deleted. scout (1 uncommitted file) has unsaved work.' });
      render(<DeleteAgentDialog />);
      await waitFor(() => screen.getByTestId('delete-agent-helpers-step'));
      fireEvent.click(screen.getByTestId('delete-agent-helpers-dispose'));
      await waitFor(() => screen.getByText(/No unsaved changes were found/));
      fireEvent.click(screen.getByText('Delete'));
      await waitFor(() => screen.getByTestId('delete-agent-helpers-step'));
      expect(screen.getByText(/scout \(1 uncommitted file\) has unsaved work/)).toBeInTheDocument();
    });
  });

  describe('an orchestrator whose helpers were disposed (#3182)', () => {
    afterEach(() => {
      window.clubhouse.agent.listHelpers = vi.fn().mockResolvedValue([]);
    });

    it('does not ask about helpers again once they are gone, and keeps the error on the delete step', async () => {
      // Helpers at first; none once the dispose ran, though the orchestrator's own delete failed.
      window.clubhouse.agent.listHelpers = vi.fn()
        .mockResolvedValueOnce([{ id: 'h1', name: 'scout', color: 'blue', createdAt: 'x', parentAgentId: 'agent-1' }])
        .mockResolvedValue([]);
      mockExecuteDelete.mockResolvedValueOnce({ ok: false, message: 'The agent is changing state. Refresh before trying again.' });
      render(<DeleteAgentDialog />);
      await waitFor(() => screen.getByTestId('delete-agent-helpers-step'));
      fireEvent.click(screen.getByTestId('delete-agent-helpers-dispose'));
      await waitFor(() => screen.getByText(/No unsaved changes were found/));
      fireEvent.click(screen.getByText('Delete'));
      await waitFor(() => screen.getByText(/The agent is changing state/));
      expect(screen.queryByTestId('delete-agent-helpers-step')).not.toBeInTheDocument();
      // Deleting again needs no helper choice.
      fireEvent.click(screen.getByText('Delete'));
      await waitFor(() => expect(mockExecuteDelete).toHaveBeenLastCalledWith('agent-1', 'trash', '/home/user/project'));
    });
  });

  describe('helpers the dialog didn\'t know about when it opened (#3182)', () => {
    const scout = { id: 'h1', name: 'scout', color: 'blue', createdAt: 'x', parentAgentId: 'agent-1' };

    afterEach(() => {
      window.clubhouse.agent.listHelpers = vi.fn().mockResolvedValue([]);
    });

    it('asks about helpers when main says it has some now, instead of failing the same way again', async () => {
      // None when it opened; one started before Delete was clicked.
      let started = false;
      window.clubhouse.agent.listHelpers = vi.fn(async () => (started ? [scout] : []));
      mockExecuteDelete.mockImplementationOnce(async () => {
        started = true;
        return { ok: false, message: 'Choose what happens to bold-falcon\'s helpers' };
      });
      render(<DeleteAgentDialog />);
      await waitFor(() => screen.getByText(/No unsaved changes were found/));
      fireEvent.click(screen.getByText('Delete'));
      await waitFor(() => screen.getByTestId('delete-agent-helpers-step'));
      expect(screen.getByText(/bold-falcon has 1 helper\./)).toBeInTheDocument();
      fireEvent.click(screen.getByTestId('delete-agent-helpers-dispose'));
      await waitFor(() => screen.getByText(/No unsaved changes were found/));
      fireEvent.click(screen.getByText('Delete'));
      await waitFor(() => expect(mockExecuteDelete).toHaveBeenLastCalledWith('agent-1', 'trash', '/home/user/project', 'dispose'));
    });

    it('asks about a live helper below a disposed one, which main counts too', async () => {
      // No live direct helper; one live helper of a disposed helper.
      window.clubhouse.agent.listHelpers = vi.fn(async (_p: string, _id: string, recursive?: boolean) => (recursive === false ? [] : [scout]));
      render(<DeleteAgentDialog />);
      await waitFor(() => screen.getByTestId('delete-agent-helpers-step'));
      expect(screen.getByText(/bold-falcon has 1 helper\./)).toBeInTheDocument();
    });
  });

  describe('agents outside the active project (the new chrome tree)', () => {
    it('reads and deletes the worktree in the agent’s own project', async () => {
      resetStores();
      useProjectStore.setState({
        projects: [
          { id: 'proj-1', name: 'my-project', path: '/home/user/project', color: 'indigo' },
          { id: 'proj-2', name: 'other', path: '/home/user/other', color: 'blue' },
        ] as never,
        activeProjectId: 'proj-1',
      });
      useAgentStore.setState({
        deleteDialogAgent: 'agent-2',
        agents: { 'agent-2': { id: 'agent-2', projectId: 'proj-2', name: 'calm-otter', kind: 'durable', status: 'sleeping', color: 'blue', worktreePath: '/home/user/other/.clubhouse/agents/calm-otter' } },
      } as never);
      render(<DeleteAgentDialog />);
      await waitFor(() => screen.getByText(/Delete calm-otter/));
      expect(window.clubhouse.agent.getWorktreeStatus).toHaveBeenCalledWith('/home/user/other', 'agent-2');
      fireEvent.click(screen.getByText('Leave files'));
      await waitFor(() => expect(mockExecuteDelete).toHaveBeenCalledWith('agent-2', 'unregister', '/home/user/other'));
    });

    it('deletes a satellite’s agent on its satellite, whichever project is active', async () => {
      const { useRemoteProjectStore, namespacedAgentId, namespacedProjectId } = await import('../../stores/remoteProjectStore');
      const { useAnnexClientStore } = await import('../../stores/annexClientStore');
      const ra = namespacedAgentId('sat-1', 'bold-owl');
      const requestWorktreeStatus = vi.fn().mockResolvedValue({ isValid: true, uncommittedFiles: [], unpushedCommits: [], hasRemote: true });
      const sendAgentDeleteDurable = vi.fn().mockResolvedValue({ ok: true, message: '' });
      useAnnexClientStore.setState({ requestWorktreeStatus, sendAgentDeleteDurable, satellites: [{ id: 'sat-1', alias: 'Studio' }] } as never);
      useRemoteProjectStore.setState({
        remoteAgents: { [ra]: { id: ra, projectId: namespacedProjectId('sat-1', 'site'), name: 'bold-owl', kind: 'durable', status: 'sleeping', color: 'blue', worktreePath: '/srv/site/wt' } as never },
      });
      useProjectStore.setState({ activeProjectId: null });
      useAgentStore.setState({ deleteDialogAgent: ra });
      render(<DeleteAgentDialog />);
      await waitFor(() => screen.getByText(/Delete bold-owl on Studio/));
      expect(requestWorktreeStatus).toHaveBeenCalledWith('sat-1', 'site', 'bold-owl');
      fireEvent.click(screen.getByText('Leave files'));
      await waitFor(() => expect(sendAgentDeleteDurable).toHaveBeenCalledWith('sat-1', 'site', 'bold-owl', 'unregister', undefined));
      expect(mockExecuteDelete).not.toHaveBeenCalled();
    });

    it('shows why a satellite’s permanent delete failed too', async () => {
      const { useRemoteProjectStore, namespacedAgentId, namespacedProjectId } = await import('../../stores/remoteProjectStore');
      const { useAnnexClientStore } = await import('../../stores/annexClientStore');
      const ra = namespacedAgentId('sat-1', 'bold-owl');
      const requestWorktreeStatus = vi.fn().mockResolvedValue({ isValid: true, uncommittedFiles: [], unpushedCommits: [], hasRemote: true, trashOnDelete: true });
      const sendAgentDeleteDurable = vi.fn()
        .mockResolvedValueOnce({ ok: false, message: 'Not moved to the Trash.', trashFailed: true })
        .mockResolvedValueOnce({ ok: false, message: 'Some files may already be gone.', trashFailed: true });
      useAnnexClientStore.setState({ requestWorktreeStatus, sendAgentDeleteDurable, satellites: [{ id: 'sat-1', alias: 'Studio' }] } as never);
      useRemoteProjectStore.setState({
        remoteAgents: { [ra]: { id: ra, projectId: namespacedProjectId('sat-1', 'site'), name: 'bold-owl', kind: 'durable', status: 'sleeping', color: 'blue', worktreePath: '/srv/site/wt' } as never },
      });
      useProjectStore.setState({ activeProjectId: null });
      useAgentStore.setState({ deleteDialogAgent: ra });
      render(<DeleteAgentDialog />);
      fireEvent.click(await screen.findByRole('button', { name: 'Delete' }));
      fireEvent.click(await screen.findByRole('button', { name: 'Delete permanently\u2026' }));
      const final = screen.getByRole('button', { name: 'Delete permanently' });
      await waitFor(() => expect(final).toBeEnabled(), { timeout: 3000 });
      fireEvent.click(final);
      await waitFor(() => expect(screen.getByTestId('delete-check-note')).toHaveTextContent('Some files may already be gone.'));
    });

    it.each(['Commit & push', 'Cleanup branch'])('tells the person that a satellite kept the folder after %s', async (label) => {
      const { useRemoteProjectStore, namespacedAgentId, namespacedProjectId } = await import('../../stores/remoteProjectStore');
      const { useAnnexClientStore } = await import('../../stores/annexClientStore');
      const { useToastStore } = await import('../../stores/toastStore');
      useToastStore.setState({ toasts: [] });
      const ra = namespacedAgentId('sat-1', 'bold-owl');
      const requestWorktreeStatus = vi.fn().mockResolvedValue({
        isValid: true, branch: 'b', uncommittedFiles: [{ path: 'a.ts', status: 'M', staged: false }], unpushedCommits: [], hasRemote: true, trashOnDelete: true,
      });
      const sendAgentDeleteDurable = vi.fn().mockResolvedValue({ ok: true, message: 'Pushed. Its folder was kept.', notice: 'Its folder was kept.' });
      useAnnexClientStore.setState({ requestWorktreeStatus, sendAgentDeleteDurable, satellites: [{ id: 'sat-1', alias: 'Studio' }] } as never);
      useRemoteProjectStore.setState({
        remoteAgents: { [ra]: { id: ra, projectId: namespacedProjectId('sat-1', 'site'), name: 'bold-owl', kind: 'durable', status: 'sleeping', color: 'blue', worktreePath: '/srv/site/wt' } as never },
      });
      useProjectStore.setState({ activeProjectId: null });
      useAgentStore.setState({ deleteDialogAgent: ra });
      render(<DeleteAgentDialog />);
      fireEvent.click(await screen.findByText(label));
      await waitFor(() => expect(useToastStore.getState().toasts).toMatchObject([{ message: 'bold-owl was deleted. Its folder was kept.', sticky: true }]));
    });

    it('tells the person about a commit a satellite could not keep', async () => {
      const { useRemoteProjectStore, namespacedAgentId, namespacedProjectId } = await import('../../stores/remoteProjectStore');
      const { useAnnexClientStore } = await import('../../stores/annexClientStore');
      const { useToastStore } = await import('../../stores/toastStore');
      useToastStore.setState({ toasts: [] });
      const ra = namespacedAgentId('sat-1', 'bold-owl');
      const requestWorktreeStatus = vi.fn().mockResolvedValue({ isValid: true, uncommittedFiles: [], unpushedCommits: [], hasRemote: true, trashOnDelete: true });
      const sendAgentDeleteDurable = vi.fn().mockResolvedValue({ ok: true, message: '', notice: 'Its commit abc is on no branch.' });
      useAnnexClientStore.setState({ requestWorktreeStatus, sendAgentDeleteDurable, satellites: [{ id: 'sat-1', alias: 'Studio' }] } as never);
      useRemoteProjectStore.setState({
        remoteAgents: { [ra]: { id: ra, projectId: namespacedProjectId('sat-1', 'site'), name: 'bold-owl', kind: 'durable', status: 'sleeping', color: 'blue', worktreePath: '/srv/site/wt' } as never },
      });
      useProjectStore.setState({ activeProjectId: null });
      useAgentStore.setState({ deleteDialogAgent: ra });
      render(<DeleteAgentDialog />);
      fireEvent.click(await screen.findByRole('button', { name: 'Delete' }));
      await waitFor(() => expect(useToastStore.getState().toasts).toMatchObject([{ message: 'bold-owl was deleted. Its commit abc is on no branch.', sticky: true }]));
    });

    it('tells the person what is left of helpers a satellite deleted when the agent itself stayed', async () => {
      const { useRemoteProjectStore, namespacedAgentId, namespacedProjectId } = await import('../../stores/remoteProjectStore');
      const { useAnnexClientStore } = await import('../../stores/annexClientStore');
      const { useToastStore } = await import('../../stores/toastStore');
      useToastStore.setState({ toasts: [] });
      const ra = namespacedAgentId('sat-1', 'bold-owl');
      const requestWorktreeStatus = vi.fn().mockResolvedValue({ isValid: true, uncommittedFiles: [], unpushedCommits: [], hasRemote: true, trashOnDelete: true });
      const sendAgentDeleteDurable = vi.fn().mockResolvedValue({
        ok: false, message: 'Not moved to the Trash.', trashFailed: true, helpers: { ok: true, message: 'Deleted 1 helper(s)', helperIds: ['h1'], folderNotes: 'scout: Its folder was kept.' },
      });
      useAnnexClientStore.setState({ requestWorktreeStatus, sendAgentDeleteDurable, satellites: [{ id: 'sat-1', alias: 'Studio' }] } as never);
      useRemoteProjectStore.setState({
        remoteAgents: { [ra]: { id: ra, projectId: namespacedProjectId('sat-1', 'site'), name: 'bold-owl', kind: 'durable', status: 'sleeping', color: 'blue', worktreePath: '/srv/site/wt' } as never },
      });
      useProjectStore.setState({ activeProjectId: null });
      useAgentStore.setState({ deleteDialogAgent: ra });
      render(<DeleteAgentDialog />);
      fireEvent.click(await screen.findByRole('button', { name: 'Delete' }));
      await waitFor(() => expect(useToastStore.getState().toasts).toMatchObject([
        { message: 'bold-owl was not deleted, but some of its helpers were. scout: Its folder was kept.', sticky: true },
      ]));
      expect(mockCloseDeleteDialog).not.toHaveBeenCalled();
    });

    it('lets the user leave after a remote delete outcome stays unknown, without sending again', async () => {
      const { useRemoteProjectStore, namespacedAgentId, namespacedProjectId } = await import('../../stores/remoteProjectStore');
      const { useAnnexClientStore } = await import('../../stores/annexClientStore');
      const ra = namespacedAgentId('sat-1', 'bold-owl');
      const unknown = { ok: false, message: 'Outcome unknown. Do not submit again.', operationReceipt: { id: 'del-intent', host: 'sat-1', state: 'unknown', lookup: 'available' } };
      const sendAgentDeleteDurable = vi.fn().mockResolvedValue(unknown);
      useAnnexClientStore.setState({
        satellites: [{ id: 'sat-1', alias: 'Studio' }] as never,
        requestWorktreeStatus: vi.fn().mockResolvedValue({ isValid: true, uncommittedFiles: [], unpushedCommits: [], hasRemote: true }),
        sendAgentDeleteDurable,
      } as never);
      window.clubhouse.annexClient.operationReceipt = vi.fn().mockResolvedValue(unknown);
      useRemoteProjectStore.setState({ remoteAgents: { [ra]: { id: ra, projectId: namespacedProjectId('sat-1', 'site'), name: 'bold-owl', kind: 'durable', status: 'sleeping', color: 'blue', worktreePath: '/srv/site/wt' } as never } });
      useAgentStore.setState({ deleteDialogAgent: ra });
      render(<DeleteAgentDialog />);
      await screen.findByText(/Delete bold-owl on Studio/);
      fireEvent.click(screen.getByText('Leave files'));
      fireEvent.click(await screen.findByRole('button', { name: 'Check outcome' }));
      await waitFor(() => expect(window.clubhouse.annexClient.operationReceipt).toHaveBeenCalledTimes(1));
      await screen.findByRole('button', { name: 'Check outcome' });
      // The delete choices stay locked while the outcome is unknown...
      expect(screen.getByRole('button', { name: 'Leave files' })).toBeDisabled();
      // ...but leaving is allowed.
      fireEvent.keyDown(document, { key: 'Escape' });
      expect(mockCloseDeleteDialog).toHaveBeenCalledTimes(1);
      expect(sendAgentDeleteDurable).toHaveBeenCalledTimes(1);
      expect(mockExecuteDelete).not.toHaveBeenCalled();
    });

    it('keeps the named remote dialog open and shows a host refusal', async () => {
      const { useRemoteProjectStore, namespacedAgentId, namespacedProjectId } = await import('../../stores/remoteProjectStore');
      const { useAnnexClientStore } = await import('../../stores/annexClientStore');
      const ra = namespacedAgentId('sat-1', 'bold-owl');
      useAnnexClientStore.setState({
        satellites: [{ id: 'sat-1', alias: 'Studio' }] as never,
        requestWorktreeStatus: vi.fn().mockResolvedValue({ isValid: true, uncommittedFiles: [], unpushedCommits: [], hasRemote: true }),
        sendAgentDeleteDurable: vi.fn().mockResolvedValue({ ok: false, message: 'Studio refused deletion' }),
      });
      useRemoteProjectStore.setState({ remoteAgents: { [ra]: { id: ra, projectId: namespacedProjectId('sat-1', 'site'), name: 'bold-owl', kind: 'durable', status: 'sleeping', color: 'blue', worktreePath: '/srv/site/wt' } as never } });
      useAgentStore.setState({ deleteDialogAgent: ra });
      render(<DeleteAgentDialog />);
      await screen.findByText(/Delete bold-owl on Studio/);
      fireEvent.click(screen.getByText('Leave files'));
      expect(await screen.findByText('Studio refused deletion')).toBeInTheDocument();
      expect(screen.getByText(/Delete bold-owl on Studio/)).toBeInTheDocument();
      expect(mockCloseDeleteDialog).not.toHaveBeenCalled();
    });

    it('asks about a satellite agent’s helpers when its desktop needs a choice, then deletes with it (#3199)', async () => {
      const { useRemoteProjectStore, namespacedAgentId, namespacedProjectId } = await import('../../stores/remoteProjectStore');
      const { useAnnexClientStore } = await import('../../stores/annexClientStore');
      const ra = namespacedAgentId('sat-1', 'bold-owl');
      const requestWorktreeStatus = vi.fn().mockResolvedValue({ isValid: true, uncommittedFiles: [], unpushedCommits: [], hasRemote: true });
      const sendAgentDeleteDurable = vi.fn()
        .mockResolvedValueOnce({
          ok: false, message: 'bold-owl has 2 helpers. Choose whether to dispose or keep them.',
          needsHelperChoice: { helpers: [{ id: 'h1', name: 'scout' }, { id: 'h2', name: 'fixer' }] },
        })
        .mockResolvedValueOnce({ ok: true, message: 'Removed', deleted: true });
      useAnnexClientStore.setState({ requestWorktreeStatus, sendAgentDeleteDurable, satellites: [{ id: 'sat-1', alias: 'Studio' }] } as never);
      useRemoteProjectStore.setState({
        remoteAgents: { [ra]: { id: ra, projectId: namespacedProjectId('sat-1', 'site'), name: 'bold-owl', kind: 'durable', status: 'sleeping', color: 'blue', worktreePath: '/srv/site/wt' } as never },
      });
      useProjectStore.setState({ activeProjectId: null });
      useAgentStore.setState({ deleteDialogAgent: ra });
      render(<DeleteAgentDialog />);
      await waitFor(() => screen.getByText(/Delete bold-owl on Studio/));
      fireEvent.click(screen.getByText('Leave files'));
      const step = await screen.findByTestId('delete-agent-helpers-step');
      expect(step).toHaveTextContent('Delete bold-owl on Studio?');
      expect(step).toHaveTextContent('bold-owl has 2 helpers.');
      fireEvent.click(screen.getByTestId('delete-agent-helpers-keep'));
      await waitFor(() => expect(sendAgentDeleteDurable).toHaveBeenLastCalledWith('sat-1', 'site', 'bold-owl', 'unregister', 'keep'));
      await waitFor(() => expect(mockCloseDeleteDialog).toHaveBeenCalled());
    });

    it('lists remote helpers upfront and blocks dispose when remote preview finds unsaved work (#4666)', async () => {
      const { useRemoteProjectStore, namespacedAgentId, namespacedProjectId } = await import('../../stores/remoteProjectStore');
      const { useAnnexClientStore } = await import('../../stores/annexClientStore');
      const ra = namespacedAgentId('sat-1', 'bold-owl');
      const requestWorktreeStatus = vi.fn().mockResolvedValue({ isValid: true, uncommittedFiles: [], unpushedCommits: [], hasRemote: true });
      const sendAgentDeleteDurable = vi.fn().mockResolvedValue({ ok: true, message: '' });
      window.clubhouse.annexClient.agentListHelpers = vi.fn().mockResolvedValue([
        { projectId: 'site', projectName: 'Site', config: { id: 'h1', name: 'scout', color: 'blue', createdAt: 'x', parentAgentId: 'bold-owl' } },
      ]);
      window.clubhouse.annexClient.agentDeleteHelpersPreview = vi.fn().mockResolvedValue({
        ok: false,
        message: 'blocked',
        blocked: [{ agentId: 'h1', name: 'scout', checks: { dirty: 2, unpushed: 0, unmerged: 0 } }],
      });
      useAnnexClientStore.setState({ requestWorktreeStatus, sendAgentDeleteDurable, satellites: [{ id: 'sat-1', alias: 'Studio' }] } as never);
      useRemoteProjectStore.setState({
        remoteAgents: { [ra]: { id: ra, projectId: namespacedProjectId('sat-1', 'site'), name: 'bold-owl', kind: 'durable', status: 'sleeping', color: 'blue', worktreePath: '/srv/site/wt' } as never },
      });
      useProjectStore.setState({ activeProjectId: null });
      useAgentStore.setState({ deleteDialogAgent: ra });

      render(<DeleteAgentDialog />);
      const step = await screen.findByTestId('delete-agent-helpers-step');
      expect(step).toHaveTextContent('bold-owl has 1 helper.');
      expect(window.clubhouse.annexClient.agentListHelpers).toHaveBeenCalledWith('sat-1', 'site', 'bold-owl', false, false);

      fireEvent.click(screen.getByTestId('delete-agent-helpers-dispose'));
      await waitFor(() => screen.getByText(/No uncommitted changes detected/));
      fireEvent.click(screen.getByRole('button', { name: 'Delete' }));

      await waitFor(() => expect(window.clubhouse.annexClient.agentDeleteHelpersPreview).toHaveBeenCalledWith('sat-1', 'site', 'bold-owl', 'dispose'));
      expect(await screen.findByTestId('delete-agent-helpers-step')).toHaveTextContent('scout (2 uncommitted files)');
      expect(sendAgentDeleteDurable).not.toHaveBeenCalled();

      window.clubhouse.annexClient.agentListHelpers = vi.fn().mockResolvedValue([]);
      window.clubhouse.annexClient.agentDeleteHelpersPreview = vi.fn().mockResolvedValue({ ok: true, message: 'No helpers', helperIds: [] });
    });

    it('shows a thrown error without Electron’s IPC prefix', async () => {
      mockExecuteDelete.mockRejectedValueOnce(new Error("Error invoking remote method 'agent:delete': Error: Lead couldn't be stopped."));
      useAgentStore.setState({
        deleteDialogAgent: 'agent-2',
        agents: { 'agent-2': { id: 'agent-2', projectId: 'proj-2', name: 'calm-otter', kind: 'durable', status: 'sleeping', color: 'blue', worktreePath: '/home/user/other/.clubhouse/agents/calm-otter' } },
      } as never);
      render(<DeleteAgentDialog />);
      await waitFor(() => screen.getByText(/Delete calm-otter/));
      fireEvent.click(screen.getByText('Leave files'));
      expect(await screen.findByText("Lead couldn't be stopped.")).toBeInTheDocument();
      expect(screen.queryByText(/Error invoking remote method/)).not.toBeInTheDocument();
    });
  });
});

describe('local same-confirmation ignored preview', () => {
  beforeEach(() => {
    vi.clearAllMocks(); resetStores();
    window.clubhouse.agent.getWorktreeStatus = vi.fn().mockResolvedValue({ isValid: true, uncommittedFiles: [{ path: 'tracked', status: 'M' }], unpushedCommits: [], hasRemote: true });
    window.clubhouse.agent.previewDeletePatchExport = vi.fn().mockResolvedValue({ reference: 'original-preview', ignored: { files: 2, folders: 1, namedFiles: ['.env'], moreNamedFiles: 0, folderNames: ['node_modules/'], moreFolders: 0, otherFiles: 1 } });
  });
  it('discloses plain names/counts in the existing Save confirmation and sends only its opaque reference', async () => {
    render(<DeleteAgentDialog />); await screen.findByTestId('legacy-ignored-notice');
    expect(screen.getByText('.env')).toBeInTheDocument(); expect(screen.getByText('node_modules/')).toBeInTheDocument(); expect(screen.getByText('folders listed are not saved, including everything inside them')).toBeInTheDocument();
    expect(screen.queryAllByRole('link')).toHaveLength(0); expect(mockExecuteDelete).not.toHaveBeenCalled();
    fireEvent.click(screen.getByText('Save as patch')); await waitFor(() => expect(mockExecuteDelete).toHaveBeenCalledWith('agent-1', 'save-patch', '/home/user/project', undefined, 'original-preview'));
  });
  it('has no ignored notice for zero and refuses to offer Save while preview is incomplete', async () => {
    let resolve!: (value: unknown) => void; vi.mocked(window.clubhouse.agent.previewDeletePatchExport).mockReturnValue(new Promise(r => { resolve = r; }) as never);
    render(<DeleteAgentDialog />); const save = await screen.findByRole('button', { name: /Save as patch/ }); expect(save).toBeDisabled(); fireEvent.click(save); expect(mockExecuteDelete).not.toHaveBeenCalled();
    resolve({ reference: 'zero', ignored: { files: 0, folders: 0, namedFiles: [], moreNamedFiles: 0, folderNames: [], moreFolders: 0, otherFiles: 0 } });
    await waitFor(() => expect(save).toBeEnabled()); expect(screen.queryByTestId('legacy-ignored-notice')).toBeNull();
  });
  it('retires every old local preview across A to B to A without enabling Save or reusing its reference', async () => {
    const requests: Array<(value: unknown) => void> = []; vi.mocked(window.clubhouse.agent.previewDeletePatchExport).mockImplementation(() => new Promise(resolve => { requests.push(resolve as (value: unknown) => void); }));
    render(<DeleteAgentDialog />); await waitFor(() => expect(requests).toHaveLength(1));
    act(() => useAgentStore.setState(state => ({ deleteDialogAgent: 'agent-2', agents: { ...state.agents, 'agent-2': { ...state.agents['agent-1'], id: 'agent-2', name: 'Second' } } })));
    await waitFor(() => expect(requests).toHaveLength(2)); act(() => useAgentStore.setState({ deleteDialogAgent: 'agent-1' })); await waitFor(() => expect(requests).toHaveLength(3));
    const empty = { files: 0, folders: 0, namedFiles: [], moreNamedFiles: 0, folderNames: [], moreFolders: 0, otherFiles: 0 };
    await act(async () => { requests[0]({ reference: 'retired-A', ignored: empty }); requests[1]({ reference: 'retired-B', ignored: empty }); });
    expect(screen.getByRole('button', { name: /Save as patch/ })).toBeDisabled(); expect(mockExecuteDelete).not.toHaveBeenCalled();
    await act(async () => { requests[2]({ reference: 'current-A', ignored: empty }); });
    fireEvent.click(screen.getByText('Save as patch')); await waitFor(() => expect(mockExecuteDelete).toHaveBeenCalledWith('agent-1', 'save-patch', '/home/user/project', undefined, 'current-A'));
  });

  it('captures the preservation preview only after ordinary selected-target Git status has settled', async () => {
    let resolve!: (value: unknown) => void; vi.mocked(window.clubhouse.agent.getWorktreeStatus).mockReturnValue(new Promise(r => { resolve = r; }) as never);
    render(<DeleteAgentDialog />); expect(window.clubhouse.agent.previewDeletePatchExport).not.toHaveBeenCalled();
    await act(async () => { resolve({ isValid: true, uncommittedFiles: [{ path: 'tracked', status: 'M' }], unpushedCommits: [], hasRemote: true }); });
    await screen.findByTestId('legacy-ignored-notice'); expect(window.clubhouse.agent.previewDeletePatchExport).toHaveBeenCalledOnce();
    expect(mockExecuteDelete).not.toHaveBeenCalled();
  });

  it('skips re-rendering on unrelated agent detailedStatus and project icon updates', async () => {
    let renders = 0;
    const { Profiler } = await import('react');
    render(
      <Profiler id="delete-dialog" onRender={() => { renders += 1; }}>
        <DeleteAgentDialog />
      </Profiler>,
    );
    await screen.findByTestId('legacy-ignored-notice');
    const settled = renders;

    act(() => {
      useAgentStore.setState((s) => ({
        agentDetailedStatus: { ...s.agentDetailedStatus, other: { state: 'working', message: 'Busy', timestamp: 123 } },
        agents: { ...s.agents, other: { id: 'other', projectId: 'proj-1', name: 'Other', kind: 'durable', status: 'running', color: 'green' } as never },
      }));
      useProjectStore.setState((s) => ({
        projectIcons: { ...s.projectIcons, 'proj-2': 'data:image/png;base64,xyz' },
      }));
    });
    expect(renders).toBe(settled);
  });

});
