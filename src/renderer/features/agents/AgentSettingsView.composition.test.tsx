/** What local agent settings put on screen for a plain, a legacy and a managed agent (#4352). */
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Agent } from '../../../shared/types';
import { useAgentStore } from '../../stores/agentStore';
import { useToastStore } from '../../stores/toastStore';
import { defaultAgent, enableTwoClis, installSettingsBridge, resetStores } from './agent-settings-test-utils';
import { useAgentSettingsPages } from './agentSettingsPages';
import { AgentSettingsView } from './AgentSettingsView';

vi.mock('./RemoteAgentSettingsView', () => ({ RemoteAgentSettingsView: () => <div data-testid="remote-agent-settings">Remote settings editor</div> }));

// Mock heavy child components
vi.mock('../../components/SettingsMonacoEditor', () => ({
  SettingsMonacoEditor: ({ value, onChange, readOnly }: { value: string; onChange: (v: string) => void; readOnly?: boolean }) => (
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


async function renderSettings(agentOverrides: Partial<Agent> = {}) {
  const agent = { ...defaultAgent, ...agentOverrides };
  let view!: ReturnType<typeof render>;
  await act(async () => {
    useAgentStore.setState({ agents: { [agent.id]: agent } });
    view = render(<AgentSettingsView agent={agent} />);
  });
  return view;
}

describe('AgentSettingsView composition', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetStores();
    installSettingsBridge();
    // The pages store outlives a view; a shell left open by one test mustn't show in the next.
    useAgentSettingsPages.getState().reset();
    useToastStore.setState({ toasts: [] });
  });

  afterEach(cleanup);

  it('keeps available agents visible and offers deliberate recovery for uncertain storage (#3686)', async () => {
    window.clubhouse.agent.getBackupInfo = vi.fn().mockResolvedValue({ recoveryRequired: true, backupAgents: [{ id: 'agent-1' }] });
    window.clubhouse.agent.restoreFromBackup = vi.fn();
    await renderSettings();
    expect(await screen.findByTestId('agent-config-recovery')).toHaveTextContent('Can’t verify');
    expect(screen.getByRole('button', { name: 'Restore saved backup' })).toBeInTheDocument();
    expect(window.clubhouse.agent.restoreFromBackup).not.toHaveBeenCalled();
  });

  it('renders reload button', async () => {
    await renderSettings();
    expect(screen.getByRole('button', { name: 'Reload from disk' })).toBeInTheDocument();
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

  describe('pages of a plain agent', () => {
    it('has no uppercase labels', async () => {
      const { container } = await renderSettings();
      expect(container.querySelector('.uppercase')).toBeNull();
    });

    it('has no Instructions, Skills or Allow and deny pages (#3979), and unified MCP servers with built-in Clubhouse plus remote OAuth servers', async () => {
      await renderSettings();
      expect(screen.getByTestId('agent-settings-page-grants')).toContainElement(await screen.findByTestId('agent-grants-settings'));
      expect(screen.getByTestId('agent-settings-page-quick')).toBeInTheDocument();
      for (const page of ['instructions', 'skills', 'permissions']) {
        expect(screen.queryByTestId(`agent-settings-page-${page}`)).not.toBeInTheDocument();
      }
      const mcp = screen.getByTestId('agent-settings-page-mcp');
      expect(mcp).toContainElement(await screen.findByTestId('unified-mcp-servers'));
      expect(mcp).toContainElement(screen.getByTestId('unified-mcp-row-clubhouse'));
      expect(mcp).not.toContainElement(screen.queryByTestId('unified-mcp-add-local'));
    });
  });

  describe('legacy configuration with Clubhouse-managed agents (#2901)', () => {
    it('offers no Clubhouse Mode (#2901)', async () => {
      window.clubhouse.agent.getDurableConfig = vi.fn().mockResolvedValue({});
      await renderSettings();
      expect(await screen.findByTestId('managed-general-off')).toHaveTextContent('uses the instructions, skills and MCP config in its folder');
      expect(screen.queryByRole('switch', { name: 'Clubhouse Mode for this agent' })).not.toBeInTheDocument();
      expect(screen.queryByTestId('managed-clubhouse-mode')).not.toBeInTheDocument();
      expect(screen.queryByLabelText('Persona')).not.toBeInTheDocument();
      expect(screen.queryByRole('heading', { name: 'Clubhouse Mode' })).not.toBeInTheDocument();
    });

    it('names the persona of an unmanaged agent, with the offer to switch', async () => {
      window.clubhouse.agent.getDurableConfig = vi.fn().mockResolvedValue({ persona: 'qa' });
      await renderSettings();
      expect(await screen.findByTestId('managed-general-legacy')).toHaveTextContent('bold-falcon uses the Quality Assurance persona. Switch to managed keeps what it has now.');
      expect(screen.getByRole('button', { name: 'Switch to managed…' })).toBeInTheDocument();
    });

    it('a plain agent gets the usual Setup text', async () => {
      await renderSettings();
      expect(await screen.findByTestId('managed-general-off')).toHaveTextContent("uses the instructions, skills and MCP config in its folder");
      expect(screen.queryByTestId('managed-general-legacy')).not.toBeInTheDocument();
    });
  });

  it('does not render a Structured Mode toggle, even with the legacy experimental flag set', async () => {
    window.clubhouse.app.getExperimentalSettings = vi.fn().mockResolvedValue({ structuredMode: true });
    await renderSettings();
    expect(await screen.findByTestId('agent-settings-access')).toBeInTheDocument();
    expect(screen.queryByTestId('structured-mode-field')).not.toBeInTheDocument();
    expect(screen.queryByText('Structured Mode')).not.toBeInTheDocument();
  });

  describe('orchestrator dropdown', () => {
    it('warns before changing the CLI of an agent with a saved session (#2593)', async () => {
      enableTwoClis();
      window.clubhouse.agent.getDurableConfig = vi.fn().mockResolvedValue({ lastSessionId: 's1' });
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
  });

  describe('a managed agent', () => {
    it('gives a managed agent one Settings page with its runtime, effort, auto-sleep, orchestration and helper template (#2895)', async () => {
      const managedConfig = { managed: { version: 1, blocks: [], skills: [], mcps: [] }, effort: 'high', helperTemplateId: 'builtin-template-quality-assurance' };
      window.clubhouse.agent.getDurableConfig = vi.fn().mockResolvedValue(managedConfig);
      vi.spyOn(window.clubhouse.managed, 'modelEfforts').mockResolvedValue({ ok: true, value: { default: ['low', 'high'] } } as never);
      vi.spyOn(window.clubhouse.managed, 'listTemplates').mockResolvedValue({ ok: true, value: [
        { id: 'builtin-template-helper', name: 'Helper', description: '', builtin: true, setup: { blocks: [], skills: [], mcps: [] }, settings: {}, usedBy: 0 },
        { id: 'builtin-template-quality-assurance', name: 'Quality Assurance', description: '', builtin: true, setup: { blocks: [], skills: [], mcps: [] }, settings: {}, usedBy: 0 },
      ] } as never);
      window.clubhouse.agent.getOrchestrationPolicy = vi.fn().mockResolvedValue({ policy: { orchestrate: true, access: 'same', control: 'hands-off', maxHelpers: 5, crossProjectHelpers: false, connectToDispatcher: true, autoHelpers: false, sources: {} } }) as never;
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
  });
});
