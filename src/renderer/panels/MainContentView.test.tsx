import { render, screen, act } from '@testing-library/react';
import { beforeAll, describe, it, expect, vi, beforeEach } from 'vitest';
import { useUIStore } from '../stores/uiStore';
import { useAgentStore } from '../stores/agentStore';
import { useQuickAgentStore } from '../stores/quickAgentStore';
import { useProjectStore } from '../stores/projectStore';
import { useRemoteProjectStore } from '../stores/remoteProjectStore';
import { useAnnexClientStore } from '../stores/annexClientStore';
import { useSettingsHostStore } from '../features/settings/settingsHostStore';
import { MainContentView, SettingsPage } from './MainContentView';
import type { CompletedQuickAgent } from '../../shared/types';

// Mock child components to isolate MainContentView logic
vi.mock('../features/agents/AgentTerminal', () => ({
  AgentTerminal: (props: any) => <div data-testid="agent-terminal" data-focused={String(!!props.focused)} />,
}));
vi.mock('../features/agents/SleepingAgent', () => ({
  SleepingAgent: () => <div data-testid="sleeping-agent" />,
}));
vi.mock('../features/agents/HeadlessAgentView', () => ({
  HeadlessAgentView: () => <div data-testid="headless-agent" />,
}));
vi.mock('../features/agents/states/HeadlessRunFinished', () => ({
  HeadlessRunFinished: (props: any) => <div data-testid="headless-run-finished">{props.completed.mission}</div>,
}));
vi.mock('../features/agents/AgentSettingsView', () => ({
  AgentSettingsView: () => <div data-testid="agent-settings" />,
}));
vi.mock('../features/agents/QuickAgentGhost', () => ({
  QuickAgentGhost: (props: any) => (
    <div data-testid="quick-agent-ghost">
      <span data-testid="ghost-mission">{props.completed?.mission}</span>
      <button data-testid="ghost-dismiss" onClick={props.onDismiss}>Dismiss</button>
      <button data-testid="ghost-delete" onClick={props.onDelete}>Delete</button>
    </div>
  ),
}));
vi.mock('../features/settings/ProjectSettings', () => ({
  ProjectSettings: () => <div data-testid="project-settings" />,
}));
vi.mock('../features/settings/NotificationSettingsView', () => ({
  NotificationSettingsView: () => <div />,
}));
vi.mock('../features/settings/DisplaySettingsView', () => ({
  DisplaySettingsView: () => <div />,
}));
vi.mock('../features/settings/OrchestratorSettingsView', () => ({
  OrchestratorSettingsView: () => <div />,
}));
vi.mock('./PluginContentView', () => ({
  PluginContentView: (props: any) => <div data-testid="plugin-content-view" data-plugin-id={props.pluginId} />,
}));
vi.mock('./AnnexDisabledView', () => ({
  AnnexDisabledView: (props: any) => <div data-testid="annex-disabled-view" data-plugin-name={props.pluginName} />,
}));
vi.mock('./SatelliteDisconnectedOverlay', () => ({
  SatelliteDisconnectedOverlay: (props: any) => (
    <div data-testid="satellite-disconnected-overlay" data-satellite-id={props.satelliteId} data-satellite-alias={props.satelliteAlias} />
  ),
}));
vi.mock('../features/settings/PluginDetailSettings', () => ({
  PluginDetailSettings: () => <div />,
}));
vi.mock('../features/settings/PluginListSettings', () => ({
  PluginListSettings: () => <div />,
}));
vi.mock('../features/settings/AboutSettingsView', () => ({
  AboutSettingsView: () => <div />,
}));
vi.mock('../features/settings/LoggingSettingsView', () => ({
  LoggingSettingsView: () => <div />,
}));
vi.mock('../features/settings/UpdateSettingsView', () => ({
  UpdateSettingsView: () => <div />,
}));
vi.mock('../features/settings/AnnexNetworkSettingsView', () => ({
  AnnexNetworkSettingsView: () => <div />,
}));
vi.mock('../features/settings/WhatsNewSettingsView', () => ({
  WhatsNewSettingsView: () => <div />,
}));
vi.mock('../features/settings/KeyboardShortcutsSettingsView', () => ({
  KeyboardShortcutsSettingsView: () => <div />,
}));
vi.mock('../features/settings/EditorSettingsView', () => ({
  EditorSettingsView: () => <div data-testid="editor-settings" />,
}));
vi.mock('../features/settings/GoobersSettingsView', () => ({
  GoobersSettingsView: () => <div data-testid="goobers-settings" />,
}));
vi.mock('../features/settings/GroupProjectsSettingsView', () => ({
  GroupProjectsSettingsView: () => <div data-testid="group-projects-settings" />,
}));
vi.mock('../features/settings/HelpersSettingsView', () => ({
  HelpersSettingsView: () => <div data-testid="helpers-settings" />,
}));
vi.mock('../features/settings/RemoteSettingsPages', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../features/settings/RemoteSettingsPages')>();
  return {
    ...actual,
    RemoteHelpersPage: (props: { hostName: string }) => <div data-testid="remote-helpers-page" data-host={props.hostName} />,
  };
});

const completedAgent: CompletedQuickAgent = {
  id: 'completed-1',
  projectId: 'proj-1',
  name: 'test-quick',
  mission: 'fix the bug',
  summary: 'Fixed it',
  filesModified: ['src/foo.ts'],
  exitCode: 0,
  completedAt: Date.now(),
};

// These views load on first open; have them ready so tests see the page at once.
beforeAll(async () => { await SettingsPage.preload(); });

function resetStores() {
  useUIStore.setState({
    explorerTab: 'agents',
    settingsSubPage: undefined,
    settingsContext: 'app',
  });
  useAgentStore.setState({
    agents: {},
    activeAgentId: null,
    agentSettingsOpenFor: null,
  });
  useQuickAgentStore.setState({
    completedAgents: {},
    selectedCompletedId: null,
  });
  useProjectStore.setState({
    activeProjectId: 'proj-1',
  });
  useAnnexClientStore.setState({
    satellites: [],
    satellitePaused: {},
  });
  useSettingsHostStore.setState({ hostId: null });
}

describe('MainContentView selectedCompleted derivation', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetStores();
  });

  it('renders the Group Projects directory without an active project', async () => {
    await act(async () => { useProjectStore.setState({ activeProjectId: null }); });
    await act(async () => { useUIStore.setState({ explorerTab: 'settings', settingsContext: 'app', settingsSubPage: 'group-projects' }); });
    await renderSettled(<MainContentView />);
    expect(screen.getByTestId('group-projects-settings')).toBeInTheDocument();
  });

  it('opens an agent\'s settings, loading them the first time', async () => {
    await act(async () => { useAgentStore.setState({
      agents: { a1: { id: 'a1', projectId: 'proj-1', name: 'a1', kind: 'durable', status: 'sleeping', color: 'indigo' } } as never,
      activeAgentId: 'a1', agentSettingsOpenFor: 'a1',
    }); });

    render(<MainContentView />);
    expect(screen.queryByTestId('sleeping-agent')).toBeNull();
    expect(await screen.findByTestId('agent-settings')).toBeInTheDocument();
  });

  it('shows QuickAgentGhost when a completed agent is selected', async () => {
    await act(async () => { useQuickAgentStore.setState({
      completedAgents: { 'proj-1': [completedAgent] },
      selectedCompletedId: 'completed-1',
    }); });

    await renderSettled(<MainContentView />);
    expect(screen.getByTestId('quick-agent-ghost')).toBeInTheDocument();
    expect(screen.getByTestId('ghost-mission')).toHaveTextContent('fix the bug');
  });

  it('shows no-active-agent view when no agent or completed is selected', async () => {
    await act(async () => { useQuickAgentStore.setState({
      completedAgents: {},
      selectedCompletedId: null,
    }); });

    await renderSettled(<MainContentView />);
    expect(screen.getByTestId('no-active-agent')).toBeInTheDocument();
  });

  it('shows no-active-agent when selectedCompletedId does not match any record', async () => {
    await act(async () => { useQuickAgentStore.setState({
      completedAgents: { 'proj-1': [completedAgent] },
      selectedCompletedId: 'nonexistent-id',
    }); });

    await renderSettled(<MainContentView />);
    expect(screen.getByTestId('no-active-agent')).toBeInTheDocument();
  });

  it('derives selectedCompleted from raw state without calling store getters', async () => {
    // Populate completed agents across multiple projects
    const otherCompleted: CompletedQuickAgent = {
      ...completedAgent,
      id: 'completed-2',
      projectId: 'proj-2',
      mission: 'other project task',
    };
    await act(async () => { useQuickAgentStore.setState({
      completedAgents: {
        'proj-1': [completedAgent],
        'proj-2': [otherCompleted],
      },
      selectedCompletedId: 'completed-2',
    }); });

    await renderSettled(<MainContentView />);
    // Should find completed-2 from proj-2 via Object.values iteration
    expect(screen.getByTestId('quick-agent-ghost')).toBeInTheDocument();
    expect(screen.getByTestId('ghost-mission')).toHaveTextContent('other project task');
  });

  it('updates when completedAgents state changes', async () => {
    await act(async () => { useQuickAgentStore.setState({
      completedAgents: { 'proj-1': [completedAgent] },
      selectedCompletedId: 'completed-1',
    }); });

    const { rerender } = await renderSettled(<MainContentView />);
    expect(screen.getByTestId('quick-agent-ghost')).toBeInTheDocument();

    // Dismiss the completed agent — remove from store
    act(() => {
      useQuickAgentStore.setState({
        completedAgents: { 'proj-1': [] },
      });
    });

    await act(async () => { rerender(<MainContentView />); });
    // selectedCompletedId still set but no matching record => no-active-agent
    expect(screen.getByTestId('no-active-agent')).toBeInTheDocument();
  });
});

describe('MainContentView annex plugin gating', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetStores();
  });

  it('shows AnnexDisabledView for non-annex-enabled plugin on remote project', async () => {
    const satelliteId = 'sat-fp';
    const remoteProjectId = `remote||${satelliteId}||proj-1`;

    await act(async () => { useUIStore.setState({ explorerTab: 'plugin:my-plugin' }); });
    await act(async () => { useProjectStore.setState({ activeProjectId: remoteProjectId }); });
    await act(async () => { useRemoteProjectStore.setState({
      pluginMatchState: {
        [satelliteId]: [
          { id: 'my-plugin', name: 'My Plugin', status: 'matched', annexEnabled: false, scope: 'project' },
        ],
      },
    }); });

    await renderSettled(<MainContentView />);
    expect(screen.getByTestId('annex-disabled-view')).toBeInTheDocument();
    expect(screen.getByTestId('annex-disabled-view')).toHaveAttribute('data-plugin-name', 'My Plugin');
    expect(screen.queryByTestId('plugin-content-view')).not.toBeInTheDocument();
  });

  it('shows PluginContentView for annex-enabled plugin on remote project', async () => {
    const satelliteId = 'sat-fp';
    const remoteProjectId = `remote||${satelliteId}||proj-1`;

    await act(async () => { useUIStore.setState({ explorerTab: 'plugin:my-plugin' }); });
    await act(async () => { useProjectStore.setState({ activeProjectId: remoteProjectId }); });
    await act(async () => { useRemoteProjectStore.setState({
      pluginMatchState: {
        [satelliteId]: [
          { id: 'my-plugin', name: 'My Plugin', status: 'matched', annexEnabled: true, scope: 'project' },
        ],
      },
    }); });

    await renderSettled(<MainContentView />);
    expect(screen.getByTestId('plugin-content-view')).toBeInTheDocument();
    expect(screen.queryByTestId('annex-disabled-view')).not.toBeInTheDocument();
  });

  it('shows PluginContentView for local (non-remote) project regardless', async () => {
    await act(async () => { useUIStore.setState({ explorerTab: 'plugin:my-plugin' }); });
    await act(async () => { useProjectStore.setState({ activeProjectId: 'local-proj-1' }); });

    await renderSettled(<MainContentView />);
    expect(screen.getByTestId('plugin-content-view')).toBeInTheDocument();
    expect(screen.queryByTestId('annex-disabled-view')).not.toBeInTheDocument();
  });

  it('shows AnnexDisabledView when plugin is not found in match state on remote project', async () => {
    const satelliteId = 'sat-fp';
    const remoteProjectId = `remote||${satelliteId}||proj-1`;

    await act(async () => { useUIStore.setState({ explorerTab: 'plugin:unknown-plugin' }); });
    await act(async () => { useProjectStore.setState({ activeProjectId: remoteProjectId }); });
    await act(async () => { useRemoteProjectStore.setState({
      pluginMatchState: {
        [satelliteId]: [],
      },
    }); });

    await renderSettled(<MainContentView />);
    expect(screen.getByTestId('annex-disabled-view')).toBeInTheDocument();
    expect(screen.queryByTestId('plugin-content-view')).not.toBeInTheDocument();
  });

  it('routes to GoobersSettingsView when settingsSubPage is goobers', async () => {
    await act(async () => { useUIStore.setState({ explorerTab: 'settings', settingsSubPage: 'goobers', settingsContext: 'app' }); });

    await renderSettled(<MainContentView />);
    expect(screen.getByTestId('goobers-settings')).toBeInTheDocument();
  });

  it('routes managed-orchestration alias to HelpersSettingsView (#3926)', async () => {
    await act(async () => { useUIStore.setState({ explorerTab: 'settings', settingsSubPage: 'managed-orchestration', settingsContext: 'app' }); });

    await renderSettled(<MainContentView />);
    expect(screen.getByTestId('helpers-settings')).toBeInTheDocument();
  });

  it('routes managed-orchestration alias to RemoteHelpersPage when a paired host is selected (#3926)', async () => {
    await act(async () => {
      useAnnexClientStore.setState({
        satellites: [{
          id: 'sat-fp',
          alias: 'My Laptop',
          icon: '💻',
          color: 'indigo',
          fingerprint: 'sat-fp',
          state: 'connected',
          host: '192.168.1.50',
          mainPort: 9300,
          pairingPort: 9301,
          snapshot: null,
          lastError: null,
        }] as any,
      });
      useUIStore.setState({ explorerTab: 'settings', settingsSubPage: 'managed-orchestration', settingsContext: 'app' });
      useSettingsHostStore.setState({ hostId: 'sat-fp' });
    });

    await renderSettled(<MainContentView />);
    expect(screen.getByTestId('remote-helpers-page')).toHaveAttribute('data-host', 'My Laptop');
    expect(screen.queryByTestId('helpers-settings')).not.toBeInTheDocument();
  });
});

describe('MainContentView terminal focus', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetStores();
  });

  it('passes focused=true to AgentTerminal when on agents tab', async () => {
    await act(async () => { useAgentStore.setState({
      agents: { 'a-1': { id: 'a-1', projectId: 'proj-1', status: 'running', kind: 'durable' } as any },
      activeAgentId: 'a-1',
    }); });

    await renderSettled(<MainContentView />);

    // Allow the useEffect + rAF to settle
    await act(async () => {
      await new Promise((r) => requestAnimationFrame(r));
    });

    expect(screen.getByTestId('agent-terminal')).toHaveAttribute('data-focused', 'true');
  });

  it('passes focused=false when switching away from agents tab', async () => {
    await act(async () => { useAgentStore.setState({
      agents: { 'a-1': { id: 'a-1', projectId: 'proj-1', status: 'running', kind: 'durable' } as any },
      activeAgentId: 'a-1',
    }); });

    const { rerender } = await renderSettled(<MainContentView />);

    await act(async () => {
      await new Promise((r) => requestAnimationFrame(r));
    });

    expect(screen.getByTestId('agent-terminal')).toHaveAttribute('data-focused', 'true');

    // Switch to settings tab
    act(() => {
      useUIStore.setState({ explorerTab: 'settings' });
    });

    await act(async () => { rerender(<MainContentView />); });

    // AgentTerminal should no longer be rendered at all
    expect(screen.queryByTestId('agent-terminal')).not.toBeInTheDocument();
  });

  it('re-focuses terminal after project switch', async () => {
    await act(async () => { useAgentStore.setState({
      agents: {
        'a-1': { id: 'a-1', projectId: 'proj-1', status: 'running', kind: 'durable' } as any,
        'a-2': { id: 'a-2', projectId: 'proj-2', status: 'running', kind: 'durable' } as any,
      },
      activeAgentId: 'a-1',
    }); });

    const { rerender } = await renderSettled(<MainContentView />);

    await act(async () => {
      await new Promise((r) => requestAnimationFrame(r));
    });

    expect(screen.getByTestId('agent-terminal')).toHaveAttribute('data-focused', 'true');

    // Switch to project 2
    act(() => {
      useProjectStore.setState({ activeProjectId: 'proj-2' });
      useAgentStore.setState({ activeAgentId: 'a-2' });
    });

    await act(async () => { rerender(<MainContentView />); });

    // The effect sets focused=false first, then rAF sets true
    // After rAF settles, focused should be true again
    await act(async () => {
      await new Promise((r) => requestAnimationFrame(r));
    });

    expect(screen.getByTestId('agent-terminal')).toHaveAttribute('data-focused', 'true');
  });
});

describe('MainContentView satellite disconnected overlay', () => {
  const satelliteId = 'sat-fp';
  const remoteProjectId = `remote||${satelliteId}||proj-1`;

  const makeSatellite = (state: string) => ({
    id: satelliteId,
    alias: 'My Laptop',
    icon: '',
    color: 'blue',
    fingerprint: satelliteId,
    state,
    host: '192.168.1.1',
    mainPort: 9100,
    pairingPort: 9101,
    snapshot: null,
    lastError: null,
  });

  beforeEach(() => {
    vi.clearAllMocks();
    resetStores();
  });

  it('shows disconnected overlay when remote project satellite is disconnected (no-agent view)', async () => {
    await act(async () => { useProjectStore.setState({ activeProjectId: remoteProjectId }); });
    await act(async () => { useAnnexClientStore.setState({ satellites: [makeSatellite('disconnected')] as any }); });

    await renderSettled(<MainContentView />);
    expect(screen.getByTestId('satellite-disconnected-overlay')).toBeInTheDocument();
    expect(screen.getByTestId('satellite-disconnected-overlay')).toHaveAttribute('data-satellite-alias', 'My Laptop');
  });

  it('does not show disconnected overlay when satellite is connected', async () => {
    await act(async () => { useProjectStore.setState({ activeProjectId: remoteProjectId }); });
    await act(async () => { useAnnexClientStore.setState({ satellites: [makeSatellite('connected')] as any }); });

    await renderSettled(<MainContentView />);
    expect(screen.queryByTestId('satellite-disconnected-overlay')).not.toBeInTheDocument();
  });

  it('does not show disconnected overlay for local projects', async () => {
    await act(async () => { useProjectStore.setState({ activeProjectId: 'local-proj' }); });
    await act(async () => { useAnnexClientStore.setState({ satellites: [makeSatellite('disconnected')] as any }); });

    await renderSettled(<MainContentView />);
    expect(screen.queryByTestId('satellite-disconnected-overlay')).not.toBeInTheDocument();
  });

  it('shows disconnected overlay over agent terminal when viewing remote agent', async () => {
    await act(async () => { useProjectStore.setState({ activeProjectId: remoteProjectId }); });
    await act(async () => { useAnnexClientStore.setState({ satellites: [makeSatellite('disconnected')] as any }); });
    await act(async () => { useAgentStore.setState({
      agents: {},
      activeAgentId: `remote||${satelliteId}||a-1`,
    }); });
    await act(async () => { useRemoteProjectStore.setState({
      remoteAgents: {
        [`remote||${satelliteId}||a-1`]: {
          id: `remote||${satelliteId}||a-1`,
          projectId: remoteProjectId,
          status: 'running',
          kind: 'durable',
          name: 'test-agent',
          color: '',
        } as any,
      },
    }); });

    await renderSettled(<MainContentView />);

    await act(async () => {
      await new Promise((r) => requestAnimationFrame(r));
    });

    expect(screen.getByTestId('agent-terminal')).toBeInTheDocument();
    expect(screen.getByTestId('satellite-disconnected-overlay')).toBeInTheDocument();
  });

  it('shows disconnected overlay over sleeping agent view', async () => {
    await act(async () => { useProjectStore.setState({ activeProjectId: remoteProjectId }); });
    await act(async () => { useAnnexClientStore.setState({ satellites: [makeSatellite('disconnected')] as any }); });
    await act(async () => { useAgentStore.setState({
      agents: {},
      activeAgentId: `remote||${satelliteId}||a-1`,
    }); });
    await act(async () => { useRemoteProjectStore.setState({
      remoteAgents: {
        [`remote||${satelliteId}||a-1`]: {
          id: `remote||${satelliteId}||a-1`,
          projectId: remoteProjectId,
          status: 'sleeping',
          kind: 'durable',
          name: 'test-agent',
          color: '',
        } as any,
      },
    }); });

    await renderSettled(<MainContentView />);
    expect(screen.getByTestId('sleeping-agent')).toBeInTheDocument();
    expect(screen.getByTestId('satellite-disconnected-overlay')).toBeInTheDocument();
  });

  it('shows disconnected overlay over plugin content view', async () => {
    await act(async () => { useUIStore.setState({ explorerTab: 'plugin:my-plugin' }); });
    await act(async () => { useProjectStore.setState({ activeProjectId: remoteProjectId }); });
    await act(async () => { useAnnexClientStore.setState({ satellites: [makeSatellite('disconnected')] as any }); });
    await act(async () => { useRemoteProjectStore.setState({
      pluginMatchState: {
        [satelliteId]: [
          { id: 'my-plugin', name: 'My Plugin', status: 'matched', annexEnabled: true, scope: 'project' },
        ],
      },
    }); });

    await renderSettled(<MainContentView />);
    expect(screen.getByTestId('plugin-content-view')).toBeInTheDocument();
    expect(screen.getByTestId('satellite-disconnected-overlay')).toBeInTheDocument();
  });
});

// Structured mode was removed; agents persisted with the legacy flag must
// route like any other agent.
describe('MainContentView legacy structuredMode agents', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetStores();
  });

  it('renders AgentTerminal for a running agent that still carries structuredMode', async () => {
    await act(async () => { useAgentStore.setState({
      agents: {
        'a-1': {
          id: 'a-1',
          projectId: 'proj-1',
          status: 'running',
          kind: 'durable',
          name: 'structured-agent',
          color: 'blue',
          structuredMode: true,
        } as any,
      },
      activeAgentId: 'a-1',
    }); });

    await renderSettled(<MainContentView />);
    await act(async () => {
      await Promise.resolve();
      await new Promise((r) => requestAnimationFrame(r));
    });

    expect(screen.getByTestId('agent-terminal')).toBeInTheDocument();
  });

  it('renders AgentTerminal for a running agent without structuredMode', async () => {
    await act(async () => { useAgentStore.setState({
      agents: {
        'a-1': {
          id: 'a-1',
          projectId: 'proj-1',
          status: 'running',
          kind: 'durable',
          name: 'pty-agent',
          color: 'blue',
        } as any,
      },
      activeAgentId: 'a-1',
    }); });

    await renderSettled(<MainContentView />);

    await act(async () => {
      await new Promise((r) => requestAnimationFrame(r));
    });

    expect(screen.getByTestId('agent-terminal')).toBeInTheDocument();
  });

  it('renders SleepingAgent for a sleeping agent that still carries structuredMode', async () => {
    await act(async () => { useAgentStore.setState({
      agents: {
        'a-1': {
          id: 'a-1',
          projectId: 'proj-1',
          status: 'sleeping',
          kind: 'durable',
          name: 'structured-agent',
          color: 'blue',
          structuredMode: true,
        } as any,
      },
      activeAgentId: 'a-1',
    }); });

    await renderSettled(<MainContentView />);
    expect(screen.getByTestId('sleeping-agent')).toBeInTheDocument();
  });

  it('renders the headless view for a headless agent that still carries structuredMode', async () => {
    await act(async () => { useAgentStore.setState({
      agents: {
        'a-1': {
          id: 'a-1',
          projectId: 'proj-1',
          status: 'running',
          kind: 'durable',
          name: 'dual-agent',
          color: 'blue',
          headless: true,
          structuredMode: true,
        } as any,
      },
      activeAgentId: 'a-1',
    }); });

    await renderSettled(<MainContentView />);
    expect(screen.getByTestId('headless-agent')).toBeInTheDocument();
  });

  it.each(['spawning', 'running', 'sleeping', 'error'] as const)('keeps the run monitor for a headless quick agent that is %s', async (status) => {
    await act(async () => { useAgentStore.setState({
      agents: {
        'q-1': { id: 'q-1', projectId: 'proj-1', status, kind: 'quick', name: 'quick-one', color: 'gray', headless: true, mission: 'm' },
      },
      activeAgentId: 'q-1',
    }); });
    await renderSettled(<MainContentView />);
    expect(screen.getByTestId('headless-agent')).toBeInTheDocument();
    expect(screen.queryByTestId('sleeping-agent')).toBeNull();
  });

  it('shows a finished headless run in the monitor layout, not the ghost card', async () => {
    await act(async () => { useQuickAgentStore.setState({
      completedAgents: { 'proj-1': [{ ...completedAgent, headless: true }] },
      selectedCompletedId: 'completed-1',
    }); });
    await renderSettled(<MainContentView />);
    expect(screen.getByTestId('headless-run-finished')).toHaveTextContent('fix the bug');
    expect(screen.queryByTestId('quick-agent-ghost')).toBeNull();
  });
});

// Settle bridge reads triggered by mount before asserting on the resulting UI.
async function renderSettled(...args: Parameters<typeof render>) {
  let view!: ReturnType<typeof render>;
  await act(async () => { view = render(...args); });
  return view;
}
