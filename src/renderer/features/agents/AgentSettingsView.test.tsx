import { claudeContextWindowOptions } from '../../../shared/context-window';
import { render, cleanup, screen, fireEvent, waitFor, act } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { useDefaultAccessStore } from '../../stores/defaultAccessStore';
import { useAgentStore } from '../../stores/agentStore';
import { useProjectStore } from '../../stores/projectStore';
import { useOrchestratorStore } from '../../stores/orchestratorStore';
import { AgentSettingsView } from './AgentSettingsView';
import { useAgentSettingsPages, requestCloseAgentSettings, requestLeaveAgentSettings } from './agentSettingsPages';
import { useToastStore } from '../../stores/toastStore';
import { useChromeFlagStore } from '../../chrome/chromeFlag';
import type { Agent } from '../../../shared/types';

vi.mock('./RemoteAgentSettingsView', () => ({ RemoteAgentSettingsView: () => <div data-testid="remote-agent-settings">Remote settings editor</div> }));

// Mock heavy child components
vi.mock('../../components/SettingsMonacoEditor', () => ({
  SettingsMonacoEditor: ({ value, onChange, readOnly }: any) => (
    <textarea
      data-testid="monaco-editor"
      value={value}
      onChange={(e) => onChange(e.target.value)}
      readOnly={readOnly}
    />
  ),
}));

vi.mock('./UtilityTerminal', () => ({
  UtilityTerminal: () => <div data-testid="utility-terminal" />,
}));

vi.mock('../../components/ImageCropDialog', () => ({
  ImageCropDialog: () => <div data-testid="image-crop-dialog" />,
}));

let skillsProps: any;
vi.mock('./SkillsSection', () => ({
  SkillsSection: (props: any) => {
    skillsProps = props;
    return <div data-testid="skills-section" data-disabled={String(props.disabled)} />;
  },
}));

vi.mock('./CodexMcpSection', () => ({ CodexMcpSection: (props: { disabled: boolean }) => <div data-testid="codex-mcp-section" data-disabled={String(props.disabled)} /> }));

let mcpProps: any;
vi.mock('./McpJsonSection', () => ({
  McpJsonSection: (props: any) => {
    mcpProps = props;
    return <div data-testid="mcp-json-section" data-disabled={String(props.disabled)} />;
  },
}));

// NOTE: useModelOptions is deliberately NOT mocked. It fetches asynchronously via
// window.clubhouse.agent.getModelOptions and reports a `default`-only placeholder
// while in flight — mocking it away with a synchronous full list is what hid the
// "Sonnet loads as Custom..." bug. Tests drive the real hook through the IPC mock.
const MODEL_OPTION_LIST = [
  { id: 'default', label: 'Default' },
  { id: 'opus', label: 'Opus' },
  { id: 'sonnet', label: 'Sonnet' },
];

const defaultAgent: Agent = {
  id: 'agent-1',
  projectId: 'proj-1',
  name: 'bold-falcon',
  kind: 'durable',
  status: 'sleeping',
  color: 'indigo',
  worktreePath: '/project/.clubhouse/agents/bold-falcon',
};

function resetStores() {
  useAgentStore.setState({
    agents: { 'agent-1': defaultAgent },
    activeAgentId: 'agent-1',
    agentSettingsOpenFor: 'agent-1',
    agentIcons: {},
    closeAgentSettings: vi.fn(),
    updateAgent: vi.fn(),
    pickAgentIcon: vi.fn().mockResolvedValue(null),
    saveAgentIcon: vi.fn(),
    removeAgentIcon: vi.fn(),
  });
  useProjectStore.setState({
    projects: [{ id: 'proj-1', name: 'my-app', path: '/project' }],
    activeProjectId: 'proj-1',
  });
  useOrchestratorStore.setState({
    availability: {},
    enabled: ['claude-code'],
    allOrchestrators: [{
      id: 'claude-code',
      displayName: 'Claude Code',
      shortName: 'CC',
      capabilities: { headless: true, structuredOutput: true, hooks: true, sessionResume: true, permissions: true },
      conventions: {
        configDir: '.claude',
        localInstructionsFile: 'CLAUDE.md',
        legacyInstructionsFile: 'CLAUDE.md',
        mcpConfigFile: '.mcp.json',
        skillsDir: 'skills',
        agentTemplatesDir: 'agents',
        localSettingsFile: 'settings.local.json',
      },
    }],
  });
}

async function renderSettings(agentOverrides: Partial<Agent> = {}) {
  const agent = { ...defaultAgent, ...agentOverrides };
  let view!: ReturnType<typeof render>;
  await act(async () => {
    useAgentStore.setState({ agents: { [agent.id]: agent } });
    view = render(<AgentSettingsView agent={agent} />);
  });
  return view;
}

describe('AgentSettingsView', () => {
  it('routes remote edits to the remote editor before mounting local settings', async () => {
    await renderSettings({ id: 'remote||sat-1||agent-1', projectId: 'remote||sat-1||proj-1' });
    expect(screen.getByTestId('remote-agent-settings')).toHaveTextContent('Remote settings editor');
    expect(screen.queryByRole('combobox')).not.toBeInTheDocument();
    expect(window.clubhouse.agent.getDurableConfig).not.toHaveBeenCalled();
  });

  it('keeps available agents visible and offers deliberate recovery for uncertain storage (#3686)', async () => {
    window.clubhouse.agent.getBackupInfo = vi.fn().mockResolvedValue({ recoveryRequired: true, backupAgents: [{ id: 'agent-1' }] });
    window.clubhouse.agent.restoreFromBackup = vi.fn();
    await renderSettings();
    expect(await screen.findByTestId('agent-config-recovery')).toHaveTextContent('Can’t verify');
    expect(screen.getByRole('button', { name: 'Restore saved backup' })).toBeInTheDocument();
    expect(window.clubhouse.agent.restoreFromBackup).not.toHaveBeenCalled();
  });

  // Most of this file covers the single-page (classic) editor, which has no
  // page nav. The 'new chrome pages' block turns the new layout on itself.
  beforeEach(() => {
    vi.clearAllMocks();
    resetStores();
    useChromeFlagStore.setState({ enabled: false });
    useToastStore.setState({ toasts: [] });

    // Setup IPC mocks
    window.clubhouse.app.getExperimentalSettings = vi.fn().mockResolvedValue({});
    window.clubhouse.agent.checkOrchestrator = vi.fn().mockResolvedValue({ available: true });
    window.clubhouse.agentSettings.readInstructions = vi.fn().mockResolvedValue({ text: 'Agent instructions', token: 'a'.repeat(64) });
    window.clubhouse.agentSettings.saveInstructions = vi.fn(async (_token, text) => ({ status: 'saved', view: { text, token: 'b'.repeat(64) } }));
    // A save is read back, so the fake keeps what was written (#4352).
    let rules: { allow?: string[]; deny?: string[] } = { allow: ['Read(**)'] };
    window.clubhouse.agentSettings.readPermissions = vi.fn(async () => rules);
    window.clubhouse.agentSettings.savePermissions = vi.fn(async (_path, written) => { rules = written; });
    (window.clubhouse.agent as any).getDurableConfig = vi.fn().mockResolvedValue({});
    (window.clubhouse.agent as any).updateDurableConfig = vi.fn().mockResolvedValue(undefined);
    (window.clubhouse.agent as any).getModelOptions = vi.fn().mockResolvedValue(MODEL_OPTION_LIST);
    (window.clubhouse.agent as any).getContextWindowOptions = vi.fn().mockResolvedValue({ configurable: false, state: 'unsupported', label: 'Context', reason: 'No context setting.' });
  });

  afterEach(() => {
    cleanup();
    useChromeFlagStore.setState({ enabled: true });
  });

  describe('context choice (#2660)', () => {
    it('awake: shows the saved next-start choice and reads no catalog', async () => {
      const read = (window.clubhouse.agent as any).getContextWindowOptions;
      (window.clubhouse.agent as any).getDurableConfig = vi.fn().mockResolvedValue({ contextWindow: '500000' });
      await renderSettings({ status: 'running' });
      await waitFor(() => expect(screen.getByTestId('agent-settings-context-saved').textContent).toBe('500K on the next start'));
      expect(read).not.toHaveBeenCalled();
    });

    it('awake with no choice: says the CLI decides, rather than Loading', async () => {
      await renderSettings({ status: 'running' });
      await waitFor(() => expect(screen.getByTestId('agent-settings-context-saved').textContent).toBe('CLI default'));
    });

    it('asleep: offers the choices and saves one', async () => {
      (window.clubhouse.agent as any).getContextWindowOptions = vi.fn().mockResolvedValue(claudeContextWindowOptions('opus'));
      await renderSettings({ status: 'sleeping' });
      const select = await screen.findByRole('combobox', { name: 'Working context' });
      await act(async () => { fireEvent.change(select, { target: { value: '300000' } }); });
      await waitFor(() => expect(window.clubhouse.agent.updateDurableConfig).toHaveBeenCalledWith(expect.anything(), expect.anything(), { contextWindow: '300000' }));
    });
  });

  describe('confirmed Access and Context saves (#4259)', () => {
    it('keeps the confirmed Access while saving, shows failure, and permits a verified retry', async () => {
      let stored = { id: 'agent-1', access: 'ask' };
      window.clubhouse.agent.getDurableConfig = vi.fn(async () => stored as any);
      let reject!: (error: Error) => void;
      window.clubhouse.agent.updateDurableConfig = vi.fn().mockImplementationOnce(() => new Promise<void>((_resolve, no) => { reject = no; }))
        .mockImplementation(async (_path, _id, patch) => { stored = { ...stored, ...patch }; });
      await renderSettings();
      const picker = screen.getByRole('combobox', { name: 'Access' });
      await waitFor(() => expect(window.clubhouse.agent.getDurableConfig).toHaveBeenCalled());
      await act(async () => { fireEvent.change(picker, { target: { value: 'auto' } }); });
      expect(picker).toHaveValue('ask'); expect(picker).toBeDisabled();
      expect(screen.getByTestId('agent-settings-access')).toHaveTextContent('Saving');
      await act(async () => reject(new Error('synthetic failure')));
      expect(picker).toHaveValue('ask'); expect(picker).not.toBeDisabled();
      expect(screen.getByTestId('agent-settings-access')).toHaveTextContent('Save failed or was not confirmed');
      await act(async () => { fireEvent.change(picker, { target: { value: 'auto' } }); });
      await waitFor(() => expect(picker).toHaveValue('auto'));
      expect(screen.getByTestId('agent-settings-access')).toHaveTextContent('Saved for the next start');
    });
    it('does not confirm Settings Access after a flush rejection even when the cache would match (#4259 B1)', async () => {
      let stored = { id: 'agent-1', access: 'ask' };
      window.clubhouse.agent.getDurableConfig = vi.fn(async () => stored as any);
      window.clubhouse.agent.updateDurableConfig = vi.fn(async () => { stored = { ...stored, access: 'auto' }; throw new Error('synthetic disk full from flushAgentConfig'); });
      await renderSettings();
      const picker = screen.getByRole('combobox', { name: 'Access' });
      await waitFor(() => expect(window.clubhouse.agent.getDurableConfig).toHaveBeenCalled());
      await act(async () => { fireEvent.change(picker, { target: { value: 'auto' } }); });
      await screen.findByText(/Save failed or was not confirmed/);
      expect(picker).toHaveValue('ask');
      expect(screen.queryByText('Saved for the next start.')).not.toBeInTheDocument();
    });

    it('handles a rejected Context save without a false selection or unhandled rejection', async () => {
      window.clubhouse.agent.getDurableConfig = vi.fn().mockResolvedValue({ id: 'agent-1', contextWindow: '500000' });
      window.clubhouse.agent.getContextWindowOptions = vi.fn().mockResolvedValue(claudeContextWindowOptions('opus'));
      window.clubhouse.agent.updateDurableConfig = vi.fn().mockRejectedValue(new Error('synthetic refusal'));
      await renderSettings();
      const picker = await screen.findByRole('combobox', { name: 'Working context' });
      await waitFor(() => expect(picker).toHaveValue('500000'));
      await act(async () => { fireEvent.change(picker, { target: { value: '300000' } }); });
      await screen.findByText(/Save failed or was not confirmed/);
      expect(picker).toHaveValue('500000'); expect(picker).not.toBeDisabled();
    });
    it('reads external Access and Context changes without writing them back', async () => {
      const listeners: Array<() => void> = [];
      const off = vi.spyOn(window.clubhouse.managed, 'onChanged').mockImplementation(callback => { listeners.push(() => callback({} as never)); return () => {}; });
      let stored = { id: 'agent-1', access: 'ask', contextWindow: '500000' };
      window.clubhouse.agent.getDurableConfig = vi.fn(async () => stored as any);
      window.clubhouse.agent.getContextWindowOptions = vi.fn().mockResolvedValue(claudeContextWindowOptions('opus'));
      await renderSettings();
      const context = await screen.findByRole('combobox', { name: 'Working context' });
      await waitFor(() => expect(context).toHaveValue('500000'));
      stored = { ...stored, access: 'auto', contextWindow: '300000' };
      act(() => listeners.forEach(read => read()));
      await waitFor(() => expect(context).toHaveValue('300000'));
      expect(screen.getByRole('combobox', { name: 'Access' })).toHaveValue('auto');
      expect(window.clubhouse.agent.updateDurableConfig).not.toHaveBeenCalled();
      off.mockRestore();
    });

    it('does not call a save successful when durable readback differs', async () => {
      window.clubhouse.agent.getDurableConfig = vi.fn().mockResolvedValue({ id: 'agent-1', access: 'ask' });
      await renderSettings();
      await act(async () => { fireEvent.change(screen.getByRole('combobox', { name: 'Access' }), { target: { value: 'full_access' } }); });
      await screen.findByText(/Save failed or was not confirmed/);
      expect(screen.getByRole('combobox', { name: 'Access' })).toHaveValue('ask');
    });
  });

  describe('header', () => {
    it('renders agent name', async () => {
      await renderSettings();
      // Agent name appears in both header and appearance section
      expect(screen.getAllByText('bold-falcon').length).toBeGreaterThanOrEqual(1);
      expect(screen.getByText('Settings')).toBeInTheDocument();
    });

    it('renders back button', async () => {
      await renderSettings();
      expect(screen.getByTitle('Back')).toBeInTheDocument();
    });

    it('calls closeAgentSettings on back click', async () => {
      const closeAgentSettings = vi.fn();
      act(() => { useAgentStore.setState({ closeAgentSettings }); });
      await renderSettings();
      await act(async () => { fireEvent.click(screen.getByTitle('Back')); });
      expect(closeAgentSettings).toHaveBeenCalled();
    });

    it('renders reload button', async () => {
      await renderSettings();
      expect(screen.getByRole('button', { name: 'Reload from disk' })).toBeInTheDocument();
    });
  });

  describe('running state', () => {
    it('shows one line with the Working state and Stop when running', async () => {
      await renderSettings({ status: 'running' });
      const line = screen.getByTestId('agent-settings-running');
      expect(line).toHaveTextContent('Working');
      expect(line).toHaveTextContent('Put the agent to sleep to change these settings.');
    });

    it('stops the agent from the running line', async () => {
      const killAgent = vi.fn().mockResolvedValue(undefined);
      act(() => { useAgentStore.setState({ killAgent }); });
      await renderSettings({ status: 'running' });
      await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Sleep' })); });
      expect(killAgent).toHaveBeenCalledWith('agent-1');
    });

    it('does not show the running line when sleeping', async () => {
      await renderSettings({ status: 'sleeping' });
      expect(screen.queryByTestId('agent-settings-running')).not.toBeInTheDocument();
    });
  });

  describe('identity section', () => {
    it('renders the sentence-case Identity heading', async () => {
      await renderSettings();
      expect(screen.getByRole('heading', { name: 'Identity' })).toBeInTheDocument();
    });

    it('edits the name in place', async () => {
      await renderSettings();
      expect(screen.getByLabelText('Name')).toHaveValue('bold-falcon');
    });

    it('saves a new name on blur', async () => {
      const updateAgent = vi.fn().mockResolvedValue(undefined);
      act(() => { useAgentStore.setState({ updateAgent }); });
      await renderSettings();
      const input = screen.getByLabelText('Name');
      await act(async () => { fireEvent.change(input, { target: { value: 'calm-heron' } }); });
      await act(async () => { fireEvent.blur(input); });
      await waitFor(() => expect(updateAgent).toHaveBeenCalledWith('agent-1', { name: 'calm-heron' }, '/project'));
    });

    it('restores the name on Escape without saving', async () => {
      const updateAgent = vi.fn();
      act(() => { useAgentStore.setState({ updateAgent }); });
      await renderSettings();
      const input = screen.getByLabelText('Name');
      await act(async () => { fireEvent.change(input, { target: { value: 'calm-heron' } }); });
      await act(async () => { fireEvent.keyDown(input, { key: 'Escape' }); });
      expect(input).toHaveValue('bold-falcon');
      expect(updateAgent).not.toHaveBeenCalled();
    });

    it('renders color picker', async () => {
      await renderSettings();
      expect(screen.getByRole('radiogroup', { name: 'Color' })).toBeInTheDocument();
      expect(screen.getByRole('radio', { name: 'Indigo' })).toHaveAttribute('aria-checked', 'true');
    });

    it('renders model selector', async () => {
      await renderSettings();
      expect(screen.getByLabelText('Model', { selector: '#agent-settings-model' })).toBeInTheDocument();
    });

    it('disables the name when running', async () => {
      await renderSettings({ status: 'running' });
      expect(screen.getByLabelText('Name')).toBeDisabled();
    });
  });

  describe('classic single page', () => {
    it('has no uppercase labels', async () => {
      const { container } = await renderSettings();
      expect(container.querySelector('.uppercase')).toBeNull();
    });

    it('stacks every section on one page', async () => {
      await renderSettings();
      expect(await screen.findByTestId('skills-section')).toBeInTheDocument();
      expect(screen.getByTestId('agent-settings-section-grants')).toContainElement(await screen.findByTestId('agent-grants-settings'));
      expect(screen.getByRole('heading', { name: 'Quick agent defaults' })).toBeInTheDocument();
      expect(screen.queryByTestId('agent-settings-nav')).not.toBeInTheDocument();
    });

    it('shows the builder instead of the file editors for a managed agent, and scrolls to a requested section', async () => {
      (window.clubhouse.agent as any).getDurableConfig = vi.fn().mockResolvedValue({ managed: { version: 1, blocks: [], skills: [], mcps: [] } });
      const getSetup = vi.spyOn(window.clubhouse.managed, 'getSetup').mockResolvedValue({ ok: true, value: { version: 1, blocks: [], skills: [], mcps: [] } } as never);
      const scroll = vi.fn();
      Element.prototype.scrollIntoView = scroll;
      useAgentSettingsPages.getState().setRequestedPage({ agentId: defaultAgent.id, page: 'preview' });
      try {
        const { rerender } = await renderSettings();
        expect(await screen.findByTestId('managed-builder-instructions')).toBeInTheDocument();
        expect(screen.getByTestId('managed-builder-skills')).toBeInTheDocument();
        expect(screen.getByTestId('managed-builder-mcp')).toBeInTheDocument();
        expect(await screen.findByTestId('managed-preview')).toBeInTheDocument();
        expect(screen.queryByLabelText('Instructions')).not.toBeInTheDocument();
        expect(screen.queryByTestId('skills-section')).not.toBeInTheDocument();
        expect(screen.queryByTestId('mcp-json-section')).not.toBeInTheDocument();
        expect(screen.queryByRole('heading', { name: 'Allow and deny rules' })).not.toBeInTheDocument();
        await waitFor(() => expect(scroll).toHaveBeenCalled());
        expect(scroll.mock.contexts[0]).toBe(screen.getByTestId('agent-settings-section-preview'));
        // A re-render with an equal agent doesn't load the setup again.
        const loads = getSetup.mock.calls.length;
        await act(async () => { rerender(<AgentSettingsView agent={{ ...defaultAgent }} />); });
        await act(async () => { await Promise.resolve(); });
        expect(getSetup.mock.calls.length).toBe(loads);
      } finally {
        act(() => useAgentSettingsPages.getState().setRequestedPage(null));
        delete (Element.prototype as { scrollIntoView?: unknown }).scrollIntoView;
      }
    });
  });

  describe('legacy configuration with Clubhouse-managed agents (#2901)', () => {
    it('offers no Clubhouse Mode, whatever an old config holds, and keeps the file editors (#2901)', async () => {
      (window.clubhouse.agent as any).getDurableConfig = vi.fn().mockResolvedValue({ clubhouseModeOverride: false });
      await renderSettings();
      expect(await screen.findByTestId('managed-general-off')).toHaveTextContent('uses the instructions, skills and MCP config in its folder');
      expect(await screen.findByTestId('skills-section')).toBeInTheDocument();
      expect(screen.queryByRole('switch', { name: 'Clubhouse Mode for this agent' })).not.toBeInTheDocument();
      expect(screen.queryByTestId('managed-clubhouse-mode')).not.toBeInTheDocument();
      expect(screen.queryByLabelText('Persona')).not.toBeInTheDocument();
      expect(screen.queryByRole('heading', { name: 'Clubhouse Mode' })).not.toBeInTheDocument();
    });

    it('names the persona of an unmanaged agent, with the offer to switch, and keeps its file editors', async () => {
      (window.clubhouse.agent as any).getDurableConfig = vi.fn().mockResolvedValue({ persona: 'qa' });
      await renderSettings();
      expect(await screen.findByTestId('managed-general-legacy')).toHaveTextContent('bold-falcon uses the Quality Assurance persona. Switch to managed keeps what it has now.');
      expect(screen.getByRole('button', { name: 'Switch to managed…' })).toBeInTheDocument();
      expect(await screen.findByTestId('skills-section')).toBeInTheDocument();
    });

    it('a plain agent gets the usual Setup text', async () => {
      await renderSettings();
      expect(await screen.findByTestId('managed-general-off')).toHaveTextContent("uses the instructions, skills and MCP config in its folder");
      expect(screen.queryByTestId('managed-general-legacy')).not.toBeInTheDocument();
    });
  });

  describe('main agent tab - editable mode', () => {
    it('renders instructions section', async () => {
      await renderSettings();
      expect(await screen.findByRole('heading', { name: 'Instructions', exact: true })).toBeInTheDocument();
    });

    it('renders skills section', async () => {
      await renderSettings();
      expect(await screen.findByTestId('skills-section')).toBeInTheDocument();
    });

    it('mounts the native MCP value editor only for Codex', async () => {
      const original = useOrchestratorStore.getState().allOrchestrators[0];
      act(() => { useOrchestratorStore.setState({ allOrchestrators: [original, { ...original, id: 'codex-cli', conventions: { ...original.conventions, mcpConfigFile: '.codex/config.toml' } }] }); });
      await renderSettings({ orchestrator: 'codex-cli' });
      expect(await screen.findByTestId('codex-mcp-section')).toBeInTheDocument();
      expect(screen.queryByTestId('mcp-json-section')).not.toBeInTheDocument();
    });

    it('renders MCP JSON section', async () => {
      await renderSettings();
      expect(await screen.findByTestId('mcp-json-section')).toBeInTheDocument();
    });

    it('renders permissions section', async () => {
      await renderSettings();
      expect(await screen.findByText('Allow and deny rules')).toBeInTheDocument();
    });

    it('renders an Access picker, not a Free Agent Mode switch', async () => {
      await renderSettings();
      const picker = screen.getByRole('combobox', { name: 'Access', exact: true }) as HTMLSelectElement;
      expect(picker.value).toBe('ask');
      expect([...picker.options].map((o) => o.textContent)).toEqual(['Plan', 'Ask first', 'Auto-accept edits', 'Auto', 'Full access']);
      expect(screen.queryByRole('switch', { name: /free agent/i })).not.toBeInTheDocument();
      expect(screen.queryByText(/free agent/i)).not.toBeInTheDocument();
    });

    it('saves the picked level as access', async () => {
      (window.clubhouse.agent as any).getDurableConfig = vi.fn().mockResolvedValue({ access: 'auto', freeAgentMode: true });
      await renderSettings();
      const picker = screen.getByRole('combobox', { name: 'Access', exact: true }) as HTMLSelectElement;
      await waitFor(() => expect(picker.value).toBe('auto'));
      await act(async () => { fireEvent.change(picker, { target: { value: 'full_access' } }); });
      await waitFor(() => expect(window.clubhouse.agent.updateDurableConfig).toHaveBeenCalledWith('/project', 'agent-1', { access: 'full_access' }));
    });

    it('offers only the levels a terminal Copilot agent can start at', async () => {
      (window.clubhouse.agent as any).getDurableConfig = vi.fn().mockResolvedValue({ runtimeMode: 'terminal' });
      await renderSettings({ orchestrator: 'copilot-cli' });
      const picker = screen.getByRole('combobox', { name: 'Access', exact: true }) as HTMLSelectElement;
      await waitFor(() => expect([...picker.options].map((o) => o.value)).toEqual(['ask', 'full_access']));
    });

    it('does not render a Structured Mode toggle, even with the legacy experimental flag set', async () => {
      window.clubhouse.app.getExperimentalSettings = vi.fn().mockResolvedValue({ structuredMode: true });
      await renderSettings();
      expect(await screen.findByTestId('agent-settings-access')).toBeInTheDocument();
      expect(screen.queryByTestId('structured-mode-field')).not.toBeInTheDocument();
      expect(screen.queryByText('Structured Mode')).not.toBeInTheDocument();
    });

    it('shows shared settings info note', async () => {
      await renderSettings();
      expect(screen.getByText(/Skills and MCP settings live in the agent worktree/)).toBeInTheDocument();
    });
  });

  describe('orchestrator dropdown', () => {
    // Make sure two orchestrators are enabled so the <select> renders (the
    // single-orchestrator path shows a static label instead).
    function setupMultiOrch() {
      useOrchestratorStore.setState({
        enabled: ['claude-code', 'github-copilot'],
        allOrchestrators: [
          {
            id: 'claude-code',
            displayName: 'Claude Code',
            shortName: 'CC',
            capabilities: { headless: true, structuredOutput: true, hooks: true, sessionResume: true, permissions: true },
            conventions: {
              configDir: '.claude',
              localInstructionsFile: 'CLAUDE.md',
              legacyInstructionsFile: 'CLAUDE.md',
              mcpConfigFile: '.mcp.json',
              skillsDir: 'skills',
              agentTemplatesDir: 'agents',
              localSettingsFile: 'settings.local.json',
            },
          },
          {
            id: 'github-copilot',
            displayName: 'GitHub Copilot',
            shortName: 'GHCP',
            capabilities: { headless: false, structuredOutput: false, hooks: false, sessionResume: false, permissions: false },
            conventions: {
              configDir: '.github',
              localInstructionsFile: '.github/copilot-instructions.md',
              legacyInstructionsFile: '.github/copilot-instructions.md',
              mcpConfigFile: 'mcp.json',
              skillsDir: 'skills',
              agentTemplatesDir: 'agents',
              localSettingsFile: 'settings.json',
            },
          },
        ],
      } as any);
    }

    it('patches the agent store after change so the controlled dropdown reflects the new value (regression: dropdown stuck on previous value)', async () => {
      setupMultiOrch();
      await renderSettings({ orchestrator: 'claude-code' });

      const select = screen.getByDisplayValue('Claude Code') as HTMLSelectElement;
      expect(select.value).toBe('claude-code');

      await act(async () => { fireEvent.change(select, { target: { value: 'github-copilot' } }); });

      // IPC persistence happens
      await waitFor(() => {
        expect(window.clubhouse.agent.updateDurableConfig).toHaveBeenCalledWith(
          '/project',
          'agent-1',
          { orchestrator: 'github-copilot', model: 'default' },
        );
      });

      // CRITICAL: the in-memory store is patched in the same handler. The
      // parent panel re-derives the `agent` prop from this store, so without
      // this update the dropdown shows the old orchestrator even though the
      // next agent start uses the new one.
      await waitFor(() => {
        expect(useAgentStore.getState().agents['agent-1'].orchestrator).toBe('github-copilot');
      });
    });

    it('resets the model along with the CLI, in the store and the Model select (#2593)', async () => {
      setupMultiOrch();
      (window.clubhouse.agent as any).getDurableConfig = vi.fn().mockResolvedValue({ model: 'sonnet' });
      await renderSettings({ orchestrator: 'claude-code', model: 'sonnet' });
      const model = screen.getByLabelText('Model', { selector: '#agent-settings-model' }) as HTMLSelectElement;
      await waitFor(() => expect(model.value).toBe('sonnet'));
      await act(async () => { fireEvent.change(screen.getByLabelText('Runs on'), { target: { value: 'github-copilot' } }); });
      await waitFor(() => expect(useAgentStore.getState().agents['agent-1'].model).toBeUndefined());
      await waitFor(() => expect(model.value).toBe('default'));
    });

    it('warns before changing the CLI of an agent with a saved session (#2593)', async () => {
      setupMultiOrch();
      (window.clubhouse.agent as any).getDurableConfig = vi.fn().mockResolvedValue({ lastSessionId: 's1' });
      await renderSettings({ orchestrator: 'claude-code' });
      await act(async () => { fireEvent.change(screen.getByLabelText('Runs on'), { target: { value: 'github-copilot' } }); });
      await screen.findByText(/starts a new session on GitHub Copilot the next time it wakes/);
      expect(window.clubhouse.agent.updateDurableConfig).not.toHaveBeenCalled();

      await act(async () => { fireEvent.click(screen.getByTestId('confirm-destructive-cancel')); });
      expect(window.clubhouse.agent.updateDurableConfig).not.toHaveBeenCalled();
      expect((screen.getByLabelText('Runs on') as HTMLSelectElement).value).toBe('claude-code');

      await act(async () => { fireEvent.change(screen.getByLabelText('Runs on'), { target: { value: 'github-copilot' } }); });
      await act(async () => { fireEvent.click(await screen.findByTestId('confirm-destructive-confirm')); });
      await waitFor(() => expect(window.clubhouse.agent.updateDurableConfig).toHaveBeenCalledWith(
        '/project', 'agent-1', { orchestrator: 'github-copilot', model: 'default' },
      ));
    });

    it('labels the CLI picker "Runs on" (#2233)', async () => {
      setupMultiOrch();
      await renderSettings({ orchestrator: 'claude-code' });
      expect((screen.getByLabelText('Runs on') as HTMLSelectElement).value).toBe('claude-code');
      expect(screen.queryByLabelText('Orchestrator')).toBeNull();
    });
  });

  describe('runtime override', () => {
    it('is hidden when Chat is saved off', async () => {
      window.clubhouse.app.getExperimentalSettings = vi.fn().mockResolvedValue({ chat: false });
      await renderSettings();
      expect(await screen.findByTestId('agent-settings-access')).toBeInTheDocument();
      await waitFor(() => expect(window.clubhouse.app.getExperimentalSettings).toHaveBeenCalled());
      expect(screen.queryByLabelText('View')).not.toBeInTheDocument();
    });

    it('shows CLI default when no override is saved', async () => {
      window.clubhouse.app.getExperimentalSettings = vi.fn().mockResolvedValue({});
      await renderSettings();
      const select = await screen.findByLabelText('View') as HTMLSelectElement;
      expect(select.value).toBe('');
      expect(Array.from(select.options).map((o) => o.textContent)).toEqual(['CLI default', 'Chat', 'Terminal']);
    });

    it('loads and persists the override, using null for CLI default', async () => {
      window.clubhouse.app.getExperimentalSettings = vi.fn().mockResolvedValue({ chat: true });
      window.clubhouse.app.isPreviewEligible = vi.fn().mockResolvedValue(true);
      (window.clubhouse.agent as any).getDurableConfig = vi.fn().mockResolvedValue({ runtimeMode: 'terminal' });
      const updateMock = vi.fn().mockResolvedValue(undefined);
      (window.clubhouse.agent as any).updateDurableConfig = updateMock;
      await renderSettings();

      const select = await screen.findByLabelText('View') as HTMLSelectElement;
      await waitFor(() => expect(select.value).toBe('terminal'));

      await act(async () => { fireEvent.change(select, { target: { value: 'chat' } }); });
      await waitFor(() => {
        expect(updateMock).toHaveBeenCalledWith('/project', 'agent-1', { runtimeMode: 'chat' });
      });

      await act(async () => { fireEvent.change(select, { target: { value: '' } }); });
      await waitFor(() => {
        expect(updateMock).toHaveBeenCalledWith('/project', 'agent-1', { runtimeMode: null });
      });
    });

    it('keeps unknown runtime disabled after load failure and permits an explicit retry', async () => {
      window.clubhouse.agent.getDurableConfig = vi.fn().mockRejectedValue(new Error('read failed'));
      await renderSettings();
      const retry = await screen.findByRole('button', { name: 'Retry loading view' });
      expect(screen.getByLabelText('View')).toBeDisabled();
      vi.mocked(window.clubhouse.agent.getDurableConfig).mockResolvedValue({ runtimeMode: 'terminal' } as never);
      await act(async () => { fireEvent.click(retry); });
      await waitFor(() => expect(screen.getByLabelText('View')).not.toBeDisabled());
      expect(screen.getByLabelText('View')).toHaveValue('terminal');
    });

    it('ignores a previous target configuration arriving after the current target loads', async () => {
      let resolveOld!: (value: unknown) => void;
      window.clubhouse.agent.getDurableConfig = vi.fn().mockImplementation((_path, id) => id === 'agent-1'
        ? new Promise((resolve) => { resolveOld = resolve; }) : Promise.resolve({ runtimeMode: 'chat' }));
      const view = await renderSettings();
      await waitFor(() => expect(window.clubhouse.agent.getDurableConfig).toHaveBeenCalled());
      const other = { ...defaultAgent, id: 'agent-2' };
      act(() => { useAgentStore.setState({ agents: { [other.id]: other } }); });
      await act(async () => { view.rerender(<AgentSettingsView agent={other} />); });
      await waitFor(() => expect(screen.getByLabelText('View')).not.toBeDisabled());
      expect(screen.getByLabelText('View')).toHaveValue('chat');
      await act(async () => resolveOld({ runtimeMode: 'terminal' }));
      expect(screen.getByLabelText('View')).toHaveValue('chat');
    });

    it('rolls back a failed runtime save, prevents overlap, and permits retry', async () => {
      // The save is read back, so the fake keeps what was written (#4352).
      let runtimeMode = 'terminal';
      window.clubhouse.agent.getDurableConfig = vi.fn(async () => ({ id: 'agent-1', runtimeMode }) as never);
      let reject!: (error: Error) => void;
      const update = vi.fn().mockImplementationOnce(() => new Promise<void>((_resolve, fail) => { reject = fail; }))
        .mockImplementation(async (_path, _id, updates) => { runtimeMode = updates.runtimeMode; });
      window.clubhouse.agent.updateDurableConfig = update;
      await renderSettings();
      const select = await screen.findByLabelText('View');
      await waitFor(() => expect(select).toHaveValue('terminal'));
      await act(async () => { fireEvent.change(select, { target: { value: 'chat' } }); });
      expect(select).toBeDisabled();
      await act(async () => { fireEvent.change(select, { target: { value: '' } }); });
      expect(update).toHaveBeenCalledTimes(1);
      await act(async () => reject(new Error('synthetic failure')));
      expect(select).toHaveValue('terminal');
      expect(screen.getByRole('alert')).toHaveTextContent("Couldn't save that setting");
      await act(async () => { fireEvent.change(select, { target: { value: 'chat' } }); });
      await waitFor(() => expect(select).not.toBeDisabled());
      expect(select).toHaveValue('chat');
      expect(screen.queryByText(/Couldn't save that setting/)).not.toBeInTheDocument();
    });

    it('ignores a rejected save after switching to another target', async () => {
      window.clubhouse.agent.getDurableConfig = vi.fn().mockImplementation(async (_path, id) => ({ runtimeMode: id === 'agent-1' ? 'terminal' : 'chat' }));
      let reject!: (error: Error) => void;
      window.clubhouse.agent.updateDurableConfig = vi.fn(() => new Promise<void>((_resolve, fail) => { reject = fail; }));
      const view = await renderSettings();
      const select = await screen.findByLabelText('View');
      await waitFor(() => expect(select).toHaveValue('terminal'));
      await act(async () => { fireEvent.change(select, { target: { value: 'chat' } }); });
      const other = { ...defaultAgent, id: 'agent-2' };
      act(() => { useAgentStore.setState({ agents: { [other.id]: other } }); });
      await act(async () => { view.rerender(<AgentSettingsView agent={other} />); });
      await waitFor(() => expect(screen.getByLabelText('View')).not.toBeDisabled());
      expect(screen.getByLabelText('View')).toHaveValue('chat');
      await act(async () => reject(new Error('old target failure')));
      expect(screen.getByLabelText('View')).toHaveValue('chat');
      expect(screen.queryByText(/Couldn't save that setting/)).not.toBeInTheDocument();
    });

    it('is disabled with a tooltip while the agent is running', async () => {
      window.clubhouse.app.getExperimentalSettings = vi.fn().mockResolvedValue({ chat: true });
      window.clubhouse.app.isPreviewEligible = vi.fn().mockResolvedValue(true);
      await renderSettings({ status: 'running' });
      const select = await screen.findByLabelText('View');
      expect(select).toBeDisabled();
      expect(select).toHaveAttribute('title', 'Put the agent to sleep to change this');
    });
  });

  describe('shell in worktree', () => {
    it('renders the Shell in worktree row', async () => {
      await renderSettings();
      expect(screen.getByText('Shell in worktree')).toBeInTheDocument();
      expect(screen.queryByTestId('utility-terminal')).not.toBeInTheDocument();
    });

    it('expands terminal on click', async () => {
      await renderSettings();
      await act(async () => { fireEvent.click(screen.getByText('Shell in worktree')); });
      expect(screen.getByTestId('utility-terminal')).toBeInTheDocument();
    });
  });

  describe('custom model', () => {
    it('shows Custom option in model selector', async () => {
      await renderSettings();
      const modelSelect = screen.getByLabelText('Model', { selector: '#agent-settings-model' }) as HTMLSelectElement;
      const options = Array.from(modelSelect.querySelectorAll('option'));
      expect(options.find((o) => o.value === 'custom')).toBeDefined();
    });

    it('reveals text input when Custom is selected', async () => {
      await renderSettings();
      const modelSelect = screen.getByLabelText('Model', { selector: '#agent-settings-model' }) as HTMLSelectElement;
      await act(async () => { fireEvent.change(modelSelect, { target: { value: 'custom' } }); });
      expect(screen.getByPlaceholderText('e.g. claude-opus-4-6')).toBeInTheDocument();
    });

    it('loads non-standard persisted model as Custom with value in text input', async () => {
      (window.clubhouse.agent as any).getDurableConfig = vi.fn().mockResolvedValue({
        model: 'my-special-model-v3',
      });
      await renderSettings();
      await waitFor(() => {
        const modelSelect = screen.getByDisplayValue('Custom...') as HTMLSelectElement;
        expect(modelSelect.value).toBe('custom');
      });
      expect(screen.getByDisplayValue('my-special-model-v3')).toBeInTheDocument();
    });

    it('loads a known persisted model as itself, not Custom', async () => {
      (window.clubhouse.agent as any).getDurableConfig = vi.fn().mockResolvedValue({ model: 'sonnet' });
      await renderSettings();
      await waitFor(() => {
        expect(screen.getByDisplayValue('Sonnet')).toBeInTheDocument();
      });
      expect(screen.queryByDisplayValue('Custom...')).not.toBeInTheDocument();
      expect(screen.queryByPlaceholderText('e.g. claude-opus-4-6')).not.toBeInTheDocument();
    });

    it('does not latch a known model as Custom when the option list resolves last', async () => {
      // Regression: the model option list arrives after the durable config. If the
      // known-vs-custom split runs against the in-flight `default`-only placeholder,
      // `sonnet` is mislabelled "Custom..." and never re-corrected.
      let releaseOptions!: (opts: typeof MODEL_OPTION_LIST) => void;
      (window.clubhouse.agent as any).getModelOptions = vi.fn().mockReturnValue(
        new Promise((resolve) => { releaseOptions = resolve; }),
      );
      (window.clubhouse.agent as any).getDurableConfig = vi.fn().mockResolvedValue({ model: 'sonnet' });

      await renderSettings();
      // Config has landed while the option list is still loading.
      await waitFor(() => {
        expect((window.clubhouse.agent as any).getDurableConfig).toHaveBeenCalled();
      });
      expect(screen.queryByDisplayValue('Custom...')).not.toBeInTheDocument();

      releaseOptions(MODEL_OPTION_LIST);
      await waitFor(() => {
        expect(screen.getByDisplayValue('Sonnet')).toBeInTheDocument();
      });
      expect(screen.queryByDisplayValue('Custom...')).not.toBeInTheDocument();
    });

    it('still classifies a genuinely unknown model as Custom once options load', async () => {
      let releaseOptions!: (opts: typeof MODEL_OPTION_LIST) => void;
      (window.clubhouse.agent as any).getModelOptions = vi.fn().mockReturnValue(
        new Promise((resolve) => { releaseOptions = resolve; }),
      );
      (window.clubhouse.agent as any).getDurableConfig = vi.fn().mockResolvedValue({ model: 'claude-opus-4-6' });

      await renderSettings();
      await waitFor(() => {
        expect((window.clubhouse.agent as any).getDurableConfig).toHaveBeenCalled();
      });
      releaseOptions(MODEL_OPTION_LIST);
      await waitFor(() => {
        expect(screen.getByDisplayValue('Custom...')).toBeInTheDocument();
      });
      expect(screen.getByDisplayValue('claude-opus-4-6')).toBeInTheDocument();
    });

    it('fetches model options for the agent own orchestrator', async () => {
      await renderSettings({ orchestrator: 'codex-cli' });
      await waitFor(() => {
        expect((window.clubhouse.agent as any).getModelOptions).toHaveBeenCalledWith('/project', 'codex-cli');
      });
    });

    it('persists custom model on blur', async () => {
      const mockUpdate = vi.fn().mockResolvedValue(undefined);
      (window.clubhouse.agent as any).updateDurableConfig = mockUpdate;
      await renderSettings();
      const modelSelect = screen.getByLabelText('Model', { selector: '#agent-settings-model' }) as HTMLSelectElement;
      await act(async () => { fireEvent.change(modelSelect, { target: { value: 'custom' } }); });
      const customInput = screen.getByPlaceholderText('e.g. claude-opus-4-6');
      await act(async () => { fireEvent.change(customInput, { target: { value: 'claude-opus-4-6' } }); });
      await act(async () => { fireEvent.blur(customInput); });
      await waitFor(() => {
        expect(mockUpdate).toHaveBeenCalledWith('/project', 'agent-1', { model: 'claude-opus-4-6' });
      });
    });

    it('shows Custom option in QAD model selector', async () => {
      await renderSettings();
      const qadModelSelect = await screen.findByLabelText('Model', { selector: '#agent-settings-qad-model' }) as HTMLSelectElement;
      const options = Array.from(qadModelSelect.querySelectorAll('option'));
      expect(options.find((o) => o.value === 'custom')).toBeDefined();
    });

    it('loads non-standard QAD default model as Custom', async () => {
      (window.clubhouse.agent as any).getDurableConfig = vi.fn().mockResolvedValue({
        quickAgentDefaults: { defaultModel: 'exotic-model-7b' },
      });
      await renderSettings();
      await waitFor(() => {
        expect(screen.getByDisplayValue('exotic-model-7b')).toBeInTheDocument();
      });
    });
  });

  // The classic shell still edits a plain agent's files (D65), so the save bar,
  // the leave guard and the section reports are covered there.
  describe('classic shell editors', () => {
    beforeEach(() => {
      useChromeFlagStore.setState({ enabled: false });
      useToastStore.setState({ toasts: [] });
    });

    it('shows unavailable permission rules without presenting empty editable lists after a failed read', async () => {
      vi.mocked(window.clubhouse.agentSettings.readPermissions).mockRejectedValueOnce(new Error('PRIVATE_SETTINGS_ERROR'));
      await renderSettings();
      expect(await screen.findByRole('alert')).toHaveTextContent('Permission rules are unavailable');
      expect(screen.queryByLabelText('Allowed tools, one per line', { selector: '#agent-settings-perm-allow' })).not.toBeInTheDocument();
      expect(screen.queryByLabelText('Denied tools, one per line')).not.toBeInTheDocument();
      expect(document.body).not.toHaveTextContent('PRIVATE_SETTINGS_ERROR');
      expect(window.clubhouse.agentSettings.savePermissions).not.toHaveBeenCalled();
    });

    it('shows a failed instruction read, disables editing and never dispatches an instruction save', async () => {
      vi.mocked(window.clubhouse.agentSettings.readInstructions).mockRejectedValueOnce(new Error('EACCES reading the existing instructions'));
      await renderSettings();
      expect(await screen.findByRole('alert')).toHaveTextContent('Could not read instructions: EACCES reading the existing instructions');
      const editor = screen.getByLabelText('Instructions'); expect(editor).toBeDisabled();
      await act(async () => { fireEvent.change(editor, { target: { value: 'Must not replace an unread file' } }); });
      expect(screen.queryByTestId('agent-settings-save-bar')).not.toBeInTheDocument();
      await act(async () => { fireEvent.change(await screen.findByLabelText('Allowed tools, one per line', { selector: '#agent-settings-perm-allow' }), { target: { value: 'Read' } }); });
      await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Save' })); });
      await waitFor(() => expect(window.clubhouse.agentSettings.savePermissions).toHaveBeenCalledOnce());
      expect(window.clubhouse.agentSettings.saveInstructions).not.toHaveBeenCalled();
      vi.mocked(window.clubhouse.agentSettings.readInstructions).mockResolvedValueOnce({ text: 'Recovered original text', token: 'a'.repeat(64) });
      await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Read instructions again' })); });
      await waitFor(() => expect(screen.getByLabelText('Instructions')).toHaveValue('Recovered original text'));
      expect(screen.getByLabelText('Instructions')).toBeEnabled();
      await act(async () => { fireEvent.change(screen.getByLabelText('Instructions'), { target: { value: 'Human edit after successful read' } }); });
      await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Save' })); });
      await waitFor(() => expect(window.clubhouse.agentSettings.saveInstructions).toHaveBeenCalledExactlyOnceWith('a'.repeat(64), 'Human edit after successful read'));
    });

    it('keeps a late instruction read from the previous selected agent out of the new editor', async () => {
      let finish!: (view: { text: string; token: string }) => void;
      vi.mocked(window.clubhouse.agentSettings.readInstructions).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; })).mockResolvedValueOnce({ text: 'Next selected text', token: 'a'.repeat(64) });
      const view = await renderSettings();
      const next = { ...defaultAgent, id: 'agent-next', worktreePath: '/project/next' };
      act(() => { useAgentStore.setState({ agents: { [defaultAgent.id]: defaultAgent, [next.id]: next } }); });
      await act(async () => { view.rerender(<AgentSettingsView agent={next} />); });
      expect(await screen.findByLabelText('Instructions')).toHaveValue('Next selected text');
      await act(async () => { finish({ text: 'Retired private text', token: 'a'.repeat(64) }); });
      expect(screen.getByLabelText('Instructions')).toHaveValue('Next selected text');
      expect(window.clubhouse.agentSettings.readInstructions).toHaveBeenLastCalledWith('/project/next', '/project', 'agent-next');
    });

    it('does not let an old instruction save clear the new selected draft or replace its discard base', async () => {
      let finish!: (result: unknown) => void;
      vi.mocked(window.clubhouse.agentSettings.saveInstructions).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
      const view = await renderSettings();
      await act(async () => { fireEvent.change(await screen.findByLabelText('Instructions'), { target: { value: 'Old selected draft' } }); });
      await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Save' })); });
      await waitFor(() => expect(window.clubhouse.agentSettings.saveInstructions).toHaveBeenCalledOnce());
      vi.mocked(window.clubhouse.agentSettings.readInstructions).mockResolvedValueOnce({ text: 'Next selected base', token: 'a'.repeat(64) });
      const next = { ...defaultAgent, id: 'agent-next', worktreePath: '/project/next' };
      act(() => { useAgentStore.setState({ agents: { [defaultAgent.id]: defaultAgent, [next.id]: next } }); });
      await act(async () => { view.rerender(<AgentSettingsView agent={next} />); });
      await waitFor(() => expect(screen.getByLabelText('Instructions')).toHaveValue('Next selected base'));
      await act(async () => { fireEvent.change(screen.getByLabelText('Instructions'), { target: { value: 'Next selected draft' } }); });
      await act(async () => { finish({ status: 'saved', view: { text: 'Old selected draft', token: 'b'.repeat(64) } }); });
      expect(screen.getByLabelText('Instructions')).toHaveValue('Next selected draft');
      expect(screen.getByTestId('agent-settings-save-bar')).toHaveTextContent('Unsaved changes to instructions');
      await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Discard' })); });
      expect(screen.getByLabelText('Instructions')).toHaveValue('Next selected base');
    });

    it('collects text edits in one save bar and marks the dirty pages', async () => {
      await renderSettings();
      await act(async () => { fireEvent.change(await screen.findByLabelText('Instructions'), { target: { value: 'New instructions' } }); });
      await act(async () => { fireEvent.change(await screen.findByLabelText('Allowed tools, one per line', { selector: '#agent-settings-perm-allow' }), { target: { value: 'Read(**)\nEdit(**)' } }); });

      const bar = screen.getByTestId('agent-settings-save-bar');
      expect(bar).toHaveTextContent('Unsaved changes to instructions and permissions');
      expect(useAgentSettingsPages.getState().dirtyPages).toEqual(['instructions', 'permissions']);

      await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Save' })); });
      await waitFor(() => {
        expect(window.clubhouse.agentSettings.saveInstructions).toHaveBeenCalledWith(
          'a'.repeat(64), 'New instructions',
        );
        expect(window.clubhouse.agentSettings.savePermissions).toHaveBeenCalledWith(
          '/project/.clubhouse/agents/bold-falcon', { allow: ['Read(**)', 'Edit(**)'], deny: undefined }, '/project',
        );
      });
      await waitFor(() => expect(screen.queryByTestId('agent-settings-save-bar')).not.toBeInTheDocument());
      expect(useAgentSettingsPages.getState().dirtyPages).toEqual([]);
    });

    it('keeps going after a failed save, says which saved, and leaves the bar usable', async () => {
      window.clubhouse.agentSettings.saveInstructions = vi.fn().mockRejectedValue(new Error('EACCES'));
      await renderSettings();
      await act(async () => { fireEvent.change(await screen.findByLabelText('Instructions'), { target: { value: 'Nope' } }); });
      await act(async () => { fireEvent.change(await screen.findByLabelText('Allowed tools, one per line', { selector: '#agent-settings-perm-allow' }), { target: { value: 'Edit(**)' } }); });
      await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Save' })); });

      await waitFor(() => expect(window.clubhouse.agentSettings.savePermissions).toHaveBeenCalled());
      await waitFor(() => {
        expect(useToastStore.getState().toasts.map((t) => t.message)).toEqual(["Saved permissions. Couldn't save instructions."]);
      });
      expect(screen.getByTestId('agent-settings-save-bar')).toHaveTextContent('Unsaved changes to instructions');
      expect(screen.getByRole('button', { name: 'Save' })).not.toBeDisabled();
      expect(screen.getByRole('button', { name: 'Discard' })).not.toBeDisabled();
    });

    it.each(['stale', 'unknown'])('keeps the draft on a %s token-save refusal and asks for a new read', async status => {
      vi.mocked(window.clubhouse.agentSettings.saveInstructions).mockResolvedValueOnce({ status } as never);
      await renderSettings();
      await act(async () => { fireEvent.change(await screen.findByLabelText('Instructions'), { target: { value: 'Keep this draft' } }); });
      await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Save' })); });
      expect(await screen.findByRole('alert')).toHaveTextContent('Your draft is still here');
      expect(screen.getByLabelText('Instructions')).toHaveValue('Keep this draft');
      expect(screen.getByRole('button', { name: 'Read current instructions' })).toBeEnabled();
      expect(screen.getByTestId('agent-settings-save-bar')).toHaveTextContent('Unsaved changes to instructions');
    });

    it('discards text edits back to what was loaded', async () => {
      await renderSettings();
      const editor = await screen.findByLabelText('Instructions');
      await waitFor(() => expect(editor).toHaveValue('Agent instructions'));
      await act(async () => { fireEvent.change(editor, { target: { value: 'Scratch' } }); });
      await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Discard' })); });
      expect(editor).toHaveValue('Agent instructions');
      expect(screen.queryByTestId('agent-settings-save-bar')).not.toBeInTheDocument();
      expect(window.clubhouse.agentSettings.saveInstructions).not.toHaveBeenCalled();
    });

    it('saves and discards .mcp.json edits through the bar', async () => {
      await renderSettings();
      await screen.findByTestId('mcp-json-section');
      const handle = { save: vi.fn().mockResolvedValue(undefined), discard: vi.fn() };
      act(() => {
        mcpProps.onRegisterSave(handle);
        mcpProps.onDirtyChange(true);
      });
      expect(screen.getByTestId('agent-settings-save-bar')).toHaveTextContent('Unsaved changes to MCP servers');
      expect(useAgentSettingsPages.getState().dirtyPages).toEqual(['mcp']);
      await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Save' })); });
      await waitFor(() => expect(handle.save).toHaveBeenCalled());
      await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Discard' })); });
      expect(handle.discard).toHaveBeenCalled();
    });

    it('marks a page with an open skill editor without adding it to the bar', async () => {
      await renderSettings();
      await screen.findByTestId('skills-section');
      act(() => skillsProps.onDirtyChange(true));
      expect(useAgentSettingsPages.getState().dirtyPages).toEqual(['skills']);
      expect(screen.queryByTestId('agent-settings-save-bar')).not.toBeInTheDocument();
    });

    it('asks before leaving with unsaved edits', async () => {
      const closeAgentSettings = vi.fn();
      act(() => { useAgentStore.setState({ closeAgentSettings }); });
      await renderSettings();
      await act(async () => { fireEvent.change(await screen.findByLabelText('Instructions'), { target: { value: 'Unsaved' } }); });

      act(() => requestCloseAgentSettings());
      expect(closeAgentSettings).not.toHaveBeenCalled();
      expect(await screen.findByText('Leave with unsaved changes?')).toBeInTheDocument();
      expect(screen.getByText('Your changes to instructions will be lost.')).toBeInTheDocument();

      await act(async () => { fireEvent.click(screen.getByTestId('confirm-destructive-cancel')); });
      expect(closeAgentSettings).not.toHaveBeenCalled();

      act(() => requestCloseAgentSettings());
      await act(async () => { fireEvent.click(await screen.findByTestId('confirm-destructive-confirm')); });
      expect(closeAgentSettings).toHaveBeenCalled();
    });

    it('runs the pending action after confirming, so the other agent opens', async () => {
      const closeAgentSettings = vi.fn();
      const next = vi.fn();
      act(() => { useAgentStore.setState({ closeAgentSettings, agentSettingsOpenFor: 'agent-1' }); });
      await renderSettings();
      await act(async () => { fireEvent.change(await screen.findByLabelText('Instructions'), { target: { value: 'Unsaved' } }); });
      act(() => requestLeaveAgentSettings(next));
      expect(next).not.toHaveBeenCalled();
      await act(async () => { fireEvent.click(await screen.findByTestId('confirm-destructive-confirm')); });
      expect(closeAgentSettings).toHaveBeenCalled();
      expect(next).toHaveBeenCalled();
    });

    it('shows the launch wrapper states as plain words', async () => {
      (window.clubhouse.project as any).readMcpCatalog = vi.fn().mockResolvedValue([
        { id: 'fs', name: 'Filesystem', command: 'fs' },
      ]);
      await renderSettings();
      const wrapper = await screen.findByTestId('agent-settings-launch-wrapper');
      expect(wrapper).toHaveTextContent('Launch wrapper');
      expect(wrapper).toHaveTextContent('Filesystem');
      expect(wrapper.querySelector('.uppercase')).toBeNull();
    });
  });

  describe('new chrome pages', () => {
    beforeEach(() => {
      useChromeFlagStore.setState({ enabled: true });
      useToastStore.setState({ toasts: [] });
    });
    afterEach(() => {
      cleanup();
      useChromeFlagStore.setState({ enabled: true });
    });

    const visiblePage = () => screen.getAllByTestId(/^agent-settings-page-/).filter((el) => !el.hidden);

    it('gives a local agent a Clubhouse permissions page (#2971)', async () => {
      const getGrants = vi.spyOn(window.clubhouse.agent, 'getGrants');
      await renderSettings();
      act(() => useAgentSettingsPages.getState().setPage('grants'));
      expect(screen.getByRole('heading', { name: 'Clubhouse permissions' })).toBeInTheDocument();
      expect(screen.getByTestId('agent-settings-page-grants')).toContainElement(await screen.findByTestId('agent-grants-settings'));
      expect(getGrants).toHaveBeenCalledWith('/project', 'agent-1');
      getGrants.mockRestore();
    });

    it('retains section count reporting for the editable local file sections', async () => {
      act(() => { useChromeFlagStore.setState({ enabled: false }); });
      await renderSettings();
      expect(screen.getByTestId('agent-settings')).toContainElement(await screen.findByTestId('skills-section'));
      expect(screen.getByTestId('agent-settings')).toContainElement(screen.getByTestId('mcp-json-section'));
      act(() => {
        skillsProps.onCountChange(2);
        mcpProps.onCountChange(3);
      });
      expect(useAgentSettingsPages.getState().counts).toEqual({ skills: 2, mcp: 3 });
    });

    it('guards a remote project even when the supplied agent id is not namespaced', async () => {
      const remoteProject = 'remote||sat-1||proj-1';
      act(() => { useProjectStore.setState({ projects: [{ id: remoteProject, name: 'far-app', path: '/remote/project' }], activeProjectId: remoteProject }); });
      const counts = { ...useAgentSettingsPages.getState().counts };
      await renderSettings({ projectId: remoteProject });
      expect(screen.getByTestId('remote-agent-settings')).toHaveTextContent('Remote settings editor');
      expect(screen.queryByTestId('agent-settings-page-skills')).not.toBeInTheDocument();
      expect(screen.queryByTestId('skills-section')).not.toBeInTheDocument();
      expect(screen.queryByTestId('mcp-json-section')).not.toBeInTheDocument();
      expect(useAgentSettingsPages.getState().counts).toEqual(counts);
    });

    it('has no header and opens on General', async () => {
      await renderSettings();
      expect(screen.queryByTitle('Back')).not.toBeInTheDocument();
      expect(visiblePage().map((el) => el.dataset.testid)).toEqual(['agent-settings-page-general']);
      expect(screen.getByRole('heading', { name: 'General' })).toBeInTheDocument();
    });

    it('resets to General when another agent opens', async () => {
      useAgentSettingsPages.getState().setPage('permissions');
      await renderSettings();
      expect(useAgentSettingsPages.getState().page).toBe('general');
    });

    it('saves quick agent defaults from the save bar', async () => {
      await renderSettings();
      await act(async () => { fireEvent.change(await screen.findByLabelText('Extra instructions'), { target: { value: 'Be brief.' } }); });
      expect(screen.getByTestId('agent-settings-save-bar')).toHaveTextContent('quick agent defaults');
      await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Save' })); });
      await waitFor(() => {
        expect((window.clubhouse.agent as any).updateDurableConfig).toHaveBeenCalledWith(
          '/project', 'agent-1', { quickAgentDefaults: { systemPrompt: 'Be brief.' } },
        );
      });
    });

    it('shows quick agents at the app\'s Default access until one is picked, then saves the level', async () => {
      (window.clubhouse.agent as any).getDurableConfig = vi.fn().mockResolvedValue({ access: 'auto_edit', quickAgentDefaults: { systemPrompt: 'Hi' } });
      const defaultAccess = vi.spyOn(window.clubhouse.app, 'getDefaultAccess').mockResolvedValue('plan');
      await renderSettings();
      const picker = await screen.findByLabelText('Quick agent access') as HTMLSelectElement;
      await waitFor(() => expect(picker.value).toBe('plan'));
      expect(screen.getByText("Not set, so quick agents start at the app's Default access. Reads and plans. Makes no changes.")).toBeInTheDocument();
      await act(async () => { fireEvent.change(picker, { target: { value: 'full_access' } }); });
      await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Save' })); });
      await waitFor(() => {
        expect((window.clubhouse.agent as any).updateDurableConfig).toHaveBeenCalledWith(
          '/project', 'agent-1', { quickAgentDefaults: { systemPrompt: 'Hi', access: 'full_access', freeAgentMode: true } },
        );
      });
      expect(screen.getByText('Quick agents start at this level. Runs everything without asking.')).toBeInTheDocument();
      defaultAccess.mockRestore();
      act(() => { useDefaultAccessStore.setState({ defaultAccess: 'ask' }); });
    });

    it('keeps a legacy quick agent default as saved when the picker is untouched', async () => {
      (window.clubhouse.agent as any).getDurableConfig = vi.fn().mockResolvedValue({ quickAgentDefaults: { freeAgentMode: true } });
      await renderSettings();
      await act(async () => { fireEvent.change(await screen.findByLabelText('Extra instructions'), { target: { value: 'Be brief.' } }); });
      await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Save' })); });
      await waitFor(() => {
        expect((window.clubhouse.agent as any).updateDurableConfig).toHaveBeenCalledWith(
          '/project', 'agent-1', { quickAgentDefaults: { systemPrompt: 'Be brief.', freeAgentMode: true } },
        );
      });
    });

    it('closes at once when nothing is unsaved', async () => {
      const closeAgentSettings = vi.fn();
      act(() => { useAgentStore.setState({ closeAgentSettings }); });
      await renderSettings();
      act(() => requestCloseAgentSettings());
      expect(closeAgentSettings).toHaveBeenCalled();
    });

    it('gives a managed agent one Settings page with its runtime, effort, auto-sleep, orchestration and helper template (#2895)', async () => {
      const managedConfig = { managed: { version: 1, blocks: [], skills: [], mcps: [] }, effort: 'high', helperTemplateId: 'builtin-template-quality-assurance' };
      (window.clubhouse.agent as any).getDurableConfig = vi.fn().mockResolvedValue(managedConfig);
      vi.spyOn(window.clubhouse.managed, 'modelEfforts').mockResolvedValue({ ok: true, value: { default: ['low', 'high'] } } as never);
      vi.spyOn(window.clubhouse.managed, 'listTemplates').mockResolvedValue({ ok: true, value: [
        { id: 'builtin-template-helper', name: 'Helper', description: '', builtin: true, setup: { blocks: [], skills: [], mcps: [] }, settings: {}, usedBy: 0 },
        { id: 'builtin-template-quality-assurance', name: 'Quality Assurance', description: '', builtin: true, setup: { blocks: [], skills: [], mcps: [] }, settings: {}, usedBy: 0 },
      ] } as never);
      (window.clubhouse.agent as any).getOrchestrationPolicy = vi.fn().mockResolvedValue({ policy: { orchestrate: true, access: 'same', control: 'hands-off', maxHelpers: 5, crossProjectHelpers: false, connectToDispatcher: true, autoHelpers: false, sources: {} } });
      const apply = vi.spyOn(window.clubhouse.managed, 'applySettings').mockResolvedValue({ ok: true, value: undefined } as never);
      await renderSettings({ status: 'running' });
      await waitFor(() => expect(useAgentSettingsPages.getState().hiddenPages).toEqual(['helpers', 'permissions']));
      const page = screen.getByTestId('agent-settings-page-settings');
      // Runtime moved off General for a managed agent.
      expect(screen.getByTestId('agent-settings-page-general')).not.toContainElement(document.getElementById('agent-settings-model'));
      expect(page).toContainElement(document.getElementById('agent-settings-model'));
      // While it runs, its model can change: it applies when it restarts. Its CLI waits for it to stop.
      expect(document.getElementById('agent-settings-model')).not.toBeDisabled();
      expect(screen.getByTestId('agent-settings-running')).toHaveTextContent('Other changes apply when it restarts.');

      const effort = await screen.findByLabelText('Effort') as HTMLSelectElement;
      await waitFor(() => expect(effort.value).toBe('high'));
      await act(async () => { fireEvent.change(effort, { target: { value: 'low' } }); });
      await waitFor(() => expect(apply).toHaveBeenCalledWith('/project', 'agent-1', { effort: 'low' }));
      await act(async () => { fireEvent.change(effort, { target: { value: '' } }); });
      await waitFor(() => expect(apply).toHaveBeenLastCalledWith('/project', 'agent-1', { effort: null }));

      await act(async () => { fireEvent.change(screen.getByLabelText('Auto-sleep'), { target: { value: 'never' } }); });
      await waitFor(() => expect(apply).toHaveBeenLastCalledWith('/project', 'agent-1', { idleSleep: 'never' }));

      const helperTemplate = screen.getByLabelText('Helper template') as HTMLSelectElement;
      await waitFor(() => expect(helperTemplate.value).toBe('builtin-template-quality-assurance'));
      expect(page).toContainElement(helperTemplate);
      await act(async () => { fireEvent.change(helperTemplate, { target: { value: '' } }); });
      await waitFor(() => expect(apply).toHaveBeenLastCalledWith('/project', 'agent-1', { helperTemplateId: null }));
      expect(page).toContainElement(screen.getByTestId('agent-helpers-settings'));
    });

    it('opens on a requested page once a managed agent\'s setup shows it (#2896)', async () => {
      (window.clubhouse.agent as any).getDurableConfig = vi.fn().mockResolvedValue({ managed: { version: 1, blocks: [], skills: [], mcps: [] } });
      useAgentSettingsPages.getState().setRequestedPage({ agentId: defaultAgent.id, page: 'preview' });
      try {
        await renderSettings();
        await waitFor(() => expect(useAgentSettingsPages.getState().page).toBe('preview'));
        expect(useAgentSettingsPages.getState().requestedPage).toBeNull();
      } finally {
        await act(async () => useAgentSettingsPages.getState().setRequestedPage(null));
      }
    });

    it.each([false, true])('opens the CLI setting after loading config (managed: %s) and saves through the existing path', async (managed) => {
      window.clubhouse.agent.getDurableConfig = vi.fn().mockResolvedValue({
        id: defaultAgent.id,
        ...(managed && { managed: { version: 1, blocks: [], skills: [], mcps: [] } }),
      });
      act(() => { useOrchestratorStore.setState((s) => ({
        allOrchestrators: [...s.allOrchestrators, { ...s.allOrchestrators[0], id: 'codex-cli', displayName: 'Codex' }],
        enabled: ['claude-code', 'codex-cli'],
      })); });
      useAgentSettingsPages.getState().setRequestedPage({ agentId: defaultAgent.id, page: 'runtime' });
      await renderSettings({ status: 'error' });
      await waitFor(() => expect(useAgentSettingsPages.getState().requestedPage).toBeNull());
      expect(useAgentSettingsPages.getState().page).toBe(managed ? 'settings' : 'general');
      await act(async () => { fireEvent.change(screen.getByLabelText('Runs on'), { target: { value: 'codex-cli' } }); });
      await waitFor(() => expect(window.clubhouse.agent.updateDurableConfig).toHaveBeenCalledWith(
        expect.any(String), defaultAgent.id, { orchestrator: 'codex-cli', model: 'default' },
      ));
      expect(useAgentStore.getState().agents[defaultAgent.id].orchestrator).toBe('codex-cli');
    });

    it.each([false, true])('does not save an unavailable recovery CLI (check rejects: %s)', async (rejects) => {
      act(() => { useOrchestratorStore.setState((s) => ({
        allOrchestrators: [...s.allOrchestrators, { ...s.allOrchestrators[0], id: 'codex-cli', displayName: 'Codex' }],
        enabled: ['claude-code', 'codex-cli'],
        availability: { 'codex-cli': { available: true } },
      })); });
      const check = vi.fn();
      if (rejects) check.mockRejectedValue(new Error('Availability check failed.'));
      else check.mockResolvedValue({ available: false, error: 'Codex is not installed.' });
      window.clubhouse.agent.checkOrchestrator = check;
      await renderSettings({ status: 'error' });
      await act(async () => { fireEvent.change(screen.getByLabelText('Runs on'), { target: { value: 'codex-cli' } }); });
      await waitFor(() => expect(useToastStore.getState().toasts).toEqual([
        expect.objectContaining({ type: 'error', message: expect.stringContaining("Couldn't change the CLI:") }),
      ]));
      expect(check).toHaveBeenCalledWith('/project', 'codex-cli');
      expect(window.clubhouse.agent.updateDurableConfig).not.toHaveBeenCalled();
      expect(useAgentStore.getState().agents[defaultAgent.id].orchestrator).toBeUndefined();
    });

    it('ignores a page requested for another agent', async () => {
      useAgentSettingsPages.getState().setRequestedPage({ agentId: 'someone-else', page: 'mcp' });
      try {
        await renderSettings();
        await act(async () => { await Promise.resolve(); });
        expect(useAgentSettingsPages.getState().page).toBe('general');
      } finally {
        await act(async () => useAgentSettingsPages.getState().setRequestedPage(null));
      }
    });

    it('opens the shell from the store and hides its row while closed', async () => {
      await renderSettings();
      expect(screen.getByTestId('agent-settings-shell')).toHaveClass('hidden');
      act(() => useAgentSettingsPages.getState().setShellOpen(true));
      expect(screen.getByTestId('agent-settings-shell')).not.toHaveClass('hidden');
      expect(screen.getByTestId('utility-terminal')).toBeInTheDocument();
    });
  });
});
