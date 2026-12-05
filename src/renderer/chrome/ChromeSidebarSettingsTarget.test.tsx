import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, cleanup } from '@testing-library/react';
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
});
afterEach(() => {
  cleanup(); useDispatcherStore.getState().setState(DISPATCHER_OFF); useChromeFlagStore.setState({ enabled: false }); });
const selectRemoteThenLocalDispatcher = async () => {
  await act(async () => { fireEvent.click(screen.getByTestId(`agent-item-${ra}`)); });
  await act(async () => { fireEvent.click(screen.getByTestId('agent-item-disp')); });
  expect(useUIStore.getState()).toMatchObject({ activeHostId: 'studio', dispatcherOpen: true });
  expect(screen.getByText('Local Dispatcher content')).toBeInTheDocument();
};
const show = async (id: string) => { await act(async () => { fireEvent.click(screen.getByTestId('show-menu')); }); await act(async () => { fireEvent.click(screen.getByTestId(`show-${id}`)); }); };

describe('sidebar settings destination in the composed default layout (#4230)', () => {
  it('names the actual target before opening from All computers through a remote selection into local Dispatcher', async () => {
    await renderSettled(<ChromeBody />);
    expect(screen.getByTestId('show-menu')).toHaveTextContent('All computers');
    (await selectRemoteThenLocalDispatcher());
    const button = screen.getByRole('button', { name: 'Settings on Studio' });
    expect(button).toBeVisible(); expect(button).toHaveTextContent('Settings on Studio');
    expect(window.clubhouse.annexClient.mobileRead).not.toHaveBeenCalled();
    await act(async () => { fireEvent.click(button); });
    expect(screen.getByRole('dialog', { name: 'Studio settings' })).toBeInTheDocument();
    await waitFor(() => expect(window.clubhouse.annexClient.mobileRead).toHaveBeenCalledWith('studio', 'dispatcher-settings', undefined));
    expect(window.clubhouse.annexClient.mobileRead).toHaveBeenCalledWith('studio', 'helper-routing', undefined);
    expect(window.clubhouse.annexClient.chatCommand).not.toHaveBeenCalled();
  });

  it('keeps Show as a list-only filter and switches the settings destination only with the selected host', async () => {
    await renderSettled(<ChromeBody />); (await selectRemoteThenLocalDispatcher());
    for (const filter of ['local', 'lab', 'all']) {
      (await show(filter));
      expect(screen.getByRole('button', { name: 'Settings on Studio' })).toBeInTheDocument();
      expect(useUIStore.getState().activeHostId).toBe('studio');
    }
    act(() => useUIStore.getState().setDispatcherOpen(false));
    await act(async () => { fireEvent.click(screen.getByTestId(`agent-item-${la}`)); });
    expect(screen.getByRole('button', { name: 'Settings on Lab' })).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Settings on Studio' })).not.toBeInTheDocument();
    expect(window.clubhouse.annexClient.mobileRead).not.toHaveBeenCalled();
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
