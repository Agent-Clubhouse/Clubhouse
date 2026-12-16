import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import React from 'react';
import { renderHook, render, cleanup, screen, fireEvent, within, act, waitFor } from '@testing-library/react';

vi.mock('../../panels/AccessoryPanel', async (orig) => ({
  ...(await orig<typeof import('../../panels/AccessoryPanel')>()),
  AccessoryPanel: () => <div data-testid="accessory-panel" />,
}));

vi.mock('./ChromeAgentDialogs', () => ({ ChromeAgentDialogs: () => null }));

import { initControllerAskNotifications } from '../../app-event-bridge';
import { useNotificationStore } from '../../stores/notificationStore';
import { DispatcherRow, DispatcherWorkRow } from './DispatcherRow';
import { useLocalNeedsAttention } from './useNeedsAttention';
import { ChromeSidebar } from '../ChromeSidebar';
import {
  needsAttentionKey,
  selectNeedsAttention,
  selectRemoteNeedsAttention,
  type PendingPermissionAttention,
} from './treeModel';
import { useUIStore } from '../../stores/uiStore';
import { useProjectStore } from '../../stores/projectStore';
import { useAgentStore } from '../../stores/agentStore';
import { useQuickAgentStore } from '../../stores/quickAgentStore';
import { useAnnexClientStore, initAnnexClientListener, type SatelliteConnection } from '../../stores/annexClientStore';
import { useRemoteProjectStore, namespacedAgentId, namespacedProjectId } from '../../stores/remoteProjectStore';
import { usePendingPermissionStore } from '../../stores/pendingPermissionStore';
import { useGrantRequestStore } from '../../stores/grantRequestStore';
import { useHelperDisposeRequestStore } from '../../stores/helperDisposeRequestStore';
import { useHelperStartRequestStore } from '../../stores/helperStartRequestStore';
import { usePluginStore } from '../../plugins/plugin-store';
import { useChromeStore, SIDEBAR_DEFAULT } from '../chromeStore';
import { useGroupProjectsNavStore } from '../../features/group-projects/groupProjectsNavStore';
import { _resetNetworkSidebarForTesting } from './networkSidebarStore';
import { useAgentDetailsStore } from '../../features/agents/details/detailsStore';
import { _resetRemoteApprovalsForTesting } from '../../features/dispatcher/remoteApprovalRows';
import { useDispatcherStore } from '../../features/dispatcher/dispatcherStore';
import { useRemoteDispatcherSelection } from '../../features/dispatcher/remoteDispatcherSelection';
import { useDispatcherDebugStore } from '../../features/dispatcher/dispatcherDebug';
import { useDispatcherHelpersStore } from '../../features/dispatcher/dispatcherHelpers';
import { DispatcherHelperView } from '../../features/dispatcher/DispatcherWorkView';
import { DurablePermissionPrompt } from '../../features/agents/DurablePermissionPrompt';
import { ChatView } from '../../features/agents/chat/ChatView';
import { reduceChatEvent, createChatViewState, foldChatEvents, useChatStore } from '../../stores/chatStore';
import { DISPATCHER_OFF, DISPATCHER_PROJECT_ID } from '../../../shared/dispatcher-types';
import type { Agent, AgentDetailedStatus, SatelliteSnapshot } from '../../../shared/types';
import { CHAT_CONTRACT_VERSION, type ChatEvent, type ChatEventOf } from '../../../shared/chat';
import type { GrantRequest } from '../../../shared/grant-requests';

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
        projectId: opts.projectId,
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
  useNotificationStore.setState({ settings: { enabled: true, permissionNeeded: true, agentIdle: false, agentStopped: false, agentError: false, agentRequestedAttention: false, playSound: false } });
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
  usePendingPermissionStore.setState({ byRequestId: {}, selectedTarget: null });
  useGrantRequestStore.setState({ requests: {}, reviewing: null });
  useHelperDisposeRequestStore.setState({ requests: {}, reviewing: null } as never);
  useHelperStartRequestStore.setState({ requests: {} } as never);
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
  _resetRemoteApprovalsForTesting();
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  usePendingPermissionStore.setState({ byRequestId: {}, selectedTarget: null });
  useGrantRequestStore.setState({ requests: {}, reviewing: null });
  useHelperDisposeRequestStore.setState({ requests: {}, reviewing: null } as never);
  useHelperStartRequestStore.setState({ requests: {} } as never);
  useDispatcherStore.getState().setState(DISPATCHER_OFF);
  useDispatcherDebugStore.setState({ on: false, workOpen: false, debugTarget: null, helpers: [], scribes: [] });
  useDispatcherHelpersStore.setState({ helpers: [], selected: null });
  useRemoteDispatcherSelection.getState().select(null);
  useChatStore.setState({ agents: {}, live: {} } as never);
  _resetRemoteApprovalsForTesting();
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
    chatState = reduceChatEvent(chatState, {
      id: 'ev-1',
      agentId: 'helper-l',
      sessionId: 'sess-1',
      seq: 1,
      ts: NOW,
      type: 'session_started',
      data: { provider: 'claude-code', model: 'sonnet', level: 'default' },
    } as never);
    chatState = reduceChatEvent(chatState, {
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

    chatState = reduceChatEvent(chatState, {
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

    // Positive in-project control: the preserved legacy permission surfaces for helper-r under proj-r
    // so an empty mismatch result below cannot pass accidentally through project filtering.
    const positiveItems = selectRemoteNeedsAttention(
      [sat],
      useRemoteProjectStore.getState().satelliteProjects,
      useRemoteProjectStore.getState().remoteAgents,
      useRemoteProjectStore.getState().remoteAgentDetailedStatus,
      Object.values(usePendingPermissionStore.getState().byRequestId),
    );
    expect(positiveItems.map((i) => [i.agent.id, i.reason, i.requestId])).toEqual([
      [namespacedAgentId('sat-r', 'helper-r'), 'permission', namespacedAgentId('sat-r', 'req-legacy-skew')],
    ]);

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
    ).rejects.toThrow('different computer');
  });

  it('prevents resurrecting stale remote permissions across disconnect/reconnect while preserving valid unrelated attention rows during incomplete catalogs', async () => {
    const nowMs = Date.now();
    const initialSnapshot = makeRemoteSnapshot({
      projectId: 'proj-r',
      projectName: 'Workspace R',
      agents: [
        { id: 'lead-r', name: 'Lead R', status: 'running' },
        { id: 'helper-r', name: 'Shared Helper', status: 'running', parentAgentId: 'lead-r' },
        { id: 'worker-err', name: 'Worker Err', status: 'running' },
      ],
      detailed: {
        'helper-r': { state: 'needs_permission', message: 'Pre-disconnect approval', toolName: 'synthetic_tool', timestamp: nowMs - 15_000 },
        'worker-err': { state: 'tool_error', message: 'Build failed', toolName: 'synthetic_build', timestamp: nowMs },
      },
      pendingPermissions: [
        { requestId: 'req-pre', agentId: 'helper-r', toolName: 'synthetic_tool', message: 'Pre-disconnect approval', remainingMs: 45_000, timeoutMs: 60_000, createdAt: nowMs - 15_000 },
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

  it('traces distinct chatRequestId and queueRequestId end-to-end without double-counting and ignores polled status-only ghosts', async () => {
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
        'helper-l': { state: 'needs_permission', message: 'Synthetic dual-id action', toolName: 'synthetic_tool', timestamp: NOW + 10 },
      },
    }));

    // Controller helper summary still reports stale waiting_permission from its 10s poll, with NO live request.
    const staleCtrlHelper = {
      agentId: 'helper-ctrl-stale',
      name: 'Stale Polled Helper',
      task: 'Already settled task',
      status: { state: 'waiting_permission' as const, since: NOW + 5, taps: 0, pendingTaps: 0 },
    };
    vi.spyOn(window.clubhouse.dispatcher, 'helperSummaries').mockResolvedValue([staleCtrlHelper]);
    useDispatcherHelpersStore.getState().setHelpers([staleCtrlHelper]);

    // Real synthetic dual-ID feed on helper-l: chatStore holds chatRequestId while pendingPermissionStore holds queueRequestId linked to chatRequestId.
    const helperChatEvents: ChatEvent[] = [
      { id: 'e1', agentId: 'helper-l', sessionId: 'sess-dual', seq: 1, ts: NOW, type: 'session_started', data: { provider: 'claude-code', driver: 'claude_stream_json', capabilities: {}, resumed: false } } as unknown as ChatEvent,
      { id: 'e2', agentId: 'helper-l', sessionId: 'sess-dual', seq: 2, ts: NOW + 10, type: 'permission_request', turnId: 't1', data: { requestId: 'chat-dual-1', toolName: 'synthetic_tool', title: 'Synthetic dual-id action', options: [{ optionId: 'allow', kind: 'allow_once', label: 'Allow' }] } } as unknown as ChatEvent,
    ];
    useChatStore.setState((s) => ({
      ...s,
      agents: { 'helper-l': foldChatEvents(undefined, 'helper-l', helperChatEvents) },
      live: { 'helper-l': true },
      loaded: { 'helper-l': true },
    }));
    usePendingPermissionStore.getState().addPending({
      requestId: 'queue-dual-1',
      chatRequestId: 'chat-dual-1',
      agentId: 'helper-l',
      toolName: 'synthetic_tool',
      message: 'Synthetic dual-id action',
      createdAt: NOW + 10,
      timeoutMs: 60_000,
    });

    await renderSidebar(<ChromeSidebar />);

    const needsSection = await screen.findByTestId('needs-you');
    const helperRows = within(needsSection).getAllByTestId('needs-you-row-helper-l');
    // Exactly ONE row across chatStore + pendingPermissionStore + detailedStatus.
    expect(helperRows).toHaveLength(1);
    expect(helperRows[0].getAttribute('data-request-id')).toBe('queue-dual-1');
    expect(helperRows[0].getAttribute('data-chat-request-id')).toBe('chat-dual-1');
    // Stale polled controller helper with no live request produces ZERO ghost rows.
    expect(within(needsSection).queryByTestId('needs-you-row-helper-ctrl-stale')).toBeNull();
  });

  it('passes request identity and reason through NeedsYou selection and routes only the chosen dialog/card', async () => {
    usePendingPermissionStore.setState({
      byRequestId: {
        'queue-a': { requestId: 'queue-a', chatRequestId: 'chat-a', agentId: 'helper-l', toolName: 'tool_a', message: 'Synthetic A', createdAt: NOW + 10, timeoutMs: 60_000 },
        'queue-b': { requestId: 'queue-b', chatRequestId: 'chat-b', agentId: 'helper-l', toolName: 'tool_b', message: 'Synthetic B', createdAt: NOW + 20, timeoutMs: 60_000 },
      },
      selectedTarget: null,
    });
    // Coexisting unrelated grant and dispose requests on the same helper must NOT open when clicking a permission row.
    useGrantRequestStore.getState().add({
      requestId: 'grant-1', kind: 'grant', agentId: 'helper-l', agentName: 'Shared Helper', projectPath: '/tmp/machine-l/ws',
      actions: ['settings.app.write'], where: 'the app', target: { kind: 'app' }, reason: 'Synthetic grant',
      createdAt: new Date(NOW).toISOString(), expiresAt: new Date(NOW + 60_000).toISOString(),
    } as GrantRequest);
    useHelperDisposeRequestStore.getState().add({
      projectPath: '/tmp/machine-l/ws', orchestratorId: 'lead-l', helperId: 'helper-l', helperName: 'Shared Helper',
      checks: { dirty: 0, unpushed: 0, unmerged: 0 }, forceRequested: false,
    }, 'Lead L', NOW + 5);

    await renderSidebar(<ChromeSidebar />);
    const needsSection = await screen.findByTestId('needs-you');
    const rows = within(needsSection).getAllByTestId('needs-you-row-helper-l');
    expect(rows).toHaveLength(2);
    const rowB = rows.find((el) => el.getAttribute('data-request-id') === 'queue-b')!;
    expect(rowB).toBeTruthy();

    await act(async () => { fireEvent.click(rowB); });

    // Only the targeted permission is recorded; neither grant nor dispose dialog opens.
    expect(usePendingPermissionStore.getState().selectedTarget).toMatchObject({
      agentId: 'helper-l',
      requestId: 'queue-b',
      chatRequestId: 'chat-b',
    });
    expect(useGrantRequestStore.getState().reviewing).toBeNull();
    expect(useHelperDisposeRequestStore.getState().reviewing).toBeNull();
    expect(useAgentDetailsStore.getState().focus).toBeNull();
  });

  it('invalidates queued throttled remote hook updates on permission:response, pty:exit, and disconnect so ghosts never resurrect', async () => {
    vi.useFakeTimers();
    let onSatellitesChanged!: (satellites: SatelliteConnection[]) => void;
    let onSatelliteEvent!: (event: { satelliteId: string; type: string; payload: unknown }) => void;

    const initialSnapshot = makeRemoteSnapshot({
      projectId: 'proj-r',
      projectName: 'Workspace R',
      agents: [
        { id: 'lead-r', name: 'Lead R', status: 'running' },
        { id: 'helper-r', name: 'Shared Helper', status: 'running', parentAgentId: 'lead-r' },
      ],
      pendingPermissions: [
        { requestId: 'queue-r1', chatRequestId: 'chat-r1', agentId: 'helper-r', toolName: 'synthetic_tool', message: 'Synthetic R1', remainingMs: 45_000, timeoutMs: 60_000, createdAt: NOW },
      ],
    });
    const connectedSat = makeSatellite('sat-r', 'Machine R', 'connected', initialSnapshot);
    Object.assign(window.clubhouse.annexClient, {
      getSatellites: vi.fn(async () => [connectedSat]),
      onSatellitesChanged: vi.fn((cb: (s: SatelliteConnection[]) => void) => { onSatellitesChanged = cb; return vi.fn(); }),
      onDiscoveredChanged: vi.fn(() => vi.fn()),
      onSatelliteEvent: vi.fn((cb: (e: { satelliteId: string; type: string; payload: unknown }) => void) => { onSatelliteEvent = cb; return vi.fn(); }),
    });

    const stopListener = initAnnexClientListener();
    try {
      await act(async () => { await Promise.resolve(); await Promise.resolve(); });
      const remoteHelperId = namespacedAgentId('sat-r', 'helper-r');

      // 1. Queue a throttled needs_permission hook update, then settle via permission:response before 50ms elapses.
      onSatelliteEvent({
        satelliteId: 'sat-r',
        type: 'hook:event',
        payload: {
          agentId: 'helper-r',
          event: { kind: 'permission_request', toolName: 'synthetic_tool', timestamp: NOW + 10 },
          detailedStatus: { state: 'needs_permission', message: 'Synthetic R1', toolName: 'synthetic_tool', timestamp: NOW + 10 },
        },
      });
      onSatelliteEvent({
        satelliteId: 'sat-r',
        type: 'permission:response',
        payload: { requestId: 'queue-r1', agentId: 'helper-r', decision: 'allow' },
      });
      vi.advanceTimersByTime(100);
      expect(usePendingPermissionStore.getState().byRequestId).toEqual({});
      expect(useRemoteProjectStore.getState().remoteAgentDetailedStatus[remoteHelperId]).toBeUndefined();

      // 2. Queue another throttled needs_permission update, then disconnect before 50ms elapses.
      onSatelliteEvent({
        satelliteId: 'sat-r',
        type: 'hook:event',
        payload: {
          agentId: 'helper-r',
          event: { kind: 'permission_request', toolName: 'synthetic_tool', timestamp: NOW + 20 },
          detailedStatus: { state: 'needs_permission', message: 'Pre-disconnect ghost', toolName: 'synthetic_tool', timestamp: NOW + 20 },
        },
      });
      onSatellitesChanged([makeSatellite('sat-r', 'Machine R', 'disconnected', initialSnapshot)]);
      vi.advanceTimersByTime(100);
      expect(useRemoteProjectStore.getState().remoteAgentDetailedStatus[remoteHelperId]).toBeUndefined();
    } finally {
      stopListener();
    }
  });

  it('retires only turn-owned permissions on turn_ended, renders inline/dock simultaneous and stale requests, and rejects stale clicks with zero replies to live B across session/host changes', async () => {
    // 1. Authoritative turn_ended cleanup in chatStore: retire ONLY matching turnId, preserve other turn & out-of-turn prompts.
    const events: ChatEvent[] = [
      { id: 'c1', agentId: 'h-ctrl', sessionId: 's1', seq: 1, ts: NOW, type: 'session_started', data: { provider: 'claude-code', driver: 'claude_stream_json', capabilities: {}, resumed: false } } as unknown as ChatEvent,
      { id: 'c2', agentId: 'h-ctrl', sessionId: 's1', seq: 2, ts: NOW + 10, type: 'permission_request', data: { requestId: 'chat-out', toolName: 'tool_out', title: 'Out of turn prompt', options: [{ optionId: 'allow', kind: 'allow_once', label: 'Allow' }] } } as unknown as ChatEvent,
      { id: 'c3', agentId: 'h-ctrl', sessionId: 's1', seq: 3, ts: NOW + 20, type: 'turn_started', turnId: 't1', data: { trigger: 'prompt' } } as unknown as ChatEvent,
      { id: 'c4', agentId: 'h-ctrl', sessionId: 's1', seq: 4, ts: NOW + 30, type: 'permission_request', turnId: 't1', data: { requestId: 'chat-a', toolName: 'tool_a', title: 'Synthetic A', options: [{ optionId: 'allow', kind: 'allow_once', label: 'Allow' }, { optionId: 'deny', kind: 'reject_once', label: 'Deny' }] } } as unknown as ChatEvent,
      { id: 'c5', agentId: 'h-ctrl', sessionId: 's1', seq: 5, ts: NOW + 40, type: 'permission_request', turnId: 't2', data: { requestId: 'chat-b', toolName: 'tool_b', title: 'Synthetic B', options: [{ optionId: 'allow', kind: 'allow_once', label: 'Allow' }, { optionId: 'deny', kind: 'reject_once', label: 'Deny' }] } } as unknown as ChatEvent,
    ];
    let folded = foldChatEvents(undefined, 'h-ctrl', events);
    // turn_ended without a turnId proves nothing retired -> all 3 remain active.
    folded = reduceChatEvent(folded, { id: 'c6', agentId: 'h-ctrl', sessionId: 's1', seq: 6, ts: NOW + 50, type: 'turn_ended', data: { stopReason: 'end_turn' } } as unknown as ChatEvent);
    expect(folded.pendingPermissions.map((p) => p.requestId)).toEqual(['chat-out', 'chat-a', 'chat-b']);
    expect(folded.state).toBe('waiting_permission');

    // turn_ended with turnId 't1' retires ONLY chat-a; chat-out and chat-b remain active.
    folded = reduceChatEvent(folded, { id: 'c7', agentId: 'h-ctrl', sessionId: 's1', seq: 7, ts: NOW + 60, type: 'turn_ended', turnId: 't1', data: { stopReason: 'cancelled' } } as unknown as ChatEvent);
    expect(folded.pendingPermissions.map((p) => p.requestId)).toEqual(['chat-out', 'chat-b']);
    expect(folded.state).toBe('waiting_permission');

    // 2. Simultaneous + stale inline/dock rendering and stale-click regression in DispatcherHelperView.
    const respondSpy = vi.fn(async () => {});
    const liveTwo = foldChatEvents(undefined, 'h-ctrl', [
      { id: 'd1', agentId: 'h-ctrl', sessionId: 's1', seq: 1, ts: NOW, type: 'session_started', data: { provider: 'claude-code', driver: 'claude_stream_json', capabilities: {}, resumed: false } } as unknown as ChatEvent,
      { id: 'd2', agentId: 'h-ctrl', sessionId: 's1', seq: 2, ts: NOW + 10, type: 'permission_request', turnId: 't1', data: { requestId: 'chat-a', toolName: 'tool_a', title: 'Synthetic A', options: [{ optionId: 'allow', kind: 'allow_once', label: 'Allow' }] } } as unknown as ChatEvent,
      { id: 'd3', agentId: 'h-ctrl', sessionId: 's1', seq: 3, ts: NOW + 20, type: 'permission_request', turnId: 't1', data: { requestId: 'chat-b', toolName: 'tool_b', title: 'Synthetic B', options: [{ optionId: 'allow', kind: 'allow_once', label: 'Allow' }] } } as unknown as ChatEvent,
    ]);
    useChatStore.setState({
      agents: { 'h-ctrl': liveTwo },
      live: { 'h-ctrl': true },
      loaded: { 'h-ctrl': true },
      loading: {},
      partial: {},
      respondPermission: respondSpy as unknown as ReturnType<typeof useChatStore.getState>['respondPermission'],
    });
    useDispatcherHelpersStore.setState({
      helpers: [{ agentId: 'h-ctrl', name: 'Ctrl Helper', task: 'Synthetic task', status: { state: 'waiting_permission', since: NOW, taps: 0, pendingTaps: 0 } }],
    });
    usePendingPermissionStore.getState().selectTarget({ agentId: 'h-ctrl', requestId: 'queue-b', chatRequestId: 'chat-b' });

    render(<DispatcherHelperView agentId="h-ctrl" />);
    const dock = screen.getByTestId('dispatcher-helper-permission');
    expect(within(dock).getByTestId('dispatcher-helper-permission-nav')).toHaveTextContent('2 pending; showing 2 of 2');
    expect(within(dock).getByTestId('chat-permission')).toHaveAttribute('data-request-id', 'chat-b');

    // Switch back to request A, capture A's Allow button, then resolve A leaving B live.
    fireEvent.click(within(dock).getByRole('button', { name: 'Previous request' }));
    expect(within(dock).getByTestId('chat-permission')).toHaveAttribute('data-request-id', 'chat-a');
    const staleAllowA = within(dock).getByRole('button', { name: /Allow/ });

    // Inline rows show "Waiting for approval" while live, then "allow" / no action after resolution.
    const inlineRows = screen.getAllByTestId('chat-inline-approval');
    expect(inlineRows).toHaveLength(2);
    expect(inlineRows[0]).toHaveTextContent('Waiting for approval');

    act(() => {
      useChatStore.getState().applyEvent({
        id: 'd4', agentId: 'h-ctrl', sessionId: 's1', seq: 4, ts: NOW + 30,
        type: 'permission_resolved', data: { requestId: 'chat-a', optionId: 'allow', decision: 'allow', by: 'user' },
      } as unknown as ChatEvent);
    });
    expect(within(dock).getByTestId('chat-permission')).toHaveAttribute('data-request-id', 'chat-b');
    await waitFor(() => {
      expect(screen.getAllByTestId('chat-inline-approval')[0]).toHaveTextContent('allow');
    });
    expect(within(screen.getAllByTestId('chat-inline-approval')[0]).queryByRole('button', { name: 'Answer here' })).toBeNull();

    // Invoke A's previously rendered Allow button -> ZERO replies to B!
    fireEvent.click(staleAllowA, { detail: 1 });
    await act(async () => { await Promise.resolve(); });
    expect(respondSpy).not.toHaveBeenCalled();

    // 3. Stale-click regression on ChatView across session replacement (s1 -> s2) with B still live.
    cleanup();
    const helperAgent = makeAgent('helper-l', 'proj-l', { name: 'Shared Helper', parentAgentId: 'lead-l' });
    useChatStore.setState({
      agents: { 'helper-l': { ...liveTwo, agentId: 'helper-l' } },
      live: { 'helper-l': true },
      loaded: { 'helper-l': true },
      loading: {},
      partial: {},
      respondPermission: respondSpy as unknown as ReturnType<typeof useChatStore.getState>['respondPermission'],
    });
    usePendingPermissionStore.getState().selectTarget({ agentId: 'helper-l', requestId: 'queue-a', chatRequestId: 'chat-a' });
    await act(async () => { render(<ChatView agent={helperAgent} />); });
    const pinned = screen.getByTestId('chat-pinned-approval');
    expect(within(pinned).getByTestId('chat-permission')).toHaveAttribute('data-request-id', 'chat-a');
    const chatStaleAllowA = within(pinned).getByRole('button', { name: /Allow/ });

    // Replace session s1 -> s2 with B live in s2, then invoke s1's previously rendered A button -> ZERO replies!
    act(() => {
      useChatStore.getState().applyEvent({
        id: 's2-1', agentId: 'helper-l', sessionId: 's2', seq: 1, ts: NOW + 100,
        type: 'session_started', data: { provider: 'claude-code', driver: 'claude_stream_json', capabilities: {}, resumed: false },
      } as unknown as ChatEvent);
      useChatStore.getState().applyEvent({
        id: 's2-2', agentId: 'helper-l', sessionId: 's2', seq: 2, ts: NOW + 110,
        type: 'permission_request', data: { requestId: 'chat-b', toolName: 'tool_b', title: 'Session 2 B', options: [{ optionId: 'allow', kind: 'allow_once', label: 'Allow' }] },
      } as unknown as ChatEvent);
    });
    fireEvent.click(chatStaleAllowA, { detail: 1 });
    await act(async () => { await Promise.resolve(); });
    expect(respondSpy).not.toHaveBeenCalled();

    // 4. Stale-click regression on DurablePermissionPrompt across resolve and host replacement.
    cleanup();
    const resolveLocalSpy = vi.spyOn(window.clubhouse.agent, 'resolvePendingPermission').mockResolvedValue({ status: 'resolved' });
    const resolveRemoteSpy = vi.spyOn(window.clubhouse.annexClient, 'respondPermission').mockResolvedValue({ status: 'resolved' });
    usePendingPermissionStore.setState({
      byRequestId: {
        'queue-a': { requestId: 'queue-a', agentId: 'helper-l', toolName: 'tool_a', message: 'Synthetic A', createdAt: NOW + 10, timeoutMs: 60_000 },
        'queue-b': { requestId: 'queue-b', agentId: 'helper-l', toolName: 'tool_b', message: 'Synthetic B', createdAt: NOW + 20, timeoutMs: 60_000 },
      },
      selectedTarget: null,
    });
    const { rerender } = render(<DurablePermissionPrompt agentId="helper-l" />);
    expect(screen.getByTestId('durable-permission-prompt')).toHaveAttribute('data-request-id', 'queue-a');
    const durableStaleApproveA = screen.getByTestId('durable-permission-approve');

    // Remove queue-a leaving queue-b live, then invoke A's previously rendered button -> ZERO replies to B!
    act(() => {
      usePendingPermissionStore.getState().removePending('queue-a');
    });
    expect(screen.getByTestId('durable-permission-prompt')).toHaveAttribute('data-request-id', 'queue-b');
    fireEvent.click(durableStaleApproveA);
    await act(async () => { await Promise.resolve(); });
    expect(resolveLocalSpy).not.toHaveBeenCalled();

    // Host replacement (local helper-l -> remote sat-r helper-l with live remote request B): stale local button sends ZERO replies to remote host!
    const remoteHelperId = namespacedAgentId('sat-r', 'helper-l');
    const remoteReqB = namespacedAgentId('sat-r', 'queue-b');
    act(() => {
      usePendingPermissionStore.getState().addPending({
        requestId: remoteReqB, agentId: remoteHelperId, toolName: 'tool_b', message: 'Remote B', createdAt: NOW + 30, timeoutMs: 60_000,
      });
    });
    const localApproveB = screen.getByTestId('durable-permission-approve');
    rerender(<DurablePermissionPrompt agentId={remoteHelperId} />);
    expect(screen.getByTestId('durable-permission-prompt')).toHaveAttribute('data-request-id', remoteReqB);
    act(() => {
      usePendingPermissionStore.getState().removePending('queue-b');
      fireEvent.click(localApproveB);
    });
    await expect(usePendingPermissionStore.getState().resolve('helper-l', 'queue-b', 'allow')).resolves.toEqual({ status: 'rejected', reason: 'not_found' });
    await act(async () => { await Promise.resolve(); });
    expect(resolveLocalSpy).not.toHaveBeenCalled();
    expect(resolveRemoteSpy).not.toHaveBeenCalled();
  });

  it('routes mixed modern, unlinked legacy queue and uncovered chat requests without hiding cards or crossing sources (#5261)', async () => {
    const helperAgent = makeAgent('helper-mix', 'proj-l', { name: 'Mixed Helper', parentAgentId: 'lead-l' });
    const leadAgent = makeAgent('lead-l', 'proj-l', { name: 'Lead L' });
    const respondSpy = vi.fn(async () => {});
    const resolveLocalSpy = vi.spyOn(window.clubhouse.agent, 'resolvePendingPermission').mockResolvedValue({ status: 'resolved' });

    const chatState = foldChatEvents(undefined, 'helper-mix', [
      { id: 'm1', agentId: 'helper-mix', sessionId: 's1', seq: 1, ts: NOW, type: 'session_started', data: { provider: 'claude-code', driver: 'claude_stream_json', capabilities: {}, resumed: false } } as unknown as ChatEvent,
      { id: 'm2', agentId: 'helper-mix', sessionId: 's1', seq: 2, ts: NOW + 10, type: 'permission_request', turnId: 't1', data: { requestId: 'chat-m', toolName: 'tool_m', title: 'Modern mirrored', options: [{ optionId: 'allow', kind: 'allow_once', label: 'Allow' }] } } as unknown as ChatEvent,
      { id: 'm3', agentId: 'helper-mix', sessionId: 's1', seq: 3, ts: NOW + 30, type: 'permission_request', turnId: 't1', data: { requestId: 'chat-2', toolName: 'tool_c', title: 'Uncovered chat', options: [{ optionId: 'allow', kind: 'allow_once', label: 'Allow' }] } } as unknown as ChatEvent,
    ]);

    useProjectStore.setState({ projects: [{ id: 'proj-l', name: 'Workspace L', path: '/tmp/machine-l/ws' }] as never, activeProjectId: 'proj-l' });
    useAgentStore.setState({
      agents: { 'lead-l': leadAgent, 'helper-mix': helperAgent },
      agentDetailedStatus: {},
      activeAgentId: 'lead-l',
    });
    useChatStore.setState({
      agents: { 'helper-mix': chatState },
      live: { 'helper-mix': true },
      loaded: { 'helper-mix': true },
      loading: {},
      partial: {},
      respondPermission: respondSpy as unknown as ReturnType<typeof useChatStore.getState>['respondPermission'],
    });
    usePendingPermissionStore.setState({
      byRequestId: {
        'queue-m': { requestId: 'queue-m', chatRequestId: 'chat-m', agentId: 'helper-mix', toolName: 'tool_m', message: 'Modern mirrored', createdAt: NOW + 10, timeoutMs: 60_000 },
        'queue-legacy': { requestId: 'queue-legacy', agentId: 'helper-mix', toolName: 'tool_h', message: 'Legacy hook', createdAt: NOW + 20, timeoutMs: 60_000 },
      },
      selectedTarget: null,
    });

    await act(async () => { render(<ChromeSidebar />); });
    const rows = within(screen.getByTestId('needs-you')).getAllByTestId('needs-you-row-helper-mix');
    expect(rows).toHaveLength(3);
    expect(rows.map((r) => [r.getAttribute('data-request-id'), r.getAttribute('data-chat-request-id'), r.getAttribute('data-request-source'), r.getAttribute('data-unlinked-queue')])).toEqual([
      ['queue-m', 'chat-m', 'chat', null],
      ['queue-legacy', null, 'queue', 'true'],
      ['chat-2', 'chat-2', 'chat', null],
    ]);

    // Selecting the unlinked queue row records source: 'queue' without inventing a chatRequestId.
    await act(async () => { fireEvent.click(rows[1]); });
    expect(usePendingPermissionStore.getState().selectedTarget).toMatchObject({
      agentId: 'helper-mix',
      requestId: 'queue-legacy',
      chatRequestId: undefined,
      source: 'queue',
      unlinkedQueueSource: true,
    });

    // ChatView renders QueuePermissionCard with unlinked note AND keeps chat PermissionCard intact.
    cleanup();
    await act(async () => { render(<ChatView agent={helperAgent} />); });
    expect(screen.getByTestId('queue-permission-card')).toHaveAttribute('data-request-id', 'queue-legacy');
    expect(screen.getByTestId('unlinked-permission-note')).toBeInTheDocument();
    expect(within(screen.getByTestId('chat-pinned-approval')).getByTestId('chat-permission')).toHaveAttribute('data-request-id', 'chat-m');

    // Stale tap on retired queue-legacy sends 0 replies to remaining live queue or chat prompts.
    const staleQueueApprove = screen.getByTestId('queue-permission-approve');
    act(() => {
      usePendingPermissionStore.getState().addPending({
        requestId: 'queue-legacy-b', agentId: 'helper-mix', toolName: 'tool_h2', message: 'Legacy hook B', createdAt: NOW + 25, timeoutMs: 60_000,
      });
      usePendingPermissionStore.getState().removePending('queue-legacy');
    });
    fireEvent.click(staleQueueApprove);
    await act(async () => { await Promise.resolve(); });
    expect(resolveLocalSpy).not.toHaveBeenCalled();
    expect(respondSpy).not.toHaveBeenCalled();

    // DispatcherHelperView routes queue-legacy-b to QueuePermissionCard (pendingPermissionStore.resolve ONLY) while preserving chat-2.
    cleanup();
    useDispatcherHelpersStore.setState({
      helpers: [{ agentId: 'helper-mix', name: 'Mixed Helper', task: 'Synthetic task', status: { state: 'waiting_permission', since: NOW, taps: 0, pendingTaps: 0 } }],
    });
    usePendingPermissionStore.getState().selectTarget({ agentId: 'helper-mix', requestId: 'queue-legacy-b', source: 'queue', unlinkedQueueSource: true });
    render(<DispatcherHelperView agentId="helper-mix" />);
    const helperDock = screen.getByTestId('dispatcher-helper-permission');
    expect(within(helperDock).getByTestId('queue-permission-card')).toHaveAttribute('data-request-id', 'queue-legacy-b');
    expect(within(helperDock).getByTestId('unlinked-permission-note')).toBeInTheDocument();
    expect(within(helperDock).getByTestId('chat-permission')).toBeInTheDocument();

    fireEvent.click(within(helperDock).getByTestId('queue-permission-approve'));
    await act(async () => { await Promise.resolve(); });
    expect(resolveLocalSpy).toHaveBeenCalledWith('helper-mix', 'queue-legacy-b', 'allow');
    expect(respondSpy).not.toHaveBeenCalled();
  });

  it('enforces full-preview digest review, live click-time revalidation and same-tick double-click protection on QueuePermissionCard (#5261)', async () => {
    const remoteHelperId = namespacedAgentId('sat-r', 'helper-r');
    const remoteReqId = namespacedAgentId('sat-r', 'queue-trunc');
    const remoteHelper = makeAgent(remoteHelperId, namespacedProjectId('sat-r', 'proj-r'), { name: 'Remote Helper', parentAgentId: namespacedAgentId('sat-r', 'lead-r') });
    const respondChatSpy = vi.fn(async () => {});
    const resolveLocalSpy = vi.spyOn(window.clubhouse.agent, 'resolvePendingPermission').mockResolvedValue({ status: 'resolved' });
    const resolveRemoteSpy = vi.spyOn(window.clubhouse.annexClient, 'respondPermission').mockResolvedValue({ status: 'resolved' });
    let finishFetch!: (value: unknown) => void;
    const chatPageSpy = vi.spyOn(window.clubhouse.annexClient, 'chatPage').mockImplementation(
      () => new Promise((resolve) => { finishFetch = resolve; }),
    );

    const initialPerm = {
      requestId: remoteReqId,
      agentId: remoteHelperId,
      toolName: 'synthetic_tool',
      toolInput: { command: 'preview-v1' },
      toolInputTruncated: { originalBytes: 2_000_000 },
      message: 'Truncated remote hook',
      createdAt: NOW + 10,
      timeoutMs: 60_000,
    };

    useChatStore.setState({
      agents: { [remoteHelperId]: { ...createChatViewState(remoteHelperId), sessionId: 's-remote' } },
      live: { [remoteHelperId]: true },
      loaded: { [remoteHelperId]: true },
      loading: {},
      partial: {},
      respondPermission: respondChatSpy as unknown as ReturnType<typeof useChatStore.getState>['respondPermission'],
    });
    usePendingPermissionStore.setState({
      byRequestId: { [remoteReqId]: initialPerm },
      selectedTarget: { agentId: remoteHelperId, requestId: remoteReqId, source: 'queue', nonce: 1 },
    });

    await act(async () => { render(<ChatView agent={remoteHelper} />); });
    expect(screen.getByTestId('queue-permission-card')).toHaveAttribute('data-request-id', remoteReqId);
    expect(screen.getByTestId('queue-permission-approve')).toBeDisabled();
    expect(chatPageSpy).toHaveBeenCalledWith('sat-r', 'helper-r', { permissionRequestId: 'queue-trunc' });
    expect(resolveRemoteSpy).not.toHaveBeenCalled();

    // Complete v1 full preview -> Approve enabled; same-content refresh with drifted createdAt keeps preview without refetch.
    await act(async () => finishFetch({
      request: { ...initialPerm, agentId: 'helper-r', requestId: 'queue-trunc', toolInput: { command: 'complete-v1' } },
      digest: 'sha256:v1',
    }));
    expect(screen.getByTestId('queue-permission-approve')).toBeEnabled();
    act(() => {
      usePendingPermissionStore.getState().hydrateRemote('sat-r', [{ ...initialPerm, createdAt: initialPerm.createdAt + 400 }]);
    });
    expect(chatPageSpy).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('queue-permission-approve')).toBeEnabled();
    const staleApproveV1 = screen.getByTestId('queue-permission-approve');

    // Mutate live entry before click (content + truncation bytes changed) -> click sends ZERO IPC calls.
    const updatedPerm = {
      ...initialPerm,
      toolInput: { command: 'preview-v2' },
      toolInputTruncated: { originalBytes: 2_400_000 },
    };
    act(() => {
      usePendingPermissionStore.getState().addPending(updatedPerm);
      fireEvent.click(staleApproveV1);
    });
    await act(async () => { await Promise.resolve(); });
    expect(resolveRemoteSpy).not.toHaveBeenCalled();
    expect(resolveLocalSpy).not.toHaveBeenCalled();
    expect(respondChatSpy).not.toHaveBeenCalled();

    // Re-fetched v2 preview enables Approve; same-tick double-click sends ONCE with exact current digest sha256:v2.
    expect(chatPageSpy).toHaveBeenCalledTimes(2);
    expect(screen.getByTestId('queue-permission-approve')).toBeDisabled();
    await act(async () => finishFetch({
      request: { ...updatedPerm, agentId: 'helper-r', requestId: 'queue-trunc', toolInput: { command: 'complete-v2' } },
      digest: 'sha256:v2',
    }));
    fireEvent.click(screen.getByText('Show complete input'));
    expect(screen.getByText(/complete-v2/)).toBeInTheDocument();

    let releaseRemote!: (v: { status: 'resolved' }) => void;
    resolveRemoteSpy.mockImplementation(() => new Promise((r) => { releaseRemote = r; }));
    const approveV2 = screen.getByTestId('queue-permission-approve');
    act(() => {
      fireEvent.click(approveV2);
      fireEvent.click(approveV2);
    });
    expect(resolveRemoteSpy).toHaveBeenCalledTimes(1);
    expect(resolveRemoteSpy).toHaveBeenCalledWith('sat-r', 'helper-r', 'queue-trunc', 'allow', 'sha256:v2');
    expect(resolveLocalSpy).not.toHaveBeenCalled();
    expect(respondChatSpy).not.toHaveBeenCalled();
    await act(async () => { releaseRemote({ status: 'resolved' }); });

    // Route change before click (live entry gains chatRequestId) -> QueuePermissionCard refuses with 0 IPC calls.
    cleanup();
    const localHelper = makeAgent('helper-route', 'proj-l', { name: 'Route Helper', parentAgentId: 'lead-l' });
    const routePerm = {
      requestId: 'queue-route-1',
      agentId: 'helper-route',
      toolName: 'synthetic_tool',
      message: 'Unlinked initially',
      createdAt: NOW + 40,
      timeoutMs: 60_000,
    };
    useChatStore.setState({
      agents: { 'helper-route': { ...createChatViewState('helper-route'), sessionId: 's-route' } },
      live: { 'helper-route': true },
      loaded: { 'helper-route': true },
      loading: {},
      partial: {},
      respondPermission: respondChatSpy as unknown as ReturnType<typeof useChatStore.getState>['respondPermission'],
    });
    usePendingPermissionStore.setState({
      byRequestId: { 'queue-route-1': routePerm },
      selectedTarget: { agentId: 'helper-route', requestId: 'queue-route-1', source: 'queue', nonce: 2 },
    });
    await act(async () => { render(<ChatView agent={localHelper} />); });
    const staleRouteApprove = screen.getByTestId('queue-permission-approve');
    act(() => {
      usePendingPermissionStore.getState().addPending({ ...routePerm, chatRequestId: 'chat-linked-1' });
      fireEvent.click(staleRouteApprove);
    });
    await act(async () => { await Promise.resolve(); });
    expect(resolveLocalSpy).not.toHaveBeenCalled();
    expect(respondChatSpy).not.toHaveBeenCalled();
  });
});

describe('Needs you selection is consumed once after its request hydrates (#5261)', () => {
  function queue(letter: string, index: number, chat = false, agentId = 'helper-l') {
    return {
      requestId: `queue-${letter}`, agentId, toolName: `tool_${letter}`, message: `Request ${letter}`,
      createdAt: Date.now() + index, timeoutMs: 110_000,
      ...(chat ? { chatRequestId: `chat-${letter}` } : {}),
    };
  }
  function event(letter: string, index: number): ChatEventOf<'permission_request'> {
    return {
      v: CHAT_CONTRACT_VERSION, agentId: 'helper-l', sessionId: 'selection-session', seq: index + 2, ts: NOW + index,
      type: 'permission_request', data: {
        requestId: `chat-${letter}`, toolName: `tool_${letter}`, title: `Request ${letter}`,
        options: [{ optionId: 'allow', kind: 'allow_once', label: 'Allow' }],
      },
    };
  }
  function seedChat(letters: string[]) {
    const state = foldChatEvents(undefined, 'helper-l', [
      { id: 'selection-start', agentId: 'helper-l', sessionId: 'selection-session', seq: 1, ts: NOW,
        type: 'session_started', data: { provider: 'claude-code', driver: 'claude_stream_json', capabilities: {}, resumed: false } } as unknown as ChatEvent,
      ...letters.map(event),
    ]);
    const respond = vi.fn(async () => {});
    useChatStore.setState({
      agents: { 'helper-l': state }, live: { 'helper-l': true }, loaded: { 'helper-l': true }, loading: {}, partial: {},
      respondPermission: respond as unknown as ReturnType<typeof useChatStore.getState>['respondPermission'],
    });
    useDispatcherHelpersStore.setState({
      helpers: [{ agentId: 'helper-l', name: 'Shared Helper', task: 'Selection test', status: { state: 'waiting_permission', since: NOW, taps: 0, pendingTaps: 0 } }],
    });
    return respond;
  }
  async function clickNeedsB() {
    const rows = within(screen.getByTestId('needs-you')).getAllByTestId('needs-you-row-helper-l');
    const row = rows.find((item) => item.getAttribute('data-request-id') === 'queue-b');
    expect(row).toBeTruthy();
    await act(async () => { fireEvent.click(row!); });
  }

  it('preserves terminal Previous selection after same-agent, other-agent and satellite updates, and answers A', async () => {
    const resolve = vi.spyOn(window.clubhouse.agent, 'resolvePendingPermission').mockResolvedValue({ status: 'resolved' });
    usePendingPermissionStore.getState().hydrate([queue('a', 0), queue('b', 1)]);
    await renderSidebar(<><ChromeSidebar /><DurablePermissionPrompt agentId="helper-l" /></>);
    await clickNeedsB();
    expect(screen.getByTestId('durable-permission-prompt')).toHaveAttribute('data-request-id', 'queue-b');
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Previous request' })); });
    act(() => {
      usePendingPermissionStore.getState().addPending(queue('c', 2));
      usePendingPermissionStore.getState().addPending(queue('other', 3, false, 'lead-l'));
      usePendingPermissionStore.getState().hydrateRemote('other-host', []);
    });
    expect(screen.getByTestId('durable-permission-prompt')).toHaveAttribute('data-request-id', 'queue-a');
    // Clearing the target does not recycle the nonce consumed by this view.
    act(() => { usePendingPermissionStore.getState().selectTarget(null); });
    await clickNeedsB();
    expect(screen.getByTestId('durable-permission-prompt')).toHaveAttribute('data-request-id', 'queue-b');
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Previous request' })); });
    await act(async () => { fireEvent.click(screen.getByTestId('durable-permission-approve')); });
    expect(resolve).toHaveBeenCalledExactlyOnceWith('helper-l', 'queue-a', 'allow');
  });

  it('waits for terminal hydration, does not reuse a resolved target, and requires a new deliberate selection', async () => {
    usePendingPermissionStore.getState().hydrate([queue('a', 0)]);
    usePendingPermissionStore.getState().selectTarget({ agentId: 'helper-l', source: 'queue', requestId: 'queue-b' });
    await renderSidebar(<DurablePermissionPrompt agentId="helper-l" />);
    expect(screen.getByTestId('durable-permission-prompt')).toHaveAttribute('data-request-id', 'queue-a');
    act(() => { usePendingPermissionStore.getState().addPending(queue('b', 1)); });
    expect(screen.getByTestId('durable-permission-prompt')).toHaveAttribute('data-request-id', 'queue-b');
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Previous request' })); });
    act(() => {
      usePendingPermissionStore.getState().removePending('queue-b');
      usePendingPermissionStore.getState().addPending(queue('b', 1));
    });
    expect(screen.getByTestId('durable-permission-prompt')).toHaveAttribute('data-request-id', 'queue-a');
    act(() => {
      usePendingPermissionStore.getState().selectTarget({ agentId: namespacedAgentId('other-host', 'helper-l'), source: 'queue', requestId: 'queue-b' });
    });
    expect(screen.getByTestId('durable-permission-prompt')).toHaveAttribute('data-request-id', 'queue-a');
    act(() => { usePendingPermissionStore.getState().selectTarget({ agentId: 'helper-l', source: 'queue', requestId: 'queue-b' }); });
    expect(screen.getByTestId('durable-permission-prompt')).toHaveAttribute('data-request-id', 'queue-b');
  });

  for (const surface of ['terminal', 'chat', 'dispatcher'] as const) {
    it(`${surface} lets manual C supersede an absent target B, while a fresh target still selects B`, async () => {
      const respond = seedChat(['a', 'c']);
      const resolve = vi.spyOn(window.clubhouse.agent, 'resolvePendingPermission').mockResolvedValue({ status: 'resolved' });
      if (surface === 'terminal') usePendingPermissionStore.getState().hydrate([queue('a', 0), queue('c', 2)]);
      const target = { agentId: 'helper-l', source: surface === 'terminal' ? 'queue' as const : 'chat' as const,
        ...(surface === 'terminal' ? { requestId: 'queue-b' } : { chatRequestId: 'chat-b' }) };
      usePendingPermissionStore.getState().selectTarget(target);
      await renderSidebar(surface === 'terminal' ? <DurablePermissionPrompt agentId="helper-l" />
        : surface === 'chat' ? <ChatView agent={makeAgent('helper-l', 'proj-l', { parentAgentId: 'lead-l' })} />
          : <DispatcherHelperView agentId="helper-l" />);
      const dock = () => screen.getByTestId(surface === 'terminal' ? 'durable-permission-prompt'
        : surface === 'chat' ? 'chat-pinned-approval' : 'dispatcher-helper-permission');
      const request = () => surface === 'terminal' ? dock() : within(dock()).getByTestId('chat-permission');
      await act(async () => { fireEvent.click(within(dock()).getByRole('button', { name: 'Next request' })); });
      act(() => {
        if (surface === 'terminal') usePendingPermissionStore.getState().addPending(queue('b', 1));
        else useChatStore.getState().applyEvent(event('b', 2));
      });
      expect(request()).toHaveAttribute('data-request-id', surface === 'terminal' ? 'queue-c' : 'chat-c');
      await act(async () => { fireEvent.click(surface === 'terminal' ? screen.getByTestId('durable-permission-approve')
        : within(request()).getByRole('button', { name: /Allow/ })); });
      if (surface === 'terminal') expect(resolve).toHaveBeenCalledExactlyOnceWith('helper-l', 'queue-c', 'allow');
      else expect(respond).toHaveBeenCalledExactlyOnceWith('helper-l', 'chat-c', 'allow', undefined);
      act(() => { usePendingPermissionStore.getState().selectTarget(target); });
      expect(request()).toHaveAttribute('data-request-id', surface === 'terminal' ? 'queue-b' : 'chat-b');
    });

    it(`${surface} keeps an initially hydrated target through StrictMode effect replay`, async () => {
      seedChat(['a', 'b']);
      usePendingPermissionStore.getState().hydrate([queue('a', 0), queue('b', 1)]);
      usePendingPermissionStore.getState().selectTarget({
        agentId: 'helper-l', source: surface === 'terminal' ? 'queue' : 'chat',
        ...(surface === 'terminal' ? { requestId: 'queue-b' } : { chatRequestId: 'chat-b' }),
      });
      await renderSidebar(<React.StrictMode>{surface === 'terminal' ? <DurablePermissionPrompt agentId="helper-l" />
        : surface === 'chat' ? <ChatView agent={makeAgent('helper-l', 'proj-l', { parentAgentId: 'lead-l' })} />
          : <DispatcherHelperView agentId="helper-l" />}</React.StrictMode>);
      if (surface === 'terminal') {
        expect(screen.getByTestId('durable-permission-prompt')).toHaveAttribute('data-request-id', 'queue-b');
      } else {
        const pinned = screen.getByTestId(surface === 'chat' ? 'chat-pinned-approval' : 'dispatcher-helper-permission');
        expect(within(pinned).getByTestId('chat-permission')).toHaveAttribute('data-request-id', 'chat-b');
      }
    });
  }

  for (const surface of ['chat', 'dispatcher'] as const) {
    const view = () => surface === 'chat'
      ? <ChatView agent={makeAgent('helper-l', 'proj-l', { parentAgentId: 'lead-l' })} />
      : <DispatcherHelperView agentId="helper-l" />;
    const dock = () => screen.getByTestId(surface === 'chat' ? 'chat-pinned-approval' : 'dispatcher-helper-permission');
    const selected = () => within(dock()).getByTestId('chat-permission');

    it(`${surface} retains selected queue B through first transcript hydration but resets a real session replacement`, async () => {
      seedChat([]);
      useChatStore.setState({ agents: {} });
      const resolve = vi.spyOn(window.clubhouse.agent, 'resolvePendingPermission').mockResolvedValue({ status: 'resolved' });
      usePendingPermissionStore.getState().hydrate([queue('a', 0), queue('b', 1)]);
      usePendingPermissionStore.getState().selectTarget({ agentId: 'helper-l', source: 'queue', requestId: 'queue-b' });
      await renderSidebar(view());
      expect(screen.getByTestId('queue-permission-card')).toHaveAttribute('data-request-id', 'queue-b');
      const start = (sessionId: string) => useChatStore.getState().applyEvent({
        id: `start-${sessionId}`, agentId: 'helper-l', sessionId, seq: 1, ts: NOW,
        type: 'session_started', data: { provider: 'claude-code', driver: 'claude_stream_json', capabilities: {}, resumed: false },
      } as unknown as ChatEvent);
      act(() => { start('hydration-first'); });
      expect(screen.getByTestId('queue-permission-card')).toHaveAttribute('data-request-id', 'queue-b');
      await act(async () => { fireEvent.click(screen.getByTestId('queue-permission-approve')); });
      expect(resolve).toHaveBeenCalledExactlyOnceWith('helper-l', 'queue-b', 'allow');
      act(() => {
        usePendingPermissionStore.getState().addPending(queue('b', 1));
        usePendingPermissionStore.getState().selectTarget({ agentId: 'helper-l', source: 'queue', requestId: 'queue-b' });
      });
      expect(screen.getByTestId('queue-permission-card')).toHaveAttribute('data-request-id', 'queue-b');
      act(() => { start('hydration-replacement'); });
      expect(screen.getByTestId('queue-permission-card')).toHaveAttribute('data-request-id', 'queue-a');
    });

    it(`${surface} keeps A after opening B from Needs you, navigating Previous, and adding C; a deliberate answer addresses A`, async () => {
      const respond = seedChat(['a', 'b']);
      usePendingPermissionStore.getState().hydrate([queue('a', 0, true), queue('b', 1, true)]);
      await renderSidebar(<><ChromeSidebar />{view()}</>);
      await clickNeedsB();
      expect(selected()).toHaveAttribute('data-request-id', 'chat-b');
      await act(async () => { fireEvent.click(within(dock()).getByRole('button', { name: 'Previous request' })); });
      act(() => {
        useChatStore.getState().applyEvent(event('c', 2));
        useChatStore.getState().applyEvent({ id: 'unrelated-turn-end', agentId: 'helper-l', sessionId: 'selection-session', seq: 5, ts: NOW + 3,
          type: 'turn_ended', turnId: 'other-turn', data: { stopReason: 'end_turn' } } as unknown as ChatEvent);
        usePendingPermissionStore.getState().addPending(queue('c', 2, true));
        usePendingPermissionStore.getState().hydrateRemote('unrelated-host', []);
      });
      expect(selected()).toHaveAttribute('data-request-id', 'chat-a');
      await clickNeedsB();
      expect(selected()).toHaveAttribute('data-request-id', 'chat-b');
      await act(async () => { fireEvent.click(within(dock()).getByRole('button', { name: 'Previous request' })); });
      await act(async () => { fireEvent.click(within(selected()).getByRole('button', { name: /Allow/ })); });
      expect(respond).toHaveBeenCalledExactlyOnceWith('helper-l', 'chat-a', 'allow', undefined);
    });

    it(`${surface} consumes the target only after late hydration and ignores a target for another host`, async () => {
      seedChat(['a']);
      usePendingPermissionStore.getState().selectTarget({ agentId: 'helper-l', source: 'chat', chatRequestId: 'chat-b' });
      await renderSidebar(view());
      expect(selected()).toHaveAttribute('data-request-id', 'chat-a');
      act(() => { useChatStore.getState().applyEvent(event('b', 1)); });
      expect(selected()).toHaveAttribute('data-request-id', 'chat-b');
      await act(async () => { fireEvent.click(within(dock()).getByRole('button', { name: 'Previous request' })); });
      act(() => {
        useChatStore.getState().applyEvent({ id: 'selection-b-resolved', agentId: 'helper-l', sessionId: 'selection-session', seq: 4, ts: NOW + 2,
          type: 'permission_resolved', data: { requestId: 'chat-b', decision: 'allow', by: 'user' } } as unknown as ChatEvent);
        useChatStore.getState().applyEvent(event('b', 3));
      });
      expect(selected()).toHaveAttribute('data-request-id', 'chat-a');
      act(() => {
        usePendingPermissionStore.getState().selectTarget({ agentId: namespacedAgentId('other-host', 'helper-l'), source: 'chat', chatRequestId: 'chat-b' });
        useChatStore.getState().applyEvent(event('c', 4));
      });
      expect(selected()).toHaveAttribute('data-request-id', 'chat-a');
      act(() => { usePendingPermissionStore.getState().selectTarget({ agentId: 'helper-l', source: 'chat', chatRequestId: 'chat-b' }); });
      expect(selected()).toHaveAttribute('data-request-id', 'chat-b');
    });

    it(`${surface} waits for an unlinked queue target to hydrate, then preserves queue navigation on updates`, async () => {
      const resolve = vi.spyOn(window.clubhouse.agent, 'resolvePendingPermission').mockResolvedValue({ status: 'resolved' });
      seedChat(['a']);
      usePendingPermissionStore.getState().hydrate([queue('a', 0)]);
      usePendingPermissionStore.getState().selectTarget({ agentId: 'helper-l', source: 'queue', requestId: 'queue-b' });
      await renderSidebar(view());
      expect(screen.getByTestId('queue-permission-card')).toHaveAttribute('data-request-id', 'queue-a');
      act(() => { usePendingPermissionStore.getState().addPending(queue('b', 1)); });
      expect(screen.getByTestId('queue-permission-card')).toHaveAttribute('data-request-id', 'queue-b');
      await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Previous queue request' })); });
      act(() => {
        usePendingPermissionStore.getState().addPending(queue('c', 2));
        useChatStore.getState().applyEvent(event('c', 2));
      });
      expect(screen.getByTestId('queue-permission-card')).toHaveAttribute('data-request-id', 'queue-a');
      act(() => { usePendingPermissionStore.getState().selectTarget({ agentId: 'helper-l', source: 'queue', requestId: 'queue-b' }); });
      expect(screen.getByTestId('queue-permission-card')).toHaveAttribute('data-request-id', 'queue-b');
      await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Previous queue request' })); });
      await act(async () => { fireEvent.click(screen.getByTestId('queue-permission-approve')); });
      expect(resolve).toHaveBeenCalledExactlyOnceWith('helper-l', 'queue-a', 'allow');
    });
  }
});

it('ChatView inline question navigation supersedes an absent permission target until a fresh deliberate selection', async () => {
  const agent = makeAgent('helper-l', 'proj-l', { parentAgentId: 'lead-l' });
  const events = [
    { id: 'inline-start', agentId: agent.id, sessionId: 'inline-session', seq: 1, ts: NOW,
      type: 'session_started', data: { provider: 'claude-code', driver: 'claude_stream_json', capabilities: {}, resumed: false } },
    { id: 'inline-a', agentId: agent.id, sessionId: 'inline-session', seq: 2, ts: NOW + 1,
      type: 'permission_request', data: { requestId: 'chat-a', toolName: 'tool_a', title: 'Request A', options: [{ optionId: 'allow', kind: 'allow_once', label: 'Allow' }] } },
    { id: 'inline-c', agentId: agent.id, sessionId: 'inline-session', seq: 3, ts: NOW + 2,
      type: 'question', data: { requestId: 'question-c', questions: [{ id: 'choice', prompt: 'Question C', options: [{ id: 'yes', label: 'Yes' }], allowFreeText: false }] } },
  ] as unknown as ChatEvent[];
  const answer = vi.fn(async () => {});
  useChatStore.setState({
    agents: { [agent.id]: foldChatEvents(undefined, agent.id, events) }, live: { [agent.id]: true }, loaded: { [agent.id]: true }, loading: {}, partial: {},
    answerQuestion: answer as unknown as ReturnType<typeof useChatStore.getState>['answerQuestion'],
  });
  const target = { agentId: agent.id, source: 'chat' as const, chatRequestId: 'chat-b' };
  usePendingPermissionStore.getState().selectTarget(target);
  await renderSidebar(<ChatView agent={agent} />);
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Go to question' })); });
  act(() => {
    useChatStore.getState().applyEvent({ id: 'inline-b', agentId: agent.id, sessionId: 'inline-session', seq: 4, ts: NOW + 3,
      type: 'permission_request', data: { requestId: 'chat-b', toolName: 'tool_b', title: 'Request B', options: [{ optionId: 'allow', kind: 'allow_once', label: 'Allow' }] } } as unknown as ChatEvent);
  });
  const pinned = screen.getByTestId('chat-pinned-approval');
  expect(within(pinned).getByTestId('chat-question')).toHaveTextContent('Question C');
  await act(async () => { fireEvent.click(within(pinned).getByRole('button', { name: /Yes/ })); });
  expect(answer).toHaveBeenCalledExactlyOnceWith(agent.id, 'question-c', { choice: 'yes' });
  act(() => { usePendingPermissionStore.getState().selectTarget(target); });
  expect(within(pinned).getByTestId('chat-permission')).toHaveAttribute('data-request-id', 'chat-b');
});


describe('controller asks', () => {
  it('lists a mirrored controller request once, answers its chat id, and retires it on settlement or stop', async () => {
    const state = { ...DISPATCHER_OFF, enabled: true, running: true, workRunning: true, agentId: 'controller', chatAgentId: 'dispatcher', chatPath: '/tmp/synthetic-dispatcher-chat' };
    useDispatcherStore.getState().setState(state);
    const chat = createChatViewState('controller');
    chat.sessionId = 'session';
    chat.pendingPermissions = [{ requestId: 'chat-request', title: 'Review synthetic action', toolName: 'synthetic_tool', options: [{ optionId: 'allow', kind: 'allow_once', label: 'Allow' }], ts: NOW }];
    useChatStore.setState({ agents: { controller: chat }, live: { controller: true }, loaded: { controller: true } });
    usePendingPermissionStore.getState().addPending({ requestId: 'queue-request', chatRequestId: 'chat-request', agentId: 'controller', toolName: 'synthetic_tool', message: 'Review synthetic action', createdAt: NOW, timeoutMs: 60_000 });
    const hook = renderHook(() => useLocalNeedsAttention({}, {}, new Set<string>(), 'dispatcher'));
    expect(hook.result.current).toHaveLength(1);
    expect(hook.result.current[0]).toMatchObject({ agent: { name: 'Dispatcher' }, chatRequestId: 'chat-request', controllerHelper: true });
    const respond = vi.spyOn(useChatStore.getState(), 'respondPermission').mockResolvedValue(undefined);
    usePendingPermissionStore.getState().selectTarget({ agentId: 'controller', kind: 'permission', source: 'chat', chatRequestId: 'chat-request' });
    render(<DispatcherHelperView agentId="controller" />);
    expect(screen.getByTestId('dispatcher-helper-view-note')).toHaveTextContent('Dispatcher’s permission prompts');
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Allow' })); });
    expect(respond).toHaveBeenCalledWith('controller', 'chat-request', 'allow', undefined);
    act(() => { useDispatcherStore.getState().setState({ ...state, workRunning: false }); });
    expect(hook.result.current).toHaveLength(0);
    act(() => {
      useChatStore.setState({ agents: { controller: { ...chat, pendingPermissions: [] } } });
      usePendingPermissionStore.getState().removePending('queue-request');
      useDispatcherStore.getState().setState(state);
    });
    expect(hook.result.current).toHaveLength(0);
  });
});


it('uses needs-you dots and sends one settings-gated notification for controller queue/chat copies', () => {
  useDispatcherStore.getState().setState({ ...DISPATCHER_OFF, running: true, workRunning: true, agentId: 'controller', chatAgentId: 'dispatcher', chatPath: '/tmp/synthetic-dispatcher-chat' });
  const notify = vi.spyOn(useNotificationStore.getState(), 'checkAndNotify').mockImplementation(() => {});
  const stop = initControllerAskNotifications();
  try {
    act(() => { usePendingPermissionStore.getState().addPending({ requestId: 'queue-one', chatRequestId: 'chat-one', agentId: 'controller', toolName: 'synthetic_tool', message: 'Review action', createdAt: NOW, timeoutMs: 60_000 }); });
    const chat = createChatViewState('controller');
    chat.turnStartedAt = NOW;
    chat.pendingPermissions = [{ requestId: 'chat-one', title: 'Review action', toolName: 'synthetic_tool', options: [], ts: NOW }];
    act(() => { useChatStore.setState({ agents: { controller: chat }, live: { controller: true } }); });
    expect(notify).toHaveBeenCalledExactlyOnceWith('Dispatcher', 'permission_request', 'synthetic_tool', 'controller', DISPATCHER_PROJECT_ID, undefined, expect.any(String));
    render(<><DispatcherRow agent={makeAgent('dispatcher', DISPATCHER_PROJECT_ID)} requestsUnderWay={1} active={false} onSelect={() => {}} /><DispatcherWorkRow agentId="controller" running active={false} /></>);
    expect(screen.getByTestId('dispatcher-row').querySelector('[data-dot]')).toHaveAttribute('data-dot', 'needs');
    expect(screen.getByTestId('dispatcher-work-row').querySelector('[data-dot]')).toHaveAttribute('data-dot', 'needs');
  } finally { stop(); }
});


it('lists the live controller question and sends its clicked answer to the right request id', async () => {
  useDispatcherStore.getState().setState({ ...DISPATCHER_OFF, running: true, workRunning: true, agentId: 'controller', chatAgentId: 'dispatcher', chatPath: '/tmp/synthetic-dispatcher-chat' });
  const chat = createChatViewState('controller');
  chat.sessionId = 'question-session';
  chat.pendingQuestions = [{ requestId: 'question-one', ts: NOW, questions: [{ id: 'choice', prompt: 'Proceed with the synthetic task?', options: [{ id: 'yes', label: 'Yes' }], allowFreeText: false }] }];
  useChatStore.setState({ agents: { controller: chat }, live: { controller: true }, loaded: { controller: true } });
  const answer = vi.spyOn(useChatStore.getState(), 'answerQuestion').mockResolvedValue(undefined);
  const hook = renderHook(() => useLocalNeedsAttention({}, {}, new Set<string>(), 'dispatcher'));
  expect(hook.result.current).toHaveLength(1);
  expect(hook.result.current[0]).toMatchObject({ reason: 'question', requestId: 'question-one' });
  usePendingPermissionStore.getState().selectTarget({ agentId: 'controller', kind: 'question', source: 'chat', requestId: 'question-one' });
  render(<DispatcherHelperView agentId="controller" />);
  expect(answer).not.toHaveBeenCalled();
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Yes' })); });
  expect(answer).toHaveBeenCalledExactlyOnceWith('controller', 'question-one', { choice: 'yes' });
});


it('replaces an explicitly linked queue question with its later chat question without notifying twice', () => {
  useDispatcherStore.getState().setState({ ...DISPATCHER_OFF, running: true, workRunning: true, agentId: 'controller', chatAgentId: 'dispatcher', chatPath: '/tmp/synthetic-dispatcher-chat' });
  const notify = vi.spyOn(useNotificationStore.getState(), 'checkAndNotify').mockImplementation(() => {});
  const stop = initControllerAskNotifications();
  try {
    // Terminal-shaped question copies can have an independent queue UUID.
    usePendingPermissionStore.getState().addPending({ requestId: 'queue-question-copy', chatRequestId: 'chat-question', agentId: 'controller', toolName: 'AskUserQuestion', message: 'Synthetic question', createdAt: NOW, timeoutMs: 60_000 });
    const empty = createChatViewState('controller');
    useChatStore.setState({ agents: { controller: empty }, live: { controller: true }, loaded: { controller: true } });
    render(<DispatcherHelperView agentId="controller" />);
    const queueHook = renderHook(() => useLocalNeedsAttention({}, {}, new Set<string>(), 'dispatcher'));
    expect(queueHook.result.current).toHaveLength(1);
    expect(queueHook.result.current[0]).toMatchObject({ reason: 'permission', requestId: 'queue-question-copy' });
    expect(notify).toHaveBeenCalledTimes(1);
    const chat = createChatViewState('controller');
    chat.pendingQuestions = [{ requestId: 'chat-question', ts: NOW, questions: [{ id: 'choice', prompt: 'Synthetic choice?', options: [{ id: 'yes', label: 'Yes' }], allowFreeText: false }] }];
    act(() => { useChatStore.setState({ agents: { controller: chat }, live: { controller: true } }); });
    const hook = renderHook(() => useLocalNeedsAttention({}, {}, new Set<string>(), 'dispatcher'));
    expect(screen.queryByTestId('queue-permission-card')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Synthetic choice?' }));
    expect(screen.getByTestId('chat-question')).toHaveTextContent('Synthetic choice?');
    expect(hook.result.current).toHaveLength(1);
    expect(hook.result.current[0]).toMatchObject({ reason: 'question', requestId: 'chat-question' });
    expect(notify).toHaveBeenCalledExactlyOnceWith('Dispatcher', 'question', undefined, 'controller', DISPATCHER_PROJECT_ID, undefined, expect.any(String));
  } finally { stop(); }
});

it('retires notification deduplication identities when requests settle and when the controller stops', () => {
  const state = { ...DISPATCHER_OFF, running: true, workRunning: true, agentId: 'controller', chatAgentId: 'dispatcher', chatPath: '/tmp/synthetic-dispatcher-chat' };
  useDispatcherStore.getState().setState(state);
  const notify = vi.spyOn(useNotificationStore.getState(), 'checkAndNotify').mockImplementation(() => {});
  const stop = initControllerAskNotifications();
  const request = { requestId: 'synthetic-reused-id', agentId: 'controller', toolName: 'synthetic_tool', message: 'Synthetic review', createdAt: NOW, timeoutMs: 60_000 };
  try {
    usePendingPermissionStore.getState().addPending(request);
    usePendingPermissionStore.getState().removePending(request.requestId);
    // A later lifecycle may reuse an id; settled identities are no longer held.
    usePendingPermissionStore.getState().addPending(request);
    expect(notify).toHaveBeenCalledTimes(2);
    useDispatcherStore.getState().setState({ ...state, workRunning: false });
    useDispatcherStore.getState().setState(state);
    expect(notify).toHaveBeenCalledTimes(3);
  } finally { stop(); }
});


it('keeps a chat-first question listed once when its explicitly linked queue copy arrives later', () => {
  useDispatcherStore.getState().setState({ ...DISPATCHER_OFF, running: true, workRunning: true, agentId: 'controller', chatAgentId: 'dispatcher', chatPath: '/tmp/synthetic-dispatcher-chat' });
  const chat = createChatViewState('controller');
  chat.pendingQuestions = [{ requestId: 'chat-first', ts: NOW, questions: [{ id: 'choice', prompt: 'Synthetic choice?', options: [{ id: 'yes', label: 'Yes' }], allowFreeText: false }] }];
  useChatStore.setState({ agents: { controller: chat }, live: { controller: true } });
  const notify = vi.spyOn(useNotificationStore.getState(), 'checkAndNotify').mockImplementation(() => {});
  const stop = initControllerAskNotifications();
  try {
    const hook = renderHook(() => useLocalNeedsAttention({}, {}, new Set<string>(), 'dispatcher'));
    expect(hook.result.current).toHaveLength(1);
    expect(notify).toHaveBeenCalledTimes(1);
    act(() => { usePendingPermissionStore.getState().addPending({ requestId: 'queue-later', chatRequestId: 'chat-first', agentId: 'controller', toolName: 'AskUserQuestion', message: 'Synthetic question', createdAt: NOW, timeoutMs: 60_000 }); });
    expect(hook.result.current).toHaveLength(1);
    expect(hook.result.current[0]).toMatchObject({ reason: 'question', requestId: 'chat-first' });
    expect(notify).toHaveBeenCalledExactlyOnceWith('Dispatcher', 'question', undefined, 'controller', DISPATCHER_PROJECT_ID, undefined, expect.any(String));
    render(<DispatcherHelperView agentId="controller" />);
    expect(screen.queryByTestId('dispatcher-helper-permission')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Synthetic choice?' }));
    expect(screen.getByTestId('chat-question')).toHaveTextContent('Synthetic choice?');
  } finally { stop(); }
});

it('opens question 2 through its Needs you row and rejects its withdrawn or restarted form', async () => {
  const state = { ...DISPATCHER_OFF, enabled: true, running: true, workRunning: true, agentId: 'controller', chatAgentId: 'dispatcher', chatPath: '/tmp/synthetic-dispatcher-chat' };
  useDispatcherStore.getState().setState(state);
  useAgentStore.setState((s) => ({ agents: { ...s.agents, dispatcher: makeAgent('dispatcher', DISPATCHER_PROJECT_ID, { name: 'Dispatcher' }) } }));
  const chat = createChatViewState('controller');
  chat.sessionId = 'original-session';
  const q = (id: string, prompt: string) => ({ requestId: id, ts: NOW, questions: [{ id: 'choice', prompt, options: [{ id: 'yes', label: 'Yes' }], allowFreeText: false }] });
  chat.pendingQuestions = [q('q1', 'First synthetic question?'), q('q2', 'Second synthetic question?')];
  useChatStore.setState({ agents: { controller: chat }, live: { controller: true }, loaded: { controller: true } });
  const answer = vi.spyOn(useChatStore.getState(), 'answerQuestion').mockResolvedValue(undefined);
  await renderSidebar(<ChromeSidebar />);
  const rows = screen.getAllByTestId('needs-you-row-controller');
  expect(rows).toHaveLength(2);
  await act(async () => { fireEvent.click(rows.find((row) => row.getAttribute('data-request-id') === 'q2')!); });
  expect(useDispatcherHelpersStore.getState().selected).toBe('controller');
  expect(usePendingPermissionStore.getState().selectedTarget).toMatchObject({ kind: 'question', requestId: 'q2' });
  const view = render(<DispatcherHelperView agentId="controller" />);
  expect(screen.getByTestId('chat-question')).toHaveTextContent('Second synthetic question?');
  const stale = within(screen.getByTestId('chat-question')).getByRole('button', { name: 'Yes' });
  act(() => {
    useChatStore.setState({ agents: { controller: { ...chat, sessionId: 'replacement-session' } } });
    fireEvent.click(stale);
  });
  expect(answer).not.toHaveBeenCalled();
  expect(screen.queryByTestId('chat-question')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Second synthetic question?' }));
  const fresh = within(screen.getByTestId('chat-question')).getByRole('button', { name: 'Yes' });
  act(() => {
    useChatStore.setState({ agents: { controller: { ...chat, sessionId: 'replacement-session', pendingQuestions: [chat.pendingQuestions[0]] } } });
    fireEvent.click(fresh);
  });
  expect(answer).not.toHaveBeenCalled();
  act(() => { useDispatcherStore.getState().setState({ ...state, workRunning: false }); });
  expect(screen.queryByTestId('chat-question')).toBeNull();
  expect(useDispatcherHelpersStore.getState().selected).toBeNull();
  view.unmount();
});

it('waits for real notification settings, uses question wording, and notifies a reused id in a new session', () => {
  useDispatcherStore.getState().setState({ ...DISPATCHER_OFF, running: true, workRunning: true, agentId: 'controller', chatAgentId: 'dispatcher', chatPath: '/tmp/synthetic-dispatcher-chat' });
  const chat = createChatViewState('controller');
  chat.sessionId = 'session-one';
  chat.pendingQuestions = [{ requestId: 'reused-question', ts: NOW, questions: [] }];
  useChatStore.setState({ agents: { controller: chat }, live: { controller: true } });
  useNotificationStore.setState({ settings: null });
  const send = vi.spyOn(window.clubhouse.app, 'sendNotification').mockResolvedValue(undefined);
  const stop = initControllerAskNotifications();
  try {
    expect(send).not.toHaveBeenCalled();
    act(() => { useNotificationStore.setState({ settings: { enabled: true, permissionNeeded: true, agentIdle: false, agentStopped: false, agentError: false, agentRequestedAttention: false, playSound: false } }); });
    expect(send).toHaveBeenCalledExactlyOnceWith('Dispatcher has a question', 'Waiting for your answer.', true, 'controller', DISPATCHER_PROJECT_ID, expect.any(String));
    act(() => { useChatStore.setState({ agents: { controller: { ...chat, sessionId: 'session-two' } } }); });
    expect(send).toHaveBeenCalledTimes(2);
    act(() => { useNotificationStore.setState({ settings: { ...useNotificationStore.getState().settings!, permissionNeeded: false } }); });
    act(() => { useChatStore.setState({ agents: { controller: { ...chat, sessionId: 'session-three' } } }); });
    expect(send).toHaveBeenCalledTimes(2);
  } finally { stop(); }
});


it('keeps an unlinked question-tool pair visible and notifies each independently', () => {
  useDispatcherStore.getState().setState({ ...DISPATCHER_OFF, running: true, workRunning: true, agentId: 'controller', chatAgentId: 'dispatcher', chatPath: '/tmp/synthetic-dispatcher-chat' });
  const chat = createChatViewState('controller');
  chat.pendingQuestions = [{ requestId: 'chat-question', ts: NOW, questions: [{ id: 'choice', prompt: 'Chat question?', allowFreeText: true }] }];
  useChatStore.setState({ agents: { controller: chat }, live: { controller: true }, loaded: { controller: true } });
  usePendingPermissionStore.getState().addPending({ requestId: 'unlinked-question', agentId: 'controller', toolName: 'AskUserQuestion', message: 'Queue question?', createdAt: NOW, timeoutMs: 60_000 });
  const notify = vi.spyOn(useNotificationStore.getState(), 'checkAndNotify').mockImplementation(() => {});
  const stop = initControllerAskNotifications();
  try {
    const hook = renderHook(() => useLocalNeedsAttention({}, {}, new Set<string>(), 'dispatcher'));
    expect(hook.result.current).toHaveLength(2);
    expect(notify).toHaveBeenCalledTimes(2);
    render(<DispatcherHelperView agentId="controller" />);
    expect(screen.queryByTestId('chat-question')).toBeNull();
    expect(screen.queryByTestId('queue-permission-card')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Queue question?' }));
    expect(screen.getByTestId('queue-permission-card')).toHaveAttribute('data-request-id', 'unlinked-question');
  } finally { stop(); }
});

it('leaves ordinary Needs you question rows unexpanded', () => {
  const agent = makeAgent('ordinary', 'proj-l');
  const chat = createChatViewState(agent.id);
  chat.pendingQuestions = [{ requestId: 'q1', ts: NOW, questions: [] }, { requestId: 'q2', ts: NOW, questions: [] }];
  useChatStore.setState({ agents: { ordinary: chat }, live: { ordinary: true } });
  const hook = renderHook(() => useLocalNeedsAttention({ ordinary: agent }, { ordinary: { state: 'needs_permission', toolName: 'AskUserQuestion', message: 'Has a question', timestamp: NOW } }, new Set(['proj-l']), null));
  expect(hook.result.current).toHaveLength(1);
  expect(hook.result.current[0].requestId).toBeUndefined();
});
