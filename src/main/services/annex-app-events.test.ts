import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { APP_UPDATE_CHANGED_EVENT, type AppUpdateStatus } from '../../shared/app-update';
import type { ChatEvent } from '../../shared/chat';
import { BULLETIN_CHANGED_EVENT } from '../../shared/group-change-events';
import { IPC } from '../../shared/ipc-channels';
import type { AgentDetailedStatus, AgentHookEvent, CanvasMutation } from '../../shared/types';
import type { LiveAudience } from './annex-live-frames';
import { DISPATCHER_CHANGED_EVENT, DISPATCHER_PRESENCE_EVENT } from './mobile-dispatcher';
import { GRANT_REQUEST_OPENED_EVENT, GRANT_REQUEST_RESOLVED_EVENT } from './mobile-grant-requests';
import { HELPER_ROUTING_CHANGED_EVENT } from './mobile-helper-routing';
import { MOBILE_PROJECT_LINKS_EVENT } from './mobile-project-links';

type Listener<T extends unknown[] = unknown[]> = (...args: T) => void;

const mocks = vi.hoisted(() => {
  const subs = {
    windowBroadcast: [] as Array<{ fn: (channel: string, args: unknown[]) => void; unsub: ReturnType<typeof vi.fn> }>,
    ptyData: [] as Array<{ fn: (agentId: string, data: string, outputSeq?: number) => void; unsub: ReturnType<typeof vi.fn> }>,
    chatEvent: [] as Array<{ fn: (event: ChatEvent, audience?: ReadonlyMap<unknown, () => boolean>) => void; unsub: ReturnType<typeof vi.fn> }>,
    appEvent: [] as Array<{ fn: (event: Record<string, unknown>) => void; unsub: ReturnType<typeof vi.fn> }>,
    authChange: [] as Array<{ fn: (agentId: string) => void; unsub: ReturnType<typeof vi.fn> }>,
    hookEvent: [] as Array<{ fn: (agentId: string, event: AgentHookEvent) => void; unsub: ReturnType<typeof vi.fn> }>,
    ptyExit: [] as Array<{ fn: (agentId: string, exitCode: number) => void; unsub: ReturnType<typeof vi.fn> }>,
    permissionReq: [] as Array<{ fn: (perm: Record<string, unknown>) => void; unsub: ReturnType<typeof vi.fn> }>,
    permissionChange: [] as Array<{ fn: () => void; unsub: ReturnType<typeof vi.fn> }>,
    groupProjectChanged: [] as Array<{ fn: (action: string, project: unknown) => void; unsub: ReturnType<typeof vi.fn> }>,
    bulletinMessage: [] as Array<{ fn: (projectId: string, message: unknown) => void; unsub: ReturnType<typeof vi.fn> }>,
    boardChanged: [] as Array<{ fn: (ids: unknown) => void; unsub: ReturnType<typeof vi.fn> }>,
    rosterChanged: [] as Array<{ fn: (ids: unknown) => void; unsub: ReturnType<typeof vi.fn> }>,
    importsChanged: [] as Array<{ fn: (ids: unknown) => void; unsub: ReturnType<typeof vi.fn> }>,
    projectLinks: [] as Array<{ fn: (change: { recordsChanged: boolean }) => void; unsub: ReturnType<typeof vi.fn> }>,
    startRequests: [] as Array<{ fn: () => void; unsub: ReturnType<typeof vi.fn> }>,
    grantRequests: [] as Array<{ fn: (change: Record<string, unknown>) => void; unsub: ReturnType<typeof vi.fn> }>,
    disposeRequests: [] as Array<{ fn: () => void; unsub: ReturnType<typeof vi.fn> }>,
    projectsChanged: [] as Array<{ fn: () => void; unsub: ReturnType<typeof vi.fn> }>,
    helperRouting: [] as Array<{ fn: (revision: number) => void; unsub: ReturnType<typeof vi.fn> }>,
    appUpdate: [] as Array<{ fn: () => void; unsub: ReturnType<typeof vi.fn> }>,
    dispatcher: [] as Array<{ fn: (state: Record<string, unknown>) => void; unsub: ReturnType<typeof vi.fn> }>,
    dispatcherPresence: [] as Array<{ fn: () => void; unsub: ReturnType<typeof vi.fn> }>,
    groupRegistry: [] as Array<{ fn: () => void; unsub: ReturnType<typeof vi.fn> }>,
    artifactChange: [] as Array<{ fn: (payload: Record<string, unknown>) => void; unsub: ReturnType<typeof vi.fn> }>,
    artifactPresentation: [] as Array<{ fn: (event: Record<string, unknown>) => void; unsub: ReturnType<typeof vi.fn> }>,
  };

  function register<T extends Listener>(bucket: Array<{ fn: T; unsub: ReturnType<typeof vi.fn> }>) {
    return vi.fn((fn: T) => {
      const unsub = vi.fn(() => {
        const idx = bucket.findIndex((item) => item.fn === fn);
        if (idx >= 0) bucket.splice(idx, 1);
      });
      bucket.push({ fn, unsub });
      return unsub;
    });
  }

  return {
    subs,
    register,
    ptyObservationListeners: new Map<string, () => void>(),
    observationRevisions: new Map<string, number>(),
    observationProjectPaths: new Map<string, string>(),
    detailedStatusCache: new Map<string, AgentDetailedStatus>(),
    agentLastActivity: new Map<string, number>(),
    trackedQuickAgents: new Map<string, Record<string, unknown>>(),
    quickAgentCleanupTimers: new Map<string, ReturnType<typeof setTimeout>>(),
    terminalPromptState: new Map<string, AgentDetailedStatus>(),
    chatEventTraceparent: vi.fn((_e: ChatEvent) => '00-trace-span-01' as string | undefined),
    getAgentRuntime: vi.fn(),
    findProjectById: vi.fn(),
    observationDurablePath: vi.fn(),
    getDetailedStatus: vi.fn(),
    hookEventToDetailedStatus: vi.fn(),
    noteAgentActivity: vi.fn((_agentId: string, at?: number) => at ?? 123456),
    changeSavedCanvas: vi.fn(),
    forgetAppendedNotes: vi.fn(),
    remoteChatEvent: vi.fn((e: ChatEvent) => ({ ...e, sanitized: true })),
    setActive: vi.fn(),
    clearReplayForAgent: vi.fn(),
    broadcastAndBuffer: vi.fn(),
    broadcastWs: vi.fn(),
    hasObservationAudience: vi.fn(() => true),
    pairedAudience: vi.fn(() => new Map<unknown, () => boolean>()),
    sendGroupChange: vi.fn(),
    sendImportsChanged: vi.fn(),
    sendRosterChange: vi.fn(async () => {}),
    setSessionPaused: vi.fn(),
    setSessionPauseOwner: vi.fn(),
    clearPermissionForAgent: vi.fn(),
    cancelQuickAgentCleanup: vi.fn(),
    untrackQuickAgent: vi.fn(),
    appUpdateStateKey: vi.fn((u: AppUpdateStatus) => `${u.state}|${u.availableVersion ?? ''}`),
    broadcastSnapshotRefresh: vi.fn(),
    noteProjectChange: vi.fn(),
    noteSnapshotChange: vi.fn(),
    observePtyAgent: vi.fn(),
    pushAgentObservation: vi.fn(),
    refreshHasReader: vi.fn(() => true),
    scheduleSnapshotRefresh: vi.fn(),
    dispatcherAgentView: vi.fn(),
    getTerminalColors: vi.fn(() => ({ background: '#000', foreground: '#fff' })),
    getThemeColors: vi.fn(() => ({ base: '#111', accent: '#222' })),
    snapshotProjectLinks: vi.fn(() => [{ id: 'link-1' }]),
    thisMachine: vi.fn(() => ({ machineId: 'm-1', machineName: 'Host' })),
    shellsPublish: vi.fn((_id?: string, _chunk?: unknown) => false),
    shellsExited: vi.fn((_id?: string, _exitCode?: number) => false),
    getAppUpdateStatus: vi.fn((): AppUpdateStatus => ({
      state: 'none',
      currentVersion: '1.0.0',
      availableVersion: null,
      downloadProgress: 0,
      reason: null,
      request: null,
    })),
    getDispatcherPresence: vi.fn(() => [{ machineId: 'peer-1' }]),
    getDispatcherState: vi.fn(() => ({ enabled: false, chatAgentId: 'disp-1' } as Record<string, unknown>)),
    grantRequestPlaces: vi.fn((projects: unknown[]) => ({ projects })),
    groupProjectList: vi.fn(async () => [{ id: 'gp-1' }]),
    logFailure: vi.fn(),
    dispatcherChange: vi.fn((s: Record<string, unknown>) => ({ enabled: s.enabled, agentId: s.enabled ? s.chatAgentId : null })),
    dispatcherOffFields: vi.fn((s: Record<string, unknown>, _view: unknown) => (s.enabled ? {} : { offReason: 'switched_off' })),
    phoneChatEvent: vi.fn((e: ChatEvent) => e as ChatEvent | null),
    grantOpenedPayload: vi.fn((req: Record<string, unknown>) => ({ request: req })),
    toMobileGrantRequest: vi.fn((req: Record<string, unknown>, _places: unknown) => ({ requestId: req.requestId, kind: 'call' }) as Record<string, unknown> | null),
    projectStoreList: vi.fn(async () => [{ id: 'p-1', path: '/repo' }]),
    quickAgentExitOutcome: vi.fn((_id: string, code: number) => (code === 0 ? 'completed' : 'failed')),
    onWindowBroadcast: vi.fn(),
    onPtyData: vi.fn(),
    onChatEvent: vi.fn(),
    onAppEvent: vi.fn(),
    onAuthChange: vi.fn(),
    onHookEvent: vi.fn(),
    onPtyExit: vi.fn(),
    onPermissionRequest: vi.fn(),
    onPermissionChange: vi.fn(),
    onGroupProjectChanged: vi.fn(),
    onBulletinMessage: vi.fn(),
    onBoardChanged: vi.fn(),
    onRosterChanged: vi.fn(),
    onImportsChanged: vi.fn(),
    onProjectLinksChanged: vi.fn(),
    onStartRequestsChanged: vi.fn(),
    onGrantRequestsChanged: vi.fn(),
    onDisposeRequestsChanged: vi.fn(),
    onProjectsChanged: vi.fn(),
    onHelperRoutingChanged: vi.fn(),
    onAppUpdateChanged: vi.fn(),
    onDispatcherChanged: vi.fn(),
    onDispatcherPresenceChanged: vi.fn(),
    onGroupRegistryChanged: vi.fn(),
    onAgentArtifactChange: vi.fn(),
    onArtifactPresentationChange: vi.fn(),
    closeArtifactPresentationsForArtifact: vi.fn(),
    closeArtifactPresentationsForDispatcher: vi.fn(),
    notifyAgentAuthChangeForPresentations: vi.fn(),
    notifyDispatcherPresentationRevalidation: vi.fn(),
  };
});

vi.mock('../telemetry/chat-trace-context', () => ({ chatEventTraceparent: mocks.chatEventTraceparent }));
vi.mock('../util/ipc-broadcast', () => ({ onWindowBroadcast: mocks.onWindowBroadcast }));
vi.mock('./agent-artifact/change-signal', () => ({ onAgentArtifactChange: mocks.onAgentArtifactChange }));
vi.mock('./agent-artifact-presentations', () => ({
  closeArtifactPresentationsForArtifact: mocks.closeArtifactPresentationsForArtifact,
  closeArtifactPresentationsForDispatcher: mocks.closeArtifactPresentationsForDispatcher,
  notifyAgentAuthChangeForPresentations: mocks.notifyAgentAuthChangeForPresentations,
  notifyDispatcherPresentationRevalidation: mocks.notifyDispatcherPresentationRevalidation,
  onArtifactPresentationChange: mocks.onArtifactPresentationChange,
}));
vi.mock('./agent-registry', () => ({ agentRegistry: { onAuthChange: mocks.onAuthChange } }));
vi.mock('./agent-runtime', () => ({ getAgentRuntime: mocks.getAgentRuntime, onChatEvent: mocks.onChatEvent }));
vi.mock('./annex-agent-lookup', () => ({ findProjectById: mocks.findProjectById }));
vi.mock('./annex-agent-observation', () => ({
  observationDurablePath: mocks.observationDurablePath,
  observationProjectPaths: mocks.observationProjectPaths,
  observationRevisions: mocks.observationRevisions,
  ptyObservationListeners: mocks.ptyObservationListeners,
}));
vi.mock('./annex-agent-status', () => ({
  agentLastActivity: mocks.agentLastActivity,
  detailedStatusCache: mocks.detailedStatusCache,
  getDetailedStatus: mocks.getDetailedStatus,
  hookEventToDetailedStatus: mocks.hookEventToDetailedStatus,
  noteAgentActivity: mocks.noteAgentActivity,
}));
vi.mock('./annex-canvas-mutations', () => ({ changeSavedCanvas: mocks.changeSavedCanvas }));
vi.mock('./annex-chat-bounds', () => ({ forgetAppendedNotes: mocks.forgetAppendedNotes }));
vi.mock('./annex-chat-echo', () => ({ remoteChatEvent: mocks.remoteChatEvent }));
vi.mock('./annex-event-bus', () => ({
  setActive: mocks.setActive,
  onPtyData: mocks.onPtyData,
  onHookEvent: mocks.onHookEvent,
  onPtyExit: mocks.onPtyExit,
  onGroupProjectChanged: mocks.onGroupProjectChanged,
  onBulletinMessage: mocks.onBulletinMessage,
}));
vi.mock('./annex-event-replay', () => ({ clearForAgent: mocks.clearReplayForAgent }));
vi.mock('./annex-live-frames', () => ({
  broadcastAndBuffer: mocks.broadcastAndBuffer,
  broadcastWs: mocks.broadcastWs,
  hasObservationAudience: mocks.hasObservationAudience,
  pairedAudience: mocks.pairedAudience,
  sendGroupChange: mocks.sendGroupChange,
  sendImportsChanged: mocks.sendImportsChanged,
  sendRosterChange: mocks.sendRosterChange,
}));
vi.mock('./annex-parked-sockets', () => ({
  setSessionPaused: mocks.setSessionPaused,
  setSessionPauseOwner: mocks.setSessionPauseOwner,
}));
vi.mock('./annex-permission-queue', () => ({
  clearForAgent: mocks.clearPermissionForAgent,
  onPermissionRequest: mocks.onPermissionRequest,
  onChange: mocks.onPermissionChange,
}));
vi.mock('./annex-quick-agents', () => ({
  cancelQuickAgentCleanup: mocks.cancelQuickAgentCleanup,
  quickAgentCleanupTimers: mocks.quickAgentCleanupTimers,
  trackedQuickAgents: mocks.trackedQuickAgents,
  untrackQuickAgent: mocks.untrackQuickAgent,
}));
vi.mock('./annex-snapshot', () => ({
  appUpdateStateKey: mocks.appUpdateStateKey,
  broadcastSnapshotRefresh: mocks.broadcastSnapshotRefresh,
  noteProjectChange: mocks.noteProjectChange,
  noteSnapshotChange: mocks.noteSnapshotChange,
  observePtyAgent: mocks.observePtyAgent,
  pushAgentObservation: mocks.pushAgentObservation,
  refreshHasReader: mocks.refreshHasReader,
  scheduleSnapshotRefresh: mocks.scheduleSnapshotRefresh,
}));
vi.mock('./annex-snapshot-fields', () => ({
  dispatcherAgentView: mocks.dispatcherAgentView,
  getTerminalColors: mocks.getTerminalColors,
  getThemeColors: mocks.getThemeColors,
  snapshotProjectLinks: mocks.snapshotProjectLinks,
  thisMachine: mocks.thisMachine,
}));
vi.mock('./annex-terminals', () => ({
  shells: { publish: mocks.shellsPublish, exited: mocks.shellsExited },
}));
vi.mock('./app-event-bus', () => ({ onAppEvent: mocks.onAppEvent }));
vi.mock('./app-update-request', () => ({
  getAppUpdateStatus: mocks.getAppUpdateStatus,
  onAppUpdateChanged: mocks.onAppUpdateChanged,
}));
vi.mock('./dispatcher-presence', () => ({
  getDispatcherPresence: mocks.getDispatcherPresence,
  onDispatcherPresenceChanged: mocks.onDispatcherPresenceChanged,
}));
vi.mock('./dispatcher/dispatcher-service', () => ({
  getDispatcherState: mocks.getDispatcherState,
  onDispatcherChanged: mocks.onDispatcherChanged,
}));
vi.mock('./grant-request-places', () => ({ grantRequestPlaces: mocks.grantRequestPlaces }));
vi.mock('./grant-requests', () => ({ onGrantRequestsChanged: mocks.onGrantRequestsChanged }));
vi.mock('./group-change-signal', () => ({
  onBoardChanged: mocks.onBoardChanged,
  onRosterChanged: mocks.onRosterChanged,
}));
vi.mock('./group-project-registry', () => ({
  groupProjectRegistry: { onChange: mocks.onGroupRegistryChanged, list: mocks.groupProjectList },
}));
vi.mock('./helper-dispose-requests', () => ({ onDisposeRequestsChanged: mocks.onDisposeRequestsChanged }));
vi.mock('./helper-routing', () => ({ onHelperRoutingChanged: mocks.onHelperRoutingChanged }));
vi.mock('./helper-start-requests', () => ({ onStartRequestsChanged: mocks.onStartRequestsChanged }));
vi.mock('./log-failure', () => ({ logFailure: mocks.logFailure }));
vi.mock('./mobile-dispatcher', () => ({
  DISPATCHER_CHANGED_EVENT: 'dispatcher:changed',
  DISPATCHER_PRESENCE_EVENT: 'dispatcher:presence',
  dispatcherChange: mocks.dispatcherChange,
  dispatcherOffFields: mocks.dispatcherOffFields,
  phoneChatEvent: mocks.phoneChatEvent,
}));
vi.mock('./mobile-grant-requests', () => ({
  GRANT_REQUEST_OPENED_EVENT: 'grant_request:opened',
  GRANT_REQUEST_RESOLVED_EVENT: 'grant_request:resolved',
  grantOpenedPayload: mocks.grantOpenedPayload,
  toMobileGrantRequest: mocks.toMobileGrantRequest,
}));
vi.mock('./mobile-helper-routing', () => ({
  HELPER_ROUTING_CHANGED_EVENT: 'helper_routing:changed',
}));
vi.mock('./mobile-project-links', () => ({
  MOBILE_PROJECT_LINKS_EVENT: 'project_links:changed',
}));
vi.mock('./project-import/change-signal', () => ({ onImportsChanged: mocks.onImportsChanged }));
vi.mock('./project-links-store', () => ({
  projectLinksStore: () => ({ onChange: mocks.onProjectLinksChanged }),
}));
vi.mock('./project-store', () => ({
  list: mocks.projectStoreList,
  onProjectsChanged: mocks.onProjectsChanged,
}));
vi.mock('./quick-agent-events', () => ({ quickAgentExitOutcome: mocks.quickAgentExitOutcome }));
vi.mock('./terminal-prompt-state', () => ({ terminalPromptState: mocks.terminalPromptState }));

import {
  applyCanvasMutationServerSide,
  broadcastAppCanvasStateToClients,
  broadcastCanvasStateToClients,
  broadcastThemeChanged,
  forwardAppEvents,
  lastChatStatusPush,
  notifySessionPause,
  PROJECTS_CHANGED_DEBOUNCE_MS,
  pushChatStatus,
  unsubscribeEventBus,
} from './annex-app-events';

function bindSubscribers() {
  for (const list of Object.values(mocks.subs)) list.length = 0;
  mocks.onWindowBroadcast.mockImplementation(mocks.register(mocks.subs.windowBroadcast));
  mocks.onPtyData.mockImplementation(mocks.register(mocks.subs.ptyData));
  mocks.onChatEvent.mockImplementation(mocks.register(mocks.subs.chatEvent));
  mocks.onAppEvent.mockImplementation(mocks.register(mocks.subs.appEvent));
  mocks.onAuthChange.mockImplementation(mocks.register(mocks.subs.authChange));
  mocks.onHookEvent.mockImplementation(mocks.register(mocks.subs.hookEvent));
  mocks.onPtyExit.mockImplementation(mocks.register(mocks.subs.ptyExit));
  mocks.onPermissionRequest.mockImplementation(mocks.register(mocks.subs.permissionReq));
  mocks.onPermissionChange.mockImplementation(mocks.register(mocks.subs.permissionChange));
  mocks.onGroupProjectChanged.mockImplementation(mocks.register(mocks.subs.groupProjectChanged));
  mocks.onBulletinMessage.mockImplementation(mocks.register(mocks.subs.bulletinMessage));
  mocks.onBoardChanged.mockImplementation(mocks.register(mocks.subs.boardChanged));
  mocks.onRosterChanged.mockImplementation(mocks.register(mocks.subs.rosterChanged));
  mocks.onImportsChanged.mockImplementation(mocks.register(mocks.subs.importsChanged));
  mocks.onProjectLinksChanged.mockImplementation(mocks.register(mocks.subs.projectLinks));
  mocks.onStartRequestsChanged.mockImplementation(mocks.register(mocks.subs.startRequests));
  mocks.onGrantRequestsChanged.mockImplementation(mocks.register(mocks.subs.grantRequests));
  mocks.onDisposeRequestsChanged.mockImplementation(mocks.register(mocks.subs.disposeRequests));
  mocks.onProjectsChanged.mockImplementation(mocks.register(mocks.subs.projectsChanged));
  mocks.onHelperRoutingChanged.mockImplementation(mocks.register(mocks.subs.helperRouting));
  mocks.onAppUpdateChanged.mockImplementation(mocks.register(mocks.subs.appUpdate));
  mocks.onDispatcherChanged.mockImplementation(mocks.register(mocks.subs.dispatcher));
  mocks.onDispatcherPresenceChanged.mockImplementation(mocks.register(mocks.subs.dispatcherPresence));
  mocks.onGroupRegistryChanged.mockImplementation(mocks.register(mocks.subs.groupRegistry));
  mocks.onAgentArtifactChange.mockImplementation(mocks.register(mocks.subs.artifactChange));
  mocks.onArtifactPresentationChange.mockImplementation(mocks.register(mocks.subs.artifactPresentation));
}

function resetState() {
  unsubscribeEventBus();
  for (const timer of mocks.quickAgentCleanupTimers.values()) clearTimeout(timer);
  mocks.quickAgentCleanupTimers.clear();
  mocks.ptyObservationListeners.clear();
  mocks.observationRevisions.clear();
  mocks.observationProjectPaths.clear();
  mocks.detailedStatusCache.clear();
  mocks.agentLastActivity.clear();
  mocks.trackedQuickAgents.clear();
  mocks.terminalPromptState.clear();
  lastChatStatusPush.clear();
  bindSubscribers();

  mocks.chatEventTraceparent.mockImplementation(() => '00-trace-span-01');
  mocks.getAgentRuntime.mockReset();
  mocks.findProjectById.mockReset();
  mocks.observationDurablePath.mockReset();
  mocks.getDetailedStatus.mockReset();
  mocks.hookEventToDetailedStatus.mockImplementation((event: AgentHookEvent): AgentDetailedStatus => ({
    state: 'working',
    message: event.toolVerb || 'Working',
    timestamp: event.timestamp,
  }));
  mocks.noteAgentActivity.mockImplementation((_id: string, at?: number) => at ?? 123456);
  mocks.changeSavedCanvas.mockReset();
  mocks.forgetAppendedNotes.mockReset();
  mocks.remoteChatEvent.mockImplementation((e: ChatEvent) => ({ ...e, sanitized: true }));
  mocks.hasObservationAudience.mockReturnValue(true);
  mocks.sendRosterChange.mockResolvedValue(undefined);
  mocks.appUpdateStateKey.mockImplementation((u: AppUpdateStatus) => `${u.state}|${u.availableVersion ?? ''}`);
  mocks.refreshHasReader.mockReturnValue(true);
  mocks.getTerminalColors.mockReturnValue({ background: '#000', foreground: '#fff' });
  mocks.getThemeColors.mockReturnValue({ base: '#111', accent: '#222' });
  mocks.snapshotProjectLinks.mockReturnValue([{ id: 'link-1' }]);
  mocks.thisMachine.mockReturnValue({ machineId: 'm-1', machineName: 'Host' });
  mocks.shellsPublish.mockReturnValue(false);
  mocks.shellsExited.mockReturnValue(false);
  mocks.getAppUpdateStatus.mockReturnValue({
    state: 'none',
    currentVersion: '1.0.0',
    availableVersion: null,
    downloadProgress: 0,
    reason: null,
    request: null,
  });
  mocks.getDispatcherPresence.mockReturnValue([{ machineId: 'peer-1' }]);
  mocks.getDispatcherState.mockReturnValue({ enabled: false, chatAgentId: 'disp-1' });
  mocks.grantRequestPlaces.mockImplementation((projects: unknown[]) => ({ projects }));
  mocks.groupProjectList.mockResolvedValue([{ id: 'gp-1' }]);
  mocks.dispatcherChange.mockImplementation((s: Record<string, unknown>) => ({ enabled: s.enabled, agentId: s.enabled ? s.chatAgentId : null }));
  mocks.dispatcherOffFields.mockImplementation((s: Record<string, unknown>) => (s.enabled ? {} : { offReason: 'switched_off' }));
  mocks.phoneChatEvent.mockImplementation((e: ChatEvent) => e);
  mocks.grantOpenedPayload.mockImplementation((req: Record<string, unknown>) => ({ request: req }));
  mocks.toMobileGrantRequest.mockImplementation((req: Record<string, unknown>) => ({ requestId: req.requestId, kind: 'call' }));
  mocks.projectStoreList.mockResolvedValue([{ id: 'p-1', path: '/repo' }]);
  mocks.quickAgentExitOutcome.mockImplementation((_id: string, code: number) => (code === 0 ? 'completed' : 'failed'));
}

function makeChatEvent(overrides: Record<string, unknown>): ChatEvent {
  return {
    agentId: 'agent-1',
    sessionId: 'sess-1',
    ts: 5000,
    ...overrides,
  } as unknown as ChatEvent;
}

describe('annex-app-events', () => {
  beforeEach(() => {
    resetState();
  });

  afterEach(() => {
    unsubscribeEventBus();
    for (const timer of mocks.quickAgentCleanupTimers.values()) clearTimeout(timer);
    mocks.quickAgentCleanupTimers.clear();
    vi.useRealTimers();
  });

  describe('unsubscribeEventBus and listener lifecycle', () => {
    it('tears down all subscriptions and observation state, and cleans stale listeners on re-subscribe', () => {
      const ptyOff = vi.fn();
      mocks.ptyObservationListeners.set('a-1', ptyOff);
      mocks.observationRevisions.set('a-1', 3);
      mocks.observationProjectPaths.set('a-1', '/repo');

      forwardAppEvents();
      expect(mocks.setActive).toHaveBeenCalledWith(true);
      expect(ptyOff).toHaveBeenCalledTimes(1);
      expect(mocks.ptyObservationListeners.size).toBe(0);
      expect(mocks.observationRevisions.size).toBe(0);
      expect(mocks.observationProjectPaths.size).toBe(0);

      const firstWindowUnsub = mocks.subs.windowBroadcast[0].unsub;
      const firstPtyUnsub = mocks.subs.ptyData[0].unsub;
      forwardAppEvents();
      expect(firstWindowUnsub).toHaveBeenCalledTimes(1);
      expect(firstPtyUnsub).toHaveBeenCalledTimes(1);
      expect(mocks.subs.windowBroadcast).toHaveLength(1);
      expect(mocks.subs.ptyData).toHaveLength(1);

      unsubscribeEventBus();
      expect(mocks.subs.windowBroadcast).toHaveLength(0);
      expect(mocks.subs.ptyData).toHaveLength(0);
    });
  });

  describe('pushChatStatus', () => {
    it('clears dedup cache and skips observation/status broadcast on session_ended', () => {
      lastChatStatusPush.set('agent-1', 'working|Running|bash');
      pushChatStatus(makeChatEvent({ type: 'session_ended' }));
      expect(lastChatStatusPush.has('agent-1')).toBe(false);
      expect(mocks.pushAgentObservation).not.toHaveBeenCalled();
      expect(mocks.broadcastAndBuffer).not.toHaveBeenCalled();
    });

    it('pushes observation for durable agents on state/interaction events but not quick agents or text deltas', () => {
      mocks.getAgentRuntime.mockReturnValue({ kind: 'chat', isRunning: () => false });
      const audience: LiveAudience = new Map();

      for (const type of ['turn_started', 'turn_ended', 'permission_request', 'permission_resolved', 'question', 'question_resolved'] as const) {
        mocks.pushAgentObservation.mockClear();
        pushChatStatus(makeChatEvent({ type }), audience);
        expect(mocks.pushAgentObservation).toHaveBeenCalledTimes(1);
        const expectedState = type === 'turn_started' ? 'running' : type === 'turn_ended' ? 'idle' : undefined;
        expect(mocks.pushAgentObservation).toHaveBeenCalledWith('agent-1', audience, expectedState);
      }

      mocks.pushAgentObservation.mockClear();
      pushChatStatus(makeChatEvent({ type: 'session_state', data: { state: 'waiting_input' } }), audience);
      expect(mocks.pushAgentObservation).toHaveBeenCalledWith('agent-1', audience, 'waiting_input');

      mocks.pushAgentObservation.mockClear();
      mocks.getAgentRuntime.mockClear();
      pushChatStatus(makeChatEvent({ type: 'text_delta', data: { text: 'hi' } }), audience);
      expect(mocks.pushAgentObservation).not.toHaveBeenCalled();
      expect(mocks.getAgentRuntime).not.toHaveBeenCalled();

      mocks.trackedQuickAgents.set('agent-1', { id: 'agent-1', projectId: 'p-1', parentAgentId: 'parent-1' });
      pushChatStatus(makeChatEvent({ type: 'turn_started' }), audience);
      expect(mocks.pushAgentObservation).not.toHaveBeenCalled();
    });

    it('broadcasts deduplicated durable and quick agent status with idle fallback and scoped-audience reset', () => {
      const chatRuntime = { kind: 'chat', isRunning: () => true };
      mocks.getAgentRuntime.mockReturnValue(chatRuntime);
      const statusA: AgentDetailedStatus = { state: 'working', message: 'Thinking', toolName: 'bash', timestamp: 5000 };
      mocks.getDetailedStatus.mockReturnValue(statusA);

      pushChatStatus(makeChatEvent({ type: 'turn_started', ts: 5001 }));
      expect(mocks.getDetailedStatus).toHaveBeenCalledWith('agent-1', 'running');
      expect(mocks.broadcastAndBuffer).toHaveBeenCalledWith('agent:status', {
        id: 'agent-1',
        agentId: 'agent-1',
        kind: 'durable',
        status: 'running',
        detailedStatus: statusA,
        lastActivityAt: 5001,
      }, undefined, undefined);

      // Identical key deduplicated on full broadcast
      mocks.broadcastAndBuffer.mockClear();
      pushChatStatus(makeChatEvent({ type: 'turn_started', ts: 5002 }));
      expect(mocks.broadcastAndBuffer).not.toHaveBeenCalled();

      // Tool name change breaks deduplication
      const statusB: AgentDetailedStatus = { state: 'working', message: 'Thinking', toolName: 'read', timestamp: 5003 };
      mocks.getDetailedStatus.mockReturnValue(statusB);
      pushChatStatus(makeChatEvent({ type: 'turn_started', ts: 5003 }));
      expect(mocks.broadcastAndBuffer).toHaveBeenCalledTimes(1);

      // Scoped audience clears dedup key so next full broadcast sends even with identical status
      const audience: LiveAudience = new Map();
      mocks.broadcastAndBuffer.mockClear();
      pushChatStatus(makeChatEvent({ type: 'turn_started', ts: 5004 }), audience);
      expect(mocks.broadcastAndBuffer).toHaveBeenCalledTimes(1);
      expect(mocks.broadcastAndBuffer.mock.calls[0][3]).toBe(audience);
      expect(lastChatStatusPush.has('agent-1')).toBe(false);

      mocks.broadcastAndBuffer.mockClear();
      pushChatStatus(makeChatEvent({ type: 'turn_started', ts: 5005 }));
      expect(mocks.broadcastAndBuffer).toHaveBeenCalledTimes(1);

      // Idle fallback when getDetailedStatus returns null
      mocks.broadcastAndBuffer.mockClear();
      mocks.getDetailedStatus.mockReturnValue(null);
      pushChatStatus(makeChatEvent({ type: 'turn_ended', ts: 6000 }));
      expect(mocks.broadcastAndBuffer).toHaveBeenCalledWith('agent:status', {
        id: 'agent-1',
        agentId: 'agent-1',
        kind: 'durable',
        status: 'running',
        detailedStatus: { state: 'idle', message: 'Idle', timestamp: 6000 },
        lastActivityAt: 6000,
      }, undefined, undefined);

      // Non-idle with null detailedStatus on a fresh agent (no prior idle dedup key) pushes nothing
      mocks.broadcastAndBuffer.mockClear();
      pushChatStatus(makeChatEvent({ agentId: 'agent-fresh', type: 'session_state', data: { state: 'waiting_permission' } }));
      expect(mocks.broadcastAndBuffer).not.toHaveBeenCalled();

      // Unsupported state pushes nothing
      mocks.getDetailedStatus.mockReturnValue(statusA);
      pushChatStatus(makeChatEvent({ type: 'session_state', data: { state: 'error' } }));
      expect(mocks.broadcastAndBuffer).not.toHaveBeenCalled();

      // Quick agent payload includes projectId & parentAgentId
      mocks.trackedQuickAgents.set('q-1', { id: 'q-1', projectId: 'proj-9', parentAgentId: 'dur-2' });
      mocks.getDetailedStatus.mockReturnValue({ state: 'waiting_input', message: 'Waiting', timestamp: 7000 });
      pushChatStatus(makeChatEvent({ agentId: 'q-1', type: 'session_state', data: { state: 'waiting_input' }, ts: 7000 }));
      expect(mocks.broadcastAndBuffer).toHaveBeenCalledWith('agent:status', {
        id: 'q-1',
        agentId: 'q-1',
        kind: 'quick',
        status: 'running',
        projectId: 'proj-9',
        parentAgentId: 'dur-2',
        detailedStatus: { state: 'waiting_input', message: 'Waiting', timestamp: 7000 },
        lastActivityAt: 7000,
      }, undefined, undefined);

      // Non-chat or stopped runtime pushes nothing
      mocks.broadcastAndBuffer.mockClear();
      mocks.getAgentRuntime.mockReturnValue({ kind: 'pty', isRunning: () => true });
      pushChatStatus(makeChatEvent({ agentId: 'agent-2', type: 'turn_started' }));
      mocks.getAgentRuntime.mockReturnValue({ kind: 'chat', isRunning: () => false });
      pushChatStatus(makeChatEvent({ agentId: 'agent-2', type: 'turn_started' }));
      expect(mocks.broadcastAndBuffer).not.toHaveBeenCalled();
    });
  });

  describe('forwardAppEvents routing and filtering', () => {
    it('routes allowed window broadcasts and action notices while filtering disallowed channels', () => {
      forwardAppEvents();
      const emit = mocks.subs.windowBroadcast[0].fn;

      emit(IPC.APP.NOTICE, [{ action: { type: 'action', payload: { runId: 'r-1' } } }]);
      expect(mocks.broadcastAndBuffer).toHaveBeenCalledWith('host:notice', {
        channel: 'actions:notice',
        args: [{ runId: 'r-1' }],
        machineId: 'm-1',
        machineName: 'Host',
        nextAction: 'Open Actions to review the run.',
      });

      mocks.broadcastAndBuffer.mockClear();
      emit(IPC.APP.NOTICE, [{ action: { type: 'other' } }]);
      emit(IPC.APP.NOTICE, [{}]);
      emit('unlisted:channel', ['secret']);
      expect(mocks.broadcastAndBuffer).not.toHaveBeenCalled();

      for (const channel of [
        IPC.APP.AGENT_ATTENTION,
        IPC.AGENT.AGENT_WAKE_FAILED,
        IPC.AGENT.AGENT_SLEEP_REASON,
        IPC.CHAT.RUNTIME_NOTICE,
      ]) {
        mocks.broadcastAndBuffer.mockClear();
        emit(channel, ['a-1', 'msg']);
        expect(mocks.broadcastAndBuffer).toHaveBeenCalledWith('host:notice', {
          channel,
          args: ['a-1', 'msg'],
          machineId: 'm-1',
          machineName: 'Host',
          nextAction: 'Open the agent to review and respond.',
        });
      }
    });

    it('keeps private shell PTY data off the broadcast bus by shell identity and forwards public PTY data with optional outputSeq', () => {
      forwardAppEvents();
      const emitPty = mocks.subs.ptyData[0].fn;

      // Identity-aware mock: only the owned private shell ID returns true
      mocks.shellsPublish.mockImplementation((id: string) => id === 'shell-1');
      emitPty('shell-1', 'secret', 7);
      expect(mocks.shellsPublish).toHaveBeenCalledWith('shell-1', { data: 'secret', outputSeq: 7 });
      expect(mocks.broadcastAndBuffer).not.toHaveBeenCalled();
      expect(mocks.broadcastWs).not.toHaveBeenCalled();

      emitPty('a-1', 'hello', 0);
      expect(mocks.shellsPublish).toHaveBeenCalledWith('a-1', { data: 'hello', outputSeq: 0 });
      expect(mocks.broadcastAndBuffer).toHaveBeenCalledWith('pty:data', { agentId: 'a-1', data: 'hello', outputSeq: 0 });

      mocks.broadcastAndBuffer.mockClear();
      emitPty('a-1', 'plain', undefined);
      expect(mocks.broadcastAndBuffer).toHaveBeenCalledWith('pty:data', { agentId: 'a-1', data: 'plain' });
      expect('outputSeq' in (mocks.broadcastAndBuffer.mock.calls[0][1] as object)).toBe(false);
    });

    it('projects chat events via phoneChatEvent into remoteChatEvent, forgets notes on session_ended, and still updates status', () => {
      forwardAppEvents();
      const emitChat = mocks.subs.chatEvent[0].fn;
      mocks.getAgentRuntime.mockReturnValue({ kind: 'chat', isRunning: () => true });
      mocks.getDetailedStatus.mockReturnValue({ state: 'working', message: 'Busy', timestamp: 9000 });

      // phoneChatEvent returns a distinct projected object (not raw ev); remoteChatEvent must receive that projection
      const rawEv = makeChatEvent({ type: 'turn_started', ts: 9000, rawDesktopPath: '/Users/secret/file.png' });
      const phoneProjected = makeChatEvent({ type: 'turn_started', ts: 9000, phoneFiltered: true });
      const sanitizedOutput = { ...phoneProjected, sanitized: true };
      mocks.phoneChatEvent.mockImplementationOnce(() => phoneProjected);
      mocks.remoteChatEvent.mockImplementationOnce((input: ChatEvent) => ({ ...input, sanitized: true }));

      const aud: LiveAudience = new Map();
      emitChat(rawEv, aud);
      expect(mocks.noteAgentActivity).toHaveBeenCalledWith('agent-1', 9000);
      expect(mocks.forgetAppendedNotes).not.toHaveBeenCalled();
      expect(mocks.phoneChatEvent).toHaveBeenCalledWith(rawEv);
      expect(mocks.remoteChatEvent).toHaveBeenCalledWith(phoneProjected);
      expect(mocks.broadcastAndBuffer).toHaveBeenCalledWith(
        'chat:event',
        { agentId: 'agent-1', event: sanitizedOutput },
        '00-trace-span-01',
        aud,
      );
      expect(mocks.broadcastAndBuffer).toHaveBeenCalledWith(
        'agent:status',
        expect.objectContaining({ agentId: 'agent-1', status: 'running' }),
        undefined,
        aud,
      );

      // Non-transition chat event still records agent activity directly in publishAnnexChat
      mocks.noteAgentActivity.mockClear();
      emitChat(makeChatEvent({ type: 'text_delta', ts: 9100 }));
      expect(mocks.noteAgentActivity).toHaveBeenCalledWith('agent-1', 9100);

      // Filtered by phoneChatEvent -> no chat:event, still forgets notes on session_ended
      mocks.broadcastAndBuffer.mockClear();
      mocks.remoteChatEvent.mockClear();
      mocks.phoneChatEvent.mockReturnValueOnce(null);
      const endEv = makeChatEvent({ type: 'session_ended', sessionId: 'sess-9', ts: 9500 });
      emitChat(endEv);
      expect(mocks.forgetAppendedNotes).toHaveBeenCalledWith('agent-1', 'sess-9');
      expect(mocks.remoteChatEvent).not.toHaveBeenCalled();
      expect(mocks.broadcastAndBuffer).not.toHaveBeenCalled();
    });

    it('forwards hook events, prioritizes terminalPromptState, and emits agent:status only for prompts or terminalState', () => {
      forwardAppEvents();
      const emitHook = mocks.subs.hookEvent[0].fn;

      const normalHook: AgentHookEvent = { kind: 'pre_tool', toolVerb: 'Editing', timestamp: 100 };
      mocks.noteAgentActivity.mockClear();
      emitHook('a-1', normalHook);
      expect(mocks.detailedStatusCache.get('a-1')).toEqual({ state: 'working', message: 'Editing', timestamp: 100 });
      expect(mocks.noteAgentActivity).toHaveBeenCalledWith('a-1');
      expect(mocks.observePtyAgent).toHaveBeenCalledWith('a-1');
      expect(mocks.broadcastAndBuffer).toHaveBeenCalledTimes(1);
      expect(mocks.broadcastAndBuffer).toHaveBeenCalledWith('hook:event', {
        agentId: 'a-1',
        event: normalHook,
        detailedStatus: { state: 'working', message: 'Editing', timestamp: 100 },
      });

      // terminalPromptState overrides hookEventToDetailedStatus and emits agent:status when terminalPrompt is set
      mocks.broadcastAndBuffer.mockClear();
      mocks.terminalPromptState.set('a-1', { state: 'working', message: 'Approve?', timestamp: 200, terminalPrompt: { kind: 'confirm' } as never });
      emitHook('a-1', normalHook);
      expect(mocks.detailedStatusCache.get('a-1')).toMatchObject({ state: 'needs_permission', message: 'Approve?' });
      expect(mocks.broadcastAndBuffer).toHaveBeenCalledWith('agent:status', {
        agentId: 'a-1',
        id: 'a-1',
        status: 'running',
        detailedStatus: expect.objectContaining({ state: 'needs_permission' }),
      });

      // event.terminalState also triggers agent:status
      mocks.terminalPromptState.clear();
      mocks.broadcastAndBuffer.mockClear();
      const termHook: AgentHookEvent = { kind: 'stop', terminalState: 'working', timestamp: 300 };
      emitHook('a-1', termHook);
      expect(mocks.broadcastAndBuffer).toHaveBeenCalledWith('agent:status', expect.objectContaining({ agentId: 'a-1', status: 'running' }));
    });

    it('handles PTY exit for private shells, quick agents with 60s cleanup timer, and durable agents', () => {
      vi.useFakeTimers();
      forwardAppEvents();
      const emitExit = mocks.subs.ptyExit[0].fn;

      // Private shell exit returns early only for the matching shell ID and emits on neither transport
      mocks.shellsExited.mockImplementation((id: string) => id === 'sh-1');
      emitExit('sh-1', 137);
      expect(mocks.shellsExited).toHaveBeenCalledWith('sh-1', 137);
      expect(mocks.clearPermissionForAgent).not.toHaveBeenCalled();
      expect(mocks.broadcastAndBuffer).not.toHaveBeenCalled();
      expect(mocks.broadcastWs).not.toHaveBeenCalled();

      // Quick agent exit
      const quick = { id: 'q-1', status: 'running', projectId: 'p-1', parentAgentId: 'dur-1' };
      mocks.trackedQuickAgents.set('q-1', quick);
      mocks.detailedStatusCache.set('q-1', { state: 'working', message: 'Busy', timestamp: 1 });
      mocks.agentLastActivity.set('q-1', 500);

      emitExit('q-1', 2);
      expect(mocks.detailedStatusCache.has('q-1')).toBe(false);
      expect(mocks.clearPermissionForAgent).toHaveBeenCalledWith('q-1');
      expect(mocks.clearReplayForAgent).toHaveBeenCalledWith('q-1');
      expect(mocks.broadcastAndBuffer).toHaveBeenCalledWith('pty:exit', { agentId: 'q-1', exitCode: 2 });
      expect(quick.status).toBe('failed');
      expect(mocks.broadcastAndBuffer).toHaveBeenCalledWith('agent:completed', {
        id: 'q-1',
        kind: 'quick',
        status: 'failed',
        exitCode: 2,
        projectId: 'p-1',
        parentAgentId: 'dur-1',
      });
      expect(mocks.cancelQuickAgentCleanup).toHaveBeenCalledWith('q-1');

      vi.advanceTimersByTime(59_999);
      expect(mocks.untrackQuickAgent).not.toHaveBeenCalled();
      expect(mocks.agentLastActivity.has('q-1')).toBe(true);
      vi.advanceTimersByTime(1);
      expect(mocks.untrackQuickAgent).toHaveBeenCalledWith('q-1');
      expect(mocks.agentLastActivity.has('q-1')).toBe(false);

      // Durable agent exit
      mocks.broadcastAndBuffer.mockClear();
      const ptyOff = vi.fn();
      mocks.ptyObservationListeners.set('d-1', ptyOff);
      lastChatStatusPush.set('d-1', 'working|Busy|');
      mocks.noteAgentActivity.mockReturnValueOnce(7777);

      emitExit('d-1', 0);
      expect(ptyOff).toHaveBeenCalledTimes(1);
      expect(mocks.ptyObservationListeners.has('d-1')).toBe(false);
      expect(mocks.pushAgentObservation).toHaveBeenCalledWith('d-1');
      expect(lastChatStatusPush.has('d-1')).toBe(false);
      expect(mocks.broadcastAndBuffer).toHaveBeenCalledWith('agent:status', {
        id: 'd-1',
        agentId: 'd-1',
        kind: 'durable',
        status: 'sleeping',
        detailedStatus: null,
        lastActivityAt: 7777,
      });
    });

    it('forwards permission requests with clamped remainingMs, project links, group/bulletin/roster/imports, and helper routing', async () => {
      vi.useFakeTimers();
      vi.setSystemTime(10_000);
      forwardAppEvents();

      mocks.subs.permissionReq[0].fn({
        requestId: 'req-1',
        chatRequestId: 'chat-req-1',
        agentId: 'a-1',
        toolName: 'bash',
        toolInput: { cmd: 'ls' },
        message: 'Allow?',
        createdAt: 8_000,
        timeoutMs: 5_000,
      });
      expect(mocks.broadcastAndBuffer).toHaveBeenCalledWith('permission:request', {
        requestId: 'req-1',
        chatRequestId: 'chat-req-1',
        agentId: 'a-1',
        toolName: 'bash',
        toolInput: { cmd: 'ls' },
        message: 'Allow?',
        timeout: 5_000,
        deadline: 13_000,
        remainingMs: 3_000,
      });

      // Expired permission clamps remainingMs to 0 and omits undefined chatRequestId
      mocks.broadcastAndBuffer.mockClear();
      mocks.subs.permissionReq[0].fn({
        requestId: 'req-2',
        agentId: 'a-1',
        toolName: 'read',
        toolInput: {},
        message: 'Late',
        createdAt: 1_000,
        timeoutMs: 2_000,
      });
      const latePayload = mocks.broadcastAndBuffer.mock.calls[0][1] as Record<string, unknown>;
      expect(latePayload.remainingMs).toBe(0);
      expect('chatRequestId' in latePayload).toBe(false);

      mocks.subs.permissionChange[0].fn();
      mocks.subs.startRequests[0].fn();
      mocks.subs.disposeRequests[0].fn();
      expect(mocks.broadcastSnapshotRefresh).toHaveBeenCalledTimes(3);

      mocks.subs.groupProjectChanged[0].fn('updated', { id: 'gp-1' });
      expect(mocks.broadcastWs).toHaveBeenCalledWith({ type: 'group-project:changed', payload: { action: 'updated', project: { id: 'gp-1' } } });

      mocks.subs.bulletinMessage[0].fn('gp-1', { id: 'm-1' });
      expect(mocks.broadcastWs).toHaveBeenCalledWith({ type: 'bulletin:message', payload: { projectId: 'gp-1', message: { id: 'm-1' } } });

      mocks.subs.boardChanged[0].fn(['gp-1']);
      expect(mocks.sendGroupChange).toHaveBeenCalledWith(BULLETIN_CHANGED_EVENT, ['gp-1']);

      mocks.subs.rosterChanged[0].fn(['gp-1']);
      expect(mocks.sendRosterChange).toHaveBeenCalledWith(['gp-1']);

      mocks.subs.importsChanged[0].fn(['p-1']);
      expect(mocks.sendImportsChanged).toHaveBeenCalledWith(['p-1']);

      // Project links: skips when recordsChanged is false
      mocks.broadcastAndBuffer.mockClear();
      mocks.broadcastSnapshotRefresh.mockClear();
      mocks.subs.projectLinks[0].fn({ recordsChanged: false });
      expect(mocks.broadcastAndBuffer).not.toHaveBeenCalled();
      expect(mocks.broadcastSnapshotRefresh).not.toHaveBeenCalled();

      mocks.subs.projectLinks[0].fn({ recordsChanged: true });
      expect(mocks.broadcastAndBuffer).toHaveBeenCalledWith(MOBILE_PROJECT_LINKS_EVENT, [{ id: 'link-1' }]);
      expect(mocks.broadcastSnapshotRefresh).toHaveBeenCalledTimes(1);

      mocks.subs.helperRouting[0].fn(42);
      expect(mocks.broadcastAndBuffer).toHaveBeenCalledWith(HELPER_ROUTING_CHANGED_EVENT, { revision: 42 });

      mocks.subs.dispatcherPresence[0].fn();
      expect(mocks.broadcastAndBuffer).toHaveBeenCalledWith(DISPATCHER_PRESENCE_EVENT, [{ machineId: 'peer-1' }]);

      mocks.subs.groupRegistry[0].fn();
      await Promise.resolve();
      expect(mocks.broadcastWs).toHaveBeenCalledWith({ type: 'group-project:list', payload: { projects: [{ id: 'gp-1' }] } });
    });

    it('serializes grant request events in order and isolates async errors', async () => {
      forwardAppEvents();
      const emitGrant = mocks.subs.grantRequests[0].fn;

      let resolveFirst!: (val: Array<{ id: string; path: string }>) => void;
      const firstList = new Promise<Array<{ id: string; path: string }>>((r) => { resolveFirst = r; });
      mocks.projectStoreList
        .mockReturnValueOnce(firstList)
        .mockRejectedValueOnce(new Error('disk boom'));

      emitGrant({ kind: 'added', request: { requestId: 'g-1' } });
      emitGrant({ kind: 'added', request: { requestId: 'g-2' } });
      emitGrant({ kind: 'resolved', requestIds: ['g-1'], reason: 'approved' });
      expect(mocks.broadcastSnapshotRefresh).toHaveBeenCalledTimes(3);

      // Nothing emitted until first resolves
      await Promise.resolve();
      expect(mocks.broadcastAndBuffer).not.toHaveBeenCalled();

      resolveFirst([{ id: 'p-1', path: '/repo' }]);
      await new Promise((r) => setImmediate(r));
      expect(mocks.broadcastAndBuffer).toHaveBeenCalledWith(GRANT_REQUEST_RESOLVED_EVENT, { requestIds: ['g-1'], outcome: 'approved' });

      expect(mocks.broadcastAndBuffer.mock.calls.map((c) => c[0])).toEqual([
        GRANT_REQUEST_OPENED_EVENT,
        GRANT_REQUEST_RESOLVED_EVENT,
      ]);
      expect(mocks.logFailure).toHaveBeenCalledWith('core:annex', 'Grant request event failed', expect.any(Error));

      // When toMobileGrantRequest returns null, nothing is broadcast
      mocks.broadcastAndBuffer.mockClear();
      mocks.projectStoreList.mockResolvedValueOnce([]);
      mocks.toMobileGrantRequest.mockReturnValueOnce(null);
      emitGrant({ kind: 'added', request: { requestId: 'g-hidden' } });
      await new Promise((r) => setImmediate(r));
      expect(mocks.broadcastAndBuffer).not.toHaveBeenCalled();
    });

    it('debounces project changes, respects refreshHasReader, and cancels on unsubscribe', () => {
      vi.useFakeTimers();
      forwardAppEvents();
      const emitProjects = mocks.subs.projectsChanged[0].fn;

      emitProjects();
      emitProjects();
      expect(mocks.noteProjectChange).toHaveBeenCalledWith(true);
      expect(mocks.scheduleSnapshotRefresh).not.toHaveBeenCalled();

      expect(PROJECTS_CHANGED_DEBOUNCE_MS).toBe(150);
      vi.advanceTimersByTime(149);
      expect(mocks.scheduleSnapshotRefresh).not.toHaveBeenCalled();
      vi.advanceTimersByTime(1);
      expect(mocks.scheduleSnapshotRefresh).toHaveBeenCalledTimes(1);

      // No reader -> does not schedule snapshot refresh
      mocks.scheduleSnapshotRefresh.mockClear();
      mocks.refreshHasReader.mockReturnValueOnce(false);
      emitProjects();
      vi.advanceTimersByTime(PROJECTS_CHANGED_DEBOUNCE_MS);
      expect(mocks.scheduleSnapshotRefresh).not.toHaveBeenCalled();

      // Unsubscribe cancels pending timer
      mocks.refreshHasReader.mockReturnValue(true);
      emitProjects();
      unsubscribeEventBus();
      vi.advanceTimersByTime(PROJECTS_CHANGED_DEBOUNCE_MS);
      expect(mocks.scheduleSnapshotRefresh).not.toHaveBeenCalled();
    });

    it('deduplicates appUpdate progress/state and dispatcher changes accurately', () => {
      let currentUpdate: AppUpdateStatus = {
        state: 'downloading',
        currentVersion: '1.0.0',
        availableVersion: '1.1.0',
        downloadProgress: 10.2,
        reason: null,
        request: null,
      };
      mocks.getAppUpdateStatus.mockImplementation(() => currentUpdate);
      forwardAppEvents();

      const emitUpdate = mocks.subs.appUpdate[0].fn;
      // Same state and same floored progress -> no-op
      currentUpdate = { ...currentUpdate, downloadProgress: 10.9 };
      emitUpdate();
      expect(mocks.broadcastAndBuffer).not.toHaveBeenCalled();
      expect(mocks.broadcastSnapshotRefresh).not.toHaveBeenCalled();

      // Floored progress changed, state unchanged -> event only, no snapshot refresh
      currentUpdate = { ...currentUpdate, downloadProgress: 11.0 };
      emitUpdate();
      expect(mocks.broadcastAndBuffer).toHaveBeenCalledWith(APP_UPDATE_CHANGED_EVENT, currentUpdate);
      expect(mocks.broadcastSnapshotRefresh).not.toHaveBeenCalled();

      // State changed -> event + snapshot refresh
      mocks.broadcastAndBuffer.mockClear();
      currentUpdate = { ...currentUpdate, state: 'ready', downloadProgress: 100 };
      emitUpdate();
      expect(mocks.broadcastAndBuffer).toHaveBeenCalledWith(APP_UPDATE_CHANGED_EVENT, currentUpdate);
      expect(mocks.broadcastSnapshotRefresh).toHaveBeenCalledTimes(1);

      // Dispatcher change deduplication
      mocks.broadcastAndBuffer.mockClear();
      mocks.broadcastSnapshotRefresh.mockClear();
      const emitDispatcher = mocks.subs.dispatcher[0].fn;
      // Same as initial state -> no event, still refreshes snapshot
      emitDispatcher({ enabled: false, chatAgentId: 'disp-1' });
      expect(mocks.broadcastAndBuffer).not.toHaveBeenCalled();
      expect(mocks.broadcastSnapshotRefresh).toHaveBeenCalledTimes(1);

      // Changed state -> emits event + refreshes snapshot
      emitDispatcher({ enabled: true, chatAgentId: 'disp-1' });
      expect(mocks.broadcastAndBuffer).toHaveBeenCalledWith(DISPATCHER_CHANGED_EVENT, { enabled: true, agentId: 'disp-1' });
      expect(mocks.broadcastSnapshotRefresh).toHaveBeenCalledTimes(2);
    });

    it('handles app events (agent observation & actions.changed) and authChange observation guards', () => {
      forwardAppEvents();
      const [emitObsEvent, emitActionsEvent] = mocks.subs.appEvent.map((s) => s.fn);

      // PTY/non-chat agent gets observe + push
      mocks.getAgentRuntime.mockReturnValue({ kind: 'pty' });
      emitObsEvent({ type: 'agent.updated', agentId: 'a-1' });
      expect(mocks.observePtyAgent).toHaveBeenCalledWith('a-1');
      expect(mocks.pushAgentObservation).toHaveBeenCalledWith('a-1');

      // Chat agent gets observePtyAgent but NOT pushAgentObservation here
      mocks.observePtyAgent.mockClear();
      mocks.pushAgentObservation.mockClear();
      mocks.getAgentRuntime.mockReturnValue({ kind: 'chat' });
      emitObsEvent({ type: 'agent.updated', agentId: 'c-1' });
      expect(mocks.observePtyAgent).toHaveBeenCalledWith('c-1');
      expect(mocks.pushAgentObservation).not.toHaveBeenCalled();

      // Non-string agentId ignored
      mocks.observePtyAgent.mockClear();
      emitObsEvent({ type: 'other', agentId: 123 });
      emitObsEvent({ type: 'other' });
      expect(mocks.observePtyAgent).not.toHaveBeenCalled();

      // actions.changed calls noteSnapshotChange
      emitActionsEvent({ type: 'other' });
      expect(mocks.noteSnapshotChange).not.toHaveBeenCalled();
      emitActionsEvent({ type: 'actions.changed' });
      expect(mocks.noteSnapshotChange).toHaveBeenCalledTimes(1);

      // onAuthChange requires BOTH hasObservationAudience and observationDurablePath
      const emitAuth = mocks.subs.authChange[0].fn;
      mocks.observePtyAgent.mockClear();
      mocks.pushAgentObservation.mockClear();
      mocks.broadcastSnapshotRefresh.mockClear();

      mocks.hasObservationAudience.mockReturnValue(false);
      mocks.observationDurablePath.mockReturnValue('/repo');
      emitAuth('a-1');
      expect(mocks.observePtyAgent).not.toHaveBeenCalled();

      mocks.hasObservationAudience.mockReturnValue(true);
      mocks.observationDurablePath.mockReturnValue(undefined);
      emitAuth('a-1');
      expect(mocks.observePtyAgent).not.toHaveBeenCalled();

      mocks.hasObservationAudience.mockReturnValue(true);
      mocks.observationDurablePath.mockReturnValue('/repo');
      emitAuth('a-1');
      expect(mocks.observePtyAgent).toHaveBeenCalledWith('a-1');
      expect(mocks.pushAgentObservation).toHaveBeenCalledWith('a-1');
      expect(mocks.broadcastSnapshotRefresh).toHaveBeenCalledTimes(1);
    });

    it('forwards artifact presentations with pairedAudience and cleans up on delete/clear, auth change, and Dispatcher off', () => {
      const audience = new Map<unknown, () => boolean>();
      mocks.pairedAudience.mockReturnValue(audience);
      forwardAppEvents();

      const presented = {
        action: 'presented',
        agentId: 'a-1',
        projectId: 'p-1',
        presentationId: 'pres-1',
        artifactId: 'art-1',
        ownerAgentId: 'a-1',
        ownerProjectId: 'p-1',
        version: 1,
        title: 'Status',
        presentedAt: 1700000000000,
      };
      mocks.subs.artifactPresentation[0].fn(presented);
      expect(mocks.broadcastAndBuffer).toHaveBeenCalledWith('agent-artifact:presented', presented, undefined, audience);

      // Artifact delete and clear close matching presentations; publish/data do not
      mocks.subs.artifactChange[0].fn({ action: 'published', artifactId: 'art-1' });
      expect(mocks.closeArtifactPresentationsForArtifact).not.toHaveBeenCalled();
      mocks.subs.artifactChange[0].fn({ action: 'deleted', artifactId: 'art-1' });
      expect(mocks.closeArtifactPresentationsForArtifact).toHaveBeenCalledWith('art-1');
      mocks.subs.artifactChange[0].fn({ action: 'cleared', artifactId: 'art-2' });
      expect(mocks.closeArtifactPresentationsForArtifact).toHaveBeenCalledWith('art-2');

      // Auth change triggers presentation cleanup
      mocks.subs.authChange[0].fn('a-1');
      expect(mocks.notifyAgentAuthChangeForPresentations).toHaveBeenCalledWith('a-1');

      // Dispatcher toggled off closes Dispatcher presentations; toggled on and project changes revalidate
      mocks.subs.dispatcher[0].fn({ enabled: false, chatAgentId: 'disp-1' });
      expect(mocks.closeArtifactPresentationsForDispatcher).toHaveBeenCalledWith('disp-1');
      mocks.subs.dispatcher[0].fn({ enabled: true, chatAgentId: 'disp-1' });
      expect(mocks.notifyDispatcherPresentationRevalidation).toHaveBeenCalledTimes(1);
      mocks.subs.projectsChanged[0].fn();
      expect(mocks.notifyDispatcherPresentationRevalidation).toHaveBeenCalledTimes(2);
    });
  });

  describe('direct broadcast helpers and canvas mutation', () => {
    it('broadcasts theme, canvas, global canvas, and session pause/resume states', () => {
      broadcastThemeChanged();
      expect(mocks.broadcastWs).toHaveBeenCalledWith({
        type: 'theme:changed',
        payload: { base: '#111', accent: '#222', terminalColors: { background: '#000', foreground: '#fff' } },
      });

      broadcastCanvasStateToClients('p-1', { views: [] });
      expect(mocks.broadcastWs).toHaveBeenCalledWith({
        type: 'canvas:state',
        payload: { projectId: 'p-1', state: { views: [] } },
      });

      broadcastAppCanvasStateToClients({ views: ['g'] });
      expect(mocks.broadcastWs).toHaveBeenCalledWith({
        type: 'canvas:state',
        payload: { projectId: null, state: { views: ['g'] }, scope: 'global' },
      });

      notifySessionPause(true);
      expect(mocks.setSessionPaused).toHaveBeenCalledWith(true);
      expect(mocks.setSessionPauseOwner).not.toHaveBeenCalled();
      expect(mocks.broadcastWs).toHaveBeenCalledWith({ type: 'session:paused', payload: { paused: true } });

      notifySessionPause(false);
      expect(mocks.setSessionPaused).toHaveBeenCalledWith(false);
      expect(mocks.setSessionPauseOwner).toHaveBeenCalledWith(null);
      expect(mocks.broadcastWs).toHaveBeenCalledWith({ type: 'session:resumed', payload: { paused: false } });
    });

    it('applies server-side canvas mutations and broadcasts only when written with change', async () => {
      const mutation = { type: 'addView' } as unknown as CanvasMutation;
      const beforeCommit = vi.fn();

      mocks.findProjectById.mockResolvedValueOnce(undefined);
      await expect(applyCanvasMutationServerSide('missing', 'c-1', mutation, beforeCommit)).resolves.toBe('not_written');
      expect(mocks.changeSavedCanvas).not.toHaveBeenCalled();
      expect(mocks.broadcastWs).not.toHaveBeenCalled();

      mocks.findProjectById.mockResolvedValueOnce({ id: 'p-1', path: '/repo' });
      mocks.changeSavedCanvas.mockResolvedValueOnce(null);
      await expect(applyCanvasMutationServerSide('p-1', 'c-1', mutation, beforeCommit)).resolves.toBe('not_written');
      expect(mocks.changeSavedCanvas).toHaveBeenCalledWith('/repo', 'c-1', mutation, beforeCommit);
      expect(mocks.broadcastWs).not.toHaveBeenCalled();

      mocks.findProjectById.mockResolvedValueOnce({ id: 'p-1', path: '/repo' });
      mocks.changeSavedCanvas.mockResolvedValueOnce({ change: null });
      await expect(applyCanvasMutationServerSide('p-1', 'c-1', mutation)).resolves.toBe('committed');
      expect(mocks.broadcastWs).not.toHaveBeenCalled();

      mocks.findProjectById.mockResolvedValueOnce({ id: 'p-1', path: '/repo' });
      mocks.changeSavedCanvas.mockResolvedValueOnce({ change: { id: 'c-1', rev: 2 } });
      await expect(applyCanvasMutationServerSide('p-1', 'c-1', mutation, beforeCommit)).resolves.toBe('committed');
      expect(mocks.broadcastWs).toHaveBeenCalledWith({
        type: 'canvas:state',
        payload: { projectId: 'p-1', state: { id: 'c-1', rev: 2 } },
      });
    });
  });
});
