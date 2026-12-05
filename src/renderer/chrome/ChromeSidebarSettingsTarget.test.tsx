import { useDisplayedHost } from './useDisplayedHost';
import { RepositoryImports } from '../features/projects/RepositoryImports';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, renderHook, screen, cleanup } from '@testing-library/react';
import { ChromeBody } from './ChromeBody';
import { useChromeStore, SIDEBAR_DEFAULT } from './chromeStore';
import { useChromeFlagStore } from './chromeFlag';
import { useUIStore } from '../stores/uiStore';
import { useProjectStore } from '../stores/projectStore';
import { useAgentStore } from '../stores/agentStore';
import { useAnnexClientStore } from '../stores/annexClientStore';
import { namespacedAgentId, namespacedProjectId, useRemoteProjectStore } from '../stores/remoteProjectStore';
import { _resetNetworkSidebarForTesting } from './sidebar/networkSidebarStore';
import { useDispatcherStore } from '../features/dispatcher/dispatcherStore';
import { useRemoteDispatcherSelection } from '../features/dispatcher/remoteDispatcherSelection';
import { useAgentSettingsPages } from '../features/agents/agentSettingsPages';
import { useGroupProjectsNavStore } from '../features/group-projects/groupProjectsNavStore';
import { DISPATCHER_OFF, DISPATCHER_PROJECT_ID } from '../../shared/dispatcher-types';
import type { Agent } from '../../shared/types';

vi.mock('../panels/MainContentView', () => ({ MainContentView: () => <div>Selected agent content</div> }));
vi.mock('../features/dispatcher/DispatcherView', () => ({ DispatcherView: () => <div>Local Dispatcher content</div> }));
vi.mock('../features/dispatcher/useDispatcherSync', () => ({ useDispatcherSync: () => {} }));
vi.mock('./pages/SatelliteStartPage', () => ({ SatelliteStartPage: () => <div>Saved remote start page</div> }));
vi.mock('./sidebar/ChromeAgentDialogs', () => ({ ChromeAgentDialogs: () => null }));

const rp = namespacedProjectId('studio', 'p'), ra = namespacedAgentId('studio', 'a');
const lp = namespacedProjectId('lab', 'p'), la = namespacedAgentId('lab', 'a');
const agent = (id: string, projectId: string): Agent => ({ id, projectId, name: id, kind: 'durable', status: 'running', color: 'blue' }) as Agent;
beforeEach(() => {
  localStorage.clear(); vi.clearAllMocks();
  _resetNetworkSidebarForTesting(); useAgentSettingsPages.getState().reset();
  useChromeFlagStore.setState({ enabled: true });
  useChromeStore.setState({ sidebarCollapsed: false, sidebarWidth: SIDEBAR_DEFAULT, pinnedProjectIds: [], collapsedProjectIds: [], expandedFolds: [], projectScopeId: null, newAgent: null });
  useGroupProjectsNavStore.setState({ route: null, view: { kind: 'all' }, query: '' });
  useUIStore.setState({ explorerTab: 'agents', activeHostId: null, dispatcherOpen: false, projectExplorerTab: {} });
  useProjectStore.setState({ projects: [{ id: 'local', name: 'Local', path: '/fixture/local' }], activeProjectId: 'local', projectsLoaded: true, projectIcons: {} });
  useAgentStore.setState({ agents: { local: agent('local', 'local'), disp: { ...agent('disp', DISPATCHER_PROJECT_ID), name: 'Dispatcher', executionMode: 'chat' } }, activeAgentId: 'local', agentDetailedStatus: {}, projectActiveAgent: {}, agentSettingsOpenFor: null });
  useRemoteDispatcherSelection.getState().select(null);
  useDispatcherStore.getState().setState({ enabled: true, flagOn: true, agentId: 'work', path: 'fixture-work', chatAgentId: 'disp', chatPath: 'fixture-chat', config: null });
  useAnnexClientStore.setState({ satellites: ['studio', 'lab'].map(id => ({ id, alias: id === 'studio' ? 'Studio' : 'Lab', fingerprint: id, state: 'connected', snapshot: null, host: 'fixture', mainPort: 1, pairingPort: 2, icon: '', color: 'blue', lastError: null })) });
  useRemoteProjectStore.setState({ satelliteProjects: {
    studio: [{ id: rp, name: 'Remote Studio project', path: '/fixture/studio', remote: true, satelliteId: 'studio', satelliteName: 'Studio' }],
    lab: [{ id: lp, name: 'Remote Lab project', path: '/fixture/lab', remote: true, satelliteId: 'lab', satelliteName: 'Lab' }],
  }, remoteAgents: { [ra]: agent(ra, rp), [la]: agent(la, lp) }, remoteAgentDetailedStatus: {}, remoteProjectIcons: {}, pluginMatchState: {} });
  window.clubhouse.annexClient.mobileRead = vi.fn().mockRejectedValue(new Error('Fixture host settings unavailable'));
  window.clubhouse.annexClient.chatCommand = vi.fn();
  window.clubhouse.project.listImports = vi.fn().mockResolvedValue({ ok: true, value: [] });
  window.clubhouse.annexClient.projectManagement = vi.fn().mockResolvedValue({ status: 'completed', imports: [] });
});
afterEach(() => {
  cleanup(); useDispatcherStore.getState().setState(DISPATCHER_OFF); useChromeFlagStore.setState({ enabled: false }); });
const show = async (id: string) => { await act(async () => { fireEvent.click(screen.getByTestId('show-menu')); }); await act(async () => { fireEvent.click(screen.getByTestId(`show-${id}`)); }); };

describe('sidebar settings destination in the composed default layout (#4230)', () => {
  it('removes both remote controls after All computers opens the local Dispatcher (#4701)', async () => {
    await renderSettled(<><ChromeBody /><RepositoryImports /></>);
    await act(async () => { fireEvent.click(screen.getByTestId(`agent-item-${ra}`)); });
    expect(screen.getByRole('button', { name: 'Settings on Studio' })).toBeVisible();
    expect(screen.getByTestId('repository-imports-open')).toHaveTextContent('on Studio');
    await show('all');
    await act(async () => { fireEvent.click(screen.getByTestId('agent-item-disp')); });
    expect(screen.getByText('Local Dispatcher content')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Settings on Studio' })).not.toBeInTheDocument();
    expect(screen.queryByTestId('repository-imports-open')).not.toBeInTheDocument();
    // Closing the covering chat restores the remote content and its controls.
    await act(async () => useUIStore.getState().setDispatcherOpen(false));
    expect(screen.getByRole('button', { name: 'Settings on Studio' })).toBeVisible();
    expect(screen.getByTestId('repository-imports-open')).toHaveTextContent('on Studio');
  });

  it('keeps Show as a list filter while project and agent selections determine the controls', async () => {
    await renderSettled(<><ChromeBody /><RepositoryImports /></>);
    await act(async () => { fireEvent.click(screen.getByTestId(`agent-item-${ra}`)); });
    for (const filter of ['local', 'lab', 'all']) {
      await show(filter);
      expect(screen.getByRole('button', { name: 'Settings on Studio' })).toBeVisible();
    }
    await act(async () => { fireEvent.click(screen.getByTestId(`agent-item-${la}`)); });
    expect(screen.getByRole('button', { name: 'Settings on Lab' })).toBeVisible();
    expect(screen.getByTestId('repository-imports-open')).toHaveTextContent('on Lab');
    await act(async () => useProjectStore.getState().setActiveProject('local'));
    expect(screen.queryByTestId('remote-host-controls')).not.toBeInTheDocument();
    expect(screen.queryByTestId('repository-imports-open')).not.toBeInTheDocument();
  });

  it.each(['settings', 'help', 'plugin:app:group-projects'])('hides remote controls on the local %s page', async tab => {
    await renderSettled(<><ChromeBody /><RepositoryImports /></>);
    await act(async () => { fireEvent.click(screen.getByTestId(`agent-item-${ra}`)); });
    await act(async () => useUIStore.getState().setExplorerTab(tab));
    expect(screen.queryByTestId('remote-host-controls')).not.toBeInTheDocument();
    expect(screen.queryByTestId('repository-imports-open')).not.toBeInTheDocument();
  });

  it('targets the selected Dispatcher computer independently of the underlying project', () => {
    useUIStore.setState({ activeHostId: 'studio', dispatcherOpen: true });
    const { result } = renderHook(() => useDisplayedHost());
    expect(result.current).toBeNull();
    act(() => useRemoteDispatcherSelection.getState().select('LAB'));
    expect(result.current).toBe('lab');
    act(() => useRemoteDispatcherSelection.getState().select(null, true));
    expect(result.current).toBeNull();
  });

  it('targets New agent pages by their requested project and restores the underlying host', () => {
    useUIStore.setState({ activeHostId: 'studio' });
    useProjectStore.setState({ activeProjectId: rp });
    const { result } = renderHook(() => useDisplayedHost());
    act(() => useChromeStore.getState().openNewAgent('durable', 'local'));
    expect(result.current).toBeNull();
    act(() => useChromeStore.getState().openNewAgent('durable', lp));
    expect(result.current).toBe('lab');
    act(() => useChromeStore.getState().closeNewAgent());
    expect(result.current).toBe('studio');
  });

  it('retains the saved remote target across actual sidebar collapse/expand and marks an offline target unavailable', async () => {
    await act(async () => { useProjectStore.setState({ activeProjectId: null }); }); await act(async () => { useAgentStore.setState({ activeAgentId: null }); });
    await act(async () => { useUIStore.setState({ activeHostId: 'studio' }); });
    await renderSettled(<ChromeBody />);
    expect(screen.getByRole('button', { name: 'Settings on Studio' })).toBeVisible();
    await act(async () => useChromeStore.setState({ sidebarCollapsed: true }));
    expect(screen.queryByRole('button', { name: 'Settings on Studio' })).not.toBeInTheDocument();
    await act(async () => useChromeStore.setState({ sidebarCollapsed: false }));
    expect(screen.getByRole('button', { name: 'Settings on Studio' })).toBeVisible();
    await act(async () => useAnnexClientStore.setState(state => ({ satellites: state.satellites.map(s => s.id === 'studio' ? { ...s, state: 'disconnected' as const } : s) })));
    expect(screen.getByRole('button', { name: 'Settings on Studio (unavailable)' })).toBeVisible();
    expect(window.clubhouse.annexClient.mobileRead).not.toHaveBeenCalled();
    expect(useUIStore.getState().activeHostId).toBe('studio');
  });
});

// Settle bridge reads triggered by mount before asserting on the resulting UI.
async function renderSettled(...args: Parameters<typeof render>) {
  let view!: ReturnType<typeof render>;
  await act(async () => { view = render(...args); });
  return view;
}
