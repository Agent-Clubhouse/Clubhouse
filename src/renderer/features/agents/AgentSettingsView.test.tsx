/**
 * The shell of local agent settings: which page shows, the save bar and the leave
 * dialog. The groups' reads and saves are tested on their hooks, and the pages
 * from plain props, under `settings/` (#4352).
 */
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Agent } from '../../../shared/types';
import { useAgentStore } from '../../stores/agentStore';
import { useOrchestratorStore } from '../../stores/orchestratorStore';
import { useProjectStore } from '../../stores/projectStore';
import { useToastStore } from '../../stores/toastStore';
import { defaultAgent, installSettingsBridge, resetStores } from './agent-settings-test-utils';
import { requestCloseAgentSettings, requestLeaveAgentSettings, useAgentSettingsPages } from './agentSettingsPages';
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

describe('AgentSettingsView shell', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetStores();
    installSettingsBridge();
    // The pages store outlives a view; a shell left open by one test mustn't show in the next.
    useAgentSettingsPages.getState().reset();
    useToastStore.setState({ toasts: [] });
  });

  afterEach(cleanup);

  const visiblePage = () => screen.getAllByTestId(/^agent-settings-page-/).filter((el) => !el.hidden);
  const extraInstructions = () => screen.findByLabelText('Extra instructions');
  const editExtraInstructions = async (value: string) => {
    const field = await extraInstructions();
    await act(async () => { fireEvent.change(field, { target: { value } }); });
  };

  describe('routing', () => {
    it('routes remote edits to the remote editor before mounting local settings', async () => {
      await renderSettings({ id: 'remote||sat-1||agent-1', projectId: 'remote||sat-1||proj-1' });
      expect(screen.getByTestId('remote-agent-settings')).toHaveTextContent('Remote settings editor');
      expect(screen.queryByRole('combobox')).not.toBeInTheDocument();
      expect(window.clubhouse.agent.getDurableConfig).not.toHaveBeenCalled();
    });

    it('shows the builder on a managed agent\'s Instructions and Skills pages and the unified MCP servers view on MCP', async () => {
      window.clubhouse.agent.getDurableConfig = vi.fn().mockResolvedValue({ managed: { version: 1, blocks: [], skills: [], mcps: [] } });
      const getSetup = vi.spyOn(window.clubhouse.managed, 'getSetup').mockResolvedValue({ ok: true, value: { version: 1, blocks: [], skills: [], mcps: [] } } as never);
      const { rerender } = await renderSettings();
      expect(await screen.findByTestId('managed-builder-instructions')).toBeInTheDocument();
      expect(screen.getByTestId('managed-builder-skills')).toBeInTheDocument();
      expect(screen.getByTestId('unified-mcp-servers')).toBeInTheDocument();
      expect(screen.getByTestId('unified-mcp-add-local')).toBeInTheDocument();
      expect(await screen.findByTestId('managed-preview')).toBeInTheDocument();
      // A re-render with an equal agent doesn't load the setup again.
      const loads = getSetup.mock.calls.length;
      await act(async () => { rerender(<AgentSettingsView agent={{ ...defaultAgent }} />); });
      await act(async () => { await Promise.resolve(); });
      expect(getSetup.mock.calls.length).toBe(loads);
    });

    it('guards a remote project even when the supplied agent id is not namespaced', async () => {
      const remoteProject = 'remote||sat-1||proj-1';
      act(() => { useProjectStore.setState({ projects: [{ id: remoteProject, name: 'far-app', path: '/remote/project' }], activeProjectId: remoteProject }); });
      const counts = { ...useAgentSettingsPages.getState().counts };
      await renderSettings({ projectId: remoteProject });
      expect(screen.getByTestId('remote-agent-settings')).toHaveTextContent('Remote settings editor');
      expect(screen.queryByTestId('agent-settings-page-skills')).not.toBeInTheDocument();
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

    it('gives a local agent a Clubhouse permissions page (#2971)', async () => {
      const getGrants = vi.spyOn(window.clubhouse.agent, 'getGrants');
      await renderSettings();
      act(() => useAgentSettingsPages.getState().setPage('grants'));
      expect(screen.getByRole('heading', { name: 'Clubhouse permissions' })).toBeInTheDocument();
      expect(screen.getByTestId('agent-settings-page-grants')).toContainElement(await screen.findByTestId('agent-grants-settings'));
      expect(getGrants).toHaveBeenCalledWith('/project', 'agent-1');
      getGrants.mockRestore();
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

    it('opens on a requested page once a managed agent\'s setup shows it (#2896)', async () => {
      window.clubhouse.agent.getDurableConfig = vi.fn().mockResolvedValue({ managed: { version: 1, blocks: [], skills: [], mcps: [] } });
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
  });

  describe('save bar', () => {
    it('saves quick agent defaults and marks their page while unsaved', async () => {
      await renderSettings();
      await editExtraInstructions('Be brief.');
      expect(screen.getByTestId('agent-settings-save-bar')).toHaveTextContent('Unsaved changes to quick agent defaults');
      expect(useAgentSettingsPages.getState().dirtyPages).toEqual(['quick']);
      await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Save' })); });
      await waitFor(() => {
        expect(window.clubhouse.agent.updateDurableConfig).toHaveBeenCalledWith(
          '/project', 'agent-1', { quickAgentDefaults: { systemPrompt: 'Be brief.' } },
        );
      });
    });

    it('says a save failed and leaves the bar usable', async () => {
      window.clubhouse.agent.updateDurableConfig = vi.fn().mockRejectedValue(new Error('EACCES'));
      await renderSettings();
      await editExtraInstructions('Nope');
      await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Save' })); });
      await waitFor(() => {
        expect(useToastStore.getState().toasts.map((t) => t.message)).toEqual(["Couldn't save quick agent defaults."]);
      });
      expect(screen.getByRole('button', { name: 'Save' })).not.toBeDisabled();
      expect(screen.getByRole('button', { name: 'Discard' })).not.toBeDisabled();
    });

    it('discards edits back to what was loaded', async () => {
      await renderSettings();
      await editExtraInstructions('Scratch');
      await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Discard' })); });
      expect(await extraInstructions()).toHaveValue('');
      expect(screen.queryByTestId('agent-settings-save-bar')).not.toBeInTheDocument();
      expect(window.clubhouse.agent.updateDurableConfig).not.toHaveBeenCalled();
    });
  });

  describe('leaving', () => {
    it('closes at once when nothing is unsaved', async () => {
      const closeAgentSettings = vi.fn();
      act(() => { useAgentStore.setState({ closeAgentSettings }); });
      await renderSettings();
      act(() => requestCloseAgentSettings());
      expect(closeAgentSettings).toHaveBeenCalled();
    });

    it('asks before leaving with unsaved edits', async () => {
      const closeAgentSettings = vi.fn();
      act(() => { useAgentStore.setState({ closeAgentSettings }); });
      await renderSettings();
      await editExtraInstructions('Unsaved');

      act(() => requestCloseAgentSettings());
      expect(closeAgentSettings).not.toHaveBeenCalled();
      expect(await screen.findByText('Leave with unsaved changes?')).toBeInTheDocument();
      expect(screen.getByText('Your changes to quick agent defaults will be lost.')).toBeInTheDocument();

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
      await editExtraInstructions('Unsaved');
      act(() => requestLeaveAgentSettings(next));
      expect(next).not.toHaveBeenCalled();
      await act(async () => { fireEvent.click(await screen.findByTestId('confirm-destructive-confirm')); });
      expect(closeAgentSettings).toHaveBeenCalled();
      expect(next).toHaveBeenCalled();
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

    it('opens the shell from the store and hides its row while closed', async () => {
      await renderSettings();
      expect(screen.getByTestId('agent-settings-shell')).toHaveClass('hidden');
      act(() => useAgentSettingsPages.getState().setShellOpen(true));
      expect(screen.getByTestId('agent-settings-shell')).not.toHaveClass('hidden');
      expect(screen.getByTestId('utility-terminal')).toBeInTheDocument();
    });
  });
});
