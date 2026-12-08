import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import React from 'react';
import { render, cleanup, screen, fireEvent, within, act, waitFor } from '@testing-library/react';

vi.mock('../../panels/AccessoryPanel', async (orig) => ({
  ...(await orig<typeof import('../../panels/AccessoryPanel')>()),
  AccessoryPanel: () => <div data-testid="accessory-panel" />,
}));

vi.mock('./ChromeAgentDialogs', () => ({ ChromeAgentDialogs: () => null }));

import { ChromeSidebar } from '../ChromeSidebar';
import { DispatcherDebugChildRows, DispatcherHelpersRows } from './DispatcherRow';
import { useUIStore } from '../../stores/uiStore';
import { useProjectStore } from '../../stores/projectStore';
import { useAgentStore } from '../../stores/agentStore';
import { useQuickAgentStore } from '../../stores/quickAgentStore';
import { useAnnexClientStore } from '../../stores/annexClientStore';
import { useRemoteProjectStore, namespacedAgentId, namespacedProjectId } from '../../stores/remoteProjectStore';
import { usePluginStore } from '../../plugins/plugin-store';
import { useChromeStore, SIDEBAR_DEFAULT } from '../chromeStore';
import { useGroupProjectsNavStore } from '../../features/group-projects/groupProjectsNavStore';
import { _resetNetworkSidebarForTesting } from './networkSidebarStore';
import { useAgentDetailsStore } from '../../features/agents/details/detailsStore';
import { _resetLeadStoreForTesting } from '../../features/dispatcher/leadStore';
import { useDispatcherStore } from '../../features/dispatcher/dispatcherStore';
import { useRemoteDispatcherSelection } from '../../features/dispatcher/remoteDispatcherSelection';
import { useDispatcherDebugStore } from '../../features/dispatcher/dispatcherDebug';
import { useDispatcherHelpersStore } from '../../features/dispatcher/dispatcherHelpers';
import { createChatViewState, useChatStore } from '../../stores/chatStore';
import { DISPATCHER_OFF, DISPATCHER_PROJECT_ID } from '../../../shared/dispatcher-types';
import type { InspectorControllerHelper, InspectorScribeSummary } from '../../../shared/dispatcher-inspector';
import type { DispatcherHelperSummary } from '../../../shared/helper-ownership';
import type { Agent } from '../../../shared/types';

async function renderSidebar(ui: React.ReactElement) {
  let view!: ReturnType<typeof render>;
  await act(async () => { view = render(ui); });
  return view;
}

const NOW = Date.parse('2026-12-08T10:00:00Z');

const makeAgent = (id: string, projectId: string, over: Partial<Agent> = {}): Agent =>
  ({ id, projectId, name: id, kind: 'durable', status: 'running', color: 'blue', ...over }) as Agent;

const makeOwnedHelper = (
  over: Partial<DispatcherHelperSummary> & { agentId: string },
): DispatcherHelperSummary => ({
  name: 'Shared Helper',
  task: 'Redacted task',
  status: { state: 'idle', since: NOW, taps: 0, pendingTaps: 0 },
  ...over,
});

const makeInspectorHelper = (
  over: Partial<InspectorControllerHelper> & { agentId: string },
): InspectorControllerHelper => ({
  name: 'Shared Helper',
  status: 'running',
  provider: 'claude-code',
  model: 'sonnet',
  effort: null,
  createdAt: '2026-12-08T09:50:00Z',
  startedAt: NOW - 60_000,
  ...over,
});

const makeScribe = (over: Partial<InspectorScribeSummary> = {}): InspectorScribeSummary => ({
  scribeId: 'scribe-s',
  title: 'Watch',
  status: 'active',
  running: true,
  activeHelperAgentId: 'scribe-pass-1',
  latestHelperAgentId: 'scribe-pass-1',
  provider: 'codex-cli',
  model: 'gpt-5-mini',
  effort: 'low',
  expiresAt: null,
  createdAt: NOW - 120_000,
  updatedAt: NOW - 30_000,
  lastPass: 1,
  lastPassAt: NOW - 30_000,
  cursor: 4,
  brief: 'Redacted brief.',
  goals: [],
  workingNotes: null,
  rawEventCount: 4,
  episodeCount: 1,
  openFindingsCount: 0,
  spend: { inputTokens: 100, cachedInputTokens: null, cacheWriteTokens: null, outputTokens: 20, reasoningTokens: null, turns: 1 },
  ...over,
});

function enableLocalDispatcher() {
  useDispatcherStore.getState().setState({
    ...DISPATCHER_OFF,
    enabled: true,
    flagOn: true,
    running: true,
    workRunning: true,
    agentId: 'disp-d-ctrl',
    path: '/tmp/machine-l/dispatcher-ctrl',
    chatAgentId: 'disp-d',
    chatPath: '/tmp/machine-l/dispatcher-chat',
    config: null,
  });
  useAgentStore.setState((s) => ({
    agents: {
      ...s.agents,
      'disp-d': makeAgent('disp-d', DISPATCHER_PROJECT_ID, { name: 'Dispatcher', status: 'running' }),
    },
  }));
}

beforeEach(() => {
  localStorage.clear();
  useAgentDetailsStore.setState({ open: false, focus: null });
  useUIStore.setState({ explorerTab: 'agents', projectExplorerTab: {}, dispatcherOpen: false, activeHostId: null });
  useProjectStore.setState({
    projects: [{ id: 'proj-l', name: 'Workspace L', path: '/tmp/machine-l/ws' }] as never,
    activeProjectId: 'proj-l',
    projectIcons: {},
  });
  useAgentStore.setState({
    agents: { 'agent-l': makeAgent('agent-l', 'proj-l', { name: 'Local Agent' }) },
    agentDetailedStatus: {},
    activeAgentId: 'agent-l',
    projectActiveAgent: {},
    deleteDialogAgent: null,
    agentSettingsOpenFor: null,
    agentSpawnedAt: {},
  });
  useQuickAgentStore.setState({ completedAgents: {}, selectedCompletedId: null });
  usePluginStore.setState({ plugins: {}, appEnabled: [] });
  useGroupProjectsNavStore.setState({ route: null, view: { kind: 'all' }, query: '' });
  useChromeStore.setState({ sidebarWidth: SIDEBAR_DEFAULT, sidebarCollapsed: false, pinnedProjectIds: [], collapsedProjectIds: [], expandedFolds: [] });
  _resetNetworkSidebarForTesting();
  useAnnexClientStore.setState({ satellites: [] });
  useRemoteProjectStore.setState({ satelliteProjects: {}, remoteAgents: {}, remoteAgentDetailedStatus: {}, remoteProjectIcons: {}, pluginMatchState: {} });
  useDispatcherStore.getState().setState(DISPATCHER_OFF);
  useDispatcherDebugStore.setState({ on: false, workOpen: false, debugTarget: null, helpers: [], scribes: [] });
  useDispatcherHelpersStore.setState({ helpers: [], selected: null });
  useRemoteDispatcherSelection.getState().select(null);
  useChatStore.setState({ agents: {} } as never);
  _resetLeadStoreForTesting();
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  useDispatcherStore.getState().setState(DISPATCHER_OFF);
  useDispatcherDebugStore.setState({ on: false, workOpen: false, debugTarget: null, helpers: [], scribes: [] });
  useDispatcherHelpersStore.setState({ helpers: [], selected: null });
  useRemoteDispatcherSelection.getState().select(null);
  useChatStore.setState({ agents: {} } as never);
  _resetLeadStoreForTesting();
});

describe('Dispatcher controller helper deduplication, rail and identity (#5246)', () => {
  it('renders one row for local controller-helper H across debug off/on, uses idle->working ownership authority, and keeps normal ownership action', async () => {
    enableLocalDispatcher();
    const ownedIdle = makeOwnedHelper({ agentId: 'helper-h', name: 'Shared Helper', status: { state: 'idle', since: NOW, taps: 0, pendingTaps: 0 } });
    const inspectedRunning = makeInspectorHelper({ agentId: 'helper-h', name: 'Shared Helper', status: 'running' });

    vi.spyOn(window.clubhouse.dispatcher, 'helperSummaries').mockResolvedValue([ownedIdle]);
    vi.spyOn(window.clubhouse.dispatcher.inspector, 'helpers').mockResolvedValue({ helpers: [inspectedRunning], scribes: [] });

    // Debug OFF: single ownership row under local Dispatcher D with rail and idle task status.
    await renderSidebar(<ChromeSidebar />);
    const helpersGroup = await screen.findByTestId('dispatcher-helpers');
    const rowOff = within(helpersGroup).getByTestId('dispatcher-helper-helper-h');
    expect(document.querySelectorAll('[data-agent-id="helper-h"]')).toHaveLength(1);
    expect(rowOff.getAttribute('data-parent-id')).toBe('disp-d-ctrl');
    expect(rowOff.getAttribute('data-state')).toBe('idle');
    expect(within(rowOff).getByTestId('dispatcher-helper-status')).toHaveTextContent('Idle');
    expect(rowOff.querySelector('[data-dot]')?.getAttribute('data-dot')).toBe('idle');
    expect(within(helpersGroup).getAllByTestId('helper-guide-line')).toHaveLength(1);
    expect(screen.queryByTestId('dispatcher-work-row')).toBeNull();
    expect(screen.queryByTestId('dispatcher-debug-children')).toBeNull();

    // Debug ON: both feeds carry H (ownership idle, inspector process running).
    // Assert both feeds hold H, yet sidebar renders exactly one H row with idle task status and normal ownership click action.
    await act(async () => { useDispatcherDebugStore.getState().setOn(true); });
    await waitFor(() => {
      expect(useDispatcherDebugStore.getState().helpers.map((h) => h.agentId)).toEqual(['helper-h']);
    });
    expect(useDispatcherHelpersStore.getState().helpers.map((h) => h.agentId)).toEqual(['helper-h']);
    expect(screen.getByTestId('dispatcher-work-row')).toBeTruthy();
    expect(document.querySelectorAll('[data-agent-id="helper-h"]')).toHaveLength(1);
    expect(screen.queryByTestId('dispatcher-debug-helper-helper-h')).toBeNull();
    expect(screen.queryByTestId('dispatcher-debug-children')).toBeNull();

    const rowOn = screen.getByTestId('dispatcher-helper-helper-h');
    expect(rowOn.getAttribute('data-parent-id')).toBe('disp-d-ctrl');
    expect(rowOn.getAttribute('data-state')).toBe('idle');
    expect(within(rowOn).getByTestId('dispatcher-helper-status')).toHaveTextContent('Idle');
    expect(rowOn.textContent).not.toContain('Running');
    expect(within(rowOn).getByRole('treeitem')).toHaveAttribute('aria-level', '3');

    await act(async () => { fireEvent.click(rowOn); });
    expect(useUIStore.getState().dispatcherOpen).toBe(true);
    expect(useDispatcherHelpersStore.getState().selected).toBe('helper-h');
    expect(useDispatcherDebugStore.getState().debugTarget).toBeNull();
    expect(rowOn.getAttribute('data-active')).toBe('true');

    // Update H to working in ownership feed while inspector still reports running -> still one row, now Working.
    act(() => {
      useDispatcherHelpersStore.getState().setHelpers([
        makeOwnedHelper({ agentId: 'helper-h', name: 'Shared Helper', status: { state: 'working', since: NOW + 1_000, taps: 0, pendingTaps: 0 } }),
      ]);
    });
    expect(document.querySelectorAll('[data-agent-id="helper-h"]')).toHaveLength(1);
    expect(screen.queryByTestId('dispatcher-debug-helper-helper-h')).toBeNull();
    const rowWorking = screen.getByTestId('dispatcher-helper-helper-h');
    expect(rowWorking.getAttribute('data-state')).toBe('working');
    expect(rowWorking.querySelector('[data-dot]')?.getAttribute('data-dot')).toBe('working');
    expect(within(rowWorking).getByTestId('dispatcher-helper-status')).toHaveTextContent('Working');

    // Permission wait rolls up on the Helpers group and keeps ownership selection route intact.
    act(() => {
      useDispatcherHelpersStore.getState().setHelpers([
        makeOwnedHelper({ agentId: 'helper-h', name: 'Shared Helper', status: { state: 'waiting_permission', since: NOW + 2_000, taps: 1, pendingTaps: 1 } }),
      ]);
    });
    expect(within(screen.getByTestId('dispatcher-helpers-row')).getByRole('treeitem')).toHaveAttribute('aria-label', 'Helpers, 1, 1 waiting');
    expect(screen.getByTestId('dispatcher-helper-helper-h').querySelector('[data-dot]')?.getAttribute('data-dot')).toBe('needs');
  });

  it('preserves distinct debug-only helpers and scribes under DispatcherWorkRow without duplicating owned helpers', async () => {
    enableLocalDispatcher();
    const owned = makeOwnedHelper({ agentId: 'helper-h', name: 'Shared Helper', status: { state: 'idle', since: NOW, taps: 0, pendingTaps: 0 } });
    const inspectedOwned = makeInspectorHelper({ agentId: 'helper-h', name: 'Shared Helper', status: 'running' });
    const debugOnly = makeInspectorHelper({ agentId: 'helper-debug', name: 'Debug Helper', status: 'running' });
    const scribe = makeScribe();

    vi.spyOn(window.clubhouse.dispatcher, 'helperSummaries').mockResolvedValue([owned]);
    vi.spyOn(window.clubhouse.dispatcher.inspector, 'helpers').mockResolvedValue({
      helpers: [inspectedOwned, debugOnly],
      scribes: [scribe],
    });

    act(() => { useDispatcherDebugStore.getState().setOn(true); });
    await renderSidebar(<ChromeSidebar />);

    const debugChildren = await screen.findByTestId('dispatcher-debug-children');
    expect(screen.getByTestId('dispatcher-helper-helper-h')).toBeTruthy();
    expect(within(debugChildren).queryByTestId('dispatcher-debug-helper-helper-h')).toBeNull();

    const debugRow = within(debugChildren).getByTestId('dispatcher-debug-helper-helper-debug');
    expect(debugRow.getAttribute('data-parent-id')).toBe('disp-d-ctrl');
    // Debug-only helper with running process between turns shows Idle (consistent with dot), not "Running".
    expect(debugRow.querySelector('[data-dot]')?.getAttribute('data-dot')).toBe('idle');
    expect(within(debugRow).getByTestId('debug-row-status')).toHaveTextContent('Idle');

    // When a turn starts in chatStore, debug-only helper transitions cleanly to Working.
    act(() => {
      useChatStore.setState({
        agents: {
          'helper-debug': { ...createChatViewState('helper-debug'), state: 'working', turnStartedAt: NOW },
        },
      });
    });
    expect(debugRow.querySelector('[data-dot]')?.getAttribute('data-dot')).toBe('working');
    expect(within(debugRow).getByTestId('debug-row-status')).toHaveTextContent('Working');

    const scribeRow = within(debugChildren).getByTestId('dispatcher-debug-scribe-scribe-s');
    expect(scribeRow.getAttribute('data-parent-id')).toBe('disp-d-ctrl');
    expect(within(debugChildren).getAllByTestId('helper-guide-line')).toHaveLength(2);

    // Selecting debug-only helper routes to debugTarget; selecting owned H returns to normal ownership action.
    await act(async () => { fireEvent.click(debugRow); });
    expect(useDispatcherDebugStore.getState().debugTarget).toEqual({ kind: 'helper', agentId: 'helper-debug' });
    expect(useDispatcherHelpersStore.getState().selected).toBeNull();

    await act(async () => { fireEvent.click(screen.getByTestId('dispatcher-helper-helper-h')); });
    expect(useDispatcherHelpersStore.getState().selected).toBe('helper-h');
    expect(useDispatcherDebugStore.getState().debugTarget).toBeNull();

    // Toggling debug off removes debug children while keeping owned H visible and selected.
    act(() => { useDispatcherDebugStore.getState().setOn(false); });
    expect(screen.queryByTestId('dispatcher-debug-children')).toBeNull();
    expect(screen.getByTestId('dispatcher-helper-helper-h').getAttribute('data-active')).toBe('true');
  });

  it('keeps same-name helpers on separate machine R and distinct local IDs independent from local H', async () => {
    enableLocalDispatcher();
    const ownedLocalH = makeOwnedHelper({ agentId: 'helper-h', name: 'Shared Helper', status: { state: 'idle', since: NOW, taps: 0, pendingTaps: 0 } });
    const ownedLocalH2 = makeOwnedHelper({ agentId: 'helper-h2', name: 'Shared Helper', status: { state: 'working', since: NOW, taps: 0, pendingTaps: 0 } });
    const inspectedLocalH = makeInspectorHelper({ agentId: 'helper-h', name: 'Shared Helper', status: 'running' });

    vi.spyOn(window.clubhouse.dispatcher, 'helperSummaries').mockResolvedValue([ownedLocalH, ownedLocalH2]);
    vi.spyOn(window.clubhouse.dispatcher.inspector, 'helpers').mockResolvedValue({ helpers: [inspectedLocalH], scribes: [] });

    const remoteProjectId = namespacedProjectId('sat-r', 'proj-r');
    const remoteParentId = namespacedAgentId('sat-r', 'lead-r');
    const remoteHelperId = namespacedAgentId('sat-r', 'helper-h');
    const remoteDispatcherChat = makeAgent('disp-r', DISPATCHER_PROJECT_ID, { name: 'Dispatcher', executionMode: 'chat' });

    act(() => {
      useAnnexClientStore.setState({
        satellites: [{
          id: 'sat-r',
          alias: 'Machine R',
          state: 'connected',
          fingerprint: 'fp-machine-r',
          icon: '',
          color: 'blue',
          host: 'machine-r.local',
          mainPort: 1,
          pairingPort: 2,
          snapshot: { dispatcher: { agent: remoteDispatcherChat } },
          lastError: null,
        } as never],
      });
      useRemoteProjectStore.setState({
        satelliteProjects: {
          'sat-r': [{ id: remoteProjectId, name: 'Workspace R', path: '/tmp/machine-r/ws', remote: true, satelliteId: 'sat-r', satelliteName: 'Machine R' } as never],
        },
        remoteAgents: {
          [remoteParentId]: makeAgent(remoteParentId, remoteProjectId, { name: 'Remote Lead' }),
          [remoteHelperId]: makeAgent(remoteHelperId, remoteProjectId, { name: 'Shared Helper', parentAgentId: remoteParentId }),
        },
      });
    });

    vi.spyOn(window.clubhouse.dispatcher, 'getPresence').mockResolvedValue({
      remotes: [{
        machineId: 'fp-machine-r',
        machineName: 'Machine R',
        address: 'work@fp-machine-r',
        dispatcherName: 'Dispatcher',
        label: 'Dispatcher on Machine R',
        state: 'online',
        link: { state: 'active' },
      }],
    } as never);

    act(() => { useDispatcherDebugStore.getState().setOn(true); });
    await renderSidebar(<ChromeSidebar />);

    await screen.findByTestId('remote-dispatcher-row');

    // Local machine L: H appears once (not duplicated into debug children), H2 stays distinct despite same display name.
    expect(document.querySelectorAll('[data-agent-id="helper-h"]')).toHaveLength(1);
    expect(screen.getByTestId('dispatcher-helper-helper-h')).toBeTruthy();
    expect(screen.getByTestId('dispatcher-helper-helper-h2')).toBeTruthy();
    expect(screen.queryByTestId('dispatcher-debug-helper-helper-h')).toBeNull();

    // Separate machine R: remote helper with the exact same display name and raw agentId stays independent.
    const remoteHelperRow = screen.getByTestId(`agent-item-${remoteHelperId}`);
    expect(remoteHelperRow).toBeTruthy();
    expect(within(remoteHelperRow).getByTestId('agent-row-machine')).toHaveTextContent('Machine R');

    // Selecting remote helper R switches to machine R without colliding with local H's Dispatcher selection.
    await act(async () => { fireEvent.click(screen.getByTestId('dispatcher-helper-helper-h')); });
    expect(useDispatcherHelpersStore.getState().selected).toBe('helper-h');
    expect(useUIStore.getState().dispatcherOpen).toBe(true);

    await act(async () => { fireEvent.click(remoteHelperRow); });
    expect(useUIStore.getState().dispatcherOpen).toBe(false);
    expect(useUIStore.getState().activeHostId).toBe('sat-r');
    expect(useAgentStore.getState().activeAgentId).toBe(remoteHelperId);
  });

  it('deduplicates standalone DispatcherHelpersRows and DispatcherDebugChildRows props defensively', () => {
    const owned = makeOwnedHelper({ agentId: 'helper-h', name: 'Shared Helper' });
    const inspected = makeInspectorHelper({ agentId: 'helper-h', name: 'Shared Helper', status: 'running' });
    const onSelect = vi.fn();

    const { rerender } = render(
      <>
        <DispatcherHelpersRows helpers={[owned, owned]} activeId={null} parentId="disp-d-ctrl" onSelect={onSelect} />
        <DispatcherDebugChildRows helpers={[inspected]} scribes={[]} ownedHelpers={[owned]} activeTarget={null} parentId="disp-d-ctrl" onSelect={() => {}} />
      </>,
    );

    expect(screen.getAllByTestId('dispatcher-helper-helper-h')).toHaveLength(1);
    expect(screen.queryByTestId('dispatcher-debug-children')).toBeNull();
    expect(within(screen.getByTestId('dispatcher-helpers-row')).getByRole('treeitem')).toHaveAttribute('aria-label', 'Helpers, 1');

    // A helper with a distinct machine-namespaced ID is not suppressed by the local helper.
    const remoteInspected = makeInspectorHelper({ agentId: namespacedAgentId('sat-r', 'helper-h'), name: 'Shared Helper', status: 'running' });
    rerender(
      <>
        <DispatcherHelpersRows helpers={[owned]} activeId={null} parentId="disp-d-ctrl" onSelect={onSelect} />
        <DispatcherDebugChildRows helpers={[inspected, remoteInspected]} scribes={[]} ownedHelpers={[owned]} activeTarget={null} parentId="disp-d-ctrl" onSelect={() => {}} />
      </>,
    );
    expect(screen.getByTestId(`dispatcher-debug-helper-${remoteInspected.agentId}`)).toBeTruthy();
    expect(screen.queryByTestId('dispatcher-debug-helper-helper-h')).toBeNull();
  });
});
