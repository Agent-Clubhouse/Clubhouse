import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { ProjectAgentDefaultsSection } from './ProjectAgentDefaultsSection';

function renderSection(overrides: Partial<React.ComponentProps<typeof ProjectAgentDefaultsSection>> = {}) {
  return render(
    <ProjectAgentDefaultsSection
      projectPath="/project"
      {...overrides}
    />,
  );
}

const breakdown = (over: Record<string, unknown> = {}) => ({
  userInstructions: '', pluginInstructionBlocks: [], allowRules: [], denyRules: [],
  skills: [], agentTemplates: [], mcpServers: [], orphanedPluginIds: [], ...over,
});

describe('ProjectAgentDefaultsSection', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    window.clubhouse.agentSettings.readProjectAgentDefaults = vi.fn().mockResolvedValue({
      instructions: 'Default instructions',
      permissions: { allow: ['Read(**)'], deny: [] },
      mcpJson: '{"mcpServers": {}}',
    });
    window.clubhouse.agentSettings.saveProjectUserDefaults = vi.fn().mockResolvedValue(undefined);
    window.clubhouse.agentSettings.getProjectConfigBreakdown = vi.fn().mockResolvedValue(breakdown());
    if (!window.clubhouse.plugin) {
      (window.clubhouse as any).plugin = {};
    }
    window.clubhouse.plugin.cleanupProjectInjections = vi.fn().mockResolvedValue(undefined);
  });

  describe('agent environment (#3245)', () => {
    it('edits only the environment, with Save off until something changes', async () => {
      renderSection();
      expect(await screen.findByText('Agent environment')).toBeInTheDocument();
      expect(screen.getByText('Source control provider')).toBeInTheDocument();
      expect(screen.getByText('Command prefix')).toBeInTheDocument();
      expect(screen.getByTestId('project-helper-auto-off')).toBeInTheDocument();
      expect(screen.getByText('Save')).toBeDisabled();
    });

    it('offers no editor for instructions, permissions, MCP JSON or commands', async () => {
      renderSection();
      await screen.findByText('Agent environment');
      expect(screen.queryByRole('textbox', { name: 'Default instructions' })).not.toBeInTheDocument();
      expect(screen.queryByLabelText('Allowed tools, one per line')).not.toBeInTheDocument();
      expect(screen.queryByLabelText('Default .mcp.json')).not.toBeInTheDocument();
      expect(screen.queryByPlaceholderText('npm run build')).not.toBeInTheDocument();
      expect(screen.queryByDisplayValue('Default instructions')).not.toBeInTheDocument();
    });

    it('offers no persona, mission, Reset or free agent default (#2901, #2761)', async () => {
      renderSection();
      await screen.findByText('Agent environment');
      expect(screen.queryByText('Default persona')).not.toBeInTheDocument();
      expect(screen.queryByText('Default mission')).not.toBeInTheDocument();
      expect(screen.queryByText('Reset to defaults')).not.toBeInTheDocument();
      expect(screen.queryByText(/free agent/i)).not.toBeInTheDocument();
    });

    it('saves only the changed field, never a legacy one, and drops a saved free agent default (#3244)', async () => {
      window.clubhouse.agentSettings.readProjectAgentDefaults = vi.fn().mockResolvedValue({ instructions: 'x', persona: 'qa', freeAgentMode: true });
      renderSection();
      fireEvent.change(await screen.findByPlaceholderText('. ./init.sh'), { target: { value: '. ./setup.sh' } });
      fireEvent.click(screen.getByText('Save'));
      await waitFor(() => expect(window.clubhouse.agentSettings.saveProjectUserDefaults).toHaveBeenCalledWith(
        '/project', { commandPrefix: '. ./setup.sh', freeAgentMode: null },
      ));
    });

    it('saves the source control provider, and Use app setting as no value', async () => {
      window.clubhouse.agentSettings.readProjectAgentDefaults = vi.fn().mockResolvedValue({ sourceControlProvider: 'azure-devops' });
      renderSection();
      fireEvent.change(await screen.findByDisplayValue('Azure DevOps (az CLI)'), { target: { value: '' } });
      fireEvent.click(screen.getByText('Save'));
      await waitFor(() => expect(window.clubhouse.agentSettings.saveProjectUserDefaults).toHaveBeenCalledWith('/project', { sourceControlProvider: null }));
    });

    it('saves GitHub explicitly, so it wins over an app setting of Azure DevOps', async () => {
      renderSection();
      fireEvent.change(await screen.findByDisplayValue('Use app setting'), { target: { value: 'github' } });
      fireEvent.click(screen.getByText('Save'));
      await waitFor(() => expect(window.clubhouse.agentSettings.saveProjectUserDefaults).toHaveBeenCalledWith('/project', { sourceControlProvider: 'github' }));
    });

    it('saves turning Smart routing off', async () => {
      renderSection();
      fireEvent.click(await screen.findByTestId('project-helper-auto-off'));
      fireEvent.click(screen.getByText('Save'));
      await waitFor(() => expect(window.clubhouse.agentSettings.saveProjectUserDefaults).toHaveBeenCalledWith('/project', { helperAuto: 'off' }));
    });

    it('shows why a save failed and enables Save again', async () => {
      window.clubhouse.agentSettings.saveProjectUserDefaults = vi.fn().mockRejectedValue(
        new Error("Error invoking remote method 'agent:save-project-user-defaults': Error: Command prefix can't contain a newline"),
      );
      renderSection();
      fireEvent.change(await screen.findByPlaceholderText('. ./init.sh'), { target: { value: 'bad' } });
      fireEvent.click(screen.getByText('Save'));
      expect(await screen.findByText(/Couldn't save\. Command prefix can't contain a newline/)).toBeInTheDocument();
      expect(screen.getByText('Save')).not.toBeDisabled();
      expect(screen.getByPlaceholderText('. ./init.sh')).toHaveValue('bad');
    });

    it('drops the previous project\'s edits on a project switch, and offers no Save when the new one fails to load', async () => {
      const { rerender } = renderSection();
      fireEvent.change(await screen.findByPlaceholderText('. ./init.sh'), { target: { value: 'typed for A' } });
      window.clubhouse.agentSettings.readProjectAgentDefaults = vi.fn().mockRejectedValue(new Error('disk on fire'));
      rerender(<ProjectAgentDefaultsSection projectPath="/project-b" />);
      expect(await screen.findByText(/Couldn't load this project's default agent settings\. disk on fire/)).toBeInTheDocument();
      expect(screen.queryByDisplayValue('typed for A')).not.toBeInTheDocument();
      expect(screen.queryByText('Save')).not.toBeInTheDocument();
      expect(window.clubhouse.agentSettings.saveProjectUserDefaults).not.toHaveBeenCalled();
    });
  });

  it('offers to clean up what uninstalled plugins left, and reads what is left again', async () => {
    window.clubhouse.agentSettings.getProjectConfigBreakdown = vi.fn()
      .mockResolvedValueOnce(breakdown({ orphanedPluginIds: ['old-plugin'] }))
      .mockResolvedValue(breakdown());
    renderSection();
    expect(await screen.findByText('old-plugin')).toBeInTheDocument();
    fireEvent.click(screen.getByText('Clean up'));
    await waitFor(() => expect(window.clubhouse.plugin.cleanupProjectInjections).toHaveBeenCalledWith('old-plugin', '/project'));
    await waitFor(() => expect(screen.queryByTestId('orphan-plugin-injections')).not.toBeInTheDocument());
  });
});
