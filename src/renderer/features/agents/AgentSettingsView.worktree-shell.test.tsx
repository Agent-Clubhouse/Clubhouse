/**
 * Shell in worktree starts a shell only for the agent it was opened for (#4352).
 * The pages store, with its open flag, outlives a view.
 */
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { useEffect } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Agent } from '../../../shared/types';
import { useChromeFlagStore } from '../../chrome/chromeFlag';
import { useAgentStore } from '../../stores/agentStore';
import { useOrchestratorStore } from '../../stores/orchestratorStore';
import { useProjectStore } from '../../stores/projectStore';
import { useAgentSettingsPages } from './agentSettingsPages';
import { AgentSettingsView } from './AgentSettingsView';
import { ShellDrawer } from './settings/ShellDrawer';

/** The folder of each terminal mounted, as each mount starts a shell there. */
const shells = vi.hoisted(() => [] as string[]);
vi.mock('./UtilityTerminal', () => ({
  UtilityTerminal: ({ worktreePath }: { worktreePath: string }) => {
    useEffect(() => { shells.push(worktreePath); }, [worktreePath]);
    return <div data-testid="utility-terminal" />;
  },
}));

// Children with reads of their own that the shell drawer doesn't involve.
vi.mock('./helpers/AgentHelpersSettings', () => ({ AgentHelpersSettings: () => null }));
vi.mock('./AgentGrantsSettings', () => ({ AgentGrantsSettings: () => null }));
vi.mock('./CliConfigScopesSection', () => ({ CliConfigScopesSection: () => null }));
vi.mock('./AgentConfigRecoveryNotice', () => ({ AgentConfigRecoveryNotice: () => null }));
vi.mock('../actions/AgentActionsPage', () => ({ AgentActionsPage: () => null }));
vi.mock('../managed/ManagedGeneralSection', () => ({ ManagedGeneralSection: () => null }));
vi.mock('./McpJsonSection', () => ({ McpJsonSection: () => null }));
vi.mock('./SkillsSection', () => ({ SkillsSection: () => null }));
vi.mock('../../components/SettingsMonacoEditor', () => ({ SettingsMonacoEditor: () => null }));

const first: Agent = {
  id: 'agent-1', projectId: 'proj-1', name: 'bold-falcon', kind: 'durable', status: 'sleeping', color: 'indigo',
  worktreePath: '/project/.clubhouse/agents/bold-falcon',
};
const second: Agent = { ...first, id: 'agent-2', name: 'quiet-otter', worktreePath: '/project/.clubhouse/agents/quiet-otter' };

async function settingsReady(agent: Agent) {
  await waitFor(() => {
    expect(window.clubhouse.agent.getDurableConfig).toHaveBeenCalledWith('/project', agent.id);
    expect(window.clubhouse.agentSettings.readInstructions).toHaveBeenCalledWith(agent.worktreePath, '/project', agent.id);
    expect(window.clubhouse.agentSettings.readPermissions).toHaveBeenCalledWith(agent.worktreePath, '/project');
  });
  // Join the reads the mounted view actually started and commit their effects.
  await act(async () => {
    await Promise.all([
      ...vi.mocked(window.clubhouse.agent.getDurableConfig).mock.results,
      ...vi.mocked(window.clubhouse.agentSettings.readInstructions).mock.results,
      ...vi.mocked(window.clubhouse.agentSettings.readPermissions).mock.results,
    ].map((result) => {
      if (result.type !== 'return') throw new Error('Settings read did not return');
      return result.value;
    }));
  });
  // General renders this control in both layouts. It stays disabled until the
  // current agent's config read succeeds; unmanaged new chrome omits Instructions.
  await waitFor(() => expect(screen.getByRole('checkbox', { name: /Enable Auto provider routing/ })).toBeEnabled());
}

/** The view as the main panel mounts it: one per agent. */
const view = (agent: Agent) => <AgentSettingsView key={agent.id} agent={agent} />;

const drawerRow = () => screen.getByRole('button', { name: /Shell in worktree/ });
const setShellOpen = (open: boolean) => act(async () => { useAgentSettingsPages.getState().setShellOpen(open); });

beforeEach(() => {
  vi.clearAllMocks();
  shells.length = 0;
  useAgentSettingsPages.getState().reset();
  useAgentStore.setState({ agents: { [first.id]: first, [second.id]: second }, agentSettingsOpenFor: first.id, agentIcons: {} });
  useProjectStore.setState({ projects: [{ id: 'proj-1', name: 'my-app', path: '/project' }], activeProjectId: 'proj-1' });
  useOrchestratorStore.setState({ availability: {}, enabled: [], allOrchestrators: [] });
  window.clubhouse.agent.getDurableConfig = vi.fn().mockResolvedValue({});
  window.clubhouse.agentSettings.readInstructions = vi.fn().mockResolvedValue({ text: '', token: 'a'.repeat(64) });
  window.clubhouse.agentSettings.readPermissions = vi.fn().mockResolvedValue({ allow: [] });
});

afterEach(() => {
  cleanup();
  useChromeFlagStore.setState({ enabled: true });
});

describe.each([
  { layout: 'classic', pageMode: false },
  { layout: 'new', pageMode: true },
])('Shell in worktree, $layout layout', ({ pageMode }) => {
  beforeEach(() => { useChromeFlagStore.setState({ enabled: pageMode }); });

  it('starts no shell for the next agent when switching with one open', async () => {
    const { rerender } = render(view(first));
    await settingsReady(first);
    await setShellOpen(true);
    expect(shells).toEqual([first.worktreePath]);
    await act(async () => { rerender(view(second)); });
    await settingsReady(second);
    expect(shells).toEqual([first.worktreePath]);
    expect(screen.queryByTestId('utility-terminal')).not.toBeInTheDocument();
    expect(drawerRow()).toHaveAttribute('aria-expanded', 'false');
    expect(useAgentSettingsPages.getState().shellOpen).toBe(false);
  });

  it('starts no shell when another agent’s settings open after one was left open', async () => {
    const left = render(view(first));
    await settingsReady(first);
    await setShellOpen(true);
    left.unmount();
    render(view(second));
    await settingsReady(second);
    expect(shells).toEqual([first.worktreePath]);
    expect(screen.queryByTestId('utility-terminal')).not.toBeInTheDocument();
    // It still opens when asked.
    await act(async () => { fireEvent.click(drawerRow()); });
    expect(shells).toEqual([first.worktreePath, second.worktreePath]);
  });

  it('keeps the shell it started while the drawer is collapsed', async () => {
    render(view(first));
    await settingsReady(first);
    await setShellOpen(true);
    await setShellOpen(false);
    expect(screen.getByTestId('utility-terminal')).toBeInTheDocument();
    await setShellOpen(true);
    expect(shells).toEqual([first.worktreePath]);
  });
});

describe('ShellDrawer given another agent in place', () => {
  const drawer = (agent: Agent) => <ShellDrawer agentId={agent.id} worktreePath={agent.worktreePath!} label="agents" pageMode={false} />;

  it('closes, and starts no shell until opened again', async () => {
    const { rerender } = render(drawer(first));
    await setShellOpen(true);
    await act(async () => { rerender(drawer(second)); });
    expect(useAgentSettingsPages.getState().shellOpen).toBe(false);
    expect(screen.queryByTestId('utility-terminal')).not.toBeInTheDocument();
    await act(async () => { rerender(drawer(first)); });
    expect(screen.queryByTestId('utility-terminal')).not.toBeInTheDocument();
    expect(shells).toEqual([first.worktreePath]);
    await setShellOpen(true);
    expect(shells).toEqual([first.worktreePath, first.worktreePath]);
  });
});
