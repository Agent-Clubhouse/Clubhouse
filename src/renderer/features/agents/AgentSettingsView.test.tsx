/**
 * The shell of local agent settings: which page shows, the save bar and the leave
 * dialog. The groups' reads and saves are tested on their hooks, and the pages
 * from plain props, under `settings/` (#4352).
 */
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Agent } from '../../../shared/types';
import { useChromeFlagStore } from '../../chrome/chromeFlag';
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

let mcpProps: any;
vi.mock('./McpJsonSection', () => ({
  McpJsonSection: (props: any) => {
    mcpProps = props;
    return <div data-testid="mcp-json-section" data-disabled={String(props.disabled)} />;
  },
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
  // The single-page (classic) editor, which has no page nav. The 'new layout'
  // blocks turn the new layout on themselves.
  beforeEach(() => {
    vi.clearAllMocks();
    resetStores();
    installSettingsBridge();
    // The pages store outlives a view; a shell left open by one test mustn't show in the next.
    useAgentSettingsPages.getState().reset();
    useChromeFlagStore.setState({ enabled: false });
    useToastStore.setState({ toasts: [] });
  });

  afterEach(() => {
    cleanup();
    useChromeFlagStore.setState({ enabled: true });
  });

  describe('routing', () => {
    it('routes remote edits to the remote editor before mounting local settings', async () => {
      await renderSettings({ id: 'remote||sat-1||agent-1', projectId: 'remote||sat-1||proj-1' });
      expect(screen.getByTestId('remote-agent-settings')).toHaveTextContent('Remote settings editor');
      expect(screen.queryByRole('combobox')).not.toBeInTheDocument();
      expect(window.clubhouse.agent.getDurableConfig).not.toHaveBeenCalled();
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

    describe('new layout', () => {
      beforeEach(() => {
        useChromeFlagStore.setState({ enabled: true });
      });
      
      const visiblePage = () => screen.getAllByTestId(/^agent-settings-page-/).filter((el) => !el.hidden);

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
    });
  });

  describe('save bar', () => {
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

    describe('new layout', () => {
      beforeEach(() => {
        useChromeFlagStore.setState({ enabled: true });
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
    });
  });

  describe('leaving', () => {
    it('calls closeAgentSettings on back click', async () => {
      const closeAgentSettings = vi.fn();
      act(() => { useAgentStore.setState({ closeAgentSettings }); });
      await renderSettings();
      await act(async () => { fireEvent.click(screen.getByTitle('Back')); });
      expect(closeAgentSettings).toHaveBeenCalled();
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

    describe('new layout', () => {
      beforeEach(() => {
        useChromeFlagStore.setState({ enabled: true });
      });

      it('closes at once when nothing is unsaved', async () => {
        const closeAgentSettings = vi.fn();
        act(() => { useAgentStore.setState({ closeAgentSettings }); });
        await renderSettings();
        act(() => requestCloseAgentSettings());
        expect(closeAgentSettings).toHaveBeenCalled();
      });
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

    describe('new layout', () => {
      beforeEach(() => {
        useChromeFlagStore.setState({ enabled: true });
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
});
