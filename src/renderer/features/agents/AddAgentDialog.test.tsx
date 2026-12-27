import { render, screen, fireEvent, waitFor, act } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { AddAgentDialog } from './AddAgentDialog';
import { useOrchestratorStore } from '../../stores/orchestratorStore';
import { useDefaultAccessStore } from '../../stores/defaultAccessStore';

vi.mock('../../../shared/name-generator', () => ({
  generateDurableName: () => 'test-agent',
  AGENT_COLORS: [
    { id: 'indigo', hex: '#6366f1', label: 'Indigo' },
    { id: 'emerald', hex: '#10b981', label: 'Emerald' },
    { id: 'amber', hex: '#f59e0b', label: 'Amber' },
  ],
}));

vi.mock('../../hooks/useModelOptions', () => ({
  useModelOptions: () => ({
    options: [
      { id: 'default', label: 'Default' },
      { id: 'opus', label: 'Opus' },
    ],
    loading: false,
  }),
}));

vi.mock('../../hooks/useEffectiveOrchestrators', () => ({
  useEffectiveOrchestrators: () => ({
    effectiveOrchestrators: [
      { id: 'claude-code', displayName: 'Claude Code', shortName: 'CC', capabilities: { permissions: true } },
    ],
  }),
}));

function resetStores() {
  useOrchestratorStore.setState({
    enabled: ['claude-code'],
    allOrchestrators: [
      {
        id: 'claude-code',
        displayName: 'Claude Code',
        shortName: 'CC',
        capabilities: { headless: true, structuredOutput: true, hooks: true, sessionResume: true, permissions: true },
      },
    ],
    availability: { 'claude-code': { available: true } },
  });
}

describe('AddAgentDialog', () => {
  const defaultProps = {
    onClose: vi.fn(),
    onCreate: vi.fn(),
    projectPath: '/home/user/project',
  };

  beforeEach(() => {
    vi.clearAllMocks();
    resetStores();
    window.clubhouse.app.getDefaultAccess = vi.fn().mockResolvedValue('ask');
    useDefaultAccessStore.setState({ defaultAccess: 'ask' });
  });

  it('renders without crash', async () => {
    await renderSettled(<AddAgentDialog {...defaultProps} />);
    expect(screen.getByText('New Agent')).toBeInTheDocument();
  });

  it('pre-fills with generated name', async () => {
    await renderSettled(<AddAgentDialog {...defaultProps} />);
    expect(screen.getByRole('textbox', { name: 'Name' })).toHaveValue('test-agent');
    expect(screen.getByRole('button', { name: 'Randomize' })).toBeInTheDocument();
  });

  it('exposes the chosen color and moves through the group as one Tab stop', async () => {
    const user = userEvent.setup();
    await renderSettled(<AddAgentDialog {...defaultProps} />);
    expect(screen.getByRole('radiogroup', { name: 'Color' })).toBeInTheDocument();
    const first = screen.getByRole('radio', { name: 'Indigo' });
    expect(first).toBeChecked();
    first.focus();
    await user.keyboard('{ArrowLeft}');
    const amber = screen.getByRole('radio', { name: 'Amber' });
    expect(amber).toHaveFocus();
    expect(amber).toBeChecked();
    expect(first).not.toBeChecked();
    await user.tab({ shift: true });
    expect(screen.getByRole('button', { name: 'Randomize' })).toHaveFocus();
    await user.tab();
    expect(amber).toHaveFocus();
    await user.click(screen.getByText('Create Agent'));
    expect(defaultProps.onCreate.mock.calls[0][1]).toBe('amber');
  });

  it('announces a creation error that arrives while the dialog is open', async () => {
    const { rerender } = await renderSettled(<AddAgentDialog {...defaultProps} />);
    rerender(<AddAgentDialog {...defaultProps} error="Name already taken" />);
    expect(screen.getByRole('alert')).toHaveTextContent('Name already taken');
  });

  it('renders color picker', async () => {
    await renderSettled(<AddAgentDialog {...defaultProps} />);
    expect(screen.getByTitle('Indigo')).toBeInTheDocument();
    expect(screen.getByTitle('Emerald')).toBeInTheDocument();
    expect(screen.getByTitle('Amber')).toBeInTheDocument();
  });

  it('renders model selector', async () => {
    await renderSettled(<AddAgentDialog {...defaultProps} />);
    expect(screen.getByText('Default')).toBeInTheDocument();
  });

  it('renders orchestrator selector', async () => {
    await renderSettled(<AddAgentDialog {...defaultProps} />);
    expect(screen.getByText('Claude Code')).toBeInTheDocument();
  });

  it('labels the worktree switch and keeps it out of form submission', async () => {
    await renderSettled(<AddAgentDialog {...defaultProps} />);
    const worktree = screen.getByRole('switch', { name: 'Use git worktree' });
    expect(worktree).toHaveAccessibleDescription('(isolated branch + directory)');
    expect(worktree).not.toBeChecked();
    await userEvent.click(screen.getByText('Use git worktree'));
    expect(worktree).toBeChecked();
    expect(defaultProps.onCreate).not.toHaveBeenCalled();
  });

  it('renders the Access picker with the levels the CLI has (#2761)', async () => {
    await renderSettled(<AddAgentDialog {...defaultProps} />);
    const access = screen.getByLabelText('Access') as HTMLSelectElement;
    expect([...access.options].map((o) => o.textContent)).toEqual(['Plan', 'Ask first', 'Auto-accept edits', 'Auto', 'Full access']);
    expect(screen.queryByText(/Free Agent/)).not.toBeInTheDocument();
  });

  it('calls onCreate on form submit', async () => {
    await renderSettled(<AddAgentDialog {...defaultProps} />);
    await act(async () => { fireEvent.click(screen.getByText('Create Agent')); });
    expect(defaultProps.onCreate).toHaveBeenCalledWith(
      'test-agent', 'indigo', 'default', false, 'claude-code', 'ask', undefined,
    );
  });

  it('calls onClose when Cancel clicked', async () => {
    await renderSettled(<AddAgentDialog {...defaultProps} />);
    await act(async () => { fireEvent.click(screen.getByText('Cancel')); });
    expect(defaultProps.onClose).toHaveBeenCalled();
  });

  it('calls onClose when backdrop clicked', async () => {
    await renderSettled(<AddAgentDialog {...defaultProps} />);
    const backdrop = document.body.querySelector('.fixed.inset-0');
    await act(async () => { fireEvent.click(backdrop!); });
    expect(defaultProps.onClose).toHaveBeenCalled();
  });

  it('does not submit with empty name', async () => {
    await renderSettled(<AddAgentDialog {...defaultProps} />);
    const input = screen.getByDisplayValue('test-agent');
    await act(async () => { fireEvent.change(input, { target: { value: '' } }); });
    await act(async () => { fireEvent.click(screen.getByText('Create Agent')); });
    expect(defaultProps.onCreate).not.toHaveBeenCalled();
  });

  it('allows changing agent name', async () => {
    await renderSettled(<AddAgentDialog {...defaultProps} />);
    const input = screen.getByDisplayValue('test-agent');
    await act(async () => { fireEvent.change(input, { target: { value: 'my-custom-agent' } }); });
    await act(async () => { fireEvent.click(screen.getByText('Create Agent')); });
    expect(defaultProps.onCreate).toHaveBeenCalledWith(
      'my-custom-agent', 'indigo', 'default', false, 'claude-code', 'ask', undefined,
    );
  });

  it('enables worktree option', async () => {
    await renderSettled(<AddAgentDialog {...defaultProps} />);
    const worktree = screen.getByRole('switch', { name: /worktree/i });
    await act(async () => { fireEvent.click(worktree); });
    await act(async () => { fireEvent.click(screen.getByText('Create Agent')); });
    expect(defaultProps.onCreate).toHaveBeenCalledWith(
      'test-agent', 'indigo', 'default', true, 'claude-code', 'ask', undefined,
    );
  });

  it('blocks a worktree agent whose name is not a valid folder and branch name (#2221)', async () => {
    await renderSettled(<AddAgentDialog {...defaultProps} />);
    await act(async () => { fireEvent.click(screen.getByRole('switch', { name: /worktree/i })); });
    await act(async () => { fireEvent.change(screen.getByDisplayValue('test-agent'), { target: { value: 'x$(touch pwned)' } }); });
    const error = screen.getByTestId('add-agent-name-error');
    expect(error.textContent).toBe('Use only letters, digits, - and _ in the agent name.');
    const input = screen.getByDisplayValue('x$(touch pwned)');
    expect(input).toHaveAttribute('aria-invalid', 'true');
    expect(input).toHaveAttribute('aria-describedby', error.id);
    expect(screen.getByText('Create Agent')).toBeDisabled();
    await act(async () => { fireEvent.click(screen.getByText('Create Agent')); });
    expect(defaultProps.onCreate).not.toHaveBeenCalled();
  });

  it('allows any display name when the agent has no worktree', async () => {
    await renderSettled(<AddAgentDialog {...defaultProps} />);
    await act(async () => { fireEvent.change(screen.getByDisplayValue('test-agent'), { target: { value: 'My Agent' } }); });
    expect(screen.queryByTestId('add-agent-name-error')).not.toBeInTheDocument();
    await act(async () => { fireEvent.click(screen.getByText('Create Agent')); });
    expect(defaultProps.onCreate).toHaveBeenCalledWith(
      'My Agent', 'indigo', 'default', false, 'claude-code', 'ask', undefined,
    );
  });

  it('offers no persona and creates the agent without one (#2901)', async () => {
    await renderSettled(<AddAgentDialog {...defaultProps} />);
    expect(screen.queryByTestId('add-agent-persona-select')).not.toBeInTheDocument();
    await act(async () => { fireEvent.click(screen.getByText('Create Agent')); });
    expect(defaultProps.onCreate).toHaveBeenCalledWith('test-agent', 'indigo', 'default', false, 'claude-code', 'ask', undefined);
  });

  describe('error surfacing (#1564)', () => {
    it('shows no error banner by default', async () => {
      await renderSettled(<AddAgentDialog {...defaultProps} />);
      expect(screen.queryByTestId('add-agent-dialog-error')).not.toBeInTheDocument();
    });

    it('shows the error banner when an error prop is passed', async () => {
      await renderSettled(<AddAgentDialog {...defaultProps} error="Plugin 'canvas' requires 'agents.free-agent-mode' permission" />);
      expect(screen.getByTestId('add-agent-dialog-error')).toBeInTheDocument();
      expect(screen.getByText(/requires 'agents.free-agent-mode' permission/)).toBeInTheDocument();
    });

    it('hides the error banner when error is null', async () => {
      const { rerender } = await renderSettled(<AddAgentDialog {...defaultProps} error="boom" />);
      expect(screen.getByTestId('add-agent-dialog-error')).toBeInTheDocument();
      await act(async () => { rerender(<AddAgentDialog {...defaultProps} error={null} />); });
      expect(screen.queryByTestId('add-agent-dialog-error')).not.toBeInTheDocument();
    });
  });

  describe('Access starts at the Default access (#1567, #2761)', () => {
    it('starts at Ask first when that is the Default access', async () => {
      await renderSettled(<AddAgentDialog {...defaultProps} />);
      expect((screen.getByLabelText('Access') as HTMLSelectElement).value).toBe('ask');
    });

    it('starts at the Default access and submits the level picked', async () => {
      window.clubhouse.app.getDefaultAccess = vi.fn().mockResolvedValue('auto');
      await renderSettled(<AddAgentDialog {...defaultProps} />);
      const access = screen.getByLabelText('Access') as HTMLSelectElement;
      await waitFor(() => expect(access.value).toBe('auto'));
      expect(screen.getByText('A check decides what needs your approval. It can be wrong.')).toBeInTheDocument();
      await act(async () => { fireEvent.click(screen.getByText('Create Agent')); });
      expect((defaultProps.onCreate as any).mock.calls[0][5]).toBe('auto');
      await act(async () => { fireEvent.change(access, { target: { value: 'full_access' } }); });
      await act(async () => { fireEvent.click(screen.getByText('Create Agent')); });
      expect((defaultProps.onCreate as any).mock.calls[1][5]).toBe('full_access');
    });

    it("stays at Ask first, disabled, for a CLI that doesn't support permissions", async () => {
      window.clubhouse.app.getDefaultAccess = vi.fn().mockResolvedValue('full_access');
      await act(async () => { useOrchestratorStore.setState({ allOrchestrators: [{ id: 'claude-code', displayName: 'Claude Code', shortName: 'CC', capabilities: { permissions: false } }] as never }); });
      await renderSettled(<AddAgentDialog {...defaultProps} />);
      await waitFor(() => expect(useDefaultAccessStore.getState().defaultAccess).toBe('full_access'));
      const access = screen.getByLabelText('Access') as HTMLSelectElement;
      expect(access.value).toBe('ask');
      expect(access.disabled).toBe(true);
      expect(screen.getByText('Not supported by this CLI.')).toBeInTheDocument();
      await act(async () => { fireEvent.click(screen.getByText('Create Agent')); });
      expect((defaultProps.onCreate as any).mock.calls[0][5]).toBe('ask');
    });
  });

  it('does not render a Structured Mode toggle, even with the legacy experimental flag set', async () => {
    window.clubhouse.app.getExperimentalSettings = vi.fn().mockResolvedValue({ structuredMode: true });
    await renderSettled(<AddAgentDialog {...defaultProps} />);
    await waitFor(() => {
      expect(screen.getByText('Create Agent')).toBeInTheDocument();
    });
    expect(screen.queryByTestId('structured-mode-field')).not.toBeInTheDocument();
    expect(screen.queryByText('Use Structured Mode')).not.toBeInTheDocument();
  });

  it('calls onCreate with exactly seven positional args (no structuredMode or persona slot)', async () => {
    await renderSettled(<AddAgentDialog {...defaultProps} />);
    await act(async () => { fireEvent.click(screen.getByText('Create Agent')); });
    expect((defaultProps.onCreate as any).mock.calls[0]).toHaveLength(7);
  });
});

// Settle bridge reads triggered by mount before asserting on the resulting UI.
async function renderSettled(...args: Parameters<typeof render>) {
  let view!: ReturnType<typeof render>;
  await act(async () => { view = render(...args); });
  return view;
}
