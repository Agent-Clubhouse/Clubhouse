import { beforeAll, describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import React from 'react';
import { render, screen, act, cleanup, fireEvent } from '@testing-library/react';

vi.mock('./ChromeSidebar', () => ({ ChromeSidebar: () => <div data-testid="chrome-sidebar" /> }));
vi.mock('../panels/MainContentView', () => ({ MainContentView: () => <div data-testid="main-content" /> }));
vi.mock('./pages/ProjectStartPage', () => ({ ProjectStartPage: ({ project }: { project: { id: string } }) => <div data-testid="start-page">{project.id}</div> }));
vi.mock('./sidebar/ChromeAgentDialogs', () => ({ ChromeAgentDialogs: () => <div data-testid="chrome-agent-dialogs" /> }));
vi.mock('./pages/FirstRun', () => ({ FirstRun: () => <div data-testid="first-run" /> }));
vi.mock('./pages/SatelliteStartPage', () => ({ SatelliteStartPage: ({ activeHostId }: { activeHostId: string }) => <div data-testid="satellite-start-page">{activeHostId}</div> }));
vi.mock('../features/dispatcher/DispatcherView', () => ({ DispatcherView: () => <div data-testid="dispatcher-view" /> }));
vi.mock('../features/dispatcher/useDispatcherSync', () => ({ useDispatcherSync: () => {} }));
vi.mock('./pages/NewAgentPage', () => ({ NewAgentPage: ({ request }: { request: { kind: string } }) => <div data-testid="new-agent-page">{request.kind}</div> }));

import { startingProject } from './starting-project';
import { resolveDisplayedHost } from './useDisplayedHost';
import { usePluginUpdateStore } from '../stores/pluginUpdateStore';
import { fullPlugin, pluginSatellite } from './pluginTabTestUtils';
import { useAnnexClientStore } from '../stores/annexClientStore';
import { useRemoteProjectStore } from '../stores/remoteProjectStore';
import { usePluginStore } from '../plugins/plugin-store';
import { manifest as canvas } from '../plugins/builtin/canvas/manifest';
import * as pluginHost from '../panels/PluginContentView';
import { ChromeBody } from './ChromeBody';
import { HelpView } from '../features/help/LazyHelp';
import { DispatcherView } from '../features/dispatcher/LazyDispatcherView';
import { NewAgentPage } from './pages/LazyNewAgentPage';
import { DEFAULT_PANEL, panelScopeKey, useAgentPanelStore } from './agentPanelStore';
import { useChromeStore } from './chromeStore';
import { GroupProjectsPane } from './coreAppViews';
import { useGroupProjectsNavStore } from '../features/group-projects/groupProjectsNavStore';
import { useUIStore } from '../stores/uiStore';
import { useProjectStore } from '../stores/projectStore';
import { useAgentStore } from '../stores/agentStore';
import { useQuickAgentStore } from '../stores/quickAgentStore';
import { useDispatcherStore } from '../features/dispatcher/dispatcherStore';
import { openDispatcher } from '../features/dispatcher/dispatcherNav';
import { DISPATCHER_OFF } from '../../shared/dispatcher-types';

// These views load on first open; have them ready so tests see the page at once.
beforeAll(async () => { await Promise.all([HelpView.preload(), NewAgentPage.preload(), GroupProjectsPane.preload(), DispatcherView.preload()]); });

beforeEach(() => {
  usePluginStore.setState({ plugins: {}, modules: {}, appEnabled: [], projectEnabled: {}, externalPluginsEnabled: true });
  usePluginUpdateStore.setState({ updating: {} });
  useRemoteProjectStore.setState({ pluginMatchState: {} });
  useAnnexClientStore.setState({ satellites: [] });
  useAgentPanelStore.setState({ panels: {}, activeScope: null });
  useUIStore.setState({ explorerTab: 'agents', previousExplorerTab: null, canvasNavigation: false, activeHostId: null, dispatcherOpen: false, projectExplorerTab: {} });
  useProjectStore.setState({ projects: [{ id: 'p1', name: 'Clubhouse', path: '/ch' }] as never, projectsLoaded: true, activeProjectId: 'p1' });
  useAgentStore.setState({
    agents: { a1: { id: 'a1', projectId: 'p1', name: 'gallant-swift', kind: 'durable', status: 'running', color: 'blue' } } as never,
    activeAgentId: 'a1',
    projectActiveAgent: { p1: 'a1' },
  });
  useQuickAgentStore.setState({ selectedCompletedId: null });
  useChromeStore.setState({ projectScopeId: null, newAgent: null, newAgentBusy: false, newAgentKnownIds: null });
});

afterEach(() => { cleanup(); });

describe('ChromeBody core app views (#3544)', () => {
  it('renders remote creation while keeping the selected host', async () => {
    await act(async () => { useUIStore.setState({ activeHostId: 'sat', explorerTab: 'agents' }); });
    // A host switch clears the local selection before opening the remote form.
    await act(async () => { useProjectStore.setState({ activeProjectId: 'remote||sat||p' }); });
    await act(async () => { useAgentStore.setState({ activeAgentId: null }); });
    useChromeStore.getState().openNewAgent('durable', 'remote||sat||p');
    await renderSettled(<ChromeBody />);
    expect(screen.getByTestId('new-agent-page')).toHaveTextContent('durable');
    expect(screen.queryByTestId('satellite-start-page')).not.toBeInTheDocument();
    expect(useUIStore.getState().activeHostId).toBe('sat');
  });

  it('renders the Group Projects hub at its app-view route, ahead of any plugin', async () => {
    await act(async () => { useUIStore.setState({ explorerTab: 'plugin:app:group-projects' }); });
    await renderSettled(<ChromeBody />);
    expect(screen.getByTestId('group-projects-hub')).toBeTruthy();
    expect(screen.queryByTestId('main-content')).toBeNull();
    expect(screen.queryByTestId('start-page')).toBeNull();
  });

  it('opens a group in the workspace when the route names one, and no plugin is consulted', async () => {
    await act(async () => { useGroupProjectsNavStore.setState({ route: { groupId: 'gp-missing' } }); });
    await act(async () => { useUIStore.setState({ explorerTab: 'plugin:app:group-projects' }); });
    await renderSettled(<ChromeBody />);
    expect(screen.getByTestId('group-project-workspace')).toBeTruthy();
    await act(async () => { useGroupProjectsNavStore.setState({ route: null }); });
  });
});

describe('ChromeBody Dispatcher view (#2538)', () => {
  beforeEach(() => {
    useUIStore.setState({ dispatcherOpen: false });
    useDispatcherStore.getState().setState({ ...DISPATCHER_OFF, enabled: true, savedOn: true, offReason: null, agentId: 'disp-work', path: 'dispatcher-work-dir', chatAgentId: 'disp', chatPath: 'dispatcher-dir', config: null });
  });
  afterEach(() => { cleanup(); useDispatcherStore.getState().setState(DISPATCHER_OFF); });

  it('takes precedence over the project pane, without changing the active project', async () => {
    await renderSettled(<ChromeBody />);
    expect(screen.getByTestId('main-content')).toBeTruthy();
    act(() => openDispatcher());
    expect(screen.getByTestId('dispatcher-view')).toBeTruthy();
    expect(screen.queryByTestId('main-content')).toBeNull();
    expect(useProjectStore.getState().activeProjectId).toBe('p1');
    expect(useAgentStore.getState().activeAgentId).toBe('a1');
  });

  it('closes back to the project when another agent, project or tab opens', async () => {
    await act(async () => { useAgentStore.setState((s) => ({ agents: { ...s.agents, a2: { id: 'a2', projectId: 'p1', name: 'other', kind: 'durable', status: 'running', color: 'blue' } as never } })); });
    await renderSettled(<ChromeBody />);
    act(() => openDispatcher());
    act(() => useAgentStore.setState({ activeAgentId: 'a2' }));
    expect(useUIStore.getState().dispatcherOpen).toBe(false);
    expect(screen.getByTestId('main-content')).toBeTruthy();

    act(() => openDispatcher());
    act(() => useUIStore.getState().setExplorerTab('help'));
    expect(useUIStore.getState().dispatcherOpen).toBe(false);
  });

  it("stays open when its own agent becomes active, as on Wake, and still closes for another agent (#2563)", async () => {
    await act(async () => { useAgentStore.setState((s) => ({ agents: { ...s.agents, a2: { id: 'a2', projectId: 'p1', name: 'other', kind: 'durable', status: 'running', color: 'blue' } as never } })); });
    await renderSettled(<ChromeBody />);
    act(() => openDispatcher());
    act(() => useAgentStore.setState({ activeAgentId: 'disp' }));
    expect(useUIStore.getState().dispatcherOpen).toBe(true);
    expect(screen.getByTestId('dispatcher-view')).toBeTruthy();
    act(() => useAgentStore.setState({ activeAgentId: 'a2' }));
    expect(useUIStore.getState().dispatcherOpen).toBe(false);
  });

  it('leaves Settings to open, and Settings closes it again', async () => {
    await act(async () => { useUIStore.setState({ explorerTab: 'settings', previousExplorerTab: 'agents' }); });
    await renderSettled(<ChromeBody />);
    act(() => openDispatcher());
    expect(useUIStore.getState().explorerTab).toBe('agents');
    expect(screen.getByTestId('dispatcher-view')).toBeTruthy();
    act(() => useUIStore.getState().toggleSettings());
    expect(useUIStore.getState().dispatcherOpen).toBe(false);
  });

  it('closes when the New agent page opens', async () => {
    await renderSettled(<ChromeBody />);
    act(() => openDispatcher());
    act(() => useChromeStore.getState().openNewAgent('durable'));
    expect(useUIStore.getState().dispatcherOpen).toBe(false);
    expect(screen.getByTestId('new-agent-page')).toBeTruthy();
  });

  it('stays reachable on a fresh install, and closes back to first run', async () => {
    await act(async () => { useProjectStore.setState({ projects: [], activeProjectId: null }); });
    await renderSettled(<ChromeBody />);
    expect(screen.getByTestId('first-run')).toBeTruthy();
    act(() => openDispatcher());
    expect(screen.getByTestId('dispatcher-view')).toBeTruthy();
    act(() => useUIStore.getState().setDispatcherOpen(false));
    expect(screen.getByTestId('first-run')).toBeTruthy();
  });

  it('does not take an unreadable project list for a fresh install (#4474)', async () => {
    await act(async () => { useProjectStore.setState({ projects: [], activeProjectId: null, projectsError: 'EACCES' }); });
    await renderSettled(<ChromeBody />);
    expect(screen.queryByTestId('first-run')).toBeNull();
    expect(screen.getByTestId('project-list-unreadable')).toBeTruthy();
    await act(async () => { useProjectStore.setState({ projectsError: null }); });
    expect(screen.getByTestId('first-run')).toBeTruthy();
  });

  it('keeps the project fallback from closing it', async () => {
    await act(async () => { useProjectStore.setState({ activeProjectId: null }); });
    await act(async () => { useUIStore.setState({ dispatcherOpen: true }); });
    await renderSettled(<ChromeBody />);
    expect(screen.getByTestId('dispatcher-view')).toBeTruthy();
    expect(useProjectStore.getState().activeProjectId).toBeNull();
  });

  it('shows nothing of it while the Dispatcher is off', async () => {
    await act(async () => { useDispatcherStore.getState().setState(DISPATCHER_OFF); });
    await act(async () => { useUIStore.setState({ dispatcherOpen: true }); });
    await renderSettled(<ChromeBody />);
    expect(screen.queryByTestId('dispatcher-view')).toBeNull();
    act(() => openDispatcher());
    expect(screen.queryByTestId('dispatcher-view')).toBeNull();
  });
});

describe('ChromeBody', () => {
  it('shows the New agent page over the pane until something else opens', async () => {
    await act(async () => { useUIStore.setState({ explorerTab: 'settings' }); });
    await renderSettled(<ChromeBody />);
    act(() => useChromeStore.getState().openNewAgent('quick'));
    expect(screen.getByTestId('new-agent-page').textContent).toBe('quick');
    act(() => useUIStore.setState({ explorerTab: 'help' }));
    expect(useChromeStore.getState().newAgent).toBeNull();
    expect(screen.queryByTestId('new-agent-page')).toBeNull();
  });

  const goBusy = () => useChromeStore.getState().setNewAgentBusy(true, {
    projectIds: useProjectStore.getState().projects.map((p) => p.id),
    agentIds: Object.keys(useAgentStore.getState().agents),
  });

  it('keeps the New agent page through its own creating placeholder', async () => {
    await renderSettled(<ChromeBody />);
    act(() => { useChromeStore.getState().openNewAgent('durable'); goBusy(); });
    act(() => useAgentStore.setState({ activeAgentId: 'tmp-creating' }));
    expect(useChromeStore.getState().newAgent).not.toBeNull();
    act(() => useUIStore.setState({ explorerTab: 'help' }));
    expect(useChromeStore.getState().newAgent).toBeNull();
  });

  it('keeps the page when the project it added becomes active and busy clears at once', async () => {
    await renderSettled(<ChromeBody />);
    act(() => { useChromeStore.getState().openNewAgent('durable'); goBusy(); });
    act(() => {
      useProjectStore.setState((s) => ({ projects: [...s.projects, { id: 'p9', name: 'New', path: '/new' }] as never, activeProjectId: 'p9' }));
      useAgentStore.setState({ activeAgentId: null });
      useChromeStore.getState().setNewAgentBusy(false);
    });
    expect(useChromeStore.getState().newAgent).not.toBeNull();
  });

  it('closes the page for navigation the user makes while it is busy', async () => {
    await act(async () => { useAgentStore.setState((s) => ({ agents: { ...s.agents, a2: { id: 'a2', projectId: 'p1', name: 'other', kind: 'durable', status: 'running', color: 'blue' } as never } })); });
    await renderSettled(<ChromeBody />);
    act(() => { useChromeStore.getState().openNewAgent('durable'); goBusy(); });
    // The palette or ⌥⌘N switches to an agent that already existed.
    act(() => useAgentStore.setState({ activeAgentId: 'a2' }));
    expect(useChromeStore.getState().newAgent).toBeNull();
  });

  it('closes the page for navigation to Help while busy', async () => {
    await renderSettled(<ChromeBody />);
    act(() => { useChromeStore.getState().openNewAgent('quick'); goBusy(); });
    act(() => useUIStore.setState({ explorerTab: 'help' }));
    expect(useChromeStore.getState().newAgent).toBeNull();
  });

  it("shows a satellite's start page, not the old dashboard, with no project selected", async () => {
    await act(async () => { useUIStore.setState({ activeHostId: 's1' }); });
    await act(async () => { useProjectStore.setState({ activeProjectId: null }); });
    await renderSettled(<ChromeBody />);
    expect(screen.getByTestId('satellite-start-page').textContent).toBe('s1');
    expect(screen.queryByTestId('satellite-dashboard')).toBeNull();
  });

  it('hosts the agent dialogs even with the sidebar hidden', async () => {
    await act(async () => { useChromeStore.setState({ sidebarCollapsed: true }); });
    await renderSettled(<ChromeBody />);
    expect(screen.getByTestId('chrome-agent-dialogs')).toBeTruthy();
    expect(screen.queryByTestId('chrome-sidebar')).toBeNull();
    await act(async () => { useChromeStore.setState({ sidebarCollapsed: false }); });
  });

  it('shows the selected agent on the Agents tab', async () => {
    await renderSettled(<ChromeBody />);
    expect(screen.getByTestId('main-content')).toBeTruthy();
    expect(screen.queryByTestId('start-page')).toBeNull();
  });

  it('shows the start page when the project header is selected', async () => {
    await act(async () => { useChromeStore.setState({ projectScopeId: 'p1' }); });
    await renderSettled(<ChromeBody />);
    expect(screen.getByTestId('start-page').textContent).toBe('p1');
  });

  it('leaves the start page for any agent that becomes active (a spawn, a notification, the palette)', async () => {
    await act(async () => { useChromeStore.setState({ projectScopeId: 'p1' }); });
    await act(async () => { useAgentStore.setState({ activeAgentId: null }); });
    await renderSettled(<ChromeBody />);
    expect(screen.getByTestId('start-page')).toBeTruthy();
    // A failed quick-agent spawn adds and selects the errored agent.
    act(() => useAgentStore.setState((s) => ({
      agents: { ...s.agents, q9: { id: 'q9', projectId: 'p1', name: 'q9', kind: 'quick', status: 'error', color: 'gray' } as never },
      activeAgentId: 'q9',
    })));
    expect(useChromeStore.getState().projectScopeId).toBeNull();
    expect(screen.getByTestId('main-content')).toBeTruthy();
  });

  it('shows the start page for a project with no agent selected', async () => {
    await act(async () => { useAgentStore.setState({ activeAgentId: null }); });
    await renderSettled(<ChromeBody />);
    expect(screen.getByTestId('start-page')).toBeTruthy();
  });

  it('shows an open finished quick agent rather than the start page', async () => {
    await act(async () => { useChromeStore.setState({ projectScopeId: 'p1' }); });
    await act(async () => { useQuickAgentStore.setState({ selectedCompletedId: 'q1' }); });
    await renderSettled(<ChromeBody />);
    expect(screen.getByTestId('main-content')).toBeTruthy();
  });

  it('recovers a retired project tab to the project start page when the project is selected', async () => {
    await act(async () => { useChromeStore.setState({ projectScopeId: 'p1' }); });
    await act(async () => { useUIStore.setState({ explorerTab: 'plugin:terminal' }); });
    await renderSettled(<ChromeBody />);
    expect(screen.getByTestId('start-page')).toBeTruthy();
    expect(useUIStore.getState().explorerTab).toBe('agents');
    expect(screen.queryByTestId('agent-panel-rail')).toBeNull();
  });

  it('shows nothing until the project list has loaded', async () => {
    await act(async () => { useProjectStore.setState({ projects: [], projectsLoaded: false, activeProjectId: null }); });
    await renderSettled(<ChromeBody />);
    expect(screen.queryByTestId('first-run')).toBeNull();
  });

  it('shows first run with no projects', async () => {
    await act(async () => { useProjectStore.setState({ projects: [], activeProjectId: null }); });
    await act(async () => { useAgentStore.setState({ agents: {}, activeAgentId: null }); });
    await renderSettled(<ChromeBody />);
    expect(screen.getByTestId('first-run')).toBeTruthy();
  });

  it('follows the active project to its host', async () => {
    await act(async () => { useUIStore.setState({ activeHostId: 's1' }); });
    await renderSettled(<ChromeBody />);
    // A palette or notification click opened the local project p1.
    expect(useUIStore.getState().activeHostId).toBeNull();
    act(() => useProjectStore.setState({ activeProjectId: 'remote||s1||site' }));
    expect(useUIStore.getState().activeHostId).toBe('s1');
  });
});

// Settle bridge reads triggered by mount before asserting on the resulting UI.
async function renderSettled(...args: Parameters<typeof render>) {
  let view!: ReturnType<typeof render>;
  await act(async () => { view = render(...args); });
  return view;
}

describe('retired project tab recovery (#5995)', () => {
  it('recovers saved project tab routes to chat with the panel closed and preserves disk data', async () => {
    const saved = '["agents","plugin:files"]';
    localStorage.setItem('clubhouse_explorer_tab_order_p1', saved);
    useUIStore.setState({ explorerTab: 'plugin:files', dispatcherOpen: false });
    const key = panelScopeKey({ hostId: 'local', projectId: 'p1', agentId: 'a1' });
    useAgentPanelStore.setState({ panels: { [key]: { ...DEFAULT_PANEL, open: true } } });
    await renderSettled(<ChromeBody />);
    expect(useUIStore.getState().explorerTab).toBe('agents');
    expect(useAgentStore.getState().activeAgentId).toBe('a1');
    expect(screen.getByTestId('main-content')).toBeInTheDocument();
    expect(screen.getByTestId('agent-panel-rail')).toBeInTheDocument();
    expect(screen.getByTestId('agent-panel')).not.toBeVisible();
    expect(useAgentPanelStore.getState().panels[key].open).toBe(false);
    expect(localStorage.getItem('clubhouse_explorer_tab_order_p1')).toBe(saved);
    act(() => useUIStore.setState({ explorerTab: 'agents' }));
    expect(screen.getByTestId('agent-panel-rail')).toBeInTheDocument();
  });
});

it('opens a legacy full tab through its existing MainPanel host', async () => {
  fullPlugin('project');
  usePluginStore.getState().enableForProject('p1', 'legacy-full');
  useUIStore.setState({ explorerTab: 'plugin:legacy-full' });
  await renderSettled(<ChromeBody />);
  // No active SDK context in this fixture: the existing host reports activation state.
  expect(screen.getByText('Plugin is not activated')).toBeInTheDocument();
  expect(screen.queryByTestId('main-content')).not.toBeInTheDocument();
});

it('gates an already selected dual-scope full app tab across host and snapshot changes', async () => {
  const content = vi.spyOn(pluginHost, 'PluginContentView').mockImplementation(({ pluginId, mode }) => <div data-testid="dual-full-content">{pluginId}:{mode}</div>);
  const id = 'dual-full-gated';
  const manifest = fullPlugin('dual', id, 'Dual Full');
  usePluginStore.getState().enableForProject('p1', id);
  useAnnexClientStore.setState({ satellites: [pluginSatellite(manifest)] });
  useRemoteProjectStore.setState({ pluginMatchState: {} });
  useUIStore.setState({ explorerTab: `plugin:app:${id}`, dispatcherOpen: false });
  try {
    await renderSettled(<ChromeBody />);
    expect(screen.getByTestId('dual-full-content')).toHaveTextContent(`${id}:project`);
    expect(useUIStore.getState().explorerTab).toBe(`plugin:${id}`);
    content.mockClear();

    // The remote project's identity gates the first render, before host sync effects.
    act(() => useProjectStore.setState({ activeProjectId: 'remote||sat||project' }));
    expect(screen.getByTestId('annex-disabled-view')).toBeVisible();
    expect(screen.queryByTestId('dual-full-content')).not.toBeInTheDocument();
    expect(content).not.toHaveBeenCalled();
    expect(useUIStore.getState().activeHostId).toBe('sat');

    act(() => useRemoteProjectStore.setState({ pluginMatchState: { sat: [{ id, name: 'Dual Full', status: 'matched', annexEnabled: true }] } }));
    expect(screen.getByTestId('dual-full-content')).toHaveTextContent(`${id}:app`);
    expect(screen.queryByTestId('annex-disabled-view')).not.toBeInTheDocument();
    content.mockClear();
    act(() => useRemoteProjectStore.setState({ pluginMatchState: {} }));
    expect(screen.getByTestId('annex-disabled-view')).toBeVisible();
    expect(screen.queryByTestId('dual-full-content')).not.toBeInTheDocument();
    expect(content).not.toHaveBeenCalled();

    act(() => {
      useProjectStore.setState({ activeProjectId: null });
      useUIStore.setState({ activeHostId: null });
    });
    expect(screen.getByTestId('dual-full-content')).toBeVisible();
    content.mockClear();
    act(() => useUIStore.setState({ activeHostId: 'sat' }));
    expect(screen.getByTestId('annex-disabled-view')).toBeVisible();
    expect(content).not.toHaveBeenCalled();
    act(() => useRemoteProjectStore.setState({ pluginMatchState: { sat: [{ id, name: 'Dual Full', status: 'matched', annexEnabled: true }] } }));
    expect(screen.getByTestId('dual-full-content')).toBeVisible();
    content.mockClear();
    act(() => useRemoteProjectStore.setState({ pluginMatchState: { sat: [{ id, name: 'Dual Full', status: 'matched', annexEnabled: false }] } }));
    expect(screen.getByTestId('annex-disabled-view')).toBeVisible();
    expect(content).not.toHaveBeenCalled();
    act(() => useUIStore.setState({ activeHostId: null }));
    expect(screen.getByTestId('dual-full-content')).toBeVisible();
    expect(useUIStore.getState().explorerTab).toBe(`plugin:app:${id}`);
  } finally {
    cleanup();
    content.mockRestore();
    usePluginStore.getState().removePlugin(id);
    useRemoteProjectStore.setState({ pluginMatchState: {} });
  }
});

describe('remapped route recovery', () => {
  const id = 'legacy-full';
  const projectRoute = `plugin:${id}`, appRoute = `plugin:app:${id}`;
  const mockHost = () => vi.spyOn(pluginHost, 'PluginContentView').mockImplementation(({ pluginId, mode }) =>
    <div data-testid="plugin-host">{pluginId}:{mode}</div>);
  afterEach(() => { vi.restoreAllMocks(); });

  it.each(['sidebar-content', undefined] as const)('keeps a dual tab with layout %s at Home until a project opens', async layout => {
    const content = mockHost();
    const store = usePluginStore.getState();
    const plugin = fullPlugin('dual');
    store.registerPlugin({ ...plugin, contributes: { tab: { label: 'Notes', layout } } }, 'community', '/legacy', 'activated');
    store.enableForProject('p1', id);
    // Connections opens the app context by clearing the project before requesting the app route.
    useProjectStore.getState().setActiveProject(null);
    useUIStore.getState().setExplorerTab(appRoute);
    expect(useUIStore.getState().explorerTab).toBe(appRoute);
    await renderSettled(<ChromeBody />);
    expect(screen.getByTestId('plugin-host')).toHaveTextContent(`${id}:app`);
    expect(useProjectStore.getState().activeProjectId).toBeNull();
    expect(screen.queryByTestId('agent-panel-rail')).toBeNull();
    act(() => useUIStore.getState().toggleSettings());
    act(() => useUIStore.getState().toggleSettings());
    expect(screen.getByTestId('plugin-host')).toHaveTextContent(`${id}:app`);
    content.mockClear();
    act(() => useProjectStore.getState().setActiveProject('p1'));
    expect(content).not.toHaveBeenCalled();
    expect(useUIStore.getState().explorerTab).toBe('agents');
    expect(screen.getByTestId(`agent-panel-rail-plugin-${id}`)).toBeVisible();
    act(() => useUIStore.getState().setExplorerTab(projectRoute, 'p1'));
    expect(useUIStore.getState().explorerTab).toBe('agents');
  });

  it('rejects the Home route for a project-only sidebar tab even when enabled globally', () => {
    const plugin = fullPlugin('project');
    usePluginStore.getState().registerPlugin({ ...plugin, contributes: { tab: { label: 'Notes' } } }, 'community', '/legacy', 'activated');
    useProjectStore.getState().setActiveProject(null);
    useUIStore.getState().setExplorerTab(appRoute);
    expect(useUIStore.getState().explorerTab).toBe('agents');
  });

  it('keeps an app sidebar tab behind host, activation and module checks', async () => {
    const content = mockHost();
    const store = usePluginStore.getState();
    const plugin = fullPlugin('dual');
    store.registerPlugin({ ...plugin, contributes: { tab: { label: 'Notes' } } }, 'community', '/legacy', 'activated');
    useProjectStore.setState({ activeProjectId: null });
    useUIStore.setState({ activeHostId: 'sat', explorerTab: appRoute });
    await renderSettled(<ChromeBody />);
    expect(screen.getByTestId('annex-disabled-view')).toBeVisible();
    expect(content).not.toHaveBeenCalled();
    act(() => useUIStore.getState().setActiveHost(null));
    expect(screen.getByTestId('plugin-host')).toHaveTextContent(`${id}:app`);
    content.mockClear();
    act(() => store.removePluginModule(id));
    expect(useUIStore.getState().explorerTab).toBe('agents');
    act(() => {
      store.setPluginModule(id, { MainPanel: () => null });
      store.disableApp(id);
      useProjectStore.getState().setActiveProject(null);
      useUIStore.getState().setExplorerTab(appRoute);
    });
    expect(content).not.toHaveBeenCalled();
    expect(useUIStore.getState().explorerTab).toBe('agents');
  });

  it.each(['project', 'app'] as const)('recovers %s full tabs without letting stale routes reach either plugin host', async scope => {
    const content = mockHost();
    const store = usePluginStore.getState();
    const route = scope === 'project' ? projectRoute : appRoute;
    const { unmount } = await renderSettled(<ChromeBody />);
    for (const remove of [
      () => store.disableApp(id),
      () => store.setExternalPluginsEnabled(false),
      () => store.removePluginModule(id),
      () => store.setPluginStatus(id, 'pending-approval'),
      () => store.setPluginStatus(id, 'disabled'),
      () => store.removePlugin(id),
    ]) {
      act(() => {
        fullPlugin(scope);
        if (scope === 'project') store.enableForProject('p1', id);
        useUIStore.getState().setExplorerTab(route);
      });
      expect(screen.getByTestId('plugin-host')).toHaveTextContent(`${id}:${scope}`);
      content.mockClear();
      act(remove);
      expect(content).not.toHaveBeenCalled();
      expect(screen.getByTestId('main-content')).toBeVisible();
      expect(useUIStore.getState().explorerTab).toBe('agents');
    }
    unmount();
  });

  it('keeps a project-only tab out of another project and recovers when project enablement is removed', async () => {
    fullPlugin('project');
    const content = mockHost();
    usePluginStore.getState().enableForProject('p1', id);
    useUIStore.setState({ explorerTab: projectRoute });
    await renderSettled(<ChromeBody />);
    content.mockClear();
    act(() => useProjectStore.setState({ activeProjectId: 'p2' }));
    expect(content).not.toHaveBeenCalled();
    expect(useUIStore.getState().explorerTab).toBe('agents');
    act(() => {
      useProjectStore.setState({ activeProjectId: 'p1' });
      useUIStore.getState().setExplorerTab(projectRoute);
    });
    expect(screen.getByTestId('plugin-host')).toBeVisible();
    content.mockClear();
    act(() => usePluginStore.getState().disableForProject('p1', id));
    expect(content).not.toHaveBeenCalled();
    expect(useUIStore.getState().explorerTab).toBe('agents');
  });

  it('preserves an app view without a project and remounts in the preferred dual context when it changes', async () => {
    fullPlugin('dual');
    mockHost();
    useProjectStore.setState({ activeProjectId: null });
    useUIStore.setState({ explorerTab: appRoute });
    await renderSettled(<ChromeBody />);
    const app = screen.getByTestId('plugin-host');
    expect(app).toHaveTextContent(`${id}:app`);
    expect(useProjectStore.getState().activeProjectId).toBeNull();
    act(() => {
      usePluginStore.getState().enableForProject('p1', id);
      useProjectStore.setState({ activeProjectId: 'p1' });
    });
    const project = screen.getByTestId('plugin-host');
    expect(project).not.toBe(app);
    expect(project).toHaveTextContent(`${id}:project`);
    expect(useUIStore.getState().explorerTab).toBe(projectRoute);
    act(() => {
      usePluginStore.getState().enableForProject('p2', id);
      useProjectStore.setState({ activeProjectId: 'p2' });
    });
    expect(screen.getByTestId('plugin-host')).not.toBe(project);
    act(() => usePluginStore.getState().disableForProject('p2', id));
    expect(screen.getByTestId('plugin-host')).toHaveTextContent(`${id}:app`);
    expect(useUIStore.getState().explorerTab).toBe(appRoute);
  });

  it('keeps a remote project route behind the Annex gate, including the first render and receipt loss', async () => {
    const content = mockHost();
    const plugin = fullPlugin('project');
    const project = 'remote||sat||p1';
    const satellite = pluginSatellite(plugin);
    useAnnexClientStore.setState({ satellites: [satellite] });
    useProjectStore.setState({ activeProjectId: project });
    usePluginStore.getState().enableForProject(project, id);
    useUIStore.setState({ explorerTab: projectRoute });
    await renderSettled(<ChromeBody />);
    expect(screen.getByTestId('annex-disabled-view')).toBeVisible();
    expect(screen.queryByTestId('main-content')).toBeNull();
    expect(content).not.toHaveBeenCalled();
    act(() => useRemoteProjectStore.setState({ pluginMatchState: { sat: [{ id, name: plugin.name, status: 'matched', annexEnabled: true }] } }));
    expect(screen.getByTestId('plugin-host')).toHaveTextContent(`${id}:project`);
    content.mockClear();
    act(() => useAnnexClientStore.setState({ satellites: [{ ...satellite, snapshotReceipt: undefined }] }));
    expect(content).not.toHaveBeenCalled();
    expect(screen.getByTestId('annex-disabled-view')).toBeVisible();
    act(() => useAnnexClientStore.setState({ satellites: [satellite] }));
    expect(screen.getByTestId('plugin-host')).toBeVisible();
    act(() => useRemoteProjectStore.setState({ pluginMatchState: { sat: [{ id, name: plugin.name, status: 'version_mismatch', annexEnabled: true }] } }));
    expect(screen.getByTestId('annex-disabled-view')).toBeVisible();
    expect(screen.queryByTestId('plugin-host')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Back to agents' }));
    expect(useUIStore.getState().explorerTab).toBe('agents');
    expect(screen.getByTestId('main-content')).toBeVisible();
  });

  it('waits through a project switch for the saved full tab and clears that project’s route on disable', async () => {
    const store = usePluginStore.getState();
    const content = mockHost();
    fullPlugin('project');
    store.enableForProject('p1', id);
    useUIStore.getState().setExplorerTab(projectRoute, 'p1');
    store.setPluginStatus(id, 'deactivated');
    store.removePluginModule(id);
    await renderSettled(<ChromeBody />);
    expect(screen.getByRole('status')).toHaveTextContent('Opening plugin');
    expect(content).not.toHaveBeenCalled();
    act(() => {
      store.setPluginModule(id, { MainPanel: () => null });
      store.setPluginStatus(id, 'activated');
    });
    expect(screen.getByTestId('plugin-host')).toHaveTextContent(`${id}:project`);
    act(() => store.disableForProject('p1', id));
    expect(useUIStore.getState()).toMatchObject({ explorerTab: 'agents', projectExplorerTab: { p1: 'agents' } });
  });

  it('keeps on-demand activation for an enabled standalone app rail item', async () => {
    const content = mockHost();
    const store = usePluginStore.getState();
    const plugin = fullPlugin('app');
    store.registerPlugin({ ...plugin, contributes: { railItem: { label: 'Tools' } } }, 'community', '/legacy', 'registered');
    store.removePluginModule(id);
    useUIStore.getState().setExplorerTab(appRoute);
    await renderSettled(<ChromeBody />);
    expect(screen.getByTestId('plugin-host')).toHaveTextContent(`${id}:app`);
    content.mockClear();
    act(() => store.setPluginStatus(id, 'pending-approval'));
    expect(content).not.toHaveBeenCalled();
    expect(useUIStore.getState().explorerTab).toBe('agents');
  });

  it('keeps explicit Canvas navigation on its original hosts, gated by app and project switches', async () => {
    mockHost();
    const store = usePluginStore.getState();
    store.registerPlugin(canvas, 'builtin', '', 'activated');
    store.setPluginModule(canvas.id, { MainPanel: () => null });
    store.enableApp(canvas.id);
    useUIStore.getState().setExplorerTab('plugin:canvas', 'p1', { canvasNavigation: true });
    await renderSettled(<ChromeBody />);
    expect(screen.getByRole('status')).toHaveTextContent('Opening plugin');
    expect(screen.queryByTestId('main-content')).toBeNull();
    act(() => store.enableForProject('p1', canvas.id));
    expect(useUIStore.getState().explorerTab).toBe('plugin:canvas');
    expect(screen.getByTestId('main-content')).toBeVisible();
    act(() => store.disableForProject('p1', canvas.id));
    expect(useUIStore.getState().explorerTab).toBe('agents');
    act(() => useUIStore.getState().setExplorerTab('plugin:app:canvas'));
    expect(screen.getByTestId('plugin-host')).toHaveTextContent('canvas:app');
    act(() => store.disableApp(canvas.id));
    expect(screen.queryByTestId('plugin-host')).toBeNull();
    expect(useUIStore.getState().explorerTab).toBe('agents');
  });

  it('does not dismiss the New agent form when the underlying plugin is unloaded', async () => {
    fullPlugin('app');
    const content = mockHost();
    useUIStore.setState({ explorerTab: appRoute });
    await renderSettled(<ChromeBody />);
    act(() => useChromeStore.getState().openNewAgent('durable'));
    content.mockClear();
    act(() => usePluginStore.getState().removePlugin(id));
    expect(screen.getByTestId('new-agent-page')).toBeVisible();
    act(() => useChromeStore.getState().closeNewAgent());
    expect(content).not.toHaveBeenCalled();
    expect(useUIStore.getState().explorerTab).toBe('agents');
  });

  it('shows Dispatcher and only its allowed controls over a full project view', async () => {
    fullPlugin('project');
    mockHost();
    usePluginStore.getState().enableForProject('p1', id);
    useUIStore.setState({ explorerTab: projectRoute });
    useDispatcherStore.getState().setState({ ...DISPATCHER_OFF, enabled: true, savedOn: true, offReason: null, agentId: 'disp-work', path: 'work', chatAgentId: 'disp', chatPath: 'chat', config: null });
    try {
      await renderSettled(<ChromeBody />);
      act(() => openDispatcher());
      expect(screen.getByTestId('dispatcher-view')).toBeVisible();
      expect(screen.queryByTestId('plugin-host')).toBeNull();
      expect(screen.getByRole('toolbar').querySelectorAll('button')).toHaveLength(2);
      expect(screen.queryByTestId('agent-panel-plugin-divider')).toBeNull();
      act(() => useUIStore.getState().setDispatcherOpen(false));
      expect(screen.getByTestId('plugin-host')).toBeVisible();
      expect(screen.queryByRole('toolbar')).toBeNull();
    } finally {
      cleanup();
      useDispatcherStore.getState().setState(DISPATCHER_OFF);
    }
  });

  it.each(['plugin:missing', 'plugin:app:missing', 'plugin:app:constructor', 'plugin:app:__proto__', 'plugin:app:legacy-full'])(
    'rejects unknown or sidebar-only routes without mounting a plugin (%s)', async route => {
      const content = mockHost();
      const plugin = fullPlugin('dual');
      usePluginStore.getState().registerPlugin({ ...plugin, contributes: { tab: { label: 'Notes' } } }, 'community', '/legacy', 'activated');
      useUIStore.setState({ explorerTab: route });
      await renderSettled(<ChromeBody />);
      expect(content).not.toHaveBeenCalled();
      expect(useUIStore.getState().explorerTab).toBe('agents');
    });
});

it('keeps the route across a temporary module gap during an update without rendering a stopped module', async () => {
  const { id } = fullPlugin('project');
  usePluginStore.getState().enableForProject('p1', id);
  useUIStore.setState({ explorerTab: `plugin:${id}` });
  await renderSettled(<ChromeBody />);
  act(() => {
    usePluginUpdateStore.setState({ updating: { [id]: 'reloading' } });
    usePluginStore.getState().removePluginModule(id);
    usePluginStore.getState().setPluginStatus(id, 'deactivated');
  });
  expect(screen.getByRole('status')).toHaveTextContent('Reloading plugin');
  expect(useUIStore.getState().explorerTab).toBe(`plugin:${id}`);
  act(() => {
    usePluginStore.getState().setPluginModule(id, { MainPanel: () => null });
    usePluginStore.getState().setPluginStatus(id, 'activated');
    usePluginUpdateStore.setState({ updating: {} });
  });
  expect(screen.getByText('Plugin is not activated')).toBeVisible();
});

it('keeps project tabs project-scoped, app tabs local, and the covering Dispatcher on its own host', () => {
  const input = {
    host: 'sat', project: 'remote||sat||p', dispatcherOpen: false, newAgent: null, tour: false,
    dispatcher: 'chat', machine: 'second', satellites: [{ id: 'other', fingerprint: 'second' }],
  };
  const projects = [{ id: 'p1' }, { id: 'p2' }];
  for (const tab of ['plugin:notes', 'plugin:app:notes']) {
    const app = tab.startsWith('plugin:app:');
    expect(resolveDisplayedHost({ ...input, tab })).toBe(app ? null : 'sat');
    expect(resolveDisplayedHost({ ...input, tab, dispatcherOpen: true })).toBe('other');
    expect(startingProject(projects, { explorerTab: tab, activeProjectId: 'p1', lastProjectId: 'p2' }))
      .toMatchObject({ id: app ? 'p2' : 'p1', inView: !app });
  }
});

describe('ChromeBody in a narrow window', () => {
  const resizeTo = (px: number) => act(async () => { window.innerWidth = px; window.dispatchEvent(new Event('resize')); });
  afterEach(async () => { await resizeTo(1024); });

  it('gives the content the whole width and opens the sidebar over it, keeping the saved choice', async () => {
    await renderSettled(<ChromeBody />);
    expect(screen.getByTestId('chrome-sidebar-slot')).not.toHaveAttribute('data-overlay');
    await resizeTo(533);
    expect(screen.queryByTestId('chrome-sidebar')).toBeNull();
    await act(async () => { useChromeStore.getState().toggleSidebar(); });
    expect(screen.getByTestId('chrome-sidebar-slot')).toHaveAttribute('data-overlay', 'true');
    expect(useChromeStore.getState().sidebarCollapsed).toBe(false);
    fireEvent.click(screen.getByTestId('chrome-sidebar-backdrop'));
    expect(screen.queryByTestId('chrome-sidebar')).toBeNull();
    await resizeTo(1024);
    expect(screen.getByTestId('chrome-sidebar')).toBeTruthy();
  });

  it('closes once something is picked, but stays for the page list of Settings', async () => {
    await renderSettled(<ChromeBody />);
    await resizeTo(533);
    await act(async () => { useChromeStore.getState().toggleSidebar(); });
    await act(async () => { useUIStore.setState({ explorerTab: 'settings' }); });
    expect(screen.getByTestId('chrome-sidebar')).toBeTruthy();
    await act(async () => { useUIStore.setState({ settingsSubPage: 'about' }); });
    expect(screen.queryByTestId('chrome-sidebar')).toBeNull();
  });
});

describe('the narrow sidebar overlay', () => {
  it('closes on Escape, but not while a field owns the key', () => {
    const width = window.innerWidth;
    window.innerWidth = 600;
    try {
      render(<>
        <input aria-label="field" />
        <button type="button" aria-haspopup="menu" aria-expanded="true">menu trigger</button>
        <div role="treeitem" aria-expanded="true" aria-selected="false" tabIndex={0}>project row</div>
        <ChromeBody />
      </>);
      act(() => { useChromeStore.setState({ narrowWindow: true, narrowSidebarOpen: true }); });
      fireEvent.keyDown(screen.getByLabelText('field'), { key: 'Escape' });
      expect(useChromeStore.getState().narrowSidebarOpen).toBe(true);
      fireEvent.keyDown(screen.getByText('menu trigger'), { key: 'Escape' });
      expect(useChromeStore.getState().narrowSidebarOpen).toBe(true);
      // An expanded row in the project tree doesn't own the key.
      fireEvent.keyDown(screen.getByRole('treeitem'), { key: 'Escape' });
      expect(useChromeStore.getState().narrowSidebarOpen).toBe(false);
    } finally {
      window.innerWidth = width;
    }
  });
});
