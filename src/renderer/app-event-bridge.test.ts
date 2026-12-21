import { useControllerAskStore } from './features/dispatcher/controllerAsks';
import { useFilePreviewStore } from './stores/filePreviewStore';
import { useChromeFlagStore } from './chrome/chromeFlag';
import { panelScopeKey, useAgentPanelStore } from './chrome/agentPanelStore';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
vi.mock('./plugins/plugin-loader', () => ({ pluginSystemReady: Promise.resolve() }));

type StoreSubscriber = (...args: unknown[]) => void;

// ─── Mock window.clubhouse ──────────────────────────────────────────────────

const mockRemovers = {
  onOpenSettings: vi.fn(),
  onNotice: vi.fn(),
  onOpenAbout: vi.fn(),
  onNotificationClicked: vi.fn(),
  onAgentAttention: vi.fn(),
  onRequestAgentState: vi.fn(),
  onRequestCanvasState: vi.fn(),
  onCanvasMutation: vi.fn(),
  onRequestDurableReload: vi.fn(),
  onNavigateToAgent: vi.fn(),
  onExit: vi.fn(),
  onHookEvent: vi.fn(),
  onAgentWaking: vi.fn(),
  onAgentAwoke: vi.fn(),
  onAgentWakeFailed: vi.fn(),
  onAgentMaterializationFailed: vi.fn(),
  onAgentSleeping: vi.fn(),
  onAgentSleepReason: vi.fn(),
  onDurableCreationEvent: vi.fn(),
  onHelperDisposeRequest: vi.fn(),
  onHelperDisposeRequestClosed: vi.fn(),
  onHelperStartRequest: vi.fn(),
  onHelperStartRequestsClosed: vi.fn(),
  onGrantRequest: vi.fn(),
  onGrantRequestsClosed: vi.fn(),
  onAgentSpawned: vi.fn(),
  onAgentUpdated: vi.fn(),
  onEditCommand: vi.fn(),
  onStatusChanged: vi.fn(),
  onLockStateChanged: vi.fn(),
  onSatellitesChanged: vi.fn(),
  onDiscoveredChanged: vi.fn(),
  onSatelliteEvent: vi.fn(),
  onProtocolAction: vi.fn(),
  onPermissionPending: vi.fn(),
  onPermissionSettled: vi.fn(),
  onChatEvent: vi.fn(),
  onChatRuntimeNotice: vi.fn(),
};

vi.stubGlobal('window', {
  clubhouse: {
    app: {
      onOpenSettings: vi.fn(() => mockRemovers.onOpenSettings),
      onNotice: vi.fn(() => mockRemovers.onNotice),
      takePendingNotices: vi.fn(async () => []),
      onOpenAbout: vi.fn(() => mockRemovers.onOpenAbout),
      onNotificationClicked: vi.fn(() => mockRemovers.onNotificationClicked),
      onAgentAttention: vi.fn(() => mockRemovers.onAgentAttention),
      onProtocolAction: vi.fn(() => mockRemovers.onProtocolAction),
      getPendingProtocolAction: vi.fn(() => Promise.resolve(null)),
    },
    window: {
      isPopout: vi.fn(() => false),
      onRequestAgentState: vi.fn(() => mockRemovers.onRequestAgentState),
      respondAgentState: vi.fn(),
      broadcastAgentState: vi.fn(),
      onRequestCanvasState: vi.fn(() => mockRemovers.onRequestCanvasState),
      respondCanvasState: vi.fn(),
      onCanvasMutation: vi.fn(() => mockRemovers.onCanvasMutation),
      onRequestDurableReload: vi.fn(() => mockRemovers.onRequestDurableReload),
      onNavigateToAgent: vi.fn(() => mockRemovers.onNavigateToAgent),
    },
    groupProject: { onDeleted: vi.fn(() => vi.fn()) },
    project: {
      onChanged: vi.fn(() => vi.fn()),
    },
    pty: {
      onExit: vi.fn(() => mockRemovers.onExit),
      kill: vi.fn(),
    },
    agent: {
      onHookEvent: vi.fn(() => mockRemovers.onHookEvent),
      onConfigsChanged: vi.fn(() => vi.fn()),
      onIconChanged: vi.fn(() => vi.fn()),
      onAgentWaking: vi.fn(() => mockRemovers.onAgentWaking),
      onAgentAwoke: vi.fn(() => mockRemovers.onAgentAwoke),
      onAgentWakeFailed: vi.fn(() => mockRemovers.onAgentWakeFailed),
      onAgentMaterializationFailed: vi.fn(() => mockRemovers.onAgentMaterializationFailed),
      onAgentSleeping: vi.fn(() => mockRemovers.onAgentSleeping),
      onAgentSleepReason: vi.fn(() => mockRemovers.onAgentSleepReason),
      onDurableCreationEvent: vi.fn(() => mockRemovers.onDurableCreationEvent),
      onHelperDisposeRequest: vi.fn(() => mockRemovers.onHelperDisposeRequest),
      onHelperDisposeRequestClosed: vi.fn(() => mockRemovers.onHelperDisposeRequestClosed),
      onHelperStartRequest: vi.fn(() => mockRemovers.onHelperStartRequest),
      onHelperStartRequestsClosed: vi.fn(() => mockRemovers.onHelperStartRequestsClosed),
      listHelperStartRequests: vi.fn(async () => []),
      onGrantRequest: vi.fn(() => mockRemovers.onGrantRequest),
      onGrantRequestsClosed: vi.fn(() => mockRemovers.onGrantRequestsClosed),
      listGrantRequests: vi.fn(async () => []),
      readTranscript: vi.fn(),
      readQuickSummary: vi.fn(),
      killAgent: vi.fn(async () => undefined),
      listPendingPermissions: vi.fn(async () => []),
      resolvePendingPermission: vi.fn(async () => ({ status: 'resolved' })),
      onPermissionPending: vi.fn(() => mockRemovers.onPermissionPending),
      onPermissionSettled: vi.fn(() => mockRemovers.onPermissionSettled),
    },
    actions: {
      onChanged: vi.fn(() => () => undefined),
    },
    annex: {
      onAgentSpawned: vi.fn(() => mockRemovers.onAgentSpawned),
      onAgentUpdated: vi.fn(() => mockRemovers.onAgentUpdated),
      onStatusChanged: vi.fn(() => mockRemovers.onStatusChanged),
      onLockStateChanged: vi.fn(() => mockRemovers.onLockStateChanged),
    },
    annexClient: {
      onSatellitesChanged: vi.fn(() => mockRemovers.onSatellitesChanged),
      onDiscoveredChanged: vi.fn(() => mockRemovers.onDiscoveredChanged),
      onSatelliteEvent: vi.fn(() => mockRemovers.onSatelliteEvent),
    },
    mcpBinding: {
      getBindings: vi.fn(async () => []),
      bind: vi.fn(),
      unbind: vi.fn(),
      registerWebview: vi.fn(),
      unregisterWebview: vi.fn(),
      onBindingsChanged: vi.fn(() => vi.fn()),
    },
    settings: {
      get: vi.fn(async () => null),
      save: vi.fn(),
    },
    chat: {
      onEvent: vi.fn(() => mockRemovers.onChatEvent),
      onRuntimeNotice: vi.fn(() => mockRemovers.onChatRuntimeNotice),
      getAgentRuntime: vi.fn(async () => ({ chat: false })),
    },
  },
  addEventListener: vi.fn(),
  removeEventListener: vi.fn(),
});

// ─── Mock stores ────────────────────────────────────────────────────────────

const agentSubscribers: StoreSubscriber[] = [];
const projectSubscribers: StoreSubscriber[] = [];
const uiSubscribers: StoreSubscriber[] = [];

function createAgent(id: string, projectId: string) {
  return {
    id,
    name: `Agent ${id}`,
    projectId,
    status: 'running',
    kind: 'durable',
  };
}

const mockNoteLaunchFailure = vi.fn();
vi.mock('./stores/agentStore', () => ({
  useAgentStore: Object.assign(
    vi.fn(),
    {
      getState: vi.fn(() => ({
        agents: {},
        activeAgentId: null,
        agentSettingsOpenFor: null,
        agentDetailedStatus: {},
        agentIcons: {},
        updateAgentStatus: vi.fn(),
        handleHookEvent: vi.fn(),
        removeAgent: vi.fn(),
        clearStaleStatuses: vi.fn(),
        setActiveAgent: vi.fn(),
        restoreProjectAgent: vi.fn(),
        noteLaunchFailure: mockNoteLaunchFailure,
      })),
      setState: vi.fn(),
      subscribe: vi.fn((cb: StoreSubscriber) => {
        agentSubscribers.push(cb);
        return vi.fn();
      }),
    },
  ),
  consumeCancelled: vi.fn(() => false),
}));

vi.mock('./stores/projectStore', () => ({
  useProjectStore: Object.assign(
    vi.fn(),
    {
      getState: vi.fn(() => ({
        activeProjectId: null,
        projects: [],
        setActiveProject: vi.fn(),
      })),
      subscribe: vi.fn((cb: StoreSubscriber) => {
        projectSubscribers.push(cb);
        return vi.fn();
      }),
    },
  ),
}));

vi.mock('./stores/uiStore', () => ({
  useUIStore: Object.assign(
    vi.fn(),
    {
      getState: vi.fn(() => ({
        explorerTab: 'agents',
        toggleSettings: vi.fn(),
        openAbout: vi.fn(),
        setSettingsSubPage: vi.fn(),
        setExplorerTab: vi.fn(),
      })),
      subscribe: vi.fn((cb: StoreSubscriber) => {
        uiSubscribers.push(cb);
        return vi.fn();
      }),
    },
  ),
}));

const mockAddToast = vi.hoisted(() => vi.fn());
vi.mock('./stores/toastStore', () => ({
  useToastStore: Object.assign(
    vi.fn(),
    {
      getState: vi.fn(() => ({
        addToast: mockAddToast,
        removeToast: vi.fn(),
      })),
    },
  ),
}));

vi.mock('./plugins/builtin/files/state', () => ({
  fileState: {
    openTab: vi.fn(),
    navigateToMatch: vi.fn(),
  },
}));

const mockCheckAndNotify = vi.hoisted(() => vi.fn());
vi.mock('./stores/notificationStore', () => ({
  useNotificationStore: Object.assign(
    vi.fn(),
    {
      getState: vi.fn(() => ({
        checkAndNotify: mockCheckAndNotify,
        clearNotification: vi.fn(),
      })),
      subscribe: vi.fn(() => vi.fn()),
    },
  ),
  isAgentVisible: vi.fn(() => false),
}));

vi.mock('./stores/quickAgentStore', () => ({
  useQuickAgentStore: Object.assign(
    vi.fn(),
    {
      getState: vi.fn(() => ({
        addCompleted: vi.fn(),
      })),
    },
  ),
}));

vi.mock('./stores/commandPaletteStore', () => ({
  useCommandPaletteStore: Object.assign(
    vi.fn(),
    {
      getState: vi.fn(() => ({ isOpen: false })),
    },
  ),
}));

vi.mock('./stores/keyboardShortcutsStore', () => ({
  useKeyboardShortcutsStore: Object.assign(
    vi.fn(),
    {
      getState: vi.fn(() => ({ editingId: null, shortcuts: {} })),
    },
  ),
  eventToBinding: vi.fn(() => null),
}));

vi.mock('./features/command-palette/command-actions', () => ({
  getCommandActions: vi.fn(() => []),
}));

vi.mock('./plugins/plugin-hotkeys', () => ({
  pluginHotkeyRegistry: { findByBinding: vi.fn(() => null) },
}));

vi.mock('./plugins/plugin-events', () => ({
  pluginEventBus: { emit: vi.fn() },
}));

const mockRemoveDeletedGroup = vi.hoisted(() => vi.fn());
vi.mock('./plugins/builtin/canvas/main', () => ({
  useAppCanvasStore: { getState: () => ({ canvases: [], removeDeletedGroupProject: mockRemoveDeletedGroup }) },
  getProjectCanvasStore: vi.fn(() => ({ getState: () => ({ canvases: [] }) })),
  hasProjectCanvasStore: vi.fn(() => false),
  getKnownProjectIds: vi.fn(() => []),
}));

vi.mock('./plugins/builtin/canvas/canvas-sync', () => ({
  applyCanvasMutation: vi.fn(),
}));

import { useHelperStartRequestStore } from './stores/helperStartRequestStore';
import { useHelperDisposeRequestStore } from './stores/helperDisposeRequestStore';
import { initAppEventBridge, handleProtocolAction } from './app-event-bridge';
import { handleShortcutKeydown } from './shortcut-dispatch';
import { useAgentStore, consumeCancelled } from './stores/agentStore';
import { createLifecycleSlice, isQuickExitInFlight } from './stores/agent/agentLifecycleSlice';
import type { AgentState } from './stores/agent/types';
import { useAnnexStore } from './stores/annexStore';
import { useQuickAgentStore } from './stores/quickAgentStore';
import { useProjectStore } from './stores/projectStore';
import { useUIStore } from './stores/uiStore';
import { useToastStore } from './stores/toastStore';
import { fileState } from './plugins/builtin/files/state';
import { pluginEventBus } from './plugins/plugin-events';
import { usePendingPermissionStore } from './stores/pendingPermissionStore';
import { useAgentDetailsStore } from './features/agents/details/detailsStore';
import { useBulletinReadStore } from './stores/bulletinReadStore';
import { getKnownProjectIds, getProjectCanvasStore } from './plugins/builtin/canvas/main';

import { createChatViewState, useChatStore } from './stores/chatStore';
import { useDispatcherStore } from './features/dispatcher/dispatcherStore';
import { useDispatcherHelpersStore } from './features/dispatcher/dispatcherHelpers';
import { DISPATCHER_OFF, DISPATCHER_PROJECT_ID } from '../shared/dispatcher-types';

// Use an ES2020-compatible last-call read for the event listener fixtures.
function lastCall<T>(calls: readonly T[]): T {
  return calls[calls.length - 1];
}

// ─── Tests ──────────────────────────────────────────────────────────────────

describe('initAppEventBridge', () => {
  let cleanup: () => void;

  beforeEach(async () => {
    vi.clearAllMocks();
    agentSubscribers.length = 0;
    projectSubscribers.length = 0;
    uiSubscribers.length = 0;
    cleanup = initAppEventBridge();
    await Promise.resolve();
    await Promise.resolve();
  });

  afterEach(() => {
    cleanup();
  });

  it('opens an unselected list for ambiguous or settled notification targets and selects only an exact sole ask', () => {
    const load = vi.spyOn(useChatStore.getState(), 'loadTranscript').mockResolvedValue(undefined);
    const previousUi = useUIStore.getState();
    const ui = { ...previousUi, explorerTab: 'agents', setDispatcherOpen: vi.fn() };
    vi.mocked(useUIStore.getState).mockReturnValue(ui as never);
    useDispatcherStore.getState().setState({ ...DISPATCHER_OFF, enabled: true, running: true, workRunning: true, agentId: 'controller', chatAgentId: 'dispatcher', chatPath: '/tmp/synthetic-dispatcher-chat' });
    const chat = createChatViewState('controller');
    chat.sessionId = 'original-session';
    chat.pendingQuestions = [{ requestId: 'A', ts: 10, questions: [] }, { requestId: 'B', ts: 20, questions: [] }];
    useControllerAskStore.setState({ agentId: 'controller', snapshot: { runId: 'fixture-run', sessionId: chat.sessionId, permissions: [], questions: chat.pendingQuestions } });
    const clicked = lastCall(vi.mocked(window.clubhouse.app.onNotificationClicked).mock.calls)[0];
    try {
      const tokenB = JSON.stringify(['fixture-run', 'original-session', 'question', 'B']);
      clicked('controller', DISPATCHER_PROJECT_ID, tokenB);
      expect(usePendingPermissionStore.getState().selectedTarget).toBeNull();
      useControllerAskStore.setState({ snapshot: { runId: 'fixture-run', sessionId: 'original-session', permissions: [], questions: [chat.pendingQuestions[0]] } });
      clicked('controller', DISPATCHER_PROJECT_ID, tokenB);
      expect(usePendingPermissionStore.getState().selectedTarget).toBeNull();
      clicked('controller', DISPATCHER_PROJECT_ID, JSON.stringify(['fixture-run', 'original-session', 'question', 'A']));
      expect(usePendingPermissionStore.getState().selectedTarget).toMatchObject({ kind: 'question', requestId: 'A' });
      expect(useDispatcherHelpersStore.getState().selected).toBe('controller');
      useControllerAskStore.setState({ snapshot: { runId: 'replacement', sessionId: 'original-session', permissions: [], questions: [{ requestId: 'A', ts: 30, questions: [{ id: 'choice', prompt: 'Synthetic second operation?', allowFreeText: true }] }] } });
      clicked('controller', DISPATCHER_PROJECT_ID, JSON.stringify(['fixture-run', 'original-session', 'question', 'A']));
      expect(usePendingPermissionStore.getState().selectedTarget).toBeNull();
      expect(useControllerAskStore.getState().snapshot?.questions[0].questions[0].prompt).toBe('Synthetic second operation?');
      for (const oldId of ['perm-1', 'acp-question-2', '7']) {
        clicked('controller', DISPATCHER_PROJECT_ID, JSON.stringify(['original-session', 'question', oldId]));
        expect(usePendingPermissionStore.getState().selectedTarget).toBeNull();
        expect(useControllerAskStore.getState().snapshot?.questions[0].requestId).toBe('A');
      }
      useControllerAskStore.setState({ snapshot: { runId: 'fixture-run', sessionId: 'original-session', permissions: [], questions: [] } });
      clicked('controller', DISPATCHER_PROJECT_ID);
      expect(useDispatcherHelpersStore.getState().selected).toBeNull();
    } finally {
      load.mockRestore();
      vi.mocked(useUIStore.getState).mockReturnValue(previousUi);
      useDispatcherStore.getState().setState(DISPATCHER_OFF);
      useChatStore.setState({ agents: {}, live: {} });
      useControllerAskStore.setState({ agentId: null, snapshot: undefined });
      usePendingPermissionStore.setState({ selectedTarget: null });
    }
  });

  it('clears the deleted project from live canvases and read state', () => {
    const clear = vi.spyOn(useBulletinReadStore.getState(), 'clearLastRead');
    const handler = lastCall(vi.mocked(window.clubhouse.groupProject.onDeleted).mock.calls)[0];
    handler('gp-gone');
    expect(mockRemoveDeletedGroup).toHaveBeenCalledWith('gp-gone');
    expect(clear).toHaveBeenCalledWith('gp-gone');
    clear.mockRestore();
  });

  it('continues cleaning other canvases if one store fails', () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const later = vi.fn();
    vi.mocked(getKnownProjectIds).mockReturnValueOnce(['broken', 'healthy']);
    vi.mocked(getProjectCanvasStore).mockImplementationOnce(() => { throw new Error('broken'); })
      .mockImplementationOnce(() => ({ getState: () => ({ removeDeletedGroupProject: later }) }) as never);
    const handler = lastCall(vi.mocked(window.clubhouse.groupProject.onDeleted).mock.calls)[0];
    handler('gp-gone');
    expect(later).toHaveBeenCalledWith('gp-gone');
    error.mockRestore();
  });

  it('opens Settings at Annex Network when asked for that page (#3068), and toggles Settings otherwise', () => {
    const handler = lastCall(vi.mocked(window.clubhouse.app.onOpenSettings).mock.calls)[0] as (page?: string) => void;
    const ui = { explorerTab: 'agents', setSettingsContext: vi.fn(), setSettingsSubPage: vi.fn(), toggleSettings: vi.fn() };
    vi.mocked(useUIStore.getState).mockReturnValue(ui as never);
    handler('annex');
    expect(ui.setSettingsContext).toHaveBeenCalledWith('app');
    expect(ui.setSettingsSubPage).toHaveBeenCalledWith('annex');
    expect(ui.toggleSettings).toHaveBeenCalledTimes(1);
    // Already in Settings: it stays open, on the page.
    ui.explorerTab = 'settings';
    handler('annex');
    expect(ui.toggleSettings).toHaveBeenCalledTimes(1);
    // The menu's Preferences, with no page, toggles as before.
    handler();
    expect(ui.toggleSettings).toHaveBeenCalledTimes(2);
  });

  it('opens the group project directory from a main-window request', () => {
    const handler = lastCall(vi.mocked(window.clubhouse.app.onOpenSettings).mock.calls)[0] as (page?: string) => void;
    const ui = { explorerTab: 'agents', setSettingsContext: vi.fn(), setSettingsSubPage: vi.fn(), setActiveHost: vi.fn(), setDispatcherOpen: vi.fn(), toggleSettings: vi.fn() };
    vi.mocked(useUIStore.getState).mockReturnValue(ui as never);
    handler('group-projects');
    expect(ui.setSettingsContext).toHaveBeenCalledWith('app');
    expect(ui.setSettingsSubPage).toHaveBeenCalledWith('group-projects');
    expect(ui.setDispatcherOpen).toHaveBeenCalledWith(false);
    expect(ui.setActiveHost).toHaveBeenCalledWith(null);
    expect(ui.toggleSettings).toHaveBeenCalledOnce();
  });

  it('should register all window/app IPC listeners', () => {
    expect(window.clubhouse.app.onOpenSettings).toHaveBeenCalled();
    expect(window.clubhouse.app.onOpenAbout).toHaveBeenCalled();
    expect(window.clubhouse.app.onNotificationClicked).toHaveBeenCalled();
    expect(window.clubhouse.app.onAgentAttention).toHaveBeenCalled();
    expect(window.clubhouse.window.onRequestAgentState).toHaveBeenCalled();
    expect(window.clubhouse.window.onRequestCanvasState).toHaveBeenCalled();
    expect(window.clubhouse.window.onCanvasMutation).toHaveBeenCalled();
    expect(window.clubhouse.window.onNavigateToAgent).toHaveBeenCalled();
  });

  it('shows catalog changes once in the main window with a Smart routing action', () => {
    const handler = lastCall(vi.mocked(window.clubhouse.app.onNotice).mock.calls)[0];
    const ui = { explorerTab: 'agents', setSettingsContext: vi.fn(), setSettingsSubPage: vi.fn(), toggleSettings: vi.fn(), setDispatcherOpen: vi.fn() };
    vi.mocked(useUIStore.getState).mockReturnValue(ui as never);
    handler({ id: crypto.randomUUID(), text: 'New models for Codex: New. Review Smart routing', kind: 'info', once: false, mainOnly: true, action: { type: 'smart-routing' } });
    const action = lastCall(vi.mocked(useToastStore.getState().addToast).mock.calls)[2];
    expect(action?.label).toBe('Review Smart routing');
    action?.onClick();
    expect(ui.setSettingsContext).toHaveBeenCalledWith('app');
    expect(ui.setSettingsSubPage).toHaveBeenCalledWith('smart-selection');
    expect(ui.toggleSettings).toHaveBeenCalledOnce();
    vi.mocked(useToastStore.getState().addToast).mockClear();
    vi.mocked(window.clubhouse.window.isPopout).mockReturnValueOnce(true);
    handler({ id: crypto.randomUUID(), text: 'New models for Codex: New. Review Smart routing', kind: 'info', once: false, mainOnly: true, action: { type: 'smart-routing' } });
    expect(useToastStore.getState().addToast).not.toHaveBeenCalled();
  });

  it('replaces the catalog notice subscription on re-init and removes it on cleanup', () => {
    expect(window.clubhouse.app.onNotice).toHaveBeenCalledOnce();
    cleanup = initAppEventBridge();
    expect(mockRemovers.onNotice).toHaveBeenCalledOnce();
    expect(window.clubhouse.app.onNotice).toHaveBeenCalledTimes(2);
    cleanup();
    expect(mockRemovers.onNotice).toHaveBeenCalledTimes(2);
  });

  it('reveals Connections when a canvas popout asks the main window to edit them (#3213)', () => {
    const setActiveAgent = vi.fn();
    vi.mocked(useAgentStore.getState).mockReturnValue({
      ...useAgentStore.getState(), agents: { a1: createAgent('a1', 'p1') }, agentSettingsOpenFor: null, setActiveAgent,
    } as never);
    const setExplorerTab = vi.fn();
    vi.mocked(useUIStore.getState).mockReturnValue({
      ...useUIStore.getState(), setExplorerTab, setDispatcherOpen: vi.fn(),
    });
    useAgentDetailsStore.setState({ open: false, focus: null });
    const navigate = lastCall(vi.mocked(window.clubhouse.window.onNavigateToAgent).mock.calls)[0];
    navigate('a1', 'connections');
    expect(setActiveAgent).toHaveBeenCalledWith('a1', 'p1');
    expect(setExplorerTab).toHaveBeenCalledWith('agents', 'p1');
    expect(useAgentDetailsStore.getState().focus).toMatchObject({ agentId: 'a1', card: 'connections' });
    expect(useAgentDetailsStore.getState().open).toBe(true);
  });

  it('subscribes to chat events and unsubscribes on cleanup', () => {
    // The chat store and the Dispatcher's open requests each listen.
    expect(window.clubhouse.chat.onEvent).toHaveBeenCalledTimes(2);
    cleanup();
    expect(mockRemovers.onChatEvent).toHaveBeenCalledTimes(2);
    cleanup = initAppEventBridge();
  });

  it('should register agent lifecycle listeners', () => {
    expect(window.clubhouse.pty.onExit).toHaveBeenCalled();
    expect(window.clubhouse.agent.onHookEvent).toHaveBeenCalled();
    expect(window.clubhouse.annex.onAgentSpawned).toHaveBeenCalled();
  });

  // Wave 10 #10: when a remote caller (MCP wake_agent, plugin) wakes an agent
  // in main, the renderer needs the AGENT_AWOKE signal to flip the card from
  // the sleeping mascot to the live PTY view.  Regression guard for the
  // missing subscription that left agents stuck in 'waking' forever.
  it('subscribes to onAgentAwoke and flips status to running', () => {
    expect(window.clubhouse.agent.onAgentAwoke).toHaveBeenCalled();
    const updateAgentStatus = vi.fn();
    vi.mocked(useAgentStore.getState).mockReturnValue({
      agents: {},
      activeAgentId: null,
      agentDetailedStatus: {},
      agentIcons: {},
      updateAgentStatus,
      handleHookEvent: vi.fn(),
      removeAgent: vi.fn(),
      clearStaleStatuses: vi.fn(),
      setActiveAgent: vi.fn(),
      restoreProjectAgent: vi.fn(),
    } as never);

    const awokeCallback = vi.mocked(window.clubhouse.agent.onAgentAwoke).mock.calls[0][0];
    awokeCallback('agent-7');

    expect(updateAgentStatus).toHaveBeenCalledWith('agent-7', 'running');
  });

  // #3183: an agent created or deleted in main (an MCP tool, an Action) joins
  // or leaves the sidebar without reopening the window.
  describe('agent icon changed by a paired computer (#4093)', () => {
    const iconChanged = () => vi.mocked(window.clubhouse.agent.onIconChanged).mock.calls[0][0] as (agentId: string) => void;
    const store = (agents: Record<string, unknown>) => {
      const value = { loadAgentIcon: vi.fn(async () => undefined), syncDurableDisplay: vi.fn(async () => undefined), syncDurableMembership: vi.fn(async () => undefined), agents };
      vi.mocked(useAgentStore.getState).mockReturnValue(value as never);
      return value;
    };
    it('reads the image again for a durable agent that shows one', () => {
      const agent = { id: 'a1', kind: 'durable', icon: 'a1.png' };
      const value = store({ a1: agent });
      iconChanged()('a1');
      expect(value.loadAgentIcon).toHaveBeenCalledExactlyOnceWith(agent);
    });
    it('leaves an agent with no icon shown, or an unknown one, to the config sync', () => {
      const value = store({ a1: { id: 'a1', kind: 'durable' }, q1: { id: 'q1', kind: 'quick', icon: 'q1.png' } });
      for (const id of ['a1', 'q1', 'missing']) iconChanged()(id);
      expect(value.loadAgentIcon).not.toHaveBeenCalled();
    });
  });

  describe('agent config changes (#3183)', () => {
    const configsChanged = () => vi.mocked(window.clubhouse.agent.onConfigsChanged).mock.calls[0][0] as (projectPath: string) => void;
    const mockStore = () => {
      const store = {
        syncDurableDisplay: vi.fn(async () => undefined),
        syncDurableMembership: vi.fn(async () => undefined),
      };
      vi.mocked(useAgentStore.getState).mockReturnValue(store as never);
      vi.mocked(useProjectStore.getState).mockReturnValue({ projects: [{ id: 'proj-1', path: '/p' }] } as never);
      return store;
    };

    it("syncs which agents a loaded project has", () => {
      const store = mockStore();
      configsChanged()('/p');
      expect(store.syncDurableDisplay).toHaveBeenCalledWith('/p');
      expect(store.syncDurableMembership).toHaveBeenCalledWith('proj-1', '/p');
    });

    it('only updates how agents look for a folder that is no loaded project, such as the Dispatcher', () => {
      const store = mockStore();
      configsChanged()('/base/dispatcher');
      expect(store.syncDurableDisplay).toHaveBeenCalledWith('/base/dispatcher');
      expect(store.syncDurableMembership).not.toHaveBeenCalled();
    });

    it('leaves membership to the main window in a pop-out', () => {
      const store = mockStore();
      vi.mocked(window.clubhouse.window.isPopout).mockReturnValueOnce(true);
      configsChanged()('/p');
      expect(store.syncDurableMembership).not.toHaveBeenCalled();
    });
  });

  describe('quick agent completion (#2033)', () => {
    let lastSelectCompleted: ReturnType<typeof vi.fn> = vi.fn();
    async function exitQuickAgent(agent: Record<string, unknown>, transcript: string | null, exitCode: number, lastOutput?: string, activeAgentId: string | null = null) {
      const addCompleted = vi.fn();
      const removeAgent = vi.fn();
      const selectCompleted = vi.fn();
      lastSelectCompleted = selectCompleted;
      vi.mocked(useAgentStore.getState).mockReturnValue({
        agents: { q1: agent },
        agentSpawnedAt: { q1: 1_000 },
        activeAgentId,
        agentDetailedStatus: {},
        agentIcons: {},
        updateAgentStatus: vi.fn(),
        handleHookEvent: vi.fn(),
        removeAgent,
        clearStaleStatuses: vi.fn(),
        setActiveAgent: vi.fn(),
        restoreProjectAgent: vi.fn(),
      } as never);
      vi.mocked(useQuickAgentStore.getState).mockReturnValue({ addCompleted, selectCompleted } as never);
      vi.mocked(window.clubhouse.agent.readTranscript).mockResolvedValue(transcript as never);

      const onExit = vi.mocked(window.clubhouse.pty.onExit).mock.calls[0][0];
      await onExit('q1', exitCode, lastOutput);
      expect(removeAgent).toHaveBeenCalledWith('q1');
      return addCompleted.mock.calls[0][0];
    }

    const headlessAgent = {
      id: 'q1', projectId: 'p1', name: 'quick-fox', kind: 'quick', status: 'running', mission: 'fix it',
      headless: true, orchestrator: 'claude-code', freeAgentMode: true, runCwd: '/repo/wt', runBaseSha: 'abc1234',
    };

    describe.each(['force', 'save-patch'] as const)('accepted %s parent deletion (#4511)', mode => {
      beforeEach(() => { vi.useFakeTimers(); });
      afterEach(() => { vi.clearAllTimers(); vi.useRealTimers(); });
      it.each([false, true])('preserves a delayed exit and finished record (headless: %s)', async headless => {
        const addCompleted = vi.fn();
        const state: AgentState = {
          ...useAgentStore.getState(),
          agents: {
            target: { id: 'target', projectId: 'p1', name: 'parent', kind: 'durable', status: 'sleeping', color: 'blue' },
            q1: { ...headlessAgent, headless, parentAgentId: 'target' },
          },
          agentSpawnedAt: { q1: 1_000 },
          agentTerminalAt: {},
          cancelledAgentIds: {},
          removeAgent: vi.fn((id: string) => { delete state.agents[id]; }),
          updateAgentStatus: vi.fn(),
        } as unknown as AgentState;
        Object.assign(state, createLifecycleSlice(update => {
          Object.assign(state, typeof update === 'function' ? update(state) : update);
        }, () => state));
        vi.mocked(useAgentStore.getState).mockReturnValue(state);
        vi.mocked(useQuickAgentStore.getState).mockReturnValue({ addCompleted, selectCompleted: vi.fn() } as never);
        window.clubhouse.agent.listHelpers = vi.fn().mockResolvedValue([]);
        window.clubhouse.agent.deleteAgent = vi.fn().mockImplementation(async () => {
          expect(window.clubhouse.agent.killAgent).not.toHaveBeenCalled();
          expect(state.agents.q1.status).toBe('running');
          return { ok: true, message: 'Deleted', deleted: true };
        });
        vi.mocked(window.clubhouse.agent.killAgent).mockResolvedValueOnce(undefined);
        vi.mocked(window.clubhouse.agent.readTranscript).mockResolvedValue(null);
        vi.mocked(window.clubhouse.agent.readQuickSummary).mockResolvedValue(null);
        vi.mocked(consumeCancelled).mockReturnValueOnce(true);

        expect(await state.executeDelete('target', mode, '/repo')).toEqual({ ok: true, message: 'Deleted' });
        expect(window.clubhouse.agent.killAgent).toHaveBeenCalledExactlyOnceWith('q1', '/repo', true);
        expect(state.agents.target).toBeUndefined();
        expect(state.agents.q1).toBeDefined();
        expect(state.cancelledAgentIds.q1).toBe(true);
        expect(addCompleted).not.toHaveBeenCalled();

        vi.advanceTimersByTime(999);
        expect(state.agents.q1).toBeDefined();
        const onExit = vi.mocked(window.clubhouse.pty.onExit).mock.calls[0][0];
        await onExit('q1', 137);
        expect(addCompleted).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
          id: 'q1', parentAgentId: 'target', mission: 'fix it', cancelled: true, exitCode: 137, startedAt: 1_000,
        }));
        expect(state.agents.q1).toBeUndefined();
        expect(state.removeAgent).toHaveBeenCalledWith('q1');
        vi.advanceTimersByTime(1);
        expect(state.removeAgent).toHaveBeenCalledTimes(2); // parent and child, no fallback duplicate
        expect(addCompleted).toHaveBeenCalledTimes(1);
      });
    });

    describe('parent deletion with an in-flight quick exit (#4511)', () => {
      beforeEach(() => { vi.useFakeTimers(); });
      afterEach(() => {
        vi.clearAllTimers();
        vi.useRealTimers();
        vi.mocked(consumeCancelled).mockImplementation(() => false);
      });

      it.each([
        { duringKill: false, headless: false },
        { duringKill: false, headless: true },
        { duringKill: true, headless: false },
        { duringKill: true, headless: true },
      ])('preserves cancellation and selection across a slow read ($duringKill, headless: $headless)', async ({ duringKill, headless }) => {
        // Use the actual store and cancellation consumer: real removal clears
        // both cancellation and selection, reproducing the fallback race.
        const actual = await vi.importActual<typeof import('./stores/agentStore')>('./stores/agentStore');
        const realStore = actual.useAgentStore;
        const originalRemoveAgent = realStore.getState().removeAgent;
        const removeAgent = vi.fn(originalRemoveAgent);
        realStore.setState({
          agents: {
            target: { id: 'target', projectId: 'p1', name: 'parent', kind: 'durable', status: 'sleeping', color: 'blue' },
            q1: { ...headlessAgent, kind: 'quick', status: 'running', color: 'gray', headless, parentAgentId: 'target' },
          },
          activeAgentId: 'q1',
          projectActiveAgent: { p1: 'q1' },
          agentSpawnedAt: { q1: 1_000 },
          agentTerminalAt: {},
          cancelledAgentIds: {},
          removeAgent,
        });
        vi.mocked(useAgentStore.getState).mockImplementation(realStore.getState);
        vi.mocked(consumeCancelled).mockImplementation(actual.consumeCancelled);
        const addCompleted = vi.fn();
        const selectCompleted = vi.fn();
        vi.mocked(useQuickAgentStore.getState).mockReturnValue({ addCompleted, selectCompleted } as never);
        window.clubhouse.agent.listHelpers = vi.fn().mockResolvedValue([]);
        window.clubhouse.agent.deleteAgent = vi.fn().mockResolvedValue({ ok: true, message: 'Deleted', deleted: true });

        let resolveRead!: (value: null) => void;
        const read = new Promise<null>(resolve => { resolveRead = resolve; });
        vi.mocked(window.clubhouse.agent.readTranscript).mockReturnValue(read);
        vi.mocked(window.clubhouse.agent.readQuickSummary).mockReturnValue(read);
        const onExit = vi.mocked(window.clubhouse.pty.onExit).mock.calls[0][0];
        let exit: Promise<void> | undefined;
        vi.mocked(window.clubhouse.agent.killAgent).mockImplementationOnce(async () => {
          if (duringKill) {
            // onExit enters its read before killAgent resolves and the delete
            // path has a chance to schedule its fallback (ordering A).
            exit = Promise.resolve(onExit('q1', 137));
          }
        });

        try {
          expect(await realStore.getState().executeDelete('target', 'force', '/repo')).toEqual({ ok: true, message: 'Deleted' });
          expect(window.clubhouse.agent.killAgent).toHaveBeenCalledExactlyOnceWith('q1', '/repo', true);
          if (!duringKill) {
            vi.advanceTimersByTime(500);
            exit = Promise.resolve(onExit('q1', 137)); // ordering B
          }
          expect(isQuickExitInFlight('q1')).toBe(true);
          expect(vi.getTimerCount()).toBe(0);
          expect(headless ? window.clubhouse.agent.readTranscript : window.clubhouse.agent.readQuickSummary).toHaveBeenCalledWith('q1');
          vi.advanceTimersByTime(2_000);
          expect(realStore.getState().agents.target).toBeUndefined();
          expect(realStore.getState().agents.q1).toBeDefined();
          expect(realStore.getState().cancelledAgentIds.q1).toBe(true);
          expect(realStore.getState().activeAgentId).toBe('q1');
          expect(removeAgent).not.toHaveBeenCalledWith('q1');
          expect(addCompleted).not.toHaveBeenCalled();
          expect(selectCompleted).not.toHaveBeenCalled();

          resolveRead(null);
          await exit;
          expect(addCompleted).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
            id: 'q1', cancelled: true, exitCode: 137, startedAt: 1_000,
          }));
          expect(selectCompleted).toHaveBeenCalledExactlyOnceWith('q1');
          expect(realStore.getState().agents.q1).toBeUndefined();
          expect(realStore.getState().cancelledAgentIds.q1).toBeUndefined();
          expect(realStore.getState().activeAgentId).toBeNull();
          expect(isQuickExitInFlight('q1')).toBe(false);
          expect(removeAgent).toHaveBeenCalledTimes(2);
        } finally {
          resolveRead(null);
          await exit;
          realStore.setState({ removeAgent: originalRemoveAgent });
        }
      });
    });

    it('records a run marked headless that has no mission (a PTY fallback), so its view can end (#2813)', async () => {
      const completed = await exitQuickAgent({ ...headlessAgent, mission: undefined }, null, 0);
      expect(completed).toMatchObject({ id: 'q1', mission: '', summary: null, exitCode: 0, headless: true });
    });

    it('records a Copilot-shaped transcript with no summary and the real exit code (#2813)', async () => {
      const transcript = [
        { type: 'assistant.message', data: { content: 'all done', toolRequests: [] } },
        { type: 'session.shutdown', data: {} },
      ].map((e) => JSON.stringify(e)).join('\n');
      const completed = await exitQuickAgent({ ...headlessAgent, orchestrator: 'copilot-cli' }, transcript, 0);
      expect(completed).toMatchObject({ summary: null, exitCode: 0, toolCalls: 0, filesModified: [] });
    });

    it('records files, stats, cwd, base sha and start time for a finished headless run', async () => {
      const lines = [
        { type: 'assistant', message: { id: 'm1', content: [{ type: 'tool_use', id: 't1', name: 'Write', input: { file_path: '/repo/wt/a.ts' } }], usage: { input_tokens: 10, output_tokens: 2 } }, _ts: 2_000 },
        { type: 'assistant', message: { id: 'm2', content: [{ type: 'tool_use', id: 't2', name: 'Edit', input: { file_path: '/repo/wt/b.ts' } }], usage: { input_tokens: 5, output_tokens: 1 } }, _ts: 3_000 },
        { type: 'result', result: 'Edited two files', total_cost_usd: 0.12, duration_ms: 4_000, _ts: 5_000 },
      ];
      const record = await exitQuickAgent(headlessAgent, lines.map((l) => JSON.stringify(l)).join('\n'), 0);

      expect(record).toMatchObject({
        id: 'q1',
        summary: 'Edited two files',
        filesModified: ['/repo/wt/a.ts', '/repo/wt/b.ts'],
        exitCode: 0,
        headless: true,
        costUsd: 0.12,
        durationMs: 4_000,
        toolsUsed: ['Write', 'Edit'],
        toolCalls: 2,
        inputTokens: 15,
        outputTokens: 3,
        cwd: '/repo/wt',
        baseSha: 'abc1234',
        startedAt: 1_000,
        freeAgentMode: true,
      });
      expect(record.stderrTail).toBeUndefined();
    });

    it('keeps the template a run started from, for Retry (D25)', async () => {
      const record = await exitQuickAgent({ ...headlessAgent, managedTemplateId: 'custom-workiq' }, '', 1);
      expect(record.managedTemplateId).toBe('custom-workiq');
    });

    it('adds no template to a run that started without one', async () => {
      expect(await exitQuickAgent(headlessAgent, '', 1)).not.toHaveProperty('managedTemplateId');
    });

    it('keeps the stderr tail and the failing exit code when a headless run fails', async () => {
      const record = await exitQuickAgent(headlessAgent, '', 1, 'Error: invalid API key');
      expect(record).toMatchObject({ summary: null, exitCode: 1, stderrTail: 'Error: invalid API key', filesModified: [] });
    });

    it('keeps the finished run on screen when it was the agent being viewed (#2019)', async () => {
      await exitQuickAgent(headlessAgent, '', 0, undefined, 'q1');
      expect(lastSelectCompleted).toHaveBeenCalledWith('q1');
    });

    it('does not select the finished run when another agent is on screen', async () => {
      await exitQuickAgent(headlessAgent, '', 0, undefined, 'other');
      expect(lastSelectCompleted).not.toHaveBeenCalled();
    });

    it('does not treat PTY output as stderr for non-headless quick agents', async () => {
      vi.mocked(window.clubhouse.agent.readQuickSummary).mockResolvedValue({ summary: 'done', filesModified: ['x.ts'] } as never);
      const record = await exitQuickAgent({ ...headlessAgent, headless: undefined }, null, 0, 'terminal noise');
      expect(record).toMatchObject({ summary: 'done', filesModified: ['x.ts'], cwd: '/repo/wt', startedAt: 1_000 });
      expect(record.stderrTail).toBeUndefined();
    });

    it('records cancellation via consumeCancelled when true and false otherwise', async () => {
      vi.mocked(consumeCancelled).mockReturnValueOnce(true);
      const cancelledRecord = await exitQuickAgent(headlessAgent, '', 143);
      expect(consumeCancelled).toHaveBeenCalledWith('q1');
      expect(cancelledRecord.cancelled).toBe(true);

      vi.mocked(consumeCancelled).mockReturnValueOnce(false);
      const normalRecord = await exitQuickAgent(headlessAgent, '', 0);
      expect(normalRecord.cancelled).toBe(false);
    });

    it('catches errors thrown by pluginEventBus.emit("agent:completed") on PTY exit without breaking completion', async () => {
      vi.mocked(pluginEventBus.emit).mockImplementation((event: string) => {
        if (event === 'agent:completed') {
          throw new Error('plugin bus failure');
        }
      });
      try {
        const record = await exitQuickAgent(headlessAgent, '', 0);
        expect(record).toMatchObject({ id: 'q1', exitCode: 0 });
        expect(pluginEventBus.emit).toHaveBeenCalledWith('agent:completed', {
          agentId: 'q1',
          exitCode: 0,
          name: 'quick-fox',
        });
      } finally {
        vi.mocked(pluginEventBus.emit).mockReset();
      }
    });
  });

  it('patches a durable agent a phone changed into the agent list (#2452)', () => {
    const onAgentUpdated = vi.mocked(window.clubhouse.annex.onAgentUpdated).mock.calls[0][0];
    onAgentUpdated({ agentId: 'd1', name: 'calm-otter', color: 'rose', emoji: '🦦', model: null, orchestrator: 'codex-cli', freeAgentMode: true });
    const patch = lastCall(vi.mocked(useAgentStore.setState).mock.calls)[0] as (s: unknown) => { agents: Record<string, unknown> };
    const before = { agents: { d1: { id: 'd1', name: 'brave-otter', color: 'indigo', icon: 'd1.png', model: 'opus', status: 'sleeping' } } };
    expect(patch(before).agents.d1).toEqual({ id: 'd1', name: 'calm-otter', color: 'rose', emoji: '🦦', icon: undefined, model: undefined, orchestrator: 'codex-cli', freeAgentMode: true, status: 'sleeping' });
    // An agent this window doesn't know is left alone.
    expect(patch({ agents: {} })).toEqual({ agents: {} });
  });

  it('shows a toast when materialization fails but the agent continues waking', () => {
    expect(window.clubhouse.agent.onAgentMaterializationFailed).toHaveBeenCalled();
    const onMaterializationFailed = vi.mocked(window.clubhouse.agent.onAgentMaterializationFailed).mock.calls[0][0];

    onMaterializationFailed('agent-1', 'malformed wildcard template');

    expect(mockAddToast).toHaveBeenCalledWith(
      'Agent agent-1 started without its latest setup: malformed wildcard template',
      'error',
    );
  });

  it('shows a toast with the reason when an agent falls back from chat', () => {
    const onRuntimeNotice = vi.mocked(window.clubhouse.chat.onRuntimeNotice).mock.calls[0][0];
    onRuntimeNotice('agent-unknown', { level: 'warn', code: 'fallback', message: 'Opened in the Terminal view: Claude Code (Agent SDK) handshake failed: boom' });
    expect(mockAddToast).toHaveBeenCalledWith('agent-unknown: Opened in the Terminal view: Claude Code (Agent SDK) handshake failed: boom', 'info');
  });

  it('keeps the chat fallback reason for the launch error card (#2088)', () => {
    const onRuntimeNotice = vi.mocked(window.clubhouse.chat.onRuntimeNotice).mock.calls[0][0];
    onRuntimeNotice('agent-1', { level: 'warn', code: 'fallback', message: 'Opened in the Terminal view: Codex (app-server) failed to start: no rollout found for thread id 562a' });
    expect(mockNoteLaunchFailure).toHaveBeenCalledWith('agent-1', 'Codex (app-server) failed to start: no rollout found for thread id 562a');

    mockNoteLaunchFailure.mockClear();
    onRuntimeNotice('agent-1', { level: 'info', code: 'untested_cli_version', message: 'Codex 0.200 is untested' });
    expect(mockNoteLaunchFailure).not.toHaveBeenCalled();
  });

  describe('a chat start that failed with no terminal (#3785)', () => {
    async function failWith(code: string, mission: string | undefined, draft = '') {
      const { useChatDraftStore } = await import('./features/agents/chat/useChatSession');
      useChatDraftStore.setState({ drafts: draft ? { 'agent-1': draft } : {} });
      const updateAgentStatus = vi.fn();
      // The handler reads the store once per notice.
      vi.mocked(useAgentStore.getState).mockReturnValueOnce({
        ...useAgentStore.getState(),
        agents: { 'agent-1': { id: 'agent-1', name: 'bold-falcon', mission } },
        updateAgentStatus,
        noteLaunchFailure: mockNoteLaunchFailure,
      } as unknown as ReturnType<typeof useAgentStore.getState>);
      const onRuntimeNotice = vi.mocked(window.clubhouse.chat.onRuntimeNotice).mock.calls[0][0];
      onRuntimeNotice('agent-1', { level: 'warn', code, message: "Antigravity CLI chat didn't start: sign in" });
      return { updateAgentStatus, drafts: useChatDraftStore.getState().drafts };
    }

    it('marks the agent failed with the reason, however long the start took', async () => {
      const { updateAgentStatus } = await failWith('chat_start_failed', undefined);
      expect(updateAgentStatus).toHaveBeenCalledWith('agent-1', 'error', 1, "Antigravity CLI chat didn't start: sign in");
      expect(mockNoteLaunchFailure).toHaveBeenCalledWith('agent-1', "Antigravity CLI chat didn't start: sign in");
    });

    it('puts a first message that never reached the agent back in its chat draft, unsent', async () => {
      expect((await failWith('chat_start_failed', 'fix the build')).drafts['agent-1']).toBe('fix the build');
    });

    it('never overwrites a draft the person already has', async () => {
      expect((await failWith('chat_start_failed', 'fix the build', 'my own words')).drafts['agent-1']).toBe('my own words');
    });

    it('does not restore a message that may have been sent (failed after the session started)', async () => {
      const { updateAgentStatus, drafts } = await failWith('chat_start_failed_after_start', 'fix the build');
      expect(updateAgentStatus).toHaveBeenCalledWith('agent-1', 'error', 1, expect.any(String));
      expect(drafts['agent-1']).toBeUndefined();
    });
  });

  it('should register keyboard event listener with handleShortcutKeydown', () => {
    expect(window.addEventListener).toHaveBeenCalledWith('keydown', handleShortcutKeydown);
    expect(window.removeEventListener).not.toHaveBeenCalledWith('keydown', handleShortcutKeydown);
  });

  it('registers the annex status listener once, updates annexStore, and unsubscribes on cleanup (#4505)', () => {
    const prevStatus = useAnnexStore.getState().status;
    try {
      expect(window.clubhouse.annex.onStatusChanged).toHaveBeenCalledTimes(1);
      const statusCallback = vi.mocked(window.clubhouse.annex.onStatusChanged).mock.calls[0][0];
      const nextStatus = {
        advertising: true,
        port: 4321,
        pin: '1234',
        connectedCount: 2,
        fingerprint: 'fp-annex',
        alias: 'Studio',
        icon: 'computer',
        color: 'indigo',
      };
      statusCallback(nextStatus);
      expect(useAnnexStore.getState().status).toEqual(nextStatus);

      cleanup();
      cleanup = () => {};
      expect(mockRemovers.onStatusChanged).toHaveBeenCalledTimes(1);
    } finally {
      useAnnexStore.setState({ status: prevStatus });
    }
  });

  it('clears stale agent statuses every 10s and stops the interval on cleanup', () => {
    cleanup();
    cleanup = () => {};
    vi.useFakeTimers();
    try {
      const clearStaleStatuses = vi.fn();
      vi.mocked(useAgentStore.getState).mockReturnValue({
        ...useAgentStore.getState(),
        clearStaleStatuses,
      });

      cleanup = initAppEventBridge();

      vi.advanceTimersByTime(9_999);
      expect(clearStaleStatuses).not.toHaveBeenCalled();

      vi.advanceTimersByTime(1);
      expect(clearStaleStatuses).toHaveBeenCalledTimes(1);

      vi.advanceTimersByTime(10_000);
      expect(clearStaleStatuses).toHaveBeenCalledTimes(2);

      cleanup();
      cleanup = () => {};
      clearStaleStatuses.mockClear();

      vi.advanceTimersByTime(30_000);
      expect(clearStaleStatuses).not.toHaveBeenCalled();
    } finally {
      cleanup();
      cleanup = () => {};
      vi.useRealTimers();
    }
  });

  it('should subscribe to agentStore for status change emitter', () => {
    expect(useAgentStore.subscribe).toHaveBeenCalled();
  });

  it('should subscribe to stores for notification clearing', () => {
    // Notification clearing subscribes to agent, project, and UI stores
    expect(useAgentStore.subscribe).toHaveBeenCalled();
    expect(useProjectStore.subscribe).toHaveBeenCalled();
    expect(useUIStore.subscribe).toHaveBeenCalled();
  });

  it('should return a cleanup function', () => {
    expect(typeof cleanup).toBe('function');
  });

  it('should remove handleShortcutKeydown keyboard listener on cleanup', () => {
    cleanup();
    expect(window.removeEventListener).toHaveBeenCalledWith('keydown', handleShortcutKeydown);
  });

  it('should access stores via getState() not hooks', () => {
    // The hook event handler should use getState() and never invoke React store hooks
    const hookCallback = vi.mocked(window.clubhouse.agent.onHookEvent).mock.calls[0][0];
    hookCallback('agent_1', {
      kind: 'pre_tool',
      toolName: 'Bash',
      timestamp: Date.now(),
    });

    expect(useAgentStore.getState).toHaveBeenCalled();
    expect(useAgentStore).not.toHaveBeenCalled();
    expect(useProjectStore).not.toHaveBeenCalled();
    expect(useUIStore).not.toHaveBeenCalled();
    expect(useToastStore).not.toHaveBeenCalled();
    expect(useQuickAgentStore).not.toHaveBeenCalled();
  });

  it('does NOT surface a toast for orchestrator notification-hook events (auto-grab removed)', () => {
    // Regression guard for the #1507 auto-grab: Claude Code's own "Claude is
    // waiting for your input" Notification hook must no longer produce a toast.
    const agent = createAgent('a1', 'proj-1');
    vi.mocked(useAgentStore.getState).mockReturnValue({
      agents: { a1: agent },
      activeAgentId: null,
      agentDetailedStatus: {},
      agentIcons: {},
      updateAgentStatus: vi.fn(),
      handleHookEvent: vi.fn(),
      removeAgent: vi.fn(),
      clearStaleStatuses: vi.fn(),
      setActiveAgent: vi.fn(),
      restoreProjectAgent: vi.fn(),
    } as never);

    const mockAddToast = vi.fn();
    vi.mocked(useToastStore.getState).mockReturnValue({
      addToast: mockAddToast,
      removeToast: vi.fn(),
      toasts: [],
    } as never);

    const hookCallback = vi.mocked(window.clubhouse.agent.onHookEvent).mock.calls[0][0];
    hookCallback('a1', {
      kind: 'notification',
      message: 'Claude is waiting for your input',
      timestamp: Date.now(),
    });

    expect(mockAddToast).not.toHaveBeenCalled();
  });

  it('applies a status read from the screen without treating it as the CLI’s own hook', async () => {
    const handleHookEvent = vi.fn();
    vi.mocked(useAgentStore.getState).mockReturnValue({
      agents: { a1: createAgent('a1', 'proj-1') }, activeAgentId: null, agentDetailedStatus: {}, agentIcons: {}, handleHookEvent,
    } as never);
    vi.mocked(pluginEventBus.emit).mockClear();
    const hookCallback = vi.mocked(window.clubhouse.agent.onHookEvent).mock.calls[0][0];
    const event = { kind: 'notification', terminalState: 'idle', timestamp: Date.now() };
    hookCallback('a1', event);
    expect(handleHookEvent).toHaveBeenCalledWith('a1', event);
    expect(pluginEventBus.emit).not.toHaveBeenCalledWith('agent:hook', expect.anything());
  });

  describe('quick agent auto-exit on stop', () => {
    const stopQuickAgent = async () => {
      const agent = { ...createAgent('q1', 'proj-1'), kind: 'quick' };
      vi.mocked(useAgentStore.getState).mockReturnValue({
        agents: { q1: agent }, activeAgentId: null, agentDetailedStatus: {}, agentIcons: {},
        handleHookEvent: vi.fn(),
      } as never);
      vi.mocked(useProjectStore.getState).mockReturnValue({ projects: [{ id: 'proj-1', path: '/p' }] } as never);
      const hookCallback = vi.mocked(window.clubhouse.agent.onHookEvent).mock.calls[0][0];
      hookCallback('q1', { kind: 'stop', timestamp: Date.now() });
      await vi.advanceTimersByTimeAsync(2000);
    };
    beforeEach(() => { vi.useFakeTimers(); });
    afterEach(() => { vi.useRealTimers(); });

    it('closes a terminal quick agent once it finishes', async () => {
      await stopQuickAgent();
      expect(window.clubhouse.agent.killAgent).toHaveBeenCalledWith('q1', '/p', undefined, true);
    });

    it('keeps a quick agent in chat open: the turn ended, not the conversation', async () => {
      vi.mocked(window.clubhouse.chat.getAgentRuntime).mockResolvedValueOnce({ chat: true } as never);
      await stopQuickAgent();
      expect(window.clubhouse.agent.killAgent).not.toHaveBeenCalled();
    });
  });

  it('routes agent attention (notify_user) to checkAndNotify with the attention kind', () => {
    const agent = createAgent('a1', 'proj-1');
    vi.mocked(useAgentStore.getState).mockReturnValue({
      agents: { a1: agent },
      activeAgentId: null,
      agentDetailedStatus: {},
      agentIcons: {},
      updateAgentStatus: vi.fn(),
      handleHookEvent: vi.fn(),
      removeAgent: vi.fn(),
      clearStaleStatuses: vi.fn(),
      setActiveAgent: vi.fn(),
      restoreProjectAgent: vi.fn(),
    } as never);

    const attentionCallback = vi.mocked(window.clubhouse.app.onAgentAttention).mock.calls[0][0];
    attentionCallback('a1', { message: 'Need a decision', title: 'Blocked' });

    expect(mockCheckAndNotify).toHaveBeenCalledWith(
      agent.name,
      'attention',
      undefined,
      'a1',
      'proj-1',
      { message: 'Need a decision', title: 'Blocked' },
    );
  });

  it('routes agent attention for an unknown agent with a generic name and no crash', () => {
    vi.mocked(useAgentStore.getState).mockReturnValue({
      agents: {},
      activeAgentId: null,
      agentDetailedStatus: {},
      agentIcons: {},
      updateAgentStatus: vi.fn(),
      handleHookEvent: vi.fn(),
      removeAgent: vi.fn(),
      clearStaleStatuses: vi.fn(),
      setActiveAgent: vi.fn(),
      restoreProjectAgent: vi.fn(),
    } as never);

    const attentionCallback = vi.mocked(window.clubhouse.app.onAgentAttention).mock.calls[0][0];
    attentionCallback('ghost', { message: 'hello' });

    expect(mockCheckAndNotify).toHaveBeenCalledWith(
      'Agent',
      'attention',
      undefined,
      'ghost',
      undefined,
      { message: 'hello' },
    );
  });

  it('puts a delete the user decides under Needs you with the facts, without opening the delete dialog (#2229)', () => {
    const openDeleteDialog = vi.fn();
    useHelperDisposeRequestStore.setState({ requests: {} });
    vi.mocked(useAgentStore.getState).mockReturnValue({
      agents: {
        orch: { id: 'orch', name: 'Orchestrator', projectId: 'proj-1', kind: 'durable', status: 'running' },
        helper: { id: 'helper', name: 'Docs', projectId: 'proj-1', kind: 'durable', status: 'running' },
      },
      deleteDialogAgent: null,
      openDeleteDialog,
    } as never);

    const callback = vi.mocked(window.clubhouse.agent.onHelperDisposeRequest).mock.calls[0][0];
    const request = {
      projectPath: '/p', orchestratorId: 'orch', helperId: 'helper', helperName: 'Docs',
      checks: { dirty: 2, unpushed: 1, unmerged: 0 }, forceRequested: true,
    };
    callback(request);

    expect(openDeleteDialog).not.toHaveBeenCalled();
    expect(useHelperDisposeRequestStore.getState().requests.helper).toMatchObject({ request, orchestratorName: 'Orchestrator' });
    // The notification is on the helper, so clicking it selects the helper.
    expect(mockCheckAndNotify).toHaveBeenCalledWith(
      'Docs', 'attention', undefined, 'helper', 'proj-1',
      {
        title: 'Orchestrator asked to delete Docs',
        message: 'Orchestrator asked to delete this helper (forced). 2 uncommitted files, 1 unpushed commit.',
      },
    );
  });

  it('drops a delete request that was answered from a paired phone (#159)', () => {
    useHelperDisposeRequestStore.setState({ requests: {} });
    useHelperDisposeRequestStore.getState().add({
      projectPath: '/p', orchestratorId: 'orch', helperId: 'helper', helperName: 'Docs',
      checks: { dirty: 0, unpushed: 0, unmerged: 0 }, forceRequested: false,
    }, 'Orchestrator');
    const closed = vi.mocked(window.clubhouse.agent.onHelperDisposeRequestClosed).mock.calls[0][0];
    closed('helper');
    expect(useHelperDisposeRequestStore.getState().requests).toEqual({});
  });

  it('ignores a delete request for a helper this window does not have', () => {
    useHelperDisposeRequestStore.setState({ requests: {} });
    vi.mocked(useAgentStore.getState).mockReturnValue({ agents: {}, deleteDialogAgent: null, openDeleteDialog: vi.fn() } as never);
    const callback = vi.mocked(window.clubhouse.agent.onHelperDisposeRequest).mock.calls[0][0];
    callback({
      projectPath: '/p', orchestratorId: 'orch', helperId: 'ghost', helperName: 'Ghost',
      checks: { dirty: 0, unpushed: 0, unmerged: 0 }, forceRequested: false,
    });
    expect(useHelperDisposeRequestStore.getState().requests).toEqual({});
    expect(mockCheckAndNotify).not.toHaveBeenCalled();
  });

  it('adds and closes helper start requests from main, and loads the waiting ones (#2234)', async () => {
    const request = {
      requestId: 'hstart_1', projectPath: '/p', orchestratorId: 'orch', orchestratorName: 'Orch',
      args: { name: 'impl-ipc', task: 'Connection the IPC' }, createdAt: '2026-10-18T10:00:00.000Z', expiresAt: '2026-10-19T10:00:00.000Z',
    };
    const added = vi.mocked(window.clubhouse.agent.onHelperStartRequest).mock.calls[0][0];
    const closed = vi.mocked(window.clubhouse.agent.onHelperStartRequestsClosed).mock.calls[0][0];
    added(request);
    expect(useHelperStartRequestStore.getState().requests.hstart_1).toEqual(request);
    closed(['hstart_1']);
    expect(useHelperStartRequestStore.getState().requests).toEqual({});
    expect(window.clubhouse.agent.listHelperStartRequests).toHaveBeenCalled();
  });

  it('registers the protocol action listener and pulls any pending action', () => {
    expect(window.clubhouse.app.onProtocolAction).toHaveBeenCalled();
    expect(window.clubhouse.app.getPendingProtocolAction).toHaveBeenCalled();
  });


  // ── Durable permission queue (issue #1553) ───────────────────────────
  describe('permission queue listeners', () => {
    it('subscribes to pending and settled permission broadcasts', () => {
      expect(window.clubhouse.agent.onPermissionPending).toHaveBeenCalled();
      expect(window.clubhouse.agent.onPermissionSettled).toHaveBeenCalled();
    });

    it('seeds the store from the main process so a reload keeps live prompts', async () => {
      const pending = {
        requestId: 'req-hydrate', agentId: 'agent-1', toolName: 'Skill',
        createdAt: 1_000, timeoutMs: 110_000,
      };
      vi.mocked(window.clubhouse.agent.listPendingPermissions).mockResolvedValueOnce([pending]);

      cleanup();
      cleanup = initAppEventBridge();
      await vi.waitFor(() => {
        expect(usePendingPermissionStore.getState().byRequestId['req-hydrate']).toBeDefined();
      });
    });

    it('adds a request when the pending broadcast fires', () => {
      usePendingPermissionStore.setState({ byRequestId: {} });
      const callback = vi.mocked(window.clubhouse.agent.onPermissionPending).mock.calls[0][0];

      callback('agent-1', {
        requestId: 'req-new', agentId: 'agent-1', toolName: 'AskUserQuestion',
        createdAt: 2_000, timeoutMs: 110_000,
      });

      expect(usePendingPermissionStore.getState().byRequestId['req-new']).toMatchObject({
        toolName: 'AskUserQuestion',
      });
    });

    it('drops a request when the settled broadcast fires and clears status-only needs_permission ghost when none remain', () => {
      useAgentStore.setState({
        agents: {
          'agent-1': { id: 'agent-1', projectId: 'p1', name: 'Agent 1', kind: 'durable', status: 'running', color: 'blue' } as never,
        },
        agentDetailedStatus: {
          'agent-1': { state: 'needs_permission', message: 'Needs permission', toolName: 'Skill', timestamp: 1_000 },
        },
      });
      usePendingPermissionStore.setState({
        byRequestId: {
          'req-gone': {
            requestId: 'req-gone', agentId: 'agent-1', toolName: 'Skill',
            createdAt: 1_000, timeoutMs: 110_000,
          },
        },
      });
      const callback = vi.mocked(window.clubhouse.agent.onPermissionSettled).mock.calls[0][0];

      callback('agent-1', { requestId: 'req-gone', agentId: 'agent-1', decision: 'ask' });

      expect(usePendingPermissionStore.getState().byRequestId['req-gone']).toBeUndefined();
      expect(useAgentStore.getState().agentDetailedStatus['agent-1']).toBeUndefined();
    });

    it('clears pending permissions when a local agent transitions to sleeping', () => {
      useAgentStore.setState({
        agents: {
          'agent-stop': { id: 'agent-stop', projectId: 'p1', name: 'Helper', kind: 'durable', status: 'running', color: 'blue' } as never,
        },
      });
      usePendingPermissionStore.setState({
        byRequestId: {
          'req-stop': {
            requestId: 'req-stop', agentId: 'agent-stop', toolName: 'Bash',
            createdAt: 1_000, timeoutMs: 110_000,
          },
        },
      });
      const onSleeping = vi.mocked(window.clubhouse.agent.onAgentSleeping).mock.calls[0][0];
      onSleeping('agent-stop');
      expect(usePendingPermissionStore.getState().byRequestId['req-stop']).toBeUndefined();
    });

    it('removes the listeners on cleanup', () => {
      cleanup();
      expect(mockRemovers.onPermissionPending).toHaveBeenCalled();
      expect(mockRemovers.onPermissionSettled).toHaveBeenCalled();
      cleanup = initAppEventBridge();
    });
  });
});

describe('handleProtocolAction', () => {
  let previousChrome: boolean;
  beforeEach(() => {
    vi.clearAllMocks();
    previousChrome = useChromeFlagStore.getState().enabled;
    useChromeFlagStore.setState({ enabled: false });
    useAgentPanelStore.setState({ panels: {}, activeScope: null });
    useFilePreviewStore.getState().close();
  });
  afterEach(() => {
    useChromeFlagStore.setState({ enabled: previousChrome });
    useAgentPanelStore.setState({ panels: {}, activeScope: null });
    useFilePreviewStore.getState().close();
  });

  it('open-file activates the project, switches to the files tab, and opens the file', () => {
    vi.useFakeTimers();
    try {
      const setActiveProject = vi.fn();
      const setExplorerTab = vi.fn();
      vi.mocked(useProjectStore.getState).mockReturnValue({ setActiveProject } as never);
      vi.mocked(useUIStore.getState).mockReturnValue({ setExplorerTab } as never);

      handleProtocolAction({ kind: 'open-file', projectId: 'p1', relativePath: 'src/a.ts' });

      expect(setActiveProject).toHaveBeenCalledWith('p1');
      expect(setExplorerTab).toHaveBeenCalledWith('plugin:files', 'p1');
      // openTab is deferred to let the files panel mount
      expect(fileState.openTab).not.toHaveBeenCalled();
      vi.runAllTimers();
      expect(fileState.openTab).toHaveBeenCalledWith('src/a.ts', { preview: false });
    } finally {
      vi.useRealTimers();
    }
  });

  it('open-file with a line and column goes there', () => {
    vi.useFakeTimers();
    try {
      vi.mocked(useProjectStore.getState).mockReturnValue({ setActiveProject: vi.fn() } as never);
      vi.mocked(useUIStore.getState).mockReturnValue({ setExplorerTab: vi.fn() } as never);

      handleProtocolAction({ kind: 'open-file', projectId: 'p1', relativePath: 'src/a.ts', line: 12, column: 5 });
      vi.runAllTimers();
      expect(fileState.navigateToMatch).toHaveBeenCalledWith('src/a.ts', 12, 5);
      expect(fileState.openTab).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('open-folder adds the project then switches to its files tab', async () => {
    const project = { id: 'p2', name: 'beta', path: '/tmp/beta' };
    const addProject = vi.fn().mockResolvedValue(project);
    const setExplorerTab = vi.fn();
    vi.mocked(useProjectStore.getState).mockReturnValue({ addProject } as never);
    vi.mocked(useUIStore.getState).mockReturnValue({ setExplorerTab } as never);

    handleProtocolAction({ kind: 'open-folder', folderPath: '/tmp/beta' });

    expect(addProject).toHaveBeenCalledWith('/tmp/beta');
    // Flush the addProject promise chain
    await Promise.resolve();
    await Promise.resolve();
    expect(setExplorerTab).toHaveBeenCalledWith('plugin:files', 'p2');
  });

  it('in Chrome, opens the active agent Files panel at the requested path and location', () => {
    useChromeFlagStore.setState({ enabled: true });
    const scope = { hostId: 'local', projectId: 'p1', agentId: 'a1' };
    const setExplorerTab = vi.fn();
    const setActiveProject = vi.fn();
    vi.mocked(useProjectStore.getState).mockReturnValue({
      activeProjectId: 'p1', projects: [{ id: 'p1', path: '/tmp/alpha' }], setActiveProject,
    } as never);
    vi.mocked(useAgentStore.getState).mockReturnValue({
      activeAgentId: 'a1', agents: { a1: { ...createAgent('a1', 'p1'), worktreePath: '/tmp/alpha/agent' } },
    } as never);
    vi.mocked(useUIStore.getState).mockReturnValue({ setExplorerTab } as never);
    useAgentPanelStore.setState({ activeScope: scope });

    handleProtocolAction({ kind: 'open-file', projectId: 'p1', relativePath: 'agent/src/a.ts', line: 12, column: 5 });

    expect(useAgentPanelStore.getState().panels[panelScopeKey(scope)]).toMatchObject({
      open: true, surface: 'files', innerTabs: { files: { activeTab: 'src/a.ts', tabs: [
        expect.objectContaining({ id: 'src/a.ts', location: { line: 12, column: 5 } }),
      ] } },
    });
    expect(useFilePreviewStore.getState().target).toBeNull();
    expect(setActiveProject).not.toHaveBeenCalled();
    expect(setExplorerTab).not.toHaveBeenCalled();
    expect(fileState.openTab).not.toHaveBeenCalled();
    expect(fileState.navigateToMatch).not.toHaveBeenCalled();
  });

  it('in Chrome, previews the resolved file when no agent panel is active', () => {
    useChromeFlagStore.setState({ enabled: true });
    const setExplorerTab = vi.fn();
    vi.mocked(useProjectStore.getState).mockReturnValue({ projects: [{ id: 'p1', path: '/tmp/alpha' }] } as never);
    vi.mocked(useUIStore.getState).mockReturnValue({ setExplorerTab } as never);

    handleProtocolAction({ kind: 'open-file', projectId: 'p1', relativePath: 'src/a.ts', line: 12, column: 5 });

    expect(useFilePreviewStore.getState().target).toEqual({ path: '/tmp/alpha/src/a.ts', line: 12, col: 5 });
    expect(useAgentPanelStore.getState().panels).toEqual({});
    expect(setExplorerTab).not.toHaveBeenCalled();
    expect(fileState.openTab).not.toHaveBeenCalled();
    expect(fileState.navigateToMatch).not.toHaveBeenCalled();
  });

  it('in Chrome, adds a folder and opens its agent view', async () => {
    useChromeFlagStore.setState({ enabled: true });
    const project = { id: 'p2', name: 'beta', path: '/tmp/beta' };
    const addProject = vi.fn().mockResolvedValue(project);
    const setExplorerTab = vi.fn();
    vi.mocked(useProjectStore.getState).mockReturnValue({ addProject } as never);
    vi.mocked(useUIStore.getState).mockReturnValue({ setExplorerTab } as never);

    handleProtocolAction({ kind: 'open-folder', folderPath: '/tmp/beta' });
    await Promise.resolve();
    await Promise.resolve();

    expect(addProject).toHaveBeenCalledWith('/tmp/beta');
    expect(setExplorerTab).toHaveBeenCalledExactlyOnceWith('agents', 'p2');
    expect(useFilePreviewStore.getState().target).toBeNull();
    expect(useAgentPanelStore.getState().panels).toEqual({});
  });

  it('open-folder shows an error toast when adding the project fails', async () => {
    const addProject = vi.fn().mockRejectedValue(new Error('nope'));
    const addToast = vi.fn();
    vi.mocked(useProjectStore.getState).mockReturnValue({ addProject } as never);
    vi.mocked(useToastStore.getState).mockReturnValue({ addToast } as never);

    handleProtocolAction({ kind: 'open-folder', folderPath: '/tmp/beta' });

    // Flush the addProject rejection chain
    await Promise.resolve();
    await Promise.resolve();
    expect(addToast).toHaveBeenCalledWith('Failed to open folder as a project', 'error');
  });

  it('open-file-not-found opens an in-app read-only preview without adding a project', () => {
    const addToast = vi.fn();
    vi.mocked(useToastStore.getState).mockReturnValue({ addToast } as never);

    handleProtocolAction({ kind: 'open-file-not-found', filePath: '/x/y.ts', line: 12, column: 5 });

    expect(useFilePreviewStore.getState().target).toEqual({ path: '/x/y.ts', line: 12, col: 5 });
    expect(addToast).not.toHaveBeenCalled();
    useFilePreviewStore.getState().close();
  });

  it("says a file in the Dispatcher's folder doesn't open in Files, and opens no project (#2557)", () => {
    const addToast = vi.fn();
    const setActiveProject = vi.fn();
    vi.mocked(useToastStore.getState).mockReturnValue({ addToast } as never);
    vi.mocked(useProjectStore.getState).mockReturnValue({ setActiveProject } as never);

    handleProtocolAction({ kind: 'open-file', projectId: '__dispatcher__', relativePath: 'notes/plan.md' });

    expect(addToast).toHaveBeenCalledWith('notes/plan.md is in the Dispatcher’s folder, which doesn’t open in Files.', 'error');
    expect(setActiveProject).not.toHaveBeenCalled();
  });
});
