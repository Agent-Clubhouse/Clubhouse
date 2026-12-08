import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import React from 'react';
import { render, cleanup, screen, fireEvent, within, act } from '@testing-library/react';

vi.mock('../../panels/AccessoryPanel', async (orig) => ({
  ...(await orig<typeof import('../../panels/AccessoryPanel')>()),
  AccessoryPanel: () => <div data-testid="accessory-panel" />,
}));

vi.mock('./ChromeAgentDialogs', () => ({ ChromeAgentDialogs: () => null }));

import { ChromeSidebar } from '../ChromeSidebar';
import {
  needsAttentionKey,
  selectNeedsAttention,
  selectRemoteNeedsAttention,
  type PendingPermissionAttention,
} from './treeModel';
import { filterNeedsAttention } from '../../plugins/builtin/review/filters';
import { useUIStore } from '../../stores/uiStore';
import { useProjectStore } from '../../stores/projectStore';
import { useAgentStore } from '../../stores/agentStore';
import { useQuickAgentStore } from '../../stores/quickAgentStore';
import { useAnnexClientStore, type SatelliteConnection } from '../../stores/annexClientStore';
import { useRemoteProjectStore, namespacedAgentId, namespacedProjectId } from '../../stores/remoteProjectStore';
import { usePendingPermissionStore } from '../../stores/pendingPermissionStore';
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
import { applyChatEvent, createChatViewState, useChatStore } from '../../stores/chatStore';
import { DISPATCHER_OFF, DISPATCHER_PROJECT_ID } from '../../../shared/dispatcher-types';
import type { Agent, AgentDetailedStatus, SatelliteSnapshot } from '../../../shared/types';
import type { AgentInfo } from '../../../shared/plugin-types';

async function renderSidebar(ui: React.ReactElement) {
  let view!: ReturnType<typeof render>;
  await act(async () => { view = render(ui); });
  return view;
}

const NOW = Date.parse('2026-12-08T10:00:00Z');

const makeAgent = (id: string, projectId: string, over: Partial<Agent> = {}): Agent =>
  ({ id, projectId, name: id, kind: 'durable', status: 'running', color: 'blue', ...over }) as Agent;

function makeSatellite(
  id: string,
  alias: string,
  state: SatelliteConnection['state'],
  snapshot: SatelliteSnapshot | null,
  over: Partial<SatelliteConnection> = {},
): SatelliteConnection {
  return {
    id,
    alias,
    state,
    fingerprint: `fp-${id}`,
    icon: '',
    color: 'blue',
    host: `${id}.local`,
    mainPort: 1,
    pairingPort: 2,
    snapshot,
    lastError: null,
    ...over,
  };
}

function makeRemoteSnapshot(opts: {
  projectId: string;
  projectName: string;
  agents: Array<{ id: string; name: string; status: 'running' | 'sleeping' | 'error'; parentAgentId?: string }>;
  detailed?: Record<string, AgentDetailedStatus>;
  pendingPermissions?: Array<Record<string, unknown>>;
}): SatelliteSnapshot {
  const agentsMeta: Record<string, { executionMode: string | null; detailedStatus: AgentDetailedStatus | null }> = {};
  for (const [id, status] of Object.entries(opts.detailed ?? {})) {
    agentsMeta[id] = { executionMode: 'chat', detailedStatus: status };
  }
  return {
    projects: [{ id: opts.projectId, name: opts.projectName, path: `/tmp/${opts.projectId}` }],
    agents: {
      [opts.projectId]: opts.agents.map((a) => ({
        id: a.id,
        name: a.name,
        status: a.status,
        color: 'blue',
        ...(a.parentAgentId ? { parentAgentId: a.parentAgentId } : {}),
      })),
    },
    quickAgents: { [opts.projectId]: [] },
    agentsMeta,
    pendingPermissions: opts.pendingPermissions ?? [],
  } as unknown as SatelliteSnapshot;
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
    agents: {
      'lead-l': makeAgent('lead-l', 'proj-l', { name: 'Lead L' }),
      'helper-l': makeAgent('helper-l', 'proj-l', { name: 'Shared Helper', parentAgentId: 'lead-l' }),
    },
    agentDetailedStatus: {},
    activeAgentId: 'lead-l',
    projectActiveAgent: {},
    deleteDialogAgent: null,
    agentSettingsOpenFor: null,
    agentSpawnedAt: {},
  });
  useQuickAgentStore.setState({ completedAgents: {}, selectedCompletedId: null });
  usePendingPermissionStore.setState({ byRequestId: {} });
  usePluginStore.setState({ plugins: {}, appEnabled: [] });
  useGroupProjectsNavStore.setState({ route: null, view: { kind: 'all' }, query: '' });
  useChromeStore.setState({ sidebarWidth: SIDEBAR_DEFAULT, sidebarCollapsed: false, pinnedProjectIds: [], collapsedProjectIds: [], expandedFolds: [] });
  _resetNetworkSidebarForTesting();
  useAnnexClientStore.setState({ satellites: [], satellitePaused: {} });
  useRemoteProjectStore.setState({ satelliteProjects: {}, remoteAgents: {}, remoteAgentDetailedStatus: {}, remoteProjectIcons: {}, pluginMatchState: {} });
  useDispatcherStore.getState().setState(DISPATCHER_OFF);
  useDispatcherDebugStore.setState({ on: false, workOpen: false, debugTarget: null, helpers: [], scribes: [] });
  useDispatcherHelpersStore.setState({ helpers: [], selected: null });
  useRemoteDispatcherSelection.getState().select(null);
  useChatStore.setState({ agents: {}, live: {} } as never);
  _resetLeadStoreForTesting();
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  usePendingPermissionStore.setState({ byRequestId: {} });
  useDispatcherStore.getState().setState(DISPATCHER_OFF);
  useDispatcherDebugStore.setState({ on: false, workOpen: false, debugTarget: null, helpers: [], scribes: [] });
  useDispatcherHelpersStore.setState({ helpers: [], selected: null });
  useRemoteDispatcherSelection.getState().select(null);
  useChatStore.setState({ agents: {}, live: {} } as never);
  _resetLeadStoreForTesting();
});

describe('Helper CLI permission requests in local and Annex Needs you (#5261)', () => {
  it('surfaces one entry per authoritative (host, agent, requestId) across local project helper, local controller helper, and remote same-name helper, and routes clicks to the authorized host/view', async () => {
    useDispatcherStore.getState().setState({
      ...DISPATCHER_OFF,
      enabled: true,
      flagOn: true,
      running: true,
      workRunning: true,
      agentId: 'disp-ctrl-l',
      path: '/tmp/machine-l/disp-ctrl',
      chatAgentId: 'disp-l',
      chatPath: '/tmp/machine-l/disp-chat',
      config: null,
    });
    useAgentStore.setState((s) => ({
      agents: {
        ...s.agents,
        'disp-l': makeAgent('disp-l', DISPATCHER_PROJECT_ID, { name: 'Dispatcher' }),
      },
      agentDetailedStatus: {
        'helper-l': { state: 'needs_permission', message: 'Synthetic approval L', toolName: 'synthetic_tool', timestamp: NOW + 10 },
      },
    }));

    const ctrlHelperSummary = {
      agentId: 'helper-ctrl-l',
      name: 'Shared Helper',
      task: 'Synthetic controller task',
      status: { state: 'waiting_permission' as const, since: NOW + 20, taps: 0, pendingTaps: 0 },
    };
    vi.spyOn(window.clubhouse.dispatcher, 'helperSummaries').mockResolvedValue([ctrlHelperSummary]);
    useDispatcherHelpersStore.getState().setHelpers([ctrlHelperSummary]);

    const remoteProjId = namespacedProjectId('sat-r', 'proj-r');
    const remoteParentId = namespacedAgentId('sat-r', 'lead-r');
    const remoteHelperId = namespacedAgentId('sat-r', 'helper-l');
    const remoteReqId = namespacedAgentId('sat-r', 'req-r1');

    useAnnexClientStore.setState({
      satellites: [makeSatellite('sat-r', 'Machine R', 'connected', null)],
    });
    useRemoteProjectStore.setState({
      satelliteProjects: {
        'sat-r': [{ id: remoteProjId, name: 'Workspace R', path: '/tmp/machine-r/ws', remote: true, satelliteId: 'sat-r', satelliteName: 'Machine R' } as never],
      },
      remoteAgents: {
        [remoteParentId]: makeAgent(remoteParentId, remoteProjId, { name: 'Lead R' }),
        [remoteHelperId]: makeAgent(remoteHelperId, remoteProjId, { name: 'Shared Helper', parentAgentId: remoteParentId }),
      },
      remoteAgentDetailedStatus: {
        [remoteHelperId]: { state: 'needs_permission', message: 'Synthetic approval R', toolName: 'synthetic_tool', timestamp: NOW + 30 },
      },
    });
    usePendingPermissionStore.setState({
      byRequestId: {
        'req-l1': { requestId: 'req-l1', agentId: 'helper-l', toolName: 'synthetic_tool', message: 'Synthetic approval L', createdAt: NOW + 10, timeoutMs: 60_000 },
        'req-ctrl1': { requestId: 'req-ctrl1', agentId: 'helper-ctrl-l', toolName: 'synthetic_tool', message: 'Synthetic approval Ctrl', createdAt: NOW + 20, timeoutMs: 60_000 },
        [remoteReqId]: { requestId: remoteReqId, agentId: remoteHelperId, toolName: 'synthetic_tool', message: 'Synthetic approval R', createdAt: NOW + 30, timeoutMs: 60_000 },
      },
    });

    await renderSidebar(<ChromeSidebar />);

    const needsSection = await screen.findByTestId('needs-you');
    const localRow = within(needsSection).getByTestId('needs-you-row-helper-l');
    const ctrlRow = within(needsSection).getByTestId('needs-you-row-helper-ctrl-l');
    const remoteRow = within(needsSection).getByTestId(`needs-you-row-${remoteHelperId}`);

    // Exactly one entry per authoritative (host, agent, requestId) — no duplication between detailedStatus and pendingPermissionStore.
    expect(within(needsSection).getAllByTestId('needs-you-row-helper-l')).toHaveLength(1);
    expect(within(needsSection).getAllByTestId('needs-you-row-helper-ctrl-l')).toHaveLength(1);
    expect(within(needsSection).getAllByTestId(`needs-you-row-${remoteHelperId}`)).toHaveLength(1);

    expect(localRow.getAttribute('data-request-id')).toBe('req-l1');
    expect(ctrlRow.getAttribute('data-request-id')).toBe('req-ctrl1');
    expect(remoteRow.getAttribute('data-request-id')).toBe(remoteReqId);
    expect(remoteRow).toHaveTextContent('Workspace R on Machine R');

    // Clicking local controller helper opens DispatcherHelperView on local host.
    await act(async () => { fireEvent.click(ctrlRow); });
    expect(useUIStore.getState().dispatcherOpen).toBe(true);
    expect(useDispatcherHelpersStore.getState().selected).toBe('helper-ctrl-l');
    expect(useUIStore.getState().activeHostId).toBeNull();

    // Clicking remote helper switches to Machine R and opens the remote helper.
    await act(async () => { fireEvent.click(remoteRow); });
    expect(useUIStore.getState().dispatcherOpen).toBe(false);
    expect(useUIStore.getState().activeHostId).toBe('sat-r');
    expect(useAgentStore.getState().activeAgentId).toBe(remoteHelperId);

    // Clicking local project helper returns to local host and selects the local helper.
    await act(async () => { fireEvent.click(localRow); });
    expect(useUIStore.getState().activeHostId).toBeNull();
    expect(useAgentStore.getState().activeAgentId).toBe('helper-l');
  });

  it('preserves simultaneous distinct pending requestIds on the same helper while keeping provider question waits suppressed', () => {
    const agents = {
      'helper-l': makeAgent('helper-l', 'proj-l', { name: 'Shared Helper', parentAgentId: 'lead-l' }),
      'helper-q': makeAgent('helper-q', 'proj-l', { name: 'Question Helper', parentAgentId: 'lead-l' }),
    };
    const detailed: Record<string, AgentDetailedStatus> = {
      'helper-l': { state: 'needs_permission', message: 'Needs permission', timestamp: NOW },
      'helper-q': { state: 'needs_permission', message: 'Has a question', timestamp: NOW + 5 },
    };
    const pending: PendingPermissionAttention[] = [
      { requestId: 'req-a', agentId: 'helper-l', toolName: 'tool_a', message: 'Synthetic request A', createdAt: NOW + 1 },
      { requestId: 'req-b', agentId: 'helper-l', toolName: 'tool_b', message: 'Synthetic request B', createdAt: NOW + 2 },
      // Duplicate of req-a collapses to one; AskUserQuestion is a provider question wait, not a CLI approval.
      { requestId: 'req-a', agentId: 'helper-l', toolName: 'tool_a', message: 'Synthetic request A', createdAt: NOW + 1 },
      { requestId: 'req-q', agentId: 'helper-q', toolName: 'AskUserQuestion', message: 'Has a question', createdAt: NOW + 3 },
    ];

    const items = selectNeedsAttention(agents, detailed, new Set(['proj-l']), {}, {}, {}, pending);
    expect(items.map((i) => [i.agent.id, i.requestId, i.reason, i.message])).toEqual([
      ['helper-l', 'req-a', 'permission', 'Synthetic request A'],
      ['helper-l', 'req-b', 'permission', 'Synthetic request B'],
    ]);
    expect(new Set(items.map((i) => needsAttentionKey(i))).size).toBe(2);
  });

  it('clears pending permissions on chat session_ended and remote stop without leaving actionable prompts or stale Needs you rows', () => {
    // 1. Local chat helper: permission_request -> session_ended (owner stopped helper with no approval answer).
    let chatState = createChatViewState('helper-l');
    chatState = applyChatEvent(chatState, {
      id: 'ev-1',
      agentId: 'helper-l',
      sessionId: 'sess-1',
      seq: 1,
      ts: NOW,
      type: 'session_started',
      data: { provider: 'claude-code', model: 'sonnet', level: 'default' },
    } as never);
    chatState = applyChatEvent(chatState, {
      id: 'ev-2',
      agentId: 'helper-l',
      sessionId: 'sess-1',
      seq: 2,
      ts: NOW + 100,
      type: 'permission_request',
      data: {
        requestId: 'req-stop-1',
        toolName: 'synthetic_tool',
        title: 'Synthetic action',
        options: [{ optionId: 'allow', label: 'Allow', kind: 'allow_once' }],
      },
    } as never);
    expect(chatState.pendingPermissions).toHaveLength(1);

    chatState = applyChatEvent(chatState, {
      id: 'ev-3',
      agentId: 'helper-l',
      sessionId: 'sess-1',
      seq: 3,
      ts: NOW + 200,
      type: 'session_ended',
      data: { reason: 'stopped' },
    } as never);
    expect(chatState.state).toBe('sleeping');
    expect(chatState.pendingPermissions).toEqual([]);

    // 2. Remote helper: waiting_permission -> owner stops -> updateRemoteAgentRunState('sleeping') clears remoteAgentDetailedStatus.
    const remoteProjId = namespacedProjectId('sat-r', 'proj-r');
    const remoteHelperId = namespacedAgentId('sat-r', 'helper-r');
    const remoteReqId = namespacedAgentId('sat-r', 'req-stop-r');
    useRemoteProjectStore.setState({
      satelliteProjects: { 'sat-r': [{ id: remoteProjId, name: 'Workspace R', path: '/tmp/r' } as never] },
      remoteAgents: { [remoteHelperId]: makeAgent(remoteHelperId, remoteProjId, { name: 'Shared Helper', parentAgentId: namespacedAgentId('sat-r', 'lead-r') }) },
      remoteAgentDetailedStatus: { [remoteHelperId]: { state: 'needs_permission', message: 'Synthetic R', timestamp: NOW } },
    });
    usePendingPermissionStore.getState().addPending({
      requestId: remoteReqId,
      agentId: remoteHelperId,
      toolName: 'synthetic_tool',
      message: 'Synthetic R',
      createdAt: NOW,
      timeoutMs: 60_000,
    });

    const satList = [makeSatellite('sat-r', 'Machine R', 'connected', null)];
    expect(selectRemoteNeedsAttention(
      satList,
      useRemoteProjectStore.getState().satelliteProjects,
      useRemoteProjectStore.getState().remoteAgents,
      useRemoteProjectStore.getState().remoteAgentDetailedStatus,
      Object.values(usePendingPermissionStore.getState().byRequestId),
    )).toHaveLength(1);

    // Simulate pty:exit / agent:completed stop sequence on Annex client.
    usePendingPermissionStore.getState().clearForAgent(remoteHelperId);
    useRemoteProjectStore.getState().updateRemoteAgentRunState('sat-r', 'helper-r', 'sleeping');
    expect(useRemoteProjectStore.getState().remoteAgentDetailedStatus[remoteHelperId]).toBeUndefined();
    expect(selectRemoteNeedsAttention(
      satList,
      useRemoteProjectStore.getState().satelliteProjects,
      useRemoteProjectStore.getState().remoteAgents,
      useRemoteProjectStore.getState().remoteAgentDetailedStatus,
      Object.values(usePendingPermissionStore.getState().byRequestId),
    )).toEqual([]);

    // Review filter also excludes sleeping agents with stale needs_permission.
    const sleepingReviewAgent = { id: 'helper-l', status: 'sleeping' } as unknown as AgentInfo;
    const reviewDetailed = new Map([[sleepingReviewAgent.id, { state: 'needs_permission' as const, message: 'Stale', timestamp: NOW }]]);
    expect(filterNeedsAttention([sleepingReviewAgent], reviewDetailed)).toEqual([]);
  });

  it('rejects stale/invalid remote projections and cross-host mismatches without aging legacy records on an unverified local wall clock', async () => {
    // Host-computed remainingMs <= 0 and missing fields are rejected; legacy skewed createdAt without remainingMs is preserved.
    const skewedPastCreatedAt = NOW - 10 * 60 * 60_000;
    const snapshot = makeRemoteSnapshot({
      projectId: 'proj-r',
      projectName: 'Workspace R',
      agents: [
        { id: 'lead-r', name: 'Lead R', status: 'running' },
        { id: 'helper-r', name: 'Shared Helper', status: 'running', parentAgentId: 'lead-r' },
      ],
      pendingPermissions: [
        { requestId: 'req-expired', agentId: 'helper-r', toolName: 'synthetic_tool', remainingMs: 0, timeoutMs: 60_000, createdAt: NOW - 60_000 },
        { requestId: 'req-bad-neg', agentId: 'helper-r', toolName: 'synthetic_tool', remainingMs: -5, timeoutMs: 60_000, createdAt: NOW },
        { requestId: '', agentId: 'helper-r', toolName: 'synthetic_tool', remainingMs: 30_000, timeoutMs: 60_000, createdAt: NOW },
        { requestId: 'req-legacy-skew', agentId: 'helper-r', toolName: 'synthetic_tool', message: 'Legacy host approval', createdAt: skewedPastCreatedAt, timeoutMs: 60_000 },
      ],
    });

    const sat = makeSatellite('sat-r', 'Machine R', 'connected', snapshot);
    vi.spyOn(window.clubhouse.annexClient, 'getSatellites').mockResolvedValue([sat] as never);
    await act(async () => { await useAnnexClientStore.getState().loadSatellites(); });

    const storedIds = Object.keys(usePendingPermissionStore.getState().byRequestId);
    expect(storedIds).toEqual([namespacedAgentId('sat-r', 'req-legacy-skew')]);

    // Cross-host mismatch between agentId and requestId is refused by selectRemoteNeedsAttention and pendingPermissionStore.resolve.
    const mismatchedPerm: PendingPermissionAttention = {
      requestId: namespacedAgentId('sat-other', 'req-x'),
      agentId: namespacedAgentId('sat-r', 'helper-r'),
      toolName: 'synthetic_tool',
      createdAt: NOW,
    };
    const remoteItems = selectRemoteNeedsAttention(
      [sat],
      useRemoteProjectStore.getState().satelliteProjects,
      useRemoteProjectStore.getState().remoteAgents,
      useRemoteProjectStore.getState().remoteAgentDetailedStatus,
      [mismatchedPerm],
    );
    expect(remoteItems).toEqual([]);

    await expect(
      usePendingPermissionStore.getState().resolve(
        namespacedAgentId('sat-r', 'helper-r'),
        namespacedAgentId('sat-other', 'req-x'),
        'allow',
      ),
    ).rejects.toThrow('different machine');
  });

  it('prevents resurrecting stale remote permissions across disconnect/reconnect while preserving valid unrelated attention rows during incomplete catalogs', async () => {
    const initialSnapshot = makeRemoteSnapshot({
      projectId: 'proj-r',
      projectName: 'Workspace R',
      agents: [
        { id: 'lead-r', name: 'Lead R', status: 'running' },
        { id: 'helper-r', name: 'Shared Helper', status: 'running', parentAgentId: 'lead-r' },
        { id: 'worker-err', name: 'Worker Err', status: 'running' },
      ],
      detailed: {
        'helper-r': { state: 'needs_permission', message: 'Pre-disconnect approval', toolName: 'synthetic_tool', timestamp: NOW },
        'worker-err': { state: 'tool_error', message: 'Build failed', toolName: 'synthetic_build', timestamp: NOW + 1 },
      },
      pendingPermissions: [
        { requestId: 'req-pre', agentId: 'helper-r', toolName: 'synthetic_tool', message: 'Pre-disconnect approval', remainingMs: 45_000, timeoutMs: 60_000, createdAt: NOW },
      ],
    });

    const connectedSat = makeSatellite('sat-r', 'Machine R', 'connected', initialSnapshot);
    const getSatellites = vi.spyOn(window.clubhouse.annexClient, 'getSatellites').mockResolvedValue([connectedSat] as never);
    await act(async () => { await useAnnexClientStore.getState().loadSatellites(); });

    const remoteHelperId = namespacedAgentId('sat-r', 'helper-r');
    const remoteErrId = namespacedAgentId('sat-r', 'worker-err');
    expect(selectRemoteNeedsAttention(
      useAnnexClientStore.getState().satellites,
      useRemoteProjectStore.getState().satelliteProjects,
      useRemoteProjectStore.getState().remoteAgents,
      useRemoteProjectStore.getState().remoteAgentDetailedStatus,
      Object.values(usePendingPermissionStore.getState().byRequestId),
    ).map((i) => [i.agent.id, i.reason])).toEqual([
      [remoteHelperId, 'permission'],
      [remoteErrId, 'tool_error'],
    ]);

    // Disconnect: clears pending permissions and stale remote CLI permission status, preserving unrelated tool_error.
    const disconnectedSat = makeSatellite('sat-r', 'Machine R', 'disconnected', initialSnapshot);
    getSatellites.mockResolvedValue([disconnectedSat] as never);
    await act(async () => { await useAnnexClientStore.getState().loadSatellites(); });
    expect(usePendingPermissionStore.getState().byRequestId).toEqual({});
    expect(useRemoteProjectStore.getState().remoteAgentDetailedStatus[remoteHelperId]).toBeUndefined();
    expect(useRemoteProjectStore.getState().remoteAgentDetailedStatus[remoteErrId]?.state).toBe('tool_error');

    // Reconnect with the same retained/cached snapshot before a fresh live snapshot arrives (incomplete catalog):
    // Stale pre-disconnect permission does NOT resurrect, while valid unrelated tool_error row stays preserved.
    const reconnectedCachedSat = makeSatellite('sat-r', 'Machine R', 'connected', initialSnapshot, { catalogIncomplete: true });
    getSatellites.mockResolvedValue([reconnectedCachedSat] as never);
    await act(async () => { await useAnnexClientStore.getState().loadSatellites(); });

    expect(selectRemoteNeedsAttention(
      useAnnexClientStore.getState().satellites,
      useRemoteProjectStore.getState().satelliteProjects,
      useRemoteProjectStore.getState().remoteAgents,
      useRemoteProjectStore.getState().remoteAgentDetailedStatus,
      Object.values(usePendingPermissionStore.getState().byRequestId),
    ).map((i) => [i.agent.id, i.reason])).toEqual([
      [remoteErrId, 'tool_error'],
    ]);
  });
});
